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

export function normalizeResponseSchema(contentType: string, schema?: any) {
  if (!schema) return schema
  if (!isTextContentType(contentType)) return schema
  if (schema.$ref) return schema
  const nullable = schema.nullable === true ? { nullable: true } : {}
  if (schema.enum) {
    // A text body is always a string, so every member matches by the
    // string 0.2.1 produced for it.
    const enumValues = schema.enum.map(legacyEnumString)
    return { type: "string", enum: enumValues, ...nullable }
  }
  return { type: "string", ...nullable }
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
