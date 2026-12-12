import type { GeneratedNames } from "../utils/generated-names"
import {
  discriminatorMappingRefs,
  extractRefName,
} from "../utils/topological-sort"
import { formatZodPropertyName } from "../utils/property-name"
import { maybeCompileSchema } from "../utils/zod-type-refs"
import { hasRefSiblings, legacyEnumString } from "../utils/schema-utils"

export type SchemaOptions = {
  names?: GeneratedNames
  compileSchemas?: boolean
  /** OpenAPI 3.1 schema references apply sibling validation keywords. */
  isOas31?: boolean
  strictDates: boolean
  strictNumeric: boolean
  dateTimeOffset: boolean | string[]
  optionalType: "optional" | "nullable" | "nullish"
  openEnums: boolean | string[]
  openEnumPrefix: string
  /** Named validators that support object merging after removing nullable layers. */
  mergeableObjects?: Set<string>
  /** Named validators that reject keys their shape does not declare. */
  strictObjects?: Set<string>
  /** Named schemas already emitted with an outer `.nullable()`. */
  nullableSchemas?: Set<string>
  /** Known null acceptance for named validators already emitted. */
  schemaNullAcceptance?: Map<string, boolean>
  /** Whether each property schema emitted so far got its `.default(...)`. */
  appliedDefaults?: BuildRecord
  /** Whether each allOf emitted so far was merged (true) or intersected. */
  mergedAllOfs?: BuildRecord
}

/**
 * Decisions made while emitting a schema object, keyed by the component
 * being emitted, since one object can be shared and built differently.
 */
export type BuildRecord = WeakMap<object, Map<string, boolean>>

function recordBuild(
  record: BuildRecord | undefined,
  schema: object,
  component: string | undefined,
  decision: boolean
): void {
  if (!record) return
  const byComponent = record.get(schema) ?? new Map<string, boolean>()
  byComponent.set(component ?? "", decision)
  record.set(schema, byComponent)
}

function readBuild(
  record: BuildRecord | undefined,
  schema: object,
  component: string | undefined
): boolean | undefined {
  return record?.get(schema)?.get(component ?? "")
}

// Unresolved references and validators selected at runtime have unknown acceptance.
type NullAcceptance = boolean | undefined
type ZodBuild = {
  code: string
  acceptsNull: NullAcceptance
  mergeableObject: boolean
  strictObject: boolean
  /** Present when this schema only checks that the raw input has these keys. */
  requiredKeysOnly?: string[]
}

function zodBuild(
  code: string,
  acceptsNull: NullAcceptance,
  mergeableObject = false,
  strictObject = false
): ZodBuild {
  return { code, acceptsNull, mergeableObject, strictObject }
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

/** Whether `generateZodSchema` emits the named schema as an open enum. */
function opensEnum(
  name: string,
  schema: any,
  options: SchemaOptions
): schema is { enum: unknown[] } {
  if (
    schema?.$ref ||
    !Array.isArray(schema?.enum) ||
    !isOpenEnum(name, options.openEnums)
  ) {
    return false
  }
  // An enum whose only member is null stays closed.
  const values = enumConstValues(schema)
  return values.length === 0 || values.some((value) => value !== null)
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

  // Compilation can resolve z.lazy() before a recursive binding is initialized.
  const compile =
    options.compileSchemas &&
    !schemaReferencesName(
      schema,
      name,
      schemaRegistry,
      nameMap,
      options.isOas31
    )
  const exportSchema = (code: string) =>
    `export const ${name} = ${maybeCompileSchema(code, compile)};`

  if (opensEnum(name, schema, options)) {
    const enumValues = enumConstValues(schema)
    const knownValues = enumValues.filter((value) => value !== null)
    const knownName = options.names?.enumKnown(name) ?? `${name}Known`
    const p = escapeTemplateText(options.openEnumPrefix)
    // 0.2.1 matched every member by its string form; other members now
    // also match as themselves.
    const known = enumValues
      .map((value) => JSON.stringify(legacyEnumString(value)))
      .join(", ")
    const members = knownValues
      .filter((value) => typeof value !== "string")
      .map((value) => buildExactValue(value, name))
    const unknownString = `z.string().transform((v): \`${p}\${string}\` => \`${p}\${v}\`)`
    // One flat union: chained .or() nests a type per member, which a long
    // numeric enum turns into TS2589. The first two options stay where 0.2.1
    // put them.
    const openEnum =
      members.length > 0
        ? `z.union([\n  z.enum(${knownName}),\n  ${unknownString},\n${members.map((member) => `  ${member},\n`).join("")}])`
        : `z.enum(${knownName}).or(\n  ${unknownString}\n)`
    const acceptsNull = isNullableSchema(schema) || enumValues.includes(null)
    let openBuild = zodBuild(
      acceptsNull ? `${openEnum}.nullable()` : openEnum,
      acceptsNull
    )
    const parts = splitApplicators(openEnumSiblings(schema))
    for (const [index, part] of parts.entries()) {
      const constraint =
        index === parts.length - 1
          ? wrapRequiredKeysGuard(
              buildUntypedConstraints(
                part,
                options,
                nameMap,
                schemaRegistry,
                name,
                name
              ),
              Array.isArray(part.required) ? part.required : []
            )
          : buildZodType(part, options, nameMap, schemaRegistry, name, name)
      if (constraint.code !== ZOD_UNKNOWN.code) {
        openBuild = validateBeforeParse(openBuild, constraint)
      }
    }
    openBuild = applyNullableExpr(openBuild, schema, options)
    recordNullability(name, openBuild, options)
    return `const ${knownName} = [${known}] as const;\n${exportSchema(openBuild.code)}`
  }

  const build = applyNullableExpr(
    buildNamedZodType(name, schema, options, nameMap, schemaRegistry),
    schema,
    options
  )
  if (build.mergeableObject) options.mergeableObjects?.add(name)
  if (build.strictObject) options.strictObjects?.add(name)
  recordNullability(name, build, options)
  return exportSchema(build.code)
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
  // A discriminator requires its property on the option itself, not on
  // objects nested in its properties.
  const discriminatorRequired = getDiscriminatorRequiredProperties(
    schemaRegistry,
    name,
    nameMap
  )

  if (schema.$ref) {
    return buildZodType(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      name,
      discriminatorRequired
    )
  }
  if (schema.const !== undefined || Array.isArray(schema.enum)) {
    return buildFiniteZodType(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      name,
      true
    )
  }

  if (schema.allOf && Array.isArray(schema.allOf)) {
    return buildAllOf(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      undefined,
      discriminatorRequired
    )
  }

  if (schema.not && !schema.$ref) {
    return buildZodType(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      name,
      discriminatorRequired
    )
  }

  if (Array.isArray(schema.oneOf) && !schema.$ref) {
    return buildOneOf(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      discriminatorRequired
    )
  }

  if (
    Array.isArray(schema.anyOf) &&
    !schema.$ref &&
    !hasSiblingObjectConstraints(schema)
  ) {
    return buildNamedAnyOf(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      discriminatorRequired
    )
  }

  if (
    schema.type === "object" ||
    (schema.type === undefined && schema.properties)
  ) {
    return buildZodObjectExpr(
      schema,
      options,
      nameMap,
      schemaRegistry,
      name,
      discriminatorRequired
    )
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

  return buildZodType(
    schema,
    options,
    nameMap,
    schemaRegistry,
    name,
    name,
    discriminatorRequired
  )
}

function isStringEnum(values: unknown): values is string[] {
  return (
    Array.isArray(values) && values.every((value) => typeof value === "string")
  )
}

/**
 * Builds a Zod type matching exactly one JSON value, compared the way JSON
 * Schema compares `const` and `enum` members: arrays by length and items,
 * objects by their full key set.
 */
function buildExactValue(value: unknown, schemaName?: string): string {
  if (Array.isArray(value)) {
    const items = value.map((item) => buildExactValue(item, schemaName))
    return `z.tuple([${items.join(", ")}])`
  }
  if (value !== null && typeof value === "object") {
    const shape = Object.entries(value).map(
      ([key, item]) =>
        `${formatZodPropertyName(key, schemaName)}: ${buildExactValue(item, schemaName)}`
    )
    const object =
      shape.length === 0
        ? "z.strictObject({})"
        : `z.strictObject({ ${shape.join(", ")} })`
    // Unknown keys change an exact value. Unlike ordinary strict objects,
    // another allOf part must never be allowed to contribute extra fields.
    return `${object}.check((ctx) => { for (const [index, issue] of ctx.issues.entries()) { if (issue.code === "unrecognized_keys" && !issue.path?.length) { ctx.issues[index] = { ...issue, code: "custom", message: "Unrecognized keys in exact object: " + issue.keys.join(", ") }; } } })`
  }
  return `z.literal(${JSON.stringify(value)})`
}

/**
 * Builds a Zod type for an OpenAPI `enum`. String enums become `z.enum`;
 * other enums become a union of exact values.
 */
function buildEnum(values: unknown[], schemaName?: string): string {
  if (values.length === 0) return "z.never()"
  if (isStringEnum(values)) {
    return `z.enum([${values.map((value) => JSON.stringify(value)).join(", ")}])`
  }
  if (values.length === 1) return buildExactValue(values[0], schemaName)
  const members = values.map((value) => buildExactValue(value, schemaName))
  return `z.union([${members.join(", ")}])`
}

/** `const` narrows the known members of both closed and open enums. */
function enumConstValues(schema: {
  enum: unknown[]
  const?: unknown
}): unknown[] {
  return schema.const === undefined
    ? schema.enum
    : schema.enum.filter((value) => sameJsonValue(value, schema.const))
}

function openEnumSiblings(
  schema: Record<string, unknown>
): Record<string, unknown> {
  const siblings = { ...schema }
  // `const` narrows known members. Open enums also accept legacy string
  // forms, so type-specific constraints must apply only to their own kind.
  delete siblings.enum
  delete siblings.const
  delete siblings.type
  delete siblings.nullable
  return siblings
}

function constraintRefinement(code: string, applies?: string): string {
  return `.superRefine((value, ctx) => { ${applies ? `if (!(${applies})) return; ` : ""}const result = ${code}.safeParse(value); if (!result.success) { for (const issue of result.error.issues) ctx.addIssue({ ...issue }); } })`
}

function valueMatchesType(value: unknown, type: unknown): boolean {
  if (Array.isArray(type))
    return type.some((part) => valueMatchesType(value, part))
  if (type === "integer") return Number.isInteger(value)
  return jsValueJsonKind(value) === type
}

function splitApplicators(schema: any): Record<string, unknown>[] {
  const siblings = { ...schema }
  const parts: Record<string, unknown>[] = []
  for (const keyword of ["allOf", "anyOf", "oneOf", "not"]) {
    if (siblings[keyword] !== undefined) {
      parts.push({
        [keyword]: siblings[keyword],
        discriminator: schema.discriminator,
      })
      delete siblings[keyword]
    }
  }
  return [...parts, siblings]
}

/** Keep literal schemas intact so Zod can still extract discriminators. */
function buildFiniteZodType(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string,
  namedEnum = false
): ZodBuild {
  const candidates: unknown[] = Array.isArray(schema.enum)
    ? enumConstValues(schema)
    : [schema.const]
  const values =
    schema.type === undefined
      ? candidates
      : candidates.filter(
          (value) =>
            valueMatchesType(value, schema.type) ||
            (!options.isOas31 && Array.isArray(schema.enum) && value === null)
        )
  const code =
    values.length === 1 && (!namedEnum || schema.const !== undefined)
      ? buildExactValue(values[0], currentSchemaName)
      : buildEnum(values, currentSchemaName)
  const base = zodBuild(code, values.includes(null))
  if (values.length === 0) return base
  const siblings = { ...schema }
  delete siblings.const
  delete siblings.enum
  delete siblings.nullable
  // Avoid redundant type refinements on ordinary literal discriminators.
  if (
    !siblings.properties &&
    siblings.additionalProperties === undefined &&
    !hasSiblingArrayConstraints(siblings) &&
    values.every((value) => valueMatchesType(value, siblings.type))
  ) {
    delete siblings.type
  }
  // Each applicator and the local constraints must apply independently.
  // Passing them together to a union builder would drop the local checks.
  const allowNull =
    !options.isOas31 && Array.isArray(schema.enum) && values.includes(null)
  const parts = splitApplicators(siblings)
  const constraints = parts
    .map((part, index) => {
      const build = buildZodType(
        part,
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName,
        ownName
      )
      // Only the local type restriction gets 3.0's explicit-null exemption.
      // Applicators such as `not` still decide whether null is valid.
      return allowNull &&
        index === parts.length - 1 &&
        build.acceptsNull !== true
        ? zodBuild(`${build.code}.nullable()`, true)
        : build
    })
    .filter((part) => part.code !== ZOD_UNKNOWN.code)
  if (constraints.length === 0) return base
  return zodBuild(
    code +
      constraints
        .map((constraint) => constraintRefinement(constraint.code))
        .join(""),
    intersectionAcceptsNull([
      base.acceptsNull,
      ...constraints.map((part) => part.acceptsNull),
    ])
  )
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

/**
 * Whether a nullable schema is reachable through $ref, allOf, anyOf or
 * oneOf. Each component is visited once.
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
  ownName?: string,
  inheritedRequired?: Set<string>
): ZodBuild {
  const parts = buildAllOfSchemas(schema)
  const mergedRequired = getMergedRequiredFromAllOfParts(parts, schemaRegistry)
  for (const prop of inheritedRequired ?? []) mergedRequired.add(prop)
  const expressions = parts.map((part) => {
    const result = getZodExprFromSchema(
      part,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      ownName,
      mergedRequired
    )
    // Keep intersection semantics for untyped compositions and for
    // references when no component registry is given.
    const source = resolveRefSchema(part, schemaRegistry)
    const objectPart =
      Array.isArray(source?.allOf) ||
      source?.type === "object" ||
      source?.properties !== undefined ||
      source?.additionalProperties !== undefined
    return { ...result, mergeableObject: result.mergeableObject && objectPart }
  })
  const ownNullable = isNullableSchema(schema)

  const [first, ...rest] = expressions
  const merges = expressions.every((part) => part.mergeableObject)
  recordBuild(
    options.mergedAllOfs,
    schema,
    currentSchemaName,
    rest.length === 0 || merges
  )
  if (!first) return zodBuild("z.object({})", false, true)
  if (rest.length === 0) {
    return ownNullable && mayBeNullable(parts[0], schemaRegistry)
      ? { ...first, code: `${STRIP_NULLABLE}(${first.code})` }
      : first
  }

  if (!merges) {
    // A required-only part echoes the raw input. Check it before parsing so
    // its output can't conflict with values transformed by the other parts.
    const [base, ...others] = expressions.filter(
      (part) => !part.requiredKeysOnly
    )
    const intersection = zodBuild(
      (base ?? ZOD_UNKNOWN).code +
        others.map((part) => `.and(${part.code})`).join(""),
      intersectionAcceptsNull(expressions.map((part) => part.acceptsNull))
    )
    return wrapRequiredKeysGuard(
      guardAllOfKeys(intersection, parts, expressions, options, schemaRegistry),
      expressions.flatMap((part) => part.requiredKeysOnly ?? [])
    )
  }

  const unwrap = (part: ZodBuild) =>
    isNullableBuild(part, options)
      ? `${STRIP_NULLABLE}(${part.code})`
      : part.code
  const strict = expressions.some((part) => part.strictObject)
  // `.merge()` keeps only the last part's policy for undeclared keys.
  const merged =
    unwrap(first) +
    rest.map((part) => `.merge(${unwrap(part)})`).join("") +
    (strict && !expressions.at(-1)?.strictObject ? ".strict()" : "")
  const nullable =
    !ownNullable && expressions.every((part) => isNullableBuild(part, options))
  return zodBuild(
    nullable ? `${merged}.nullable()` : merged,
    nullable,
    true,
    strict
  )
}

type AllOfKeyPolicy = {
  declared: Set<string>
  checksKeys: boolean
  hasUnion: boolean
}

/** Root object keys only: properties of nested values belong to their own schema. */
function allOfKeyPolicy(
  schema: unknown,
  options: SchemaOptions,
  registry?: Record<string, unknown>,
  visited = new Set<unknown>()
): AllOfKeyPolicy {
  const policy: AllOfKeyPolicy = {
    declared: new Set(),
    checksKeys: false,
    hasUnion: false,
  }
  if (!isJsonObject(schema) || visited.has(schema)) return policy
  const next = new Set(visited).add(schema)
  const include = (child: AllOfKeyPolicy) => {
    for (const key of child.declared) policy.declared.add(key)
    policy.checksKeys ||= child.checksKeys
    policy.hasUnion ||= child.hasUnion
  }
  if (typeof schema.$ref === "string") {
    include(
      allOfKeyPolicy(
        registry?.[extractRefName(schema.$ref)],
        options,
        registry,
        next
      )
    )
    if (!options.isOas31) return policy
  }
  if (schema.const !== undefined || Array.isArray(schema.enum)) {
    // Exact objects already report non-discardable errors in buildExactValue.
    return policy
  }
  policy.checksKeys ||= schema.additionalProperties === false
  for (const key of Object.keys(schema.properties ?? {}))
    policy.declared.add(key)
  if (Array.isArray(schema.allOf)) {
    for (const part of buildAllOfSchemas(schema)) {
      include(allOfKeyPolicy(part, options, registry, next))
    }
  }
  for (const keyword of ["oneOf", "anyOf"]) {
    let branches = schema[keyword]
    if (!Array.isArray(branches)) continue
    policy.hasUnion = true
    if (keyword === "oneOf" && schema.discriminator?.propertyName) {
      branches = applyDiscriminatorMapping(
        branches,
        schema.discriminator.propertyName,
        buildDiscriminatorMapping(schema.discriminator),
        registry,
        options.isOas31
      ).schemas
    }
    for (const branch of branches) {
      include(allOfKeyPolicy(branch, options, registry, next))
    }
  }
  return policy
}

/**
 * Zod intersections discard a root unrecognized_keys issue unless both sides
 * reject the key. Check those issues on the original input before parsing.
 * Only another operand that declares and accepts a key can contribute it.
 * A union must not excuse a rejection using a field from an inactive branch.
 * Exact enum/const values already report non-discardable errors.
 */
function guardAllOfKeys(
  intersection: ZodBuild,
  parts: unknown[],
  expressions: ZodBuild[],
  options: SchemaOptions,
  registry?: Record<string, unknown>
): ZodBuild {
  const operands = expressions.flatMap((build, index) =>
    build.requiredKeysOnly
      ? []
      : [{ build, policy: allOfKeyPolicy(parts[index], options, registry) }]
  )
  if (operands.length < 2) return intersection
  const policies = operands.map((operand) => operand.policy)
  if (!policies.some((policy) => policy.checksKeys)) return intersection
  const arguments_ = operands.map(({ build }) => build.code)
  const parameters = operands.map((_, index) => `part${index}`)
  const [first, ...rest] = parameters
  const declared = policies.map((policy) => [...policy.declared])
  // A successful branch may pass extra keys through, so its output alone
  // cannot tell us which keys it declares. Follow the generated Zod wrappers
  // and use the first successful option, just as z.union does.
  const activeKeys = policies.some((policy) => policy.hasUnion)
    ? [
        "const activeKeys = (part: unknown): string[] => {",
        "  if (part instanceof z.ZodObject) return globalThis.Object.keys(part.shape);",
        "  if (part instanceof z.ZodUnion) {",
        // A nested intersection may have reconciled a strict option's
        // unknown keys. Prefer a full match over that partial match.
        "    let strictMatch: z.ZodType | undefined;",
        "    for (const option of part.options) {",
        "      if (!(option instanceof z.ZodType)) continue;",
        "      const result = option.safeParse(value);",
        "      if (result.success) return activeKeys(option);",
        '      if (result.error.issues.every((issue) => issue.code === "unrecognized_keys" && issue.path.length === 0)) strictMatch ??= option;',
        "    }",
        "    return activeKeys(strictMatch);",
        "  }",
        "  if (part instanceof z.ZodNullable || part instanceof z.ZodLazy) return activeKeys(part.unwrap());",
        "  if (part instanceof z.ZodPipe) return [...activeKeys(part.in), ...activeKeys(part.out)];",
        "  if (part instanceof z.ZodIntersection) return [...activeKeys(part.def.left), ...activeKeys(part.def.right)];",
        "  return [];",
        "};",
        ...parameters.flatMap((part, index) =>
          policies[index]?.hasUnion
            ? [
                `if (results[${index}]?.success) declared[${index}] = activeKeys(${part});`,
              ]
            : []
        ),
      ]
    : []
  const checks = [
    `const results = [${parameters.map((part) => `${part}.safeParse(value)`).join(", ")}];`,
    "if (results.every((result) => result.success)) return;",
    `const declared: string[][] = ${JSON.stringify(declared)};`,
    ...activeKeys,
    "for (const [index, result] of results.entries()) {",
    "  if (result.success) continue;",
    "  for (const issue of result.error.issues) {",
    '    if (issue.code !== "unrecognized_keys" || issue.path.length > 0) continue;',
    "    const keys = issue.keys.filter((key) => !declared.some((fields, otherIndex) => {",
    "      if (otherIndex === index || !fields.includes(key)) return false;",
    "      const other = results[otherIndex];",
    '      return other && (other.success || !other.error.issues.some((issue) => issue.code === "unrecognized_keys" && issue.path.length === 0 && issue.keys.includes(key)));',
    "    }));",
    '    if (keys.length > 0) ctx.addIssue({ code: "unrecognized_keys", keys });',
    "  }",
    "}",
  ].join(" ")
  return {
    ...intersection,
    code: `((${parameters.join(", ")}) => { const schema = ${first}${rest.map((part) => `.and(${part})`).join("")}; return z.custom<z.input<typeof schema>>().superRefine((value, ctx) => { ${checks} }).pipe(schema); })(${arguments_.join(", ")})`,
  }
}

function applyNullableExpr(
  build: ZodBuild,
  schema: any,
  options: SchemaOptions
): ZodBuild {
  if (isNullableSchema(schema) && !isNullableBuild(build, options)) {
    return { ...build, code: `${build.code}.nullable()`, acceptsNull: true }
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

function hasSiblingObjectConstraints(schema: any): boolean {
  return (
    (isJsonObject(schema.properties) &&
      Object.keys(schema.properties).length > 0) ||
    schema.additionalProperties !== undefined
  )
}

function hasSiblingArrayConstraints(schema: any): boolean {
  return (
    schema.items !== undefined ||
    schema.minItems !== undefined ||
    schema.maxItems !== undefined ||
    schema.uniqueItems === true
  )
}

function buildArrayExpr(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string
): ZodBuild {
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

function branchIsObjectSchema(
  schema: any,
  schemaRegistry?: Record<string, unknown>,
  visited = new Set<string>()
): boolean {
  if (!isJsonObject(schema)) return false
  if (typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    if (visited.has(refName)) return true
    const target = schemaRegistry?.[refName]
    if (!target) return false
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    return branchIsObjectSchema(target, schemaRegistry, nextVisited)
  }
  if (schema.const !== undefined) return isJsonObject(schema.const)
  if (Array.isArray(schema.enum)) return false
  if (Array.isArray(schema.allOf)) {
    return buildAllOfSchemas(schema).some((part) =>
      branchIsObjectSchema(part, schemaRegistry, visited)
    )
  }
  if (Array.isArray(schema.oneOf)) {
    return (
      schema.oneOf.length > 0 &&
      schema.oneOf.every((part: any) =>
        branchIsObjectSchema(part, schemaRegistry, visited)
      )
    )
  }
  if (Array.isArray(schema.anyOf)) {
    return (
      schema.anyOf.length > 0 &&
      schema.anyOf.every((part: any) =>
        branchIsObjectSchema(part, schemaRegistry, visited)
      )
    )
  }
  return schema.type === "object" || isJsonObject(schema.properties)
}

function branchIsArraySchema(
  schema: any,
  schemaRegistry?: Record<string, unknown>,
  visited = new Set<string>()
): boolean {
  if (!isJsonObject(schema)) return false
  if (typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    if (visited.has(refName)) return true
    const target = schemaRegistry?.[refName]
    if (!target) return false
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    return branchIsArraySchema(target, schemaRegistry, nextVisited)
  }
  if (schema.const !== undefined) return Array.isArray(schema.const)
  if (Array.isArray(schema.enum)) return false
  if (Array.isArray(schema.allOf)) {
    return buildAllOfSchemas(schema).some((part) =>
      branchIsArraySchema(part, schemaRegistry, visited)
    )
  }
  if (Array.isArray(schema.oneOf)) {
    return (
      schema.oneOf.length > 0 &&
      schema.oneOf.every((part: any) =>
        branchIsArraySchema(part, schemaRegistry, visited)
      )
    )
  }
  if (Array.isArray(schema.anyOf)) {
    return (
      schema.anyOf.length > 0 &&
      schema.anyOf.every((part: any) =>
        branchIsArraySchema(part, schemaRegistry, visited)
      )
    )
  }
  return schema.type === "array"
}

function isGuaranteedNonNullObject(
  unionBuild: ZodBuild,
  branches: any[],
  schemaRegistry?: Record<string, unknown>
): boolean {
  if (unionBuild.acceptsNull !== false) return false
  if (unionBuild.mergeableObject) return true
  if (unionBuild.code.startsWith("z.discriminatedUnion(")) return true
  return (
    branches.length > 0 &&
    branches.every((part) => branchIsObjectSchema(part, schemaRegistry))
  )
}

function isGuaranteedNonNullArray(
  unionBuild: ZodBuild,
  branches: any[],
  schemaRegistry?: Record<string, unknown>
): boolean {
  if (unionBuild.acceptsNull !== false) return false
  return (
    branches.length > 0 &&
    branches.every((part) => branchIsArraySchema(part, schemaRegistry))
  )
}

function wrapObjectTypeGuard(build: ZodBuild): ZodBuild {
  return zodBuild(
    `((schema) => schema.pipe(z.custom<unknown extends z.output<typeof schema> ? { [k: string]: unknown } : (z.output<typeof schema> extends infer U ? (U extends { readonly [k: string]: unknown } ? (U extends readonly unknown[] ? never : U) : never) : never)>((value) => typeof value === "object" && value !== null && ({}).toString.call(value) !== "[object Array]", { message: "Expected object" })))(${build.code})`,
    false
  )
}

function wrapArrayTypeGuard(build: ZodBuild): ZodBuild {
  return zodBuild(
    `((schema) => schema.pipe(z.custom<unknown extends z.output<typeof schema> ? unknown[] : (z.output<typeof schema> extends infer U ? (U extends readonly unknown[] ? U : never) : never)>((value) => ({}).toString.call(value) === "[object Array]", { message: "Expected array" })))(${build.code})`,
    false
  )
}

function validateBeforeParse(base: ZodBuild, constraint: ZodBuild): ZodBuild {
  return zodBuild(
    `((base, constraint) => z.custom<z.input<typeof base> & z.input<typeof constraint>>().superRefine((value, ctx) => { const result = constraint.safeParse(value); if (!result.success) { for (const issue of result.error.issues) ctx.addIssue({ ...issue }); } }).transform((value): z.input<typeof base> => value).pipe(base))(${base.code}, ${constraint.code})`,
    intersectionAcceptsNull([base.acceptsNull, constraint.acceptsNull])
  )
}

function wrapSafeIntersection(left: ZodBuild, right: ZodBuild): ZodBuild {
  return zodBuild(
    `((left, right) => z.custom<z.input<typeof left> & z.input<typeof right>>().transform((value, ctx): z.output<typeof left> & z.output<typeof right> => { const l = left.safeParse(value); if (!l.success) { for (const issue of l.error.issues) ctx.addIssue({ ...issue }); return z.NEVER; } const r = right.safeParse(value); if (!r.success) { for (const issue of r.error.issues) ctx.addIssue({ ...issue }); return z.NEVER; } const isObj = (v: unknown): v is { [k: string]: unknown } => typeof v === "object" && v !== null && ({}).toString.call(v) !== "[object Array]"; const isArr = (v: unknown): v is unknown[] => ({}).toString.call(v) === "[object Array]"; const merge = (a: unknown, b: unknown): unknown => { if (isArr(a) && isArr(b) && a.length === b.length) return a.map((item, i) => merge(item, b[i])); if (isObj(a) && isObj(b)) { const out: { [k: string]: unknown } = { ...a }; for (const k in b) { if (({}).hasOwnProperty.call(b, k)) out[k] = ({}).hasOwnProperty.call(a, k) ? merge(a[k], b[k]) : b[k]; } return out; } return b; }; const isUnrecognizedOnly = (issues: readonly { code?: string; errors?: unknown }[]): boolean => issues.length > 0 && issues.every((issue) => issue.code === "unrecognized_keys" || (issue.code === "invalid_union" && isArr(issue.errors) && issue.errors.some((branchIssues) => isArr(branchIssues) && isUnrecognizedOnly(branchIssues as readonly { code?: string; errors?: unknown }[])))); const merged = merge(l.data, r.data); const recheckL = left.safeParse(merged); if (!recheckL.success && !isUnrecognizedOnly(recheckL.error.issues)) { for (const issue of recheckL.error.issues) { if (issue.code !== "unrecognized_keys") ctx.addIssue({ ...issue }); } return z.NEVER; } const recheckR = right.safeParse(merged); if (!recheckR.success && !isUnrecognizedOnly(recheckR.error.issues)) { for (const issue of recheckR.error.issues) { if (issue.code !== "unrecognized_keys") ctx.addIssue({ ...issue }); } return z.NEVER; } return merged as z.output<typeof left> & z.output<typeof right>; }))(${left.code}, ${right.code})`,
    intersectionAcceptsNull([left.acceptsNull, right.acceptsNull])
  )
}

type JsonKind = "null" | "boolean" | "number" | "string" | "array" | "object"

type BranchSignature = {
  /** Possible JSON kinds; `undefined` means any kind may match. */
  types?: Set<JsonKind>
  /** Required object properties constrained to a closed set of primitive literals. */
  requiredLiterals: Map<string, Set<DiscriminatorValue>>
}

function jsValueJsonKind(value: unknown): JsonKind {
  if (value === null) return "null"
  if (typeof value === "boolean") return "boolean"
  if (typeof value === "number") return "number"
  if (typeof value === "string") return "string"
  if (Array.isArray(value)) return "array"
  return "object"
}

function extractClosedPrimitiveLiterals(
  schema: any,
  options: SchemaOptions,
  schemaRegistry?: Record<string, unknown>,
  nameMap?: Map<string, string>,
  visited = new Set<string>()
): Set<DiscriminatorValue> | undefined {
  if (!isJsonObject(schema)) return undefined
  if (typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    if (visited.has(refName)) return undefined
    const target = schemaRegistry?.[refName]
    if (!target) return undefined
    const resolvedName = nameMap?.get(refName) ?? refName
    if (opensEnum(resolvedName, target, options)) return undefined
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    return extractClosedPrimitiveLiterals(
      target,
      options,
      schemaRegistry,
      nameMap,
      nextVisited
    )
  }
  if (
    isNullableSchema(schema) ||
    schema.default !== undefined ||
    (Array.isArray(schema.type) && schema.type.includes("null"))
  ) {
    return undefined
  }
  if (schema.const !== undefined && isPrimitiveConstValue(schema.const)) {
    return new Set([schema.const])
  }
  if (
    Array.isArray(schema.enum) &&
    schema.enum.length > 0 &&
    schema.enum.every(isPrimitiveConstValue)
  ) {
    return new Set(schema.enum as DiscriminatorValue[])
  }
  return undefined
}

function getBranchSignature(
  schema: any,
  buildAcceptsNull: NullAcceptance,
  options: SchemaOptions,
  schemaRegistry?: Record<string, unknown>,
  nameMap?: Map<string, string>,
  inheritedRequired?: Set<string>,
  visited = new Set<string>()
): BranchSignature {
  const empty = (): BranchSignature => ({
    types: undefined,
    requiredLiterals: new Map(),
  })
  if (!isJsonObject(schema)) return empty()

  if (typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    if (visited.has(refName)) return empty()
    const target = schemaRegistry?.[refName]
    if (!target) return empty()
    const resolvedName = nameMap?.get(refName) ?? refName
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    if (opensEnum(resolvedName, target, options)) {
      const types = new Set<JsonKind>(["string"])
      if (Array.isArray((target as any).enum)) {
        for (const v of (target as any).enum) types.add(jsValueJsonKind(v))
      }
      if (buildAcceptsNull !== false || isNullableSchema(target)) {
        types.add("null")
      }
      return { types, requiredLiterals: new Map() }
    }
    const targetSig = getBranchSignature(
      target,
      buildAcceptsNull,
      options,
      schemaRegistry,
      nameMap,
      getDiscriminatorRequiredProperties(schemaRegistry, resolvedName, nameMap),
      nextVisited
    )
    if (buildAcceptsNull !== false && targetSig.types) {
      targetSig.types.add("null")
      targetSig.requiredLiterals.clear()
    }
    return targetSig
  }

  const withNull = (
    types: Set<JsonKind> | undefined
  ): Set<JsonKind> | undefined => {
    if (!types) return undefined
    if (buildAcceptsNull !== false || isNullableSchema(schema)) {
      types.add("null")
    }
    return types
  }

  if (schema.const !== undefined) {
    return {
      types: withNull(new Set([jsValueJsonKind(schema.const)])),
      requiredLiterals: new Map(),
    }
  }
  if (Array.isArray(schema.enum)) {
    return {
      types: withNull(new Set(schema.enum.map(jsValueJsonKind))),
      requiredLiterals: new Map(),
    }
  }
  if (Array.isArray(schema.allOf)) {
    const parts = buildAllOfSchemas(schema)
    const partRequired = new Set([
      ...getMergedRequiredFromAllOfParts(parts, schemaRegistry),
      ...(inheritedRequired ?? []),
    ])
    let types: Set<JsonKind> | undefined
    const requiredLiterals = new Map<string, Set<DiscriminatorValue>>()
    for (const part of parts) {
      const sig = getBranchSignature(
        part,
        part.$ref ? undefined : isNullableSchema(part) ? true : false,
        options,
        schemaRegistry,
        nameMap,
        partRequired,
        visited
      )
      if (sig.types) {
        types =
          types === undefined
            ? new Set(sig.types)
            : new Set([...types].filter((k) => sig.types!.has(k)))
      }
      for (const [prop, vals] of sig.requiredLiterals) {
        const existing = requiredLiterals.get(prop)
        requiredLiterals.set(
          prop,
          existing
            ? new Set([...existing].filter((v) => vals.has(v)))
            : new Set(vals)
        )
      }
    }
    const finalTypes = withNull(types)
    if (!finalTypes || finalTypes.size !== 1 || !finalTypes.has("object")) {
      requiredLiterals.clear()
    }
    return { types: finalTypes, requiredLiterals }
  }
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const subs = Array.isArray(schema.oneOf) ? schema.oneOf : schema.anyOf
    let types: Set<JsonKind> | undefined = new Set()
    for (const sub of subs) {
      const sig = getBranchSignature(
        sub,
        undefined,
        options,
        schemaRegistry,
        nameMap,
        inheritedRequired,
        visited
      )
      if (!sig.types) {
        types = undefined
        break
      }
      for (const k of sig.types) types.add(k)
    }
    return { types: withNull(types), requiredLiterals: new Map() }
  }
  if (schema.type === "object" || isJsonObject(schema.properties)) {
    const types = withNull(new Set<JsonKind>(["object"]))
    const requiredLiterals = new Map<string, Set<DiscriminatorValue>>()
    if (types && types.size === 1 && types.has("object")) {
      const req = new Set([
        ...(Array.isArray(schema.required) ? schema.required : []),
        ...(inheritedRequired ?? []),
      ])
      for (const prop of req) {
        const propSchema = schema.properties?.[prop]
        if (!propSchema) continue
        const lits = extractClosedPrimitiveLiterals(
          propSchema,
          options,
          schemaRegistry,
          nameMap
        )
        if (lits) requiredLiterals.set(prop, lits)
      }
    }
    return { types, requiredLiterals }
  }
  if (Array.isArray(schema.type)) {
    const types = new Set<JsonKind>()
    for (const t of schema.type) {
      if (t === "integer") types.add("number")
      else if (
        t === "null" ||
        t === "boolean" ||
        t === "number" ||
        t === "string" ||
        t === "array" ||
        t === "object"
      ) {
        types.add(t)
      } else {
        return empty()
      }
    }
    return { types: withNull(types), requiredLiterals: new Map() }
  }
  switch (schema.type) {
    case "string":
      return schema.format === "binary"
        ? empty()
        : { types: withNull(new Set(["string"])), requiredLiterals: new Map() }
    case "number":
    case "integer":
      return {
        types: withNull(new Set(["number"])),
        requiredLiterals: new Map(),
      }
    case "boolean":
      return {
        types: withNull(new Set(["boolean"])),
        requiredLiterals: new Map(),
      }
    case "array":
      return {
        types: withNull(new Set(["array"])),
        requiredLiterals: new Map(),
      }
    case "null":
      return { types: new Set(["null"]), requiredLiterals: new Map() }
    default:
      return empty()
  }
}

function signaturesAreDisjoint(
  a: BranchSignature,
  b: BranchSignature
): boolean {
  if (a.types && b.types && ![...a.types].some((k) => b.types!.has(k))) {
    return true
  }
  for (const [prop, aVals] of a.requiredLiterals) {
    const bVals = b.requiredLiterals.get(prop)
    if (bVals && ![...aVals].some((v) => bVals.has(v))) {
      return true
    }
  }
  return false
}

function branchesArePairwiseDisjoint(
  branches: any[],
  parts: ZodBuild[],
  options: SchemaOptions,
  schemaRegistry?: Record<string, unknown>,
  nameMap?: Map<string, string>,
  inheritedRequired?: Set<string>
): boolean {
  if (branches.length <= 1) return true
  const signatures = branches.map((branch, index) =>
    getBranchSignature(
      branch,
      parts[index]?.acceptsNull,
      options,
      schemaRegistry,
      nameMap,
      inheritedRequired
    )
  )
  for (let i = 0; i < signatures.length; i++) {
    for (let j = i + 1; j < signatures.length; j++) {
      if (!signaturesAreDisjoint(signatures[i]!, signatures[j]!)) {
        return false
      }
    }
  }
  return true
}

function exclusiveOneOfAcceptsNull(parts: ZodBuild[]): NullAcceptance {
  let trueCount = 0
  let unknownCount = 0
  for (const part of parts) {
    if (part.acceptsNull === true) trueCount++
    else if (part.acceptsNull === undefined) unknownCount++
  }
  if (trueCount >= 2) return false
  if (trueCount === 1 && unknownCount === 0) return true
  if (trueCount === 0 && unknownCount === 0) return false
  return undefined
}

function buildExclusiveOneOfExpr(parts: ZodBuild[]): ZodBuild {
  if (parts.length === 0) return ZOD_UNKNOWN
  if (parts.length === 1) return parts[0] ?? ZOD_UNKNOWN
  return zodBuild(
    `((branches) => { const union = z.union(branches); return z.custom<z.input<typeof union>>().superRefine((value, ctx) => { if (branches.filter((branch) => branch.safeParse(value).success).length > 1) { ctx.addIssue({ code: "custom", message: "Value must match exactly one schema in oneOf" }); } }).pipe(union); })([${parts.map((part) => part.code).join(", ")}] as const)`,
    exclusiveOneOfAcceptsNull(parts)
  )
}

function branchDeclaresProperty(
  schema: any,
  key: string,
  schemaRegistry?: Record<string, unknown>,
  visited = new Set<string>()
): boolean {
  if (!isJsonObject(schema)) return false
  if (typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    if (visited.has(refName)) return false
    const target = schemaRegistry?.[refName]
    if (!target) return false
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    return branchDeclaresProperty(target, key, schemaRegistry, nextVisited)
  }
  if (
    isJsonObject(schema.properties) &&
    Object.hasOwn(schema.properties, key)
  ) {
    return true
  }
  if (Array.isArray(schema.allOf)) {
    return buildAllOfSchemas(schema).some((part) =>
      branchDeclaresProperty(part, key, schemaRegistry, visited)
    )
  }
  return false
}

function branchEnforcesRequiredKey(
  branch: any,
  key: string,
  schemaRegistry?: Record<string, unknown>,
  siblingProperties?: Record<string, unknown>,
  visited = new Set<string>(),
  inherited = true
): boolean {
  if (!isJsonObject(branch)) return false
  if (typeof branch.$ref === "string") {
    const refName = extractRefName(branch.$ref)
    if (visited.has(refName)) return true
    const target = schemaRegistry?.[refName]
    if (!target) return false
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    if (
      branchEnforcesRequiredKey(
        target,
        key,
        schemaRegistry,
        undefined,
        nextVisited,
        false
      )
    ) {
      return true
    }
    if (branchDeclaresProperty(target, key, schemaRegistry, nextVisited)) {
      return false
    }
    return Boolean(siblingProperties && Object.hasOwn(siblingProperties, key))
  }
  if (Array.isArray(branch.allOf)) {
    // Walk parts in order: a later merged part declaring the property as
    // optional overrides an earlier part's requirement.
    const parts = buildAllOfSchemas(branch)
    const allOfHasKey =
      inherited || getRequiredFromSchema(branch, schemaRegistry).includes(key)
    let enforced = false
    for (const part of parts) {
      if (
        typeof part?.$ref === "string" &&
        branchDeclaresProperty(part, key, schemaRegistry, visited) &&
        !branchEnforcesRequiredKey(
          part,
          key,
          schemaRegistry,
          undefined,
          visited,
          false
        )
      ) {
        enforced = false
      } else if (
        branchEnforcesRequiredKey(
          part,
          key,
          schemaRegistry,
          siblingProperties,
          visited,
          allOfHasKey
        )
      ) {
        enforced = true
      }
    }
    return enforced
  }
  if (Array.isArray(branch.oneOf)) {
    const branchInherited =
      inherited ||
      (Array.isArray(branch.required) && branch.required.includes(key))
    return (
      branch.oneOf.length > 0 &&
      branch.oneOf.every((part: any) =>
        branchEnforcesRequiredKey(
          part,
          key,
          schemaRegistry,
          siblingProperties,
          visited,
          branchInherited
        )
      )
    )
  }
  if (Array.isArray(branch.anyOf)) {
    const branchInherited =
      inherited ||
      (Array.isArray(branch.required) && branch.required.includes(key))
    return (
      branch.anyOf.length > 0 &&
      branch.anyOf.every((part: any) =>
        branchEnforcesRequiredKey(
          part,
          key,
          schemaRegistry,
          siblingProperties,
          visited,
          branchInherited
        )
      )
    )
  }
  const declaresKey =
    isJsonObject(branch.properties) && Object.hasOwn(branch.properties, key)
  if (declaresKey) {
    return (
      inherited ||
      (Array.isArray(branch.required) && branch.required.includes(key))
    )
  }
  return (
    inherited &&
    Boolean(siblingProperties && Object.hasOwn(siblingProperties, key))
  )
}

function getMissingRequiredKeys(
  requiredKeys: Set<string> | undefined,
  branches: any[],
  schemaRegistry?: Record<string, unknown>,
  siblingProperties?: Record<string, unknown>
): string[] {
  if (!requiredKeys || requiredKeys.size === 0) return []
  const missing: string[] = []
  for (const key of requiredKeys) {
    if (
      branches.length === 0 ||
      branches.some(
        (branch) =>
          !branchEnforcesRequiredKey(
            branch,
            key,
            schemaRegistry,
            siblingProperties
          )
      )
    ) {
      missing.push(key)
    }
  }
  return missing
}

function wrapRequiredKeysGuard(build: ZodBuild, keys: string[]): ZodBuild {
  if (keys.length === 0) return build
  const checks = keys
    .map(
      (key) =>
        `(({}).hasOwnProperty.call(value, ${JSON.stringify(key)}) && (value as { [k: string]: unknown })[${JSON.stringify(key)}] !== undefined)`
    )
    .join(" && ")
  const guarded = zodBuild(
    `((base) => z.custom<z.input<typeof base>>().refine((value) => !(typeof value === "object" && value !== null && ({}).toString.call(value) !== "[object Array]") || (${checks}), { message: "Missing required properties" }).pipe(base))(${build.code})`,
    build.acceptsNull
  )
  return build.code === ZOD_UNKNOWN.code
    ? { ...guarded, requiredKeysOnly: keys }
    : guarded
}

function buildOneOf(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  inheritedRequired?: Set<string>
): ZodBuild {
  const combinedRequired =
    Array.isArray(schema.required) && schema.required.length > 0
      ? new Set([...(inheritedRequired ?? []), ...schema.required])
      : inheritedRequired

  const hasSiblingObject = hasSiblingObjectConstraints(schema)
  const discriminator = schema.discriminator?.propertyName
  const mapping = discriminator
    ? buildDiscriminatorMapping(schema.discriminator)
    : new Map<string, DiscriminatorMappingEntry>()
  const { schemas: mappedBranches, hasUnmapped } = discriminator
    ? applyDiscriminatorMapping(
        schema.oneOf,
        discriminator,
        mapping,
        schemaRegistry,
        options.isOas31
      )
    : { schemas: schema.oneOf, hasUnmapped: false }

  const unionParts = mappedBranches.map((part: any) =>
    getZodExprFromSchema(
      part,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      undefined,
      combinedRequired
    )
  )

  let resultBuild: ZodBuild
  if (unionParts.length === 0) {
    resultBuild = ZOD_UNKNOWN
  } else if (unionParts.length === 1) {
    resultBuild = unionParts[0] ?? ZOD_UNKNOWN
  } else if (discriminator) {
    if (
      hasUnmapped ||
      !unionParts.every((part: ZodBuild) => part.mergeableObject)
    ) {
      resultBuild = unionExprs(unionParts)
    } else {
      resultBuild = zodBuild(
        `z.discriminatedUnion(${JSON.stringify(discriminator)}, [${unionParts.map((part: ZodBuild) => part.code).join(", ")}])`,
        false
      )
    }
  } else if (
    branchesArePairwiseDisjoint(
      mappedBranches,
      unionParts,
      options,
      schemaRegistry,
      nameMap,
      combinedRequired
    )
  ) {
    resultBuild = unionExprs(unionParts)
  } else {
    resultBuild = buildExclusiveOneOfExpr(unionParts)
  }

  if (hasSiblingObject) {
    const objectBuild = buildZodObjectExpr(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      inheritedRequired
    )
    resultBuild = wrapSafeIntersection(objectBuild, resultBuild)
  } else if (
    schema.type === "object" &&
    !isGuaranteedNonNullObject(resultBuild, mappedBranches, schemaRegistry)
  ) {
    resultBuild = wrapObjectTypeGuard(resultBuild)
  } else if (schema.type === "array") {
    if (hasSiblingArrayConstraints(schema)) {
      const arrayBuild = buildArrayExpr(
        schema,
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName
      )
      resultBuild = wrapSafeIntersection(arrayBuild, resultBuild)
    } else if (
      !isGuaranteedNonNullArray(resultBuild, mappedBranches, schemaRegistry)
    ) {
      resultBuild = wrapArrayTypeGuard(resultBuild)
    }
  }

  const missingRequired = getMissingRequiredKeys(
    combinedRequired,
    mappedBranches,
    schemaRegistry,
    hasSiblingObject && isJsonObject(schema.properties)
      ? schema.properties
      : undefined
  )
  return wrapRequiredKeysGuard(resultBuild, missingRequired)
}

function buildNamedAnyOf(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  inheritedRequired?: Set<string>
): ZodBuild {
  const combinedRequired =
    Array.isArray(schema.required) && schema.required.length > 0
      ? new Set([...(inheritedRequired ?? []), ...schema.required])
      : inheritedRequired

  let resultBuild = buildZodUnion(
    schema.anyOf,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName,
    combinedRequired
  )

  if (
    schema.type === "object" &&
    !isGuaranteedNonNullObject(resultBuild, schema.anyOf, schemaRegistry)
  ) {
    resultBuild = wrapObjectTypeGuard(resultBuild)
  } else if (schema.type === "array") {
    if (hasSiblingArrayConstraints(schema)) {
      const arrayBuild = buildArrayExpr(
        schema,
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName
      )
      resultBuild = wrapSafeIntersection(arrayBuild, resultBuild)
    } else if (
      !isGuaranteedNonNullArray(resultBuild, schema.anyOf, schemaRegistry)
    ) {
      resultBuild = wrapArrayTypeGuard(resultBuild)
    }
  }

  const missingRequired = getMissingRequiredKeys(
    combinedRequired,
    schema.anyOf,
    schemaRegistry
  )
  return wrapRequiredKeysGuard(resultBuild, missingRequired)
}

function buildZodUnion(
  schemas: any[],
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  inheritedRequired?: Set<string>
): ZodBuild {
  const unionParts = schemas.map((part) =>
    getZodExprFromSchema(
      part,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      undefined,
      inheritedRequired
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

  if (!Array.isArray(resolved.allOf)) {
    // A component with a $ref and no object keywords is emitted as the
    // referenced schema, so its own required list does not apply.
    if (
      resolved.$ref &&
      resolved.type !== "object" &&
      resolved.properties === undefined
    ) {
      return getRequiredFromSchema(resolved, schemaRegistry, visited)
    }
    return Array.isArray(resolved.required) ? [...resolved.required] : []
  }

  // An allOf emits its other keywords, `required` included, as one more
  // part, and a part with a $ref is emitted as the referenced schema.
  const required = new Set<string>()
  for (const part of buildAllOfSchemas(resolved)) {
    for (const prop of getRequiredFromSchema(part, schemaRegistry, visited)) {
      required.add(prop)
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
  isOas31 = false,
  visited = new Set<unknown>()
): boolean {
  if (!schema || visited.has(schema)) return false
  visited.add(schema)

  const references = (part: unknown) =>
    schemaReferencesName(
      part,
      targetName,
      schemaRegistry,
      nameMap,
      isOas31,
      visited
    )
  const referencesTarget = (ref: string) => {
    const name = extractRefName(ref)
    return (
      (nameMap?.get(name) ?? name) === targetName ||
      references(schemaRegistry?.[name])
    )
  }
  if (schema.$ref) {
    const found = referencesTarget(schema.$ref)
    if (found || !isOas31) return found
  }

  return (
    ["allOf", "oneOf", "anyOf"].some(
      (key) => Array.isArray(schema[key]) && schema[key].some(references)
    ) ||
    discriminatorMappingRefs(schema, "validator").some(referencesTarget) ||
    references(schema.not) ||
    references(schema.items) ||
    Object.values(schema.properties ?? {}).some(references) ||
    references(schema.additionalProperties)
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
  isOas31 = false,
  visited = new Set<unknown>()
): DiscriminatorValue[] {
  if (!schema || typeof schema !== "object" || visited.has(schema)) return []
  visited.add(schema)

  const values: DiscriminatorValue[] = []
  if (schema.$ref && typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    const resolvedSchema = schemaRegistry?.[refName]
    const referenced = resolvedSchema
      ? extractDiscriminatorValuesFromSchema(
          resolvedSchema,
          discriminator,
          schemaRegistry,
          isOas31,
          visited
        )
      : []
    if (!isOas31) return referenced
    values.push(...referenced)
  }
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
          isOas31,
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
  mappedValue: DiscriminatorValue,
  schemaRegistry?: Record<string, unknown>
): any {
  const resolved = resolveRefSchema(schema, schemaRegistry)
  const property =
    schema.properties?.[discriminator] ?? resolved?.properties?.[discriminator]
  return {
    allOf: [
      schema,
      {
        type: "object",
        properties: {
          [discriminator]: {
            ...(property?.$ref ? {} : property),
            enum: undefined,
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
  schemaRegistry?: Record<string, unknown>,
  isOas31 = false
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
          schemaRegistry,
          isOas31
        )
      )
    } else {
      mappedValues.push(
        ...extractDiscriminatorValuesFromSchema(
          part,
          discriminator,
          schemaRegistry,
          isOas31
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
        buildMappedDiscriminatorSchema(
          part,
          discriminator,
          value,
          schemaRegistry
        )
      )
    }
  }

  for (const [refName, mappedEntry] of mapping.entries()) {
    if (oneOfRefNames.has(refName)) continue
    const refSchema = { $ref: mappedEntry.ref }
    for (const value of mappedEntry.values) {
      mappedSchemas.push(
        buildMappedDiscriminatorSchema(
          refSchema,
          discriminator,
          value,
          schemaRegistry
        )
      )
    }
  }

  return { schemas: mappedSchemas, hasUnmapped }
}

function getZodExprFromSchema(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string,
  inheritedRequired?: Set<string>
): ZodBuild {
  return applyNullableExpr(
    buildZodType(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      ownName,
      inheritedRequired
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
  inheritedRequired?: Set<string>
): string {
  return getZodExprFromSchema(
    schema,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName,
    ownName,
    inheritedRequired
  ).code
}

function buildZodType(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string,
  inheritedRequired?: Set<string>
): ZodBuild {
  if (schema.$ref) {
    if (options.isOas31 && Object.keys(schema).length > 1) {
      const siblings = { ...schema }
      delete siblings.$ref
      const reference = buildZodType(
        { $ref: schema.$ref },
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName
      )
      let result = reference
      for (const part of splitApplicators(siblings)) {
        const constraint = buildZodType(
          part,
          options,
          nameMap,
          schemaRegistry,
          currentSchemaName,
          ownName,
          inheritedRequired
        )
        if (constraint.code === ZOD_UNKNOWN.code) continue
        result =
          part.properties !== undefined
            ? wrapSafeIntersection(result, constraint)
            : validateBeforeParse(result, constraint)
      }
      return result
    }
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
          nameMap,
          options.isOas31
        ))
    ) {
      // Add explicit type annotation to prevent 'any' type inference with circular refs
      return zodBuild(`z.lazy((): z.ZodType => ${resolvedName})`, acceptsNull)
    }
    return zodBuild(
      resolvedName,
      acceptsNull,
      options.mergeableObjects?.has(resolvedName),
      options.strictObjects?.has(resolvedName)
    )
  }

  if (schema.const !== undefined || Array.isArray(schema.enum)) {
    return buildFiniteZodType(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      ownName
    )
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
          currentSchemaName,
          undefined,
          inheritedRequired
        )
      : ZOD_ANY
    if (notSchema?.type === "string" && notSchema.maxLength === 0) {
      return zodBuild(
        `${baseExpr.code}.refine((value) => typeof value !== "string" || value.length > 0, { message: "Value must not be empty" })`,
        baseExpr.acceptsNull
      )
    }
    // Required names from outside must not change the negated schema.
    const notExpr = getZodExprFromSchema(
      notSchema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
    // The check runs on the raw input: the base schema strips undeclared
    // keys, which `not` must still see. `z.custom` keeps the base input type.
    return zodBuild(
      `((base) => z.custom<z.input<typeof base>>().refine((value) => !${notExpr.code}.safeParse(value).success, { message: "Value must not match schema" }).pipe(base))(${baseExpr.code})`,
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
      ownName,
      inheritedRequired
    )
  }

  if (schema.oneOf && Array.isArray(schema.oneOf)) {
    return buildOneOf(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      inheritedRequired
    )
  }

  if (schema.anyOf && Array.isArray(schema.anyOf)) {
    return buildZodUnion(
      schema.anyOf,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      inheritedRequired
    )
  }

  // Check for object with properties (including those without explicit type)
  if (
    schema.type === "object" ||
    (schema.type === undefined && schema.properties) ||
    schema.allOf
  ) {
    return buildZodObjectExpr(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName,
      inheritedRequired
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
        inheritedRequired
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
        inheritedRequired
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
      if (Array.isArray(schema.required) && schema.required.length > 0) {
        return wrapRequiredKeysGuard(
          buildUntypedConstraints(
            schema,
            options,
            nameMap,
            schemaRegistry,
            currentSchemaName,
            ownName
          ),
          schema.required
        )
      }
      return buildUntypedConstraints(
        schema,
        options,
        nameMap,
        schemaRegistry,
        currentSchemaName,
        ownName
      )
  }
}

/** Keywords without `type` constrain only values of their applicable kind. */
function buildUntypedConstraints(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  ownName?: string
): ZodBuild {
  let code = ZOD_UNKNOWN.code
  const string = buildString(schema, options, ownName)
  if (string !== "z.string()") {
    code += constraintRefinement(string, 'typeof value === "string"')
  }
  const number = buildNumber(schema, options)
  if (number !== "z.number()") {
    code += constraintRefinement(number, 'typeof value === "number"')
  }
  if (hasSiblingArrayConstraints(schema)) {
    const array = buildArrayExpr(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
    code += constraintRefinement(array.code, "Array.isArray(value)")
  }
  if (
    schema.properties !== undefined ||
    schema.additionalProperties !== undefined
  ) {
    const object = buildZodObjectExpr(
      schema,
      options,
      nameMap,
      schemaRegistry,
      currentSchemaName
    )
    code += constraintRefinement(
      object.code,
      'typeof value === "object" && value !== null && !Array.isArray(value)'
    )
  }
  return zodBuild(code, true)
}

function getDiscriminatorRequiredProperties(
  schemaRegistry: Record<string, unknown> | undefined,
  currentSchemaName: string | undefined,
  nameMap: Map<string, string> | undefined
): Set<string> {
  if (!schemaRegistry || !currentSchemaName) return new Set()
  // A schema left out of the name map is not generated, so another
  // declaration may have its raw name.
  const isCurrent = (ref: string) => {
    const refName = extractRefName(ref)
    return (nameMap ? nameMap.get(refName) : refName) === currentSchemaName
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
  inheritedRequired?: Set<string>
): ZodBuild {
  const properties: string[] = []
  const requiredProps = new Set([
    ...(schema.required ?? []),
    ...(inheritedRequired ? [...inheritedRequired] : []),
  ])

  for (const [propName, propSchema] of Object.entries(
    schema.properties || {}
  )) {
    const key = formatZodPropertyName(propName, currentSchemaName)
    const isRequired = requiredProps.has(propName)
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
            options.optionalType === "nullish" || baseExpr.acceptsNull === true,
            {
              options,
              nameMap,
              schemaRegistry,
              component: currentSchemaName,
            }
          )
        : withOptional
    const finalType = isRequired ? baseType : withDefault
    properties.push(`  ${key}: ${finalType},`)
  }

  const baseObject =
    properties.length === 0
      ? "z.object({})"
      : `z.object({\n${properties.join("\n")}\n})`

  if (schema.additionalProperties === undefined) {
    return zodBuild(baseObject, false, true)
  }

  if (schema.additionalProperties === false) {
    return zodBuild(`${baseObject}.strict()`, false, true, true)
  }

  if (schema.additionalProperties === true) {
    return zodBuild(`${baseObject}.passthrough()`, false, true)
  }

  const additionalExpr = getZodExprFromSchema(
    schema.additionalProperties,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName
  )

  return zodBuild(`${baseObject}.catchall(${additionalExpr.code})`, false, true)
}

export function buildZodObject(
  schema: any,
  options: SchemaOptions,
  nameMap?: Map<string, string>,
  schemaRegistry?: Record<string, unknown>,
  currentSchemaName?: string,
  inheritedRequired?: Set<string>
): string {
  return buildZodObjectExpr(
    schema,
    options,
    nameMap,
    schemaRegistry,
    currentSchemaName,
    inheritedRequired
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
 * Skips a default the validator rejects: Zod returns defaults unparsed, and
 * TypeScript rejects most of them.
 *
 * @param zodType - The Zod type expression to modify (as a string)
 * @param schema - The OpenAPI schema object that may contain a `default` value
 * @param acceptsNull - Whether `zodType` accepts null
 * @returns The original `zodType` with `.default(<value>)` appended if `schema.default` is defined and valid, otherwise the unmodified `zodType`
 */
function applyDefaultModifier(
  zodType: string,
  schema: any,
  acceptsNull: boolean,
  context: DefaultContext
): string {
  if (!schema || schema.default === undefined) return zodType

  const rejected =
    schema.default === null
      ? !acceptsNull
      : rejectsValue(schema, schema.default, context)
  recordBuild(
    context.options.appliedDefaults,
    schema,
    context.component,
    !rejected
  )
  if (rejected) return zodType

  return `${zodType}.default(${JSON.stringify(schema.default)})`
}

type DefaultContext = {
  options: SchemaOptions
  nameMap?: Map<string, string>
  schemaRegistry?: Record<string, unknown>
  /** The component whose emission built the schemas being checked. */
  component?: string
  seenRefs?: ReadonlySet<string>
  /**
   * The keys that inline object parts of an allOf declare for `value`, while
   * `value` is checked against one part at a time.
   */
  allOfKeys?: { value: unknown; keys: ReadonlySet<string> }
}

/**
 * The context for the options of a union. An intersection lets one side
 * accept a key that the other side rejects, but not a key that a union
 * option rejects, so the keys of an enclosing allOf do not carry over.
 */
function unionContext(context: DefaultContext): DefaultContext {
  return { ...context, allOfKeys: undefined }
}

/** The context for checking a component, whose emission built its schemas. */
function refContext(refName: string, context: DefaultContext): DefaultContext {
  return {
    ...context,
    component: context.nameMap?.get(refName) ?? refName,
    seenRefs: new Set(context.seenRefs).add(refName),
  }
}

/**
 * Whether the validator generated for an inline `schema` certainly rejects
 * `value`. Follows the generator's keyword precedence and answers false
 * when unsure, so a default is only dropped when it would fail.
 * `extraRequired` holds names a discriminator requires of this schema and
 * its union options.
 */
function rejectsValue(
  schema: any,
  value: unknown,
  context: DefaultContext,
  extraRequired: Iterable<string> = []
): boolean {
  if (!isJsonObject(schema)) return false
  if (value === null && isNullableSchema(schema)) return false
  const rejects = (part: unknown) => rejectsValue(part, value, context)
  const rejectsOption = (option: unknown) =>
    rejectsValue(option, value, context, extraRequired)

  if (typeof schema.$ref === "string") {
    if (context.options.isOas31) {
      const siblings = { ...schema }
      delete siblings.$ref
      if (splitApplicators(siblings).some(rejectsOption)) return true
    }
    const refName = extractRefName(schema.$ref)
    const target = context.schemaRegistry?.[refName]
    if (!isJsonObject(target) || context.seenRefs?.has(refName)) return false
    return namedRejectsValue(
      refName,
      target,
      value,
      refContext(refName, context)
    )
  }
  if (schema.const !== undefined || Array.isArray(schema.enum)) {
    if (schema.const !== undefined && !sameJsonValue(schema.const, value))
      return true
    if (Array.isArray(schema.enum) && !enumIncludes(schema.enum, value))
      return true
    const siblings = { ...schema }
    delete siblings.const
    delete siblings.enum
    const parts = splitApplicators(siblings)
    return (
      value === null && !context.options.isOas31 && Array.isArray(schema.enum)
        ? parts.slice(0, -1)
        : parts
    ).some(rejectsOption)
  }
  if (schema.not) {
    if (definitelyMatchesNot(schema.not, value, context)) return true
    const baseSchema = { ...schema }
    delete baseSchema.not
    delete baseSchema.nullable
    return hasMeaningfulSchemaKeys(baseSchema) && rejectsOption(baseSchema)
  }
  if (Array.isArray(schema.allOf))
    return allOfRejectsValue(schema, value, context, extraRequired)
  if (Array.isArray(schema.oneOf)) {
    return oneOfRejectsValue(
      schema,
      value,
      unionContext(context),
      extraRequired
    )
  }
  if (Array.isArray(schema.anyOf)) {
    const optionContext = unionContext(context)
    return schema.anyOf.every((option: unknown) =>
      rejectsValue(option, value, optionContext, extraRequired)
    )
  }
  if (
    schema.type === "object" ||
    (schema.type === undefined && schema.properties)
  ) {
    return objectRejectsValue(
      schema.properties ?? {},
      new Set([...(schema.required ?? []), ...extraRequired]),
      value,
      context,
      schema.additionalProperties
    )
  }
  if (Array.isArray(schema.type)) {
    return (
      schema.type.length > 0 &&
      schema.type.every((type: unknown) =>
        rejects({ ...schema, type, nullable: false })
      )
    )
  }

  switch (schema.type) {
    case "string":
      return (
        schema.format !== "binary" &&
        (typeof value !== "string" ||
          stringConstraintsRejectValue(schema, value, context.options))
      )
    case "boolean":
      return typeof value !== "boolean"
    case "null":
      return value !== null
    case "number":
      return (
        typeof value !== "number" ||
        numericConstraintsRejectValue(schema, value, context.options)
      )
    case "integer":
      return (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        numericConstraintsRejectValue(schema, value, context.options)
      )
    case "array":
      return arrayRejectsValue(schema, value, context)
    default:
      if (isJsonObject(value) && schema.additionalProperties !== undefined) {
        return objectRejectsValue(
          {},
          new Set(schema.required ?? []),
          value,
          context,
          schema.additionalProperties
        )
      }
      if (
        typeof value === "string" &&
        stringConstraintsRejectValue(schema, value, context.options)
      )
        return true
      if (
        typeof value === "number" &&
        numericConstraintsRejectValue(schema, value, context.options)
      )
        return true
      if (Array.isArray(value) && hasSiblingArrayConstraints(schema))
        return arrayRejectsValue(schema, value, context)
      if (
        Array.isArray(schema.required) &&
        schema.required.length > 0 &&
        isJsonObject(value)
      ) {
        return schema.required.some(
          (key: string) =>
            !Object.hasOwn(value, key) || value[key] === undefined
        )
      }
      return false
  }
}

function stringConstraintsRejectValue(
  schema: any,
  value: string,
  options: SchemaOptions
): boolean {
  if (!options.strictNumeric) return false
  // buildString returns these format validators before adding length/pattern.
  if (
    options.strictDates &&
    ["date-time", "date", "time", "duration"].includes(schema.format)
  )
    return false
  return (
    (typeof schema.minLength === "number" && value.length < schema.minLength) ||
    (typeof schema.maxLength === "number" && value.length > schema.maxLength) ||
    (typeof schema.pattern === "string" &&
      !new RegExp(schema.pattern).test(value))
  )
}

function numericConstraintsRejectValue(
  schema: any,
  value: number,
  options: SchemaOptions
): boolean {
  if (!options.strictNumeric) return false
  if (typeof schema.minimum === "number") {
    if (
      schema.exclusiveMinimum === true
        ? value <= schema.minimum
        : value < schema.minimum
    )
      return true
  } else if (
    typeof schema.exclusiveMinimum === "number" &&
    value <= schema.exclusiveMinimum
  )
    return true
  if (typeof schema.maximum === "number") {
    if (
      schema.exclusiveMaximum === true
        ? value >= schema.maximum
        : value > schema.maximum
    )
      return true
  } else if (
    typeof schema.exclusiveMaximum === "number" &&
    value >= schema.exclusiveMaximum
  )
    return true
  return (
    typeof schema.multipleOf === "number" &&
    schema.multipleOf !== 0 &&
    Math.abs(
      value / schema.multipleOf - Math.round(value / schema.multipleOf)
    ) >= Number.EPSILON
  )
}

function oneOfRejectsValue(
  schema: any,
  value: unknown,
  context: DefaultContext,
  extraRequired: Iterable<string> = []
): boolean {
  if (schema.type === "object" && !isJsonObject(value)) return true
  if (schema.type === "array") {
    if (!Array.isArray(value)) return true
    if (
      hasSiblingArrayConstraints(schema) &&
      arrayRejectsValue(schema, value, context)
    ) {
      return true
    }
  }
  const combinedRequired = new Set([
    ...(schema.required ?? []),
    ...extraRequired,
  ])
  const hasSiblingObject = hasSiblingObjectConstraints(schema)
  const discriminator = schema.discriminator?.propertyName
  const mappedBranches = discriminator
    ? applyDiscriminatorMapping(
        schema.oneOf,
        discriminator,
        buildDiscriminatorMapping(schema.discriminator),
        context.schemaRegistry,
        context.options.isOas31
      ).schemas
    : schema.oneOf
  const missingRequired = getMissingRequiredKeys(
    combinedRequired,
    mappedBranches,
    context.schemaRegistry,
    hasSiblingObject && isJsonObject(schema.properties)
      ? schema.properties
      : undefined
  )
  if (
    missingRequired.length > 0 &&
    isJsonObject(value) &&
    missingRequired.some(
      (key) => !Object.hasOwn(value, key) || value[key] === undefined
    )
  ) {
    return true
  }
  if (
    hasSiblingObject &&
    objectRejectsValue(
      schema.properties ?? {},
      combinedRequired,
      value,
      context,
      schema.additionalProperties
    )
  ) {
    return true
  }
  if (mappedBranches.length === 0) return false
  if (
    mappedBranches.every((option: unknown) =>
      rejectsValue(option, value, context, combinedRequired)
    )
  ) {
    return true
  }
  // If 2+ oneOf branches definitely match `value`, exclusive oneOf rejects it.
  if (!discriminator) {
    let definiteMatches = 0
    for (const option of mappedBranches) {
      if (
        !rejectsValue(option, value, context, combinedRequired) &&
        definitelyMatchesNot(option, value, context)
      ) {
        definiteMatches++
        if (definiteMatches >= 2) return true
      }
    }
  }
  return false
}

/** `rejectsValue` for a component, which is built by `generateZodSchema`. */
function namedRejectsValue(
  refName: string,
  schema: any,
  value: unknown,
  context: DefaultContext
): boolean {
  if (value === null && isNullableSchema(schema)) return false
  const name = context.nameMap?.get(refName) ?? refName
  if (opensEnum(name, schema, context.options)) {
    const enumValues = enumConstValues(schema)
    const known =
      enumIncludes(enumValues, value) ||
      enumValues.some((member) => legacyEnumString(member) === value)
    // Defaults are output values. Check an unknown tag's original input,
    // since constraints run before the tag is added by the validator.
    let input = value
    if (!known) {
      if (
        typeof value !== "string" ||
        !value.startsWith(context.options.openEnumPrefix)
      )
        return true
      input = value.slice(context.options.openEnumPrefix.length)
    }
    const parts = splitApplicators(openEnumSiblings(schema))
    return parts.some((part, index) => {
      if (index === parts.length - 1 && !isJsonObject(input)) {
        const local = { ...part }
        delete local.properties
        delete local.additionalProperties
        delete local.required
        return rejectsValue(local, input, context)
      }
      return rejectsValue(part, input, context)
    })
  }
  if (schema.$ref || schema.const !== undefined || Array.isArray(schema.enum)) {
    return rejectsValue(schema, value, context)
  }
  const discriminatorRequired = getDiscriminatorRequiredProperties(
    context.schemaRegistry,
    name,
    context.nameMap
  )
  if (Array.isArray(schema.allOf)) {
    return allOfRejectsValue(schema, value, context, discriminatorRequired)
  }
  if (schema.not && !schema.$ref) {
    return rejectsValue(schema, value, context, discriminatorRequired)
  }
  if (Array.isArray(schema.oneOf) && !schema.$ref) {
    return oneOfRejectsValue(
      schema,
      value,
      unionContext(context),
      discriminatorRequired
    )
  }
  if (
    Array.isArray(schema.anyOf) &&
    !schema.$ref &&
    !hasSiblingObjectConstraints(schema)
  ) {
    if (schema.type === "object" && !isJsonObject(value)) return true
    if (schema.type === "array") {
      if (!Array.isArray(value)) return true
      if (
        hasSiblingArrayConstraints(schema) &&
        arrayRejectsValue(schema, value, context)
      ) {
        return true
      }
    }
    const combinedRequired = new Set([
      ...(schema.required ?? []),
      ...discriminatorRequired,
    ])
    const missingRequired = getMissingRequiredKeys(
      combinedRequired,
      schema.anyOf,
      context.schemaRegistry
    )
    if (
      missingRequired.length > 0 &&
      isJsonObject(value) &&
      missingRequired.some(
        (key) => !Object.hasOwn(value, key) || value[key] === undefined
      )
    ) {
      return true
    }
    return (
      schema.anyOf.length > 0 &&
      schema.anyOf.every((option: unknown) =>
        rejectsValue(option, value, unionContext(context), combinedRequired)
      )
    )
  }
  if (
    schema.type === "object" ||
    (schema.type === undefined && schema.properties)
  ) {
    return objectRejectsValue(
      schema.properties ?? {},
      namedRequired(refName, schema, context),
      value,
      context,
      schema.additionalProperties
    )
  }
  if (schema.type === "array") return arrayRejectsValue(schema, value, context)
  return rejectsValue(schema, value, context, discriminatorRequired)
}

/**
 * Conservative matcher for `not` default validation: returns `true` only when
 * `value` is guaranteed to satisfy `schema` (so `not: schema` definitely rejects it).
 */
function definitelyMatchesNot(
  schema: any,
  value: unknown,
  context: DefaultContext,
  seenRefs = new Set<string>()
): boolean {
  if (!isJsonObject(schema)) return false
  if (typeof schema.$ref === "string") {
    if (hasRefSiblings(schema, context.options.isOas31)) {
      const siblings = { ...schema }
      delete siblings.$ref
      if (!definitelyMatchesNot(siblings, value, context, seenRefs))
        return false
    }
    const refName = extractRefName(schema.$ref)
    if (seenRefs.has(refName)) return false
    const target = context.schemaRegistry?.[refName]
    if (!isJsonObject(target)) return false
    const nextSeen = new Set(seenRefs)
    nextSeen.add(refName)
    return definitelyMatchesNot(target, value, context, nextSeen)
  }
  if (schema.type === "string" && schema.maxLength === 0) {
    return typeof value === "string" && value.length === 0
  }
  const unsupportedKeys = [
    "allOf",
    "oneOf",
    "anyOf",
    "not",
    "pattern",
    "format",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minItems",
    "maxItems",
    "uniqueItems",
    "additionalProperties",
  ]
  if (unsupportedKeys.some((key) => schema[key] !== undefined)) return false
  if (value === null && isNullableSchema(schema)) return true
  if (schema.const !== undefined) return sameJsonValue(schema.const, value)
  if (Array.isArray(schema.enum)) return enumIncludes(schema.enum, value)
  if (schema.type === "object" || isJsonObject(schema.properties)) {
    if (!isJsonObject(value)) return false
    if (
      Array.isArray(schema.required) &&
      schema.required.some(
        (key: string) => !Object.hasOwn(value, key) || value[key] === undefined
      )
    ) {
      return false
    }
    for (const [propKey, propSchema] of Object.entries(
      schema.properties ?? {}
    )) {
      if (
        Object.hasOwn(value, propKey) &&
        !definitelyMatchesNot(propSchema, value[propKey], context, seenRefs)
      ) {
        return false
      }
    }
    return true
  }
  switch (schema.type) {
    case "string":
      return typeof value === "string"
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    case "number":
      return typeof value === "number"
    case "integer":
      return Number.isInteger(value)
    default:
      return false
  }
}

function unwrapSingleBranchObject(
  schema: any,
  refName: string | undefined,
  schemaRegistry?: Record<string, unknown>,
  visited = new Set<unknown>()
): { schema: any; refName?: string } {
  let current = schema
  let currentRef = refName
  while (isJsonObject(current) && !visited.has(current)) {
    visited.add(current)
    const singleBranch =
      Array.isArray(current.oneOf) &&
      current.oneOf.length === 1 &&
      !current.discriminator?.propertyName &&
      !hasSiblingObjectConstraints(current) &&
      !current.not
        ? current.oneOf[0]
        : Array.isArray(current.anyOf) &&
            current.anyOf.length === 1 &&
            !hasSiblingObjectConstraints(current) &&
            !current.not
          ? current.anyOf[0]
          : undefined
    if (!singleBranch) break
    if (typeof singleBranch?.$ref === "string") {
      const targetRef = extractRefName(singleBranch.$ref)
      const target = schemaRegistry?.[targetRef]
      if (!target) break
      currentRef = targetRef
      current = target
      continue
    }
    current = singleBranch
    currentRef = undefined
  }
  return { schema: current, refName: currentRef }
}

type MergedObjectPart = {
  properties: Record<string, any>
  required: Set<string>
  context: DefaultContext
  additionalProperties?: unknown
}

/** Collect the object shapes in merge order so later fields override earlier ones. */
function collectMergedObjectParts(
  parts: any[],
  mergedRequired: Set<string>,
  context: DefaultContext
): MergedObjectPart[] | undefined {
  const objects: MergedObjectPart[] = []
  for (const part of parts) {
    const initialRef = part.$ref ? extractRefName(part.$ref) : undefined
    const resolvedSource = resolveRefSchema(part, context.schemaRegistry)
    const unwrapped = unwrapSingleBranchObject(
      resolvedSource,
      initialRef,
      context.schemaRegistry
    )
    const source = unwrapped.schema
    const effectiveRef = unwrapped.refName
    const partContext = effectiveRef
      ? refContext(effectiveRef, context)
      : context
    if (
      Array.isArray(source?.allOf) &&
      readBuild(context.options.mergedAllOfs, source, partContext.component) ===
        true
    ) {
      if (effectiveRef && context.seenRefs?.has(effectiveRef)) return undefined
      const nested = buildAllOfSchemas(source)
      const required = getMergedRequiredFromAllOfParts(
        nested,
        context.schemaRegistry
      )
      const inherited = effectiveRef
        ? namedRequired(effectiveRef, source, context)
        : mergedRequired
      for (const key of inherited) required.add(key)
      const nestedObjects = collectMergedObjectParts(
        nested,
        required,
        partContext
      )
      if (!nestedObjects) return undefined
      objects.push(...nestedObjects)
      continue
    }
    if (!isPlainObjectSchema(source)) return undefined
    // A referenced part's properties were built when its component was.
    const partRequired = effectiveRef
      ? new Set([
          ...namedRequired(effectiveRef, source, context),
          ...(initialRef && initialRef !== effectiveRef
            ? namedRequired(initialRef, resolvedSource, context)
            : []),
        ])
      : new Set([
          ...mergedRequired,
          ...(Array.isArray(source.required) ? source.required : []),
        ])
    objects.push({
      properties: source.properties ?? {},
      required: partRequired,
      context: partContext,
      additionalProperties: source.additionalProperties,
    })
  }
  return objects
}

/**
 * An allOf the generator merged lets the last part that declares a property
 * decide it, and rejects undeclared keys when any part does, while an
 * intersection checks every part on its own. Inline parts share the merged
 * required list, and a referenced part keeps its own. Whatever a merge
 * rejects, an intersection rejects too, so an allOf with no recorded build
 * is checked as a merge. When a part is not a plain object, a merge answers
 * false, and anything else is checked one part at a time. There a key that
 * an inline object part declares is not undeclared: a merge has it in its
 * shape, and an intersection accepts a key that one side declares.
 */
function allOfRejectsValue(
  schema: any,
  value: unknown,
  context: DefaultContext,
  extraRequired: Iterable<string> = []
): boolean {
  const parts = buildAllOfSchemas(schema)
  if (!isJsonObject(value)) {
    return parts.some((part) => rejectsValue(part, value, context))
  }
  const mergedRequired = getMergedRequiredFromAllOfParts(
    parts,
    context.schemaRegistry
  )
  for (const key of extraRequired) mergedRequired.add(key)
  if (parts.length === 1) {
    return rejectsValue(parts[0], value, context, mergedRequired)
  }
  const merged = readBuild(
    context.options.mergedAllOfs,
    schema,
    context.component
  )
  const objects =
    merged === false
      ? undefined
      : collectMergedObjectParts(parts, mergedRequired, context)
  if (!objects) {
    if (merged === true) return false
    const keys = new Set(
      context.allOfKeys?.value === value ? context.allOfKeys.keys : []
    )
    for (const entry of parts) {
      // A `not` only refines the shape the rest of the part declares.
      const shape = { ...entry, not: undefined }
      if (typeof shape.$ref === "string" || !isPlainObjectSchema(shape)) {
        continue
      }
      for (const key of Object.keys(shape.properties ?? {})) keys.add(key)
    }
    const partContext = { ...context, allOfKeys: { value, keys } }
    return parts.some((entry) =>
      rejectsValue(entry, value, partContext, mergedRequired)
    )
  }

  const properties = new Map<
    string,
    { schema: unknown; context: DefaultContext }
  >()
  const required = new Set<string>()
  for (const part of objects) {
    for (const [key, propSchema] of Object.entries(part.properties)) {
      properties.set(key, { schema: propSchema, context: part.context })
      if (part.required.has(key)) required.add(key)
      else required.delete(key)
    }
  }
  if (
    [...properties].some(([key, property]) =>
      propertyRejectsValue(
        key,
        property.schema,
        required,
        value,
        property.context
      )
    )
  ) {
    return true
  }
  if (objects.some((part) => part.additionalProperties === false)) {
    return Object.keys(value).some(
      (key) => !properties.has(key) && !declaredByAllOf(key, value, context)
    )
  }
  const lastPart = objects[objects.length - 1]
  if (isJsonObject(lastPart?.additionalProperties)) {
    return Object.entries(value).some(
      ([key, item]) =>
        !properties.has(key) &&
        rejectsValue(lastPart.additionalProperties, item, lastPart.context)
    )
  }
  return false
}

/**
 * Whether an inline object part of the allOf that `value` is checked against
 * declares `key`.
 */
function declaredByAllOf(
  key: string,
  value: unknown,
  context: DefaultContext
): boolean {
  const { allOfKeys } = context
  return (
    allOfKeys !== undefined &&
    allOfKeys.value === value &&
    allOfKeys.keys.has(key)
  )
}

/** An object schema with no composition, `not`, `enum` or `const`. */
function isPlainObjectSchema(schema: unknown): schema is Record<string, any> {
  return (
    isJsonObject(schema) &&
    (schema.type === "object" || isJsonObject(schema.properties)) &&
    !["allOf", "oneOf", "anyOf", "not", "enum", "const"].some(
      (key) => schema[key] !== undefined
    )
  )
}

/** Required names of a component object, including its discriminator. */
function namedRequired(
  refName: string,
  schema: any,
  context: DefaultContext
): Set<string> {
  const name = context.nameMap?.get(refName) ?? refName
  return new Set([
    ...(schema.required ?? []),
    ...getDiscriminatorRequiredProperties(
      context.schemaRegistry,
      name,
      context.nameMap
    ),
  ])
}

function objectRejectsValue(
  properties: Record<string, any>,
  required: Set<string>,
  value: unknown,
  context: DefaultContext,
  additionalProperties?: unknown
): boolean {
  if (!isJsonObject(value)) return true
  if (
    Object.entries(properties).some(([key, propSchema]) =>
      propertyRejectsValue(key, propSchema, required, value, context)
    )
  ) {
    return true
  }
  if (additionalProperties === false) {
    return Object.keys(value).some(
      (key) =>
        !Object.hasOwn(properties, key) && !declaredByAllOf(key, value, context)
    )
  }
  if (isJsonObject(additionalProperties)) {
    return Object.entries(value).some(
      ([key, item]) =>
        !Object.hasOwn(properties, key) &&
        rejectsValue(additionalProperties, item, context)
    )
  }
  return false
}

function propertyRejectsValue(
  key: string,
  propSchema: unknown,
  required: Set<string>,
  value: Record<string, unknown>,
  context: DefaultContext
): boolean {
  if (Object.hasOwn(value, key)) {
    const nullish = context.options.optionalType === "nullish"
    if (value[key] === null && nullish && !required.has(key)) return false
    return rejectsValue(propSchema, value[key], context)
  }
  if (required.has(key)) return true
  // An applied property default makes the key required in the output type.
  // A child not emitted yet sits behind `z.lazy`, which TypeScript does not
  // check.
  return (
    isJsonObject(propSchema) &&
    readBuild(
      context.options.appliedDefaults,
      propSchema,
      context.component
    ) === true
  )
}

function arrayRejectsValue(
  schema: any,
  value: unknown,
  context: DefaultContext
): boolean {
  if (!Array.isArray(value)) return true
  if (typeof schema.minItems === "number" && value.length < schema.minItems)
    return true
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
    return true
  if (
    schema.uniqueItems &&
    isPrimitiveLike(schema.items) &&
    new Set(value).size !== value.length
  )
    return true
  return value.some((item) => rejectsValue(schema.items, item, context))
}

function enumIncludes(members: unknown[], value: unknown): boolean {
  return members.some((member) => sameJsonValue(member, value))
}

function isJsonObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** JSON Schema equality: arrays by position, objects by key set. */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJsonValue(item, b[index]))
    )
  }
  if (isJsonObject(a) && isJsonObject(b)) {
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every(
        (key) => Object.hasOwn(b, key) && sameJsonValue(a[key], b[key])
      )
    )
  }
  return a === b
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
