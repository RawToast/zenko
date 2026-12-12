import { extractRefName } from "./topological-sort"
import type { OpenAPISpec } from "../zenko"

/**
 * Content-type priority mapping for response type inference.
 */
export const CONTENT_TYPE_MAP: Record<string, string> = {
  "application/json": "unknown", // Will use schema when available
  "text/csv": "string",
  "application/csv": "string",
  "text/plain": "string",
  // Binary/ambiguous types default to unknown for cross-platform compatibility
  "application/octet-stream": "unknown",
  "application/pdf": "unknown",
}

/**
 * Finds the most appropriate content type from available options.
 * Prefers JSON first, then uses content-type mapping, otherwise takes first available.
 *
 * @param content - Record of content types to their schemas
 * @returns The selected content type string
 */
export function findContentType(content: Record<string, any>): string {
  const contentTypes = Object.keys(content)

  // Prefer JSON
  if (contentTypes.includes("application/json")) {
    return "application/json"
  }

  // Use first content type that has a mapping
  for (const contentType of contentTypes) {
    if (contentType in CONTENT_TYPE_MAP) {
      return contentType
    }
  }

  // Default to first available
  return contentTypes[0] || ""
}

export function isTextContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase().split(";")[0]?.trim()
  if (!normalized) return false
  if (normalized.startsWith("text/")) return true
  if (normalized === "application/csv") return true
  if (normalized === "application/xml") return true
  if (normalized.startsWith("application/") && normalized.endsWith("+xml")) {
    return true
  }
  return false
}

/** The string 0.2.1 produced by interpolating an enum member. */
export function legacyEnumString(value: unknown): string {
  if (typeof value === "string") return value
  if (value === null) return "null"
  if (Array.isArray(value)) {
    return value
      .map((item) => (item === null ? "" : legacyEnumString(item)))
      .join(",")
  }
  if (typeof value === "object") return "[object Object]"
  return JSON.stringify(value)
}

const SCHEMAS_REF_PREFIX = "#/components/schemas/"

// Track the source of a text enum for selective openEnums.
export const textEnumSource = Symbol("textEnumSource")

function textSchema(schema: Record<string, unknown>) {
  const nullable =
    schema.nullable === true ||
    (Array.isArray(schema.type) &&
      schema.type.includes("null") &&
      (schema.const === undefined || schema.const === null) &&
      (!Array.isArray(schema.enum) || schema.enum.includes(null)))
  return {
    type: "string",
    ...(Array.isArray(schema.enum) && {
      enum: schema.enum.map(legacyEnumString),
    }),
    ...(schema.const !== undefined && {
      const: legacyEnumString(schema.const),
    }),
    ...(nullable && { nullable: true }),
  }
}

/**
 * Only replace references known to need conversion. A string component
 * or an untyped composition may already enforce constraints on strings.
 */
function needsTextConversion(schema: Record<string, unknown>): boolean {
  if (schema.format === "binary") return true
  if (Array.isArray(schema.enum)) {
    return schema.enum.some((value) => typeof value !== "string")
  }
  if (schema.const !== undefined) return typeof schema.const !== "string"
  if (Array.isArray(schema.type)) {
    return schema.type.some((type) => type !== "string" && type !== "null")
  }
  if (schema.type !== undefined) return schema.type !== "string"
  return (
    schema.properties !== undefined || schema.additionalProperties !== undefined
  )
}

function hasEnumOrConst(schema: Record<string, unknown>) {
  return Array.isArray(schema.enum) || schema.const !== undefined
}

function textReference(schema: Record<string, unknown>) {
  if (schema.$ref) return { schema, nullable: false }
  // Single-reference allOf aliases include Swagger 2 x-nullable wrappers.
  if (
    !hasEnumOrConst(schema) &&
    Array.isArray(schema.allOf) &&
    schema.allOf.length === 1 &&
    schema.allOf[0]?.$ref
  ) {
    return {
      schema: schema.allOf[0] as Record<string, unknown>,
      nullable: schema.nullable === true,
    }
  }
  return undefined
}

/**
 * Text bodies use the wire strings of enum members. Resolve local aliases
 * without changing the component used by other media types. Without a
 * registry, keep the references for component selection.
 */
export function normalizeResponseSchema(
  contentType: string,
  schema?: any,
  spec?: Pick<OpenAPISpec, "components" | "openapi">
) {
  if (!schema || !isTextContentType(contentType)) return schema
  let target: Record<string, unknown> = schema
  let reference = textReference(target)
  if (!reference) return textSchema(target)

  const schemas = spec?.components?.schemas
  if (!schemas) return schema
  const seen = new Set<string>()
  const siblings: Record<string, unknown>[] = []
  const isOas31 = spec?.openapi?.startsWith("3.1")
  let nullable = false
  let name: string
  do {
    nullable ||= reference.nullable
    const { $ref } = reference.schema
    if (
      typeof $ref !== "string" ||
      !$ref.startsWith(SCHEMAS_REF_PREFIX) ||
      seen.has($ref)
    ) {
      return schema
    }
    seen.add($ref)
    name = $ref.slice(SCHEMAS_REF_PREFIX.length)
    if (!Object.hasOwn(schemas, name)) return schema
    if (hasRefSiblings(reference.schema, isOas31)) {
      const { $ref: _, ...constraints } = reference.schema
      siblings.push(constraints)
    }
    const component = schemas[name]
    if (!component || typeof component !== "object") return schema
    target = component as Record<string, unknown>
    reference = textReference(target)
  } while (reference)

  const literals = siblings.filter(hasEnumOrConst)
  if (!needsTextConversion(target)) {
    if (!literals.some(needsTextConversion)) return schema
    // Check converted siblings on the wire input before the original string
    // validator runs, retaining its restrictions and open-enum transforms.
    const restricted = {
      $ref: SCHEMAS_REF_PREFIX + name,
      allOf: siblings.map((part) =>
        hasEnumOrConst(part) ? { ...part, ...textSchema(part) } : part
      ),
    }
    return nullable ? { allOf: [restricted], nullable: true } : restricted
  }

  const text = {
    ...textSchema(target),
    ...(Array.isArray(target.enum) && { [textEnumSource]: name }),
  }
  const constraints = literals.map(textSchema)
  const result = constraints.length ? { allOf: [text, ...constraints] } : text
  return nullable ? { ...result, nullable: true } : result
}

/**
 * Resolves a parameter reference to its actual definition.
 * If the parameter has a $ref, looks it up in components.parameters and merges any overrides.
 *
 * @param parameter - The parameter object (may contain $ref)
 * @param spec - The OpenAPI specification
 * @returns The resolved parameter or undefined if not found
 */
export function resolveParameter(parameter: any, spec: OpenAPISpec) {
  if (!parameter) return undefined

  if (parameter.$ref) {
    const refName = extractRefName(parameter.$ref)
    const resolved = spec.components?.parameters?.[refName]
    if (!resolved) return undefined
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { $ref, ...overrides } = parameter
    return {
      ...resolved,
      ...overrides,
    }
  }

  return parameter
}

const RESPONSES_REF_PREFIX = "#/components/responses/"

type PathItems = Record<string, Record<string, unknown>>

/**
 * Replaces each operation response that `$ref`s `#/components/responses/*`
 * with the referenced response, so every reader of `operation.responses`
 * sees its content. Returns a new spec and leaves the input unchanged.
 */
export function inlineResponseRefs(spec: OpenAPISpec): OpenAPISpec {
  const definitions = spec.components?.responses
  if (!definitions) return spec

  const resolveResponse = (response: unknown) => {
    const seen = new Set<string>()
    let current = response
    for (;;) {
      const ref = (current as { $ref?: unknown } | undefined)?.$ref
      if (typeof ref !== "string" || !ref.startsWith(RESPONSES_REF_PREFIX)) {
        return current
      }
      const target = definitions[ref.slice(RESPONSES_REF_PREFIX.length)]
      if (target === undefined || seen.has(ref)) return current
      seen.add(ref)
      current = target
    }
  }

  const resolveOperation = (operation: unknown) => {
    const responses = (operation as { responses?: unknown } | undefined)
      ?.responses
    if (!responses || typeof responses !== "object") return operation
    return {
      ...(operation as object),
      responses: mapValues(
        responses as Record<string, unknown>,
        resolveResponse
      ),
    }
  }

  const resolvePathItems = (items: PathItems) =>
    mapValues(items, (pathItem) => mapValues(pathItem, resolveOperation))

  return {
    ...spec,
    ...(spec.paths && { paths: resolvePathItems(spec.paths) }),
    ...(spec.webhooks && { webhooks: resolvePathItems(spec.webhooks) }),
  }
}

function mapValues<T, U>(
  record: Record<string, T>,
  fn: (value: T) => U
): Record<string, U> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, fn(value)])
  )
}

/** Whether a schema reference needs its own validator in OpenAPI 3.1. */
export function hasRefSiblings(schema: unknown, isOas31 = false): boolean {
  if (
    !isOas31 ||
    schema === null ||
    typeof schema !== "object" ||
    !("$ref" in schema)
  )
    return false
  const annotations = new Set([
    "$ref",
    "title",
    "description",
    "summary",
    "default",
    "example",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
    "$id",
    "$schema",
    "$comment",
  ])
  return Object.keys(schema).some(
    (key) => !annotations.has(key) && !key.startsWith("x-")
  )
}
