import type { GeneratedNames } from "../utils/generated-names"
import { extractRefName } from "../utils/topological-sort"
import { formatPropertyName } from "../utils/property-name"
import { legacyEnumString } from "../utils/schema-utils"

export type SchemaOptions = {
  names?: GeneratedNames
  strictDates: boolean
  strictNumeric: boolean
  dateTimeOffset: boolean | string[]
  optionalType: "optional" | "nullable" | "nullish"
  openEnums: boolean | string[]
  openEnumPrefix: string
  /** Named schemas already emitted with an outer `.nullable()`. */
  nullableSchemas?: Set<string>
  /** Known null acceptance for named validators already emitted. */
  schemaNullAcceptance?: Map<string, boolean>
}

// Unresolved references and validators selected at runtime have unknown acceptance.
type NullAcceptance = boolean | undefined
type ZodBuild = { code: string; acceptsNull: NullAcceptance }

function zodBuild(code: string, acceptsNull: NullAcceptance): ZodBuild {
  return { code, acceptsNull }
}

const ZOD_UNKNOWN = zodBuild("z.unknown()", true)
const ZOD_ANY = zodBuild("z.any()", true)

function intersectionAcceptsNull(values: NullAcceptance[]): NullAcceptance {
  if (values.includes(false)) return false
  return values.includes(undefined) ? undefined : true
}

function unionAcceptsNull(parts: ZodBuild[]): NullAcceptance {
  if (parts.some((part) => part.acceptsNull === true)) return true
  return parts.every((part) => part.acceptsNull === false) ? false : undefined
}

function isNullableBuild(build: ZodBuild, options: SchemaOptions): boolean {
  return (
    build.code.endsWith(".nullable()") ||
    options.nullableSchemas?.has(build.code) === true
  )
}

/**
 * Checks if a named enum should be generated as "open" (accepting unknown values).
 */
export function isOpenEnum(
  name: string,
  openEnums: boolean | string[]
): boolean {
  if (openEnums === true) return true
  if (Array.isArray(openEnums)) return openEnums.includes(name)
  return false
}

/**
 * Applies the appropriate optional modifier to a Zod type based on the optionalType option.
 */
export function applyOptionalModifier(
  zodType: string,
  optionalType: "optional" | "nullable" | "nullish",
  nullable = false
): string {
  switch (optionalType) {
    case "optional":
      return `${zodType}.optional()`
    case "nullable":
      return nullable ? zodType : `${zodType}.nullable()`
    case "nullish":
      return nullable ? `${zodType}.optional()` : `${zodType}.nullish()`
  }
}

/**
 * Generates a complete Zod schema export statement for a named schema.
 * Handles enums, allOf, objects, and arrays.
 */
export function generateZodSchema(
  name: string,
  schema: any,
  generatedTypes: Set<string>,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>
): string {
  if (generatedTypes.has(name)) return ""
  generatedTypes.add(name)

  const enumValues: unknown[] | undefined = Array.isArray(schema.enum)
    ? schema.enum
    : undefined
  const knownValues = enumValues?.filter((value) => value !== null)
  // An enum whose only member is null stays closed.
  if (
    enumValues &&
    knownValues &&
    (knownValues.length > 0 || enumValues.length === 0) &&
    isOpenEnum(name, options.openEnums)
  ) {
    const knownName = options.names?.enumKnown(name) ?? `${name}Known`
    const p = escapeTemplateText(options.openEnumPrefix)
    // 0.2.1 matched every member by its string form; numbers and booleans
    // now also match as themselves.
    const known = enumValues
      .map((value) => JSON.stringify(legacyEnumString(value)))
      .join(", ")
    const members = knownValues
      .filter(
        (value) => isPrimitiveConstValue(value) && typeof value !== "string"
      )
      .map((value) => `z.literal(${JSON.stringify(value)})`)
    const unknownString = `z.string().transform((v): \`${p}\${string}\` => \`${p}\${v}\`)`
    // One flat union: chained .or() nests a type per member, which a long
    // numeric enum turns into TS2589. The first two options stay where 0.2.1
    // put them.
    const openEnum =
      members.length > 0
        ? `z.union([\n  z.enum(${knownName}),\n  ${unknownString},\n${members.map((member) => `  ${member},\n`).join("")}])`
        : `z.enum(${knownName}).or(\n  ${unknownString}\n)`
    const acceptsNull = isNullableSchema(schema) || enumValues.includes(null)
    const openBuild = zodBuild(
      acceptsNull ? `${openEnum}.nullable()` : openEnum,
      acceptsNull
    )
    recordNullability(name, openBuild, options)
    return `const ${knownName} = [${known}] as const;\nexport const ${name} = ${openBuild.code};`
  }

  const build = applyNullableExpr(
    buildNamedZodType(name, schema, options, nameMap, schemaRegistry),
    schema,
    options
  )
  recordNullability(name, build, options)
  return `export const ${name} = ${build.code};`
}

function recordNullability(
  name: string,
  build: ZodBuild,
  options: SchemaOptions
) {
  if (isNullableBuild(build, options)) options.nullableSchemas?.add(name)
  if (build.acceptsNull !== undefined) {
    options.schemaNullAcceptance?.set(name, build.acceptsNull)
  }
}

function buildNamedZodType(
  name: string,
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>
): ZodBuild {
  if (Array.isArray(schema.enum)) {
    return zodBuild(buildEnum(schema.enum), schema.enum.includes(null))
  }

  if (schema.allOf && Array.isArray(schema.allOf)) {
    return buildAllOf(schema, options, nameMap, schemaRegistry, name)
  }

  if (schema.type === "object" || schema.properties) {
    return buildZodObjectExpr(schema, options, nameMap, schemaRegistry, name)
  }
  if (schema.type === "array") {
    const itemSchema = schema.items ?? { type: "unknown" }
    const itemExpr = getZodExprFromSchema(
      itemSchema,
      options,
      nameMap,
      schemaRegistry,
      name
    )
    const enforceBounds =
      options.strictNumeric ||
      schema.minItems !== undefined ||
      schema.maxItems !== undefined ||
      schema.uniqueItems === true
    const code = applyStrictArrayBounds(
      schema,
      `z.array(${itemExpr.code})`,
      itemSchema,
      enforceBounds
    )
    return zodBuild(code, false)
  }

  return buildZodType(schema, options, nameMap, schemaRegistry, name, name)
}

function isStringEnum(values: unknown): values is string[] {
  return (
    Array.isArray(values) && values.every((value) => typeof value === "string")
  )
}

/**
 * The values an enum matches. Numbers, booleans and null match as
 * themselves; objects and arrays keep the string 0.2.1 matched them by.
 */
function enumMembers(values: unknown[]): unknown[] {
  return values.map((value) =>
    isPrimitiveConstValue(value) ? value : legacyEnumString(value)
  )
}

/**
 * Builds a Zod type for an OpenAPI `enum`. String enums become `z.enum`;
 * enums with numbers, booleans or null become a union of literals.
 */
function buildEnum(values: unknown[]): string {
  const members = enumMembers(values)
  const literals = members.map((value) => JSON.stringify(value))
  if (isStringEnum(members)) {
    return `z.enum([${literals.join(", ")}])`
  }
  if (literals.length === 1) return `z.literal(${literals[0]})`
  return `z.union([${literals.map((literal) => `z.literal(${literal})`).join(", ")}])`
}

/** Escapes text for use inside a template literal or template type. */
function escapeTemplateText(text: string): string {
  return JSON.stringify(text)
    .slice(1, -1)
    .replaceAll("`", "\\`")
    .replaceAll("${", "\\${")
}

function isNullableSchema(schema: any): boolean {
  // OpenAPI 3.0 ignores keywords next to $ref.
  return schema?.nullable === true && !schema.$ref
}

function isMergeableAllOf(
  parts: unknown[],
  schemaRegistry?: Record<string, unknown>
): boolean {
  return parts.every((part) => isObjectSchema(part, schemaRegistry))
}

/**
 * Whether the Zod type generated for a schema is ZodNullable at the top
 * level. Mirrors what buildAllOf emits for allOf schemas. A component is
 * resolved once per query. A component that refers back to itself reads as
 * false, which is also its final answer: inside an allOf cycle no part
 * carries its own `nullable`, and every part must be nullable.
 */
function generatesNullable(
  root: any,
  schemaRegistry?: Record<string, unknown>
): boolean {
  const resolved = new Map<string, boolean>()
  const generates = (schema: any): boolean => {
    if (schema?.$ref) {
      const refName = extractRefName(schema.$ref)
      const known = resolved.get(refName)
      if (known !== undefined) return known
      resolved.set(refName, false)
      const result = generates(schemaRegistry?.[refName])
      resolved.set(refName, result)
      return result
    }
    if (isNullableSchema(schema)) return true
    if (!Array.isArray(schema?.allOf)) return false
    const parts = buildAllOfSchemas(schema)
    if (parts.length === 1) return parts.every(generates)
    return (
      parts.length > 1 &&
      isMergeableAllOf(parts, schemaRegistry) &&
      parts.every(generates)
    )
  }
  return generates(root)
}

/**
 * Whether a nullable schema is reachable through $ref, allOf, anyOf or
 * oneOf. Over-approximates generatesNullable, which is safe for deciding
 * where to strip nullable layers. Each component is visited once.
 */
function mayBeNullable(
  root: any,
  schemaRegistry?: Record<string, unknown>
): boolean {
  const visited = new Set<string>()
  const reaches = (schema: any): boolean => {
    if (schema?.$ref) {
      const refName = extractRefName(schema.$ref)
      if (visited.has(refName)) return false
      visited.add(refName)
      return reaches(schemaRegistry?.[refName])
    }
    return (
      isNullableSchema(schema) ||
      ["allOf", "anyOf", "oneOf"].some(
        (key) => Array.isArray(schema?.[key]) && schema[key].some(reaches)
      )
    )
  }
  return reaches(root)
}

/**
 * Stands in for the stripNullable helper's name in generated code until
 * zenko.ts picks a name that is free in the file. JSON.stringify escapes
 * NUL, so no spec value can produce it.
 */
export const STRIP_NULLABLE = "\u0000stripNullable"

/**
 * The helper zenko.ts emits into files that use STRIP_NULLABLE. Removes
 * every ZodNullable layer, moving any refinement on a layer onto the
 * schema it wraps, and leaves z.lazy unevaluated.
 */
export function stripNullableHelper(name: string, typeName: string): string {
  return [
    `type ${typeName}<T> = T extends z.ZodNullable<infer U> ? ${typeName}<U> : T;`,
    `function ${name}<T extends z.ZodType>(schema: T): ${typeName}<T> {`,
    "  let current: z.ZodType = schema;",
    "  while (current instanceof z.ZodNullable) {",
    "    // Zod 4 keeps refinements on the nullable layer; Zod 3 wraps it instead.",
    "    const checks = (current as unknown as { _zod?: { def: { checks?: unknown[] } } })._zod?.def.checks ?? [];",
    "    current = current.unwrap() as z.ZodType;",
    "    if (checks.length > 0) {",
    "      current = (current as unknown as { check: (...checks: unknown[]) => z.ZodType }).check(...checks);",
    "    }",
    "  }",
    `  return current as ${typeName}<T>;`,
    "}",
  ].join("\n")
}

/**
 * Builds an allOf without the schema's own `nullable`, which the caller
 * applies. Object parts are merged, so later defaults win; possibly
 * nullable parts go through stripNullable first, and the result admits
 * null only when every part does. Other parts are intersected as they are,
 * which already admits null only when every part does.
 */
function buildAllOf(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string
): ZodBuild {
  const parts = buildAllOfSchemas(schema)
  const mergedRequired = getMergedRequiredFromAllOfParts(parts, schemaRegistry)
  const toExpr = (part: any) =>
    getZodExprFromSchema(
      part,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      ownName,
      mergedRequired
    )
  const ownNullable = isNullableSchema(schema)

  const [onlyPart] = parts
  if (parts.length === 0) return zodBuild("z.object({})", false)
  if (parts.length === 1) {
    const expr = toExpr(onlyPart)
    if (ownNullable && mayBeNullable(onlyPart, schemaRegistry)) {
      return zodBuild(`${STRIP_NULLABLE}(${expr.code})`, expr.acceptsNull)
    }
    return expr
  }

  if (!isMergeableAllOf(parts, schemaRegistry)) {
    const exprs = parts.map(toExpr)
    const [first, ...rest] = exprs
    const code = `${first!.code}${rest.map((part) => `.and(${part.code})`).join("")}`
    return zodBuild(
      code,
      intersectionAcceptsNull(exprs.map((part) => part.acceptsNull))
    )
  }

  const [first, ...rest] = parts.map((part) => {
    const { code } = toExpr(part)
    return mayBeNullable(part, schemaRegistry)
      ? `${STRIP_NULLABLE}(${code})`
      : code
  })
  const merged = `${first}${rest.map((part) => `.merge(${part})`).join("")}`
  const allNullable = parts.every((part) =>
    generatesNullable(part, schemaRegistry)
  )
  if (allNullable && !ownNullable) {
    return zodBuild(`${merged}.nullable()`, true)
  }
  return zodBuild(merged, false)
}

function applyNullableExpr(
  build: ZodBuild,
  schema: any,
  options: SchemaOptions
): ZodBuild {
  if (isNullableSchema(schema) && !isNullableBuild(build, options)) {
    return zodBuild(`${build.code}.nullable()`, true)
  }
  return build
}

function unionExprs(exprs: ZodBuild[]): ZodBuild {
  if (exprs.length === 0) return ZOD_UNKNOWN
  if (exprs.length === 1) return exprs[0] ?? ZOD_UNKNOWN
  return zodBuild(
    `z.union([${exprs.map((part) => part.code).join(", ")}])`,
    unionAcceptsNull(exprs)
  )
}

function buildZodUnion(
  schemas: any[],
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string
): ZodBuild {
  const unionParts = schemas.map((part) =>
    getZodExprFromSchema(
      part,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
  )
  return unionExprs(unionParts)
}

function isPrimitiveConstValue(
  value: unknown
): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
}

function resolveRefSchema(
  schema: any,
  schemaRegistry?: Record<string, unknown>
): any {
  if (!schema?.$ref) return schema
  const refName = extractRefName(schema.$ref)
  return schemaRegistry?.[refName] ?? schema
}

function hasMeaningfulSchemaKeys(schema: any): boolean {
  const meaningfulKeys = [
    "$ref",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "const",
    "oneOf",
    "anyOf",
    "not",
  ]

  return meaningfulKeys.some((key) => schema?.[key] !== undefined)
}

function buildAllOfSchemas(schema: any): any[] {
  const allOfSchemas = Array.isArray(schema.allOf) ? [...schema.allOf] : []
  const baseSchema = { ...schema }
  delete baseSchema.allOf
  if (hasMeaningfulSchemaKeys(baseSchema)) {
    allOfSchemas.push(baseSchema)
  }
  return allOfSchemas
}

function getRequiredFromSchema(
  schema: any,
  schemaRegistry?: Record<string, unknown>,
  visited = new Set<unknown>()
): string[] {
  const resolved = resolveRefSchema(schema, schemaRegistry)
  if (!resolved || typeof resolved !== "object" || visited.has(resolved)) {
    return []
  }
  visited.add(resolved)

  const required = new Set<string>(
    Array.isArray(resolved.required) ? resolved.required : []
  )

  if (Array.isArray(resolved.allOf)) {
    for (const part of buildAllOfSchemas(resolved)) {
      for (const prop of getRequiredFromSchema(part, schemaRegistry, visited)) {
        required.add(prop)
      }
    }
  }

  return [...required]
}

function getMergedRequiredFromAllOfParts(
  allOfSchemas: any[],
  schemaRegistry?: Record<string, unknown>
): Set<string> {
  const merged = new Set<string>()
  for (const part of allOfSchemas) {
    for (const prop of getRequiredFromSchema(part, schemaRegistry)) {
      merged.add(prop)
    }
  }
  return merged
}

function schemaReferencesName(
  schema: any,
  targetName: string,
  schemaRegistry?: Record<string, unknown>,
  nameMap?: Map<string, string>,
  visited = new Set<unknown>()
): boolean {
  if (!schema || visited.has(schema)) return false
  visited.add(schema)

  if (schema.$ref) {
    const refName = extractRefName(schema.$ref)
    const resolvedName = nameMap?.get(refName) || refName
    if (resolvedName === targetName) return true
    const resolvedSchema = schemaRegistry?.[refName]
    if (resolvedSchema) {
      return schemaReferencesName(
        resolvedSchema,
        targetName,
        schemaRegistry,
        nameMap,
        visited
      )
    }
  }

  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((part: any) =>
      schemaReferencesName(part, targetName, schemaRegistry, nameMap, visited)
    )
  }

  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.some((part: any) =>
      schemaReferencesName(part, targetName, schemaRegistry, nameMap, visited)
    )
  }

  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some((part: any) =>
      schemaReferencesName(part, targetName, schemaRegistry, nameMap, visited)
    )
  }

  if (schema.not) {
    return schemaReferencesName(
      schema.not,
      targetName,
      schemaRegistry,
      nameMap,
      visited
    )
  }

  if (schema.items) {
    return schemaReferencesName(
      schema.items,
      targetName,
      schemaRegistry,
      nameMap,
      visited
    )
  }

  if (schema.properties) {
    return Object.values(schema.properties).some((value) =>
      schemaReferencesName(value, targetName, schemaRegistry, nameMap, visited)
    )
  }

  if (
    schema.additionalProperties &&
    typeof schema.additionalProperties === "object"
  ) {
    return schemaReferencesName(
      schema.additionalProperties,
      targetName,
      schemaRegistry,
      nameMap,
      visited
    )
  }

  return false
}

function isObjectSchema(
  schema: any,
  schemaRegistry?: Record<string, unknown>
): boolean {
  const resolvedSchema = resolveRefSchema(schema, schemaRegistry)
  if (!resolvedSchema) return false
  if (resolvedSchema.allOf && Array.isArray(resolvedSchema.allOf)) {
    const allOfSchemas = buildAllOfSchemas(resolvedSchema)
    return allOfSchemas.every((part: any) =>
      isObjectSchema(part, schemaRegistry)
    )
  }

  return (
    resolvedSchema.type === "object" ||
    resolvedSchema.properties !== undefined ||
    resolvedSchema.additionalProperties !== undefined
  )
}

type DiscriminatorMappingEntry = {
  ref: string
  values: string[]
}

function buildDiscriminatorMapping(
  discriminator: { mapping?: Record<string, string> } | undefined
): Map<string, DiscriminatorMappingEntry> {
  const mapping = new Map<string, DiscriminatorMappingEntry>()
  if (!discriminator?.mapping) return mapping

  for (const [discriminatorValue, schemaRef] of Object.entries(
    discriminator.mapping
  )) {
    if (typeof schemaRef !== "string") continue
    const refName = extractRefName(schemaRef)
    const existing = mapping.get(refName)
    if (existing) {
      if (!existing.values.includes(discriminatorValue)) {
        existing.values.push(discriminatorValue)
      }
      continue
    }
    mapping.set(refName, { ref: schemaRef, values: [discriminatorValue] })
  }

  return mapping
}

type DiscriminatorValue = string | number | boolean | null

function extractDiscriminatorValuesFromSchema(
  schema: any,
  discriminator: string,
  schemaRegistry?: Record<string, unknown>,
  visited = new Set<unknown>()
): DiscriminatorValue[] {
  if (!schema || typeof schema !== "object" || visited.has(schema)) return []
  visited.add(schema)

  if (schema.$ref && typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    const resolvedSchema = schemaRegistry?.[refName]
    return resolvedSchema
      ? extractDiscriminatorValuesFromSchema(
          resolvedSchema,
          discriminator,
          schemaRegistry,
          visited
        )
      : []
  }

  const values: DiscriminatorValue[] = []
  const propSchema = schema.properties?.[discriminator]
  if (propSchema) {
    const propConst = (propSchema as { const?: unknown }).const
    if (propConst !== undefined && isPrimitiveConstValue(propConst)) {
      values.push(propConst)
    } else if (
      Array.isArray((propSchema as { enum?: unknown[] }).enum) &&
      (propSchema as { enum?: unknown[] }).enum?.length === 1 &&
      isPrimitiveConstValue((propSchema as { enum?: unknown[] }).enum?.[0])
    ) {
      values.push(
        (propSchema as { enum?: DiscriminatorValue[] })
          .enum?.[0] as DiscriminatorValue
      )
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      values.push(
        ...extractDiscriminatorValuesFromSchema(
          part,
          discriminator,
          schemaRegistry,
          visited
        )
      )
    }
  }

  return Array.from(new Set(values))
}

function buildMappedDiscriminatorSchema(
  schema: any,
  discriminator: string,
  mappedValue: DiscriminatorValue
): any {
  return {
    allOf: [
      schema,
      {
        type: "object",
        properties: {
          [discriminator]: {
            const: mappedValue,
          },
        },
        required: [discriminator],
      },
    ],
  }
}

function applyDiscriminatorMapping(
  schemas: any[],
  discriminator: string,
  mapping: Map<string, DiscriminatorMappingEntry>,
  schemaRegistry?: Record<string, unknown>
): { schemas: any[]; hasUnmapped: boolean } {
  const oneOfRefNames = new Set<string>()
  for (const part of schemas) {
    if (part?.$ref) {
      oneOfRefNames.add(extractRefName(part.$ref))
    }
  }

  const mappedSchemas: any[] = []
  let hasUnmapped = false

  for (const part of schemas) {
    const mappedValues: DiscriminatorValue[] = []
    if (part?.$ref) {
      const refName = extractRefName(part.$ref)
      const mappedEntry = mapping.get(refName)
      if (mappedEntry?.values.length) {
        mappedValues.push(...mappedEntry.values)
      }
      mappedValues.push(
        ...extractDiscriminatorValuesFromSchema(
          part,
          discriminator,
          schemaRegistry
        )
      )
    } else {
      mappedValues.push(
        ...extractDiscriminatorValuesFromSchema(
          part,
          discriminator,
          schemaRegistry
        )
      )
    }

    const uniqueValues = Array.from(new Set(mappedValues))

    if (uniqueValues.length === 0) {
      hasUnmapped = true
      mappedSchemas.push(part)
      continue
    }

    for (const value of uniqueValues) {
      mappedSchemas.push(
        buildMappedDiscriminatorSchema(part, discriminator, value)
      )
    }
  }

  for (const [refName, mappedEntry] of mapping.entries()) {
    if (oneOfRefNames.has(refName)) continue
    const refSchema = { $ref: mappedEntry.ref }
    for (const value of mappedEntry.values) {
      mappedSchemas.push(
        buildMappedDiscriminatorSchema(refSchema, discriminator, value)
      )
    }
  }

  return { schemas: mappedSchemas, hasUnmapped }
}

function buildZodDiscriminatedUnion(
  schemas: any[],
  discriminator: string,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  mapping?: Map<string, DiscriminatorMappingEntry>
): ZodBuild {
  const { schemas: mappedSchemas, hasUnmapped } = applyDiscriminatorMapping(
    schemas,
    discriminator,
    mapping ?? new Map(),
    schemaRegistry
  )
  const unionParts = mappedSchemas.map((part) =>
    getZodExprFromSchema(
      part,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
  )

  if (unionParts.length === 0) return ZOD_UNKNOWN
  if (unionParts.length === 1) return unionParts[0] ?? ZOD_UNKNOWN
  // z.discriminatedUnion only accepts object options, not intersections.
  if (hasUnmapped || !isMergeableAllOf(mappedSchemas, schemaRegistry)) {
    return unionExprs(unionParts)
  }
  return zodBuild(
    `z.discriminatedUnion(${JSON.stringify(discriminator)}, [${unionParts.map((part) => part.code).join(", ")}])`,
    false
  )
}

function getZodExprFromSchema(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string,
  allOfRequired?: Set<string>
): ZodBuild {
  return applyNullableExpr(
    buildZodType(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      ownName,
      allOfRequired
    ),
    schema,
    options
  )
}

/**
 * Converts an OpenAPI schema to a Zod type expression.
 * Recursively handles nested schemas, references, and all OpenAPI schema types.
 */
export function getZodTypeFromSchema(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string,
  allOfRequired?: Set<string>
): string {
  return getZodExprFromSchema(
    schema,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName,
    ownName,
    allOfRequired
  ).code
}

function buildZodType(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string,
  allOfRequired?: Set<string>
): ZodBuild {
  if (schema.$ref) {
    const refName = extractRefName(schema.$ref)
    const resolvedName = nameMap?.get(refName) || refName
    const acceptsNull = options.schemaNullAcceptance?.get(resolvedName)
    if (
      currentSchemaName &&
      (resolvedName === currentSchemaName ||
        schemaReferencesName(
          schemaRegistry?.[refName],
          currentSchemaName,
          schemaRegistry,
          nameMap
        ))
    ) {
      // Add explicit type annotation to prevent 'any' type inference with circular refs
      return zodBuild(`z.lazy((): z.ZodType => ${resolvedName})`, acceptsNull)
    }
    return zodBuild(resolvedName, acceptsNull)
  }

  if (schema.const !== undefined && isPrimitiveConstValue(schema.const)) {
    return zodBuild(
      `z.literal(${JSON.stringify(schema.const)})`,
      schema.const === null
    )
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 1) {
      // Zod 4 reads an array of primitives as one literal per item.
      const [member] = schema.enum
      const literal =
        isPrimitiveConstValue(member) ||
        (Array.isArray(member) && member.every(isPrimitiveConstValue))
          ? member
          : legacyEnumString(member)
      return zodBuild(
        `z.literal(${JSON.stringify(literal)})`,
        Array.isArray(literal) ? literal.includes(null) : literal === null
      )
    }
    return zodBuild(buildEnum(schema.enum), schema.enum.includes(null))
  }

  if (schema.not) {
    const notSchema = schema.not
    // The caller applies `nullable` outside the refinement.
    const baseSchema = { ...schema }
    delete baseSchema.not
    delete baseSchema.nullable
    const baseExpr = hasMeaningfulSchemaKeys(baseSchema)
      ? getZodExprFromSchema(
          baseSchema,
          options,
          nameMap,
          schemaRegistry,
          currentSchemaName
        )
      : ZOD_ANY
    if (notSchema?.type === "string" && notSchema.maxLength === 0) {
      return zodBuild(
        `${baseExpr.code}.refine((value) => typeof value !== "string" || value.length > 0, { message: "Value must not be empty" })`,
        baseExpr.acceptsNull
      )
    }
    const notExpr = getZodExprFromSchema(
      notSchema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
    return zodBuild(
      `${baseExpr.code}.refine((value) => !${notExpr.code}.safeParse(value).success, { message: "Value must not match schema" })`,
      intersectionAcceptsNull([
        baseExpr.acceptsNull,
        notExpr.acceptsNull === undefined ? undefined : !notExpr.acceptsNull,
      ])
    )
  }

  if (schema.allOf && Array.isArray(schema.allOf)) {
    return buildAllOf(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      ownName
    )
  }

  if (schema.oneOf && Array.isArray(schema.oneOf)) {
    if (schema.discriminator?.propertyName) {
      const mapping = buildDiscriminatorMapping(schema.discriminator)
      return buildZodDiscriminatedUnion(
        schema.oneOf,
        schema.discriminator.propertyName,
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName,
        mapping
      )
    }
    return buildZodUnion(
      schema.oneOf,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
  }

  if (schema.anyOf && Array.isArray(schema.anyOf)) {
    return buildZodUnion(
      schema.anyOf,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
  }

  // Check for object with properties (including those without explicit type)
  if (schema.type === "object" || schema.properties || schema.allOf) {
    return buildZodObjectExpr(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      allOfRequired
    )
  }

  if (Array.isArray(schema.type)) {
    if (schema.type.length === 0) return ZOD_UNKNOWN
    if (schema.type.length === 1) {
      return getZodExprFromSchema(
        { ...schema, type: schema.type[0] },
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName,
        ownName,
        allOfRequired
      )
    }
    const unionParts = schema.type.map((memberType: string) =>
      getZodExprFromSchema(
        { ...schema, type: memberType, nullable: false },
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName,
        ownName,
        allOfRequired
      )
    )
    return unionExprs(unionParts)
  }

  switch (schema.type) {
    case "string":
      return zodBuild(
        buildString(schema, options, ownName),
        schema.format === "binary" ? undefined : false
      )
    case "boolean":
      return zodBuild("z.boolean()", false)
    case "array": {
      const itemSchema = schema.items ?? { type: "unknown" }
      const itemExpr = getZodExprFromSchema(
        itemSchema,
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName
      )
      const enforceBounds =
        options.strictNumeric ||
        schema.minItems !== undefined ||
        schema.maxItems !== undefined ||
        schema.uniqueItems === true
      const code = applyStrictArrayBounds(
        schema,
        `z.array(${itemExpr.code})`,
        itemSchema,
        enforceBounds
      )
      return zodBuild(code, false)
    }
    case "null":
      return zodBuild("z.null()", true)
    case "number":
      return zodBuild(buildNumber(schema, options), false)
    case "integer":
      return zodBuild(buildInteger(schema, options), false)
    default:
      return ZOD_UNKNOWN
  }
}

function getDiscriminatorRequiredProperties(
  schemaRegistry: Record<string, unknown> | undefined,
  currentSchemaName: string | undefined,
  nameMap: Map<string, string> | undefined
): Set<string> {
  if (!schemaRegistry || !currentSchemaName) return new Set()
  const isCurrent = (ref: string) => {
    const refName = extractRefName(ref)
    return (nameMap?.get(refName) ?? refName) === currentSchemaName
  }

  const requiredProperties = new Set<string>()
  for (const schema of Object.values(schemaRegistry)) {
    if (!schema || typeof schema !== "object") continue
    const discriminatorName = (schema as any).discriminator?.propertyName
    if (!discriminatorName || !Array.isArray((schema as any).oneOf)) continue

    const oneOfSchemas = (schema as any).oneOf as any[]
    const matchesOneOf = oneOfSchemas.some(
      (part) => typeof part?.$ref === "string" && isCurrent(part.$ref)
    )

    const mappingValues = Object.values(
      (schema as any).discriminator?.mapping ?? {}
    )
    const matchesMapping = mappingValues.some(
      (value) => typeof value === "string" && isCurrent(value)
    )

    if (matchesOneOf || matchesMapping) {
      requiredProperties.add(discriminatorName)
    }
  }

  return requiredProperties
}

/**
 * Constructs a Zod object schema expression from an OpenAPI object schema.
 *
 * For each property in `schema.properties` the function:
 * - Keeps required properties as required in the resulting Zod schema.
 * - Applies the optional modifier based on `options.optionalType` for non-required properties.
 * - Applies the property's OpenAPI `default` value as a `.default(...)` on non-required properties except when `options.optionalType` is `"nullable"`.
 *
 * @param schema - The OpenAPI object schema to convert into a Zod object expression.
 * @param options - Schema generation options that control optional/null/default handling.
 * @param nameMap - Optional map translating referenced schema names to target type names.
 * @returns A string containing the Zod object schema expression (for example: `z.object({...})`).
 */
function buildZodObjectExpr(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  allOfRequired?: Set<string>
): ZodBuild {
  const properties: string[] = []
  const discriminatorRequiredProperties = getDiscriminatorRequiredProperties(
    schemaRegistry,
    currentSchemaName,
    nameMap
  )
  const requiredProps = new Set([
    ...(schema.required ?? []),
    ...(allOfRequired ? [...allOfRequired] : []),
  ])

  for (const [propName, propSchema] of Object.entries(
    schema.properties || {}
  )) {
    const isRequired =
      requiredProps.has(propName) ||
      discriminatorRequiredProperties.has(propName)
    const baseExpr = getZodExprFromSchema(
      propSchema as any,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
    const baseType = baseExpr.code
    // Only apply .default() to non-required properties with "optional" or
    // "nullish" optionalType. When optionalType is "nullable", the field must
    // be present (but may be null), so .default() would break those semantics
    // by accepting undefined input.
    const withOptional = applyOptionalModifier(
      baseType,
      options.optionalType,
      isNullableBuild(baseExpr, options)
    )
    const withDefault =
      options.optionalType !== "nullable"
        ? applyDefaultModifier(
            withOptional,
            propSchema as any,
            options.optionalType === "nullish" || baseExpr.acceptsNull === true
          )
        : withOptional
    const finalType = isRequired ? baseType : withDefault
    properties.push(`  ${formatPropertyName(propName)}: ${finalType},`)
  }

  const baseObject =
    properties.length === 0
      ? "z.object({})"
      : `z.object({\n${properties.join("\n")}\n})`

  if (schema.additionalProperties === undefined) {
    return zodBuild(baseObject, false)
  }

  if (schema.additionalProperties === false) {
    return zodBuild(`${baseObject}.strict()`, false)
  }

  if (schema.additionalProperties === true) {
    return zodBuild(`${baseObject}.passthrough()`, false)
  }

  const additionalExpr = getZodExprFromSchema(
    schema.additionalProperties,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName
  )

  return zodBuild(`${baseObject}.catchall(${additionalExpr.code})`, false)
}

export function buildZodObject(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  allOfRequired?: Set<string>
): string {
  return buildZodObjectExpr(
    schema,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName,
    allOfRequired
  ).code
}

/**
 * Builds a Zod schema expression for an OpenAPI string schema.
 *
 * Constructs an appropriate Zod string validator based on the schema's `format`, length and pattern constraints, and generation options.
 *
 * @param schema - OpenAPI schema object describing the string (may include `format`, `minLength`, `maxLength`, `pattern`, etc.)
 * @param options - Generation options that control date-related format handling and application of length/pattern constraints
 * @returns A string containing the Zod schema expression corresponding to `schema`
 */
export function buildString(
  schema: any,
  options: SchemaOptions,
  schemaName?: string
): string {
  // OpenAPI binary (multipart uploads) - keep runtime-safe across Node/Bun/Browser
  if (schema.format === "binary") {
    return `(typeof Blob === "undefined" ? z.unknown() : z.instanceof(Blob))`
  }

  if (options.strictDates) {
    switch (schema.format) {
      case "date-time": {
        const useOffset =
          options.dateTimeOffset === true ||
          (Array.isArray(options.dateTimeOffset) &&
            schemaName !== undefined &&
            options.dateTimeOffset.includes(schemaName))
        return useOffset
          ? "z.string().datetime({ offset: true })"
          : "z.string().datetime()"
      }
      case "date":
        return "z.string().date()"
      case "time":
        return "z.string().time()"
      case "duration":
        return "z.string().duration()"
    }
  }

  let builder = "z.string()"

  if (options.strictNumeric) {
    if (typeof schema.minLength === "number") {
      builder += `.min(${schema.minLength})`
    }

    if (typeof schema.maxLength === "number") {
      builder += `.max(${schema.maxLength})`
    }

    if (schema.pattern) {
      builder += `.regex(new RegExp(${JSON.stringify(schema.pattern)}))`
    }
  }

  switch (schema.format) {
    case "uuid":
      return `${builder}.uuid()`
    case "email":
      return `${builder}.email()`
    case "uri":
    case "url":
      return `${builder}.url()`
    case "ipv4":
      return `${builder}.ip({ version: "v4" })`
    case "ipv6":
      return `${builder}.ip({ version: "v6" })`
    default:
      return builder
  }
}

/**
 * Appends a default value to a Zod type expression when the OpenAPI schema defines one.
 * Skips applying default(null) for schemas that don't accept null values to prevent type errors.
 *
 * @param zodType - The Zod type expression to modify (as a string)
 * @param schema - The OpenAPI schema object that may contain a `default` value
 * @param acceptsNull - Whether `zodType` accepts null
 * @returns The original `zodType` with `.default(<value>)` appended if `schema.default` is defined and valid, otherwise the unmodified `zodType`
 */
function applyDefaultModifier(
  zodType: string,
  schema: any,
  acceptsNull: boolean
): string {
  if (!schema || schema.default === undefined) return zodType

  if (schema.default === null && !acceptsNull) {
    return zodType
  }

  return `${zodType}.default(${JSON.stringify(schema.default)})`
}

/**
 * Builds a Zod number schema with numeric constraints.
 */
export function buildNumber(schema: any, options: SchemaOptions): string {
  let builder = "z.number()"

  if (options.strictNumeric) {
    builder = applyNumericBounds(schema, builder)

    if (typeof schema.multipleOf === "number" && schema.multipleOf !== 0) {
      builder += `.refine((value) => Math.abs(value / ${schema.multipleOf} - Math.round(value / ${schema.multipleOf})) < Number.EPSILON, { message: "Must be a multiple of ${schema.multipleOf}" })`
    }
  }

  return builder
}

/**
 * Builds a Zod integer schema (number with int validator).
 */
export function buildInteger(schema: any, options: SchemaOptions): string {
  let builder = buildNumber(schema, options)
  builder += ".int()"
  return builder
}

/**
 * Applies minItems, maxItems, and uniqueItems constraints to array schemas.
 */
export function applyStrictArrayBounds(
  schema: any,
  builder: string,
  itemSchema: any,
  enforceBounds: boolean
): string {
  if (!enforceBounds) {
    return builder
  }

  if (typeof schema.minItems === "number") {
    builder += `.min(${schema.minItems})`
  }

  if (typeof schema.maxItems === "number") {
    builder += `.max(${schema.maxItems})`
  }

  if (schema.uniqueItems && isPrimitiveLike(itemSchema)) {
    builder +=
      '.refine((items) => new Set(items).size === items.length, { message: "Items must be unique" })'
  }

  return builder
}

/**
 * Checks if a schema represents a primitive type (safe for uniqueness checks).
 */
export function isPrimitiveLike(schema: any): boolean {
  if (schema?.$ref) return false

  const primitiveTypes = new Set(["string", "number", "integer", "boolean"])
  return primitiveTypes.has(schema?.type)
}

/**
 * Applies min/max numeric bounds with exclusive variants.
 */
export function applyNumericBounds(schema: any, builder: string): string {
  if (typeof schema.minimum === "number") {
    if (schema.exclusiveMinimum === true) {
      builder += `.gt(${schema.minimum})`
    } else {
      builder += `.min(${schema.minimum})`
    }
  } else if (typeof schema.exclusiveMinimum === "number") {
    builder += `.gt(${schema.exclusiveMinimum})`
  }

  if (typeof schema.maximum === "number") {
    if (schema.exclusiveMaximum === true) {
      builder += `.lt(${schema.maximum})`
    } else {
      builder += `.max(${schema.maximum})`
    }
  } else if (typeof schema.exclusiveMaximum === "number") {
    builder += `.lt(${schema.exclusiveMaximum})`
  }

  return builder
}
