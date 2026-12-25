import { isRecord } from "./utils/is-record"
import { GeneratedNames } from "./utils/generated-names"
import { extractRefName, topologicalSort } from "./utils/topological-sort"
import {
  buildSchemaNameMap,
  formatPropertyName,
  formatZodPropertyName,
  isValidJSIdentifier,
} from "./utils/property-name"
import { toCamelCase } from "./utils/string-utils"
import {
  maybeCompileSchema,
  toZodValueReference,
  typeKeywordToZodType,
} from "./utils/zod-type-refs"
import { analyzeZenkoUsage, generateZenkoImport } from "./utils/tree-shaking"
import { collectReferencedSchemas } from "./utils/collect-referenced-schemas"
import { normalizeSpecForSchemaVersion } from "./utils/normalize-oas2"
import { inlineResponseRefs } from "./utils/schema-utils"
import {
  type SchemaOptions,
  generateZodSchema,
  applyOptionalModifier,
  STRIP_NULLABLE,
  stripNullableHelper,
} from "./core/schema-generator"
import { parseOperations, type ParsedOperation } from "./core/operation-parser"
import {
  generateRequestTypes,
  generateResponseTypes,
} from "./generator/inline-types"
import type {
  QueryParam,
  RequestHeader,
  Operation,
  OperationErrorGroup,
  OperationErrorMap,
} from "./types/operation"
import { generateHelperFile } from "./utils/generate-helper-file"

export type OpenAPISpec = {
  openapi?: string
  swagger?: string | number
  info: unknown
  paths: Record<string, Record<string, unknown>>
  webhooks?: Record<string, Record<string, unknown>>
  security?: Record<string, string[]>[]
  consumes?: string[]
  produces?: string[]
  definitions?: Record<string, unknown>
  parameters?: Record<string, unknown>
  responses?: Record<string, unknown>
  securityDefinitions?: Record<string, unknown>
  components?: {
    schemas?: Record<string, unknown>
    parameters?: Record<string, unknown>
    requestBodies?: Record<string, unknown>
    responses?: Record<string, unknown>
    securitySchemes?: Record<string, unknown>
  }
}

export type TypesHelperMode = "package" | "inline" | "file"

export type TypesConfig = {
  emit?: boolean
  helpers?: TypesHelperMode
  helpersOutput?: string
  treeShake?: boolean
  optionalType?: "optional" | "nullable" | "nullish"
  operationTypeSuffix?: string
}

export type EnumConfig = {
  open?: boolean | string[]
  unknownPrefix?: string
}

export type SchemaVersion = "oas3" | "oas2" | "auto"

export type GenerateOptions = {
  /** Emit z.compile() for generated validators. Defaults to false. */
  compileSchemas?: boolean
  strictDates?: boolean
  strictNumeric?: boolean
  dateTimeOffset?: boolean | string[]
  types?: TypesConfig
  operationIds?: string[]
  openEnums?: boolean | string[] | EnumConfig
  /**
   * Spec dialect for parsing. `"auto"` (default) detects Swagger 2.0 via
   * `swagger: "2.0"` and normalizes it to OpenAPI 3 shape before generation.
   */
  schemaVersion?: SchemaVersion
}

export type GenerateResult = {
  output: string
  helperFile?: {
    path: string
    content: string
  }
}

/**
 * Resolves enum configuration from various input formats to normalized form.
 *
 * @param openEnums - Enum configuration: boolean, string array, or EnumConfig object
 * @returns Normalized enum configuration with open flag and prefix
 */
function resolveEnumConfig(openEnums?: boolean | string[] | EnumConfig): {
  open: boolean | string[]
  prefix: string
} {
  if (openEnums === undefined) return { open: false, prefix: "Unknown:" }
  if (typeof openEnums === "boolean")
    return { open: openEnums, prefix: "Unknown:" }
  if (Array.isArray(openEnums)) return { open: openEnums, prefix: "Unknown:" }
  return {
    open: openEnums.open ?? false,
    prefix: openEnums.unknownPrefix ?? "Unknown:",
  }
}

function selectOperations(
  operations: ParsedOperation[],
  operationIds: string[]
): ParsedOperation[] {
  const selected = new Set<ParsedOperation>()

  for (const requestedId of operationIds) {
    const exactMatches = operations.filter(
      (operation) => operation.operationId === requestedId
    )
    if (exactMatches.length > 0) {
      for (const operation of exactMatches) selected.add(operation)
      continue
    }

    const aliasMatches = operations.filter(
      (operation) => toCamelCase(operation.operationId) === requestedId
    )
    if (aliasMatches.length > 1) {
      const matchingIds = aliasMatches
        .map((operation) => `"${operation.operationId}"`)
        .join(" and ")
      throw new Error(
        `Operation ID alias "${requestedId}" is ambiguous between ${matchingIds}`
      )
    }
    if (aliasMatches[0]) selected.add(aliasMatches[0])
  }

  return operations.filter((operation) => selected.has(operation))
}

function assertUniqueOperationNames(operations: Operation[]): void {
  const operationIdByName = new Map<string, string>()

  for (const operation of operations) {
    const generatedName = toCamelCase(operation.operationId)
    const existingOperationId = operationIdByName.get(generatedName)
    if (existingOperationId !== undefined) {
      throw new Error(
        `Operation IDs "${existingOperationId}" and "${operation.operationId}" both generate the name "${generatedName}"`
      )
    }
    operationIdByName.set(generatedName, operation.operationId)
  }
}

/**
 * Generate TypeScript source with additional metadata about helper files.
 *
 * @param spec - The OpenAPI specification to generate code from.
 * @param options - Generation options (e.g., strictDates, strictNumeric, types) that adjust emitted schemas and helper types.
 * @returns Object containing the generated output and optional helper file information.
 */
export function generateWithMetadata(
  spec: OpenAPISpec,
  options: GenerateOptions = {}
): GenerateResult {
  const output: string[] = []
  const generatedTypes = new Set<string>()
  const {
    compileSchemas = false,
    strictDates = false,
    strictNumeric = false,
    dateTimeOffset = true,
    operationIds,
    openEnums = false,
    schemaVersion = "auto",
  } = options
  const typesConfig = normalizeTypesConfig({
    ...options.types,
    operationTypeSuffix: options.types?.operationTypeSuffix ?? "Operation",
  })
  const enumConfig = resolveEnumConfig(openEnums)
  const schemaOptions: SchemaOptions = {
    compileSchemas,
    strictDates,
    strictNumeric,
    dateTimeOffset,
    optionalType: typesConfig.optionalType,
    openEnums: enumConfig.open,
    openEnumPrefix: enumConfig.prefix,
    mergeableObjects: new Set(),
    strictObjects: new Set(),
    nullableSchemas: new Set(),
    schemaNullAcceptance: new Map(),
    appliedDefaults: new WeakMap(),
    mergedAllOfs: new WeakMap(),
  }

  spec = inlineResponseRefs(normalizeSpecForSchemaVersion(spec, schemaVersion))
  schemaOptions.isOas31 = spec.openapi?.startsWith("3.1") === true

  output.push('import { z } from "zod";')

  const filtered = operationIds && operationIds.length > 0
  // Filter by exact IDs first, then by the identifiers emitted by the generator.
  const operationsFor = (map: Map<string, string>) => {
    const parsed = parseOperations(spec, map)
    return filtered ? selectOperations(parsed, operationIds) : parsed
  }

  // Name only the schemas this client emits, so an unselected schema
  // cannot take a name from a selected one.
  const componentNames = Object.keys(spec.components?.schemas ?? {})
  const selectedOperations = operationsFor(buildSchemaNameMap(componentNames))
  const schemasToGenerate = filtered
    ? collectReferencedSchemas(selectedOperations, spec)
    : new Set(componentNames)
  assertUniqueOperationNames(selectedOperations)
  const names = new GeneratedNames(
    componentNames.filter((name) => schemasToGenerate.has(name)),
    [
      "z",
      "paths",
      "headers",
      "headerSchemas",
      "securitySchemes",
      "operationMetadata",
      "encodePathParam",
      "globalThis",
      "String",
      "__proto__",
      "Number",
      "Blob",
      "Math",
      "Array",
      "Set",
      "URLSearchParams",
      "encodeURIComponent",
      "RegExp",
      ...(typesConfig.emit && typesConfig.helpers === "inline"
        ? ["Record", "Readonly"]
        : []),
      ...(typesConfig.emit
        ? [
            "PathFn",
            "HeaderFn",
            "AnyHeaderFn",
            "RequestMethod",
            "OperationDefinition",
            "OperationErrors",
            "SecurityRequirement",
          ]
        : []),
    ]
  )
  const nameMap = names.schemas
  // Claim every public operation before its derived schemas and helpers.
  for (const op of selectedOperations) names.operation(op.operationId)
  for (const op of selectedOperations) {
    if (typesConfig.emit && op.source === "path") {
      names.operationType(op.operationId, typesConfig.operationTypeSuffix)
    }
  }
  const allOperations = parseOperations(spec, nameMap, {
    names,
    operationIds: new Set(selectedOperations.map((op) => op.operationId)),
  })
  schemaOptions.names = names
  // Webhooks contribute schemas, but their names are not request paths.
  const operations = allOperations.filter((op) => op.source === "path")

  // Generate helper types import right after Zod import
  appendHelperTypesImport(output, typesConfig, operations)
  output.push("")

  // Generate Zod schemas from components/schemas
  if (spec.components?.schemas) {
    output.push("// Generated Zod Schemas")
    output.push("")

    // Sort schemas by dependencies (topological sort)
    const sortedSchemas = topologicalSort(
      spec.components.schemas,
      schemaOptions.isOas31
    ).filter((name) => schemasToGenerate.has(name))

    for (const name of sortedSchemas) {
      const schema = spec.components.schemas[name]
      const sanitizedName = nameMap.get(name)!
      output.push(
        generateZodSchema(
          sanitizedName,
          schema,
          generatedTypes,
          schemaOptions,
          nameMap,
          spec.components.schemas
        )
      )
      output.push("")
      output.push(
        `export type ${sanitizedName} = z.infer<typeof ${sanitizedName}>;`
      )
      output.push("")
    }
  }

  // Generate path functions
  output.push("// Path Functions")
  if (operations.some((op) => op.pathParams.length > 0)) {
    output.push("const encodePathParam = (value: string) => {")
    output.push('  if (value === "." || value === "..") {')
    output.push(
      '    throw new globalThis.Error(`Invalid path parameter value: "${value}"`)'
    )
    output.push("  }")
    output.push("  return encodeURIComponent(value)")
    output.push("}")
    output.push("")
  }
  output.push("export const paths = {")

  for (const op of operations) {
    const pathParamNames = op.pathParams.map((p) => p.name)
    const hasPathParams = pathParamNames.length > 0
    const hasQueryParams = op.queryParams.length > 0
    const camelCaseOperationId = names.operation(op.operationId)

    if (!hasPathParams && !hasQueryParams) {
      output.push(
        `  ${formatPropertyName(camelCaseOperationId)}: () => "${op.path}",`
      )
      continue
    }

    const locals = allocateLocalNames([
      ...op.pathParams.map((param) => param.name),
      ...op.queryParams.map((param) => param.name),
    ])
    const localName = (name: string) => locals.get(name)!
    const destructure = (name: string) =>
      localName(name) === name
        ? name
        : `${formatPropertyName(name)}: ${localName(name)}`
    const destructPieces: string[] = []
    const typePieces: string[] = []
    for (const param of op.pathParams) {
      destructPieces.push(destructure(param.name))
      typePieces.push(`${formatPropertyName(param.name)}: string`)
    }
    for (const param of op.queryParams) {
      destructPieces.push(destructure(param.name))
      typePieces.push(
        `${formatPropertyName(param.name)}${param.required ? "" : "?"}: ${mapQueryType(param)}`
      )
    }
    const needsDefaultObject =
      !hasPathParams &&
      hasQueryParams &&
      op.queryParams.every((param) => !param.required)
    const signatureArgs = destructPieces.length
      ? `{ ${destructPieces.join(", ")} }`
      : "{}"
    const signature = `${signatureArgs}: { ${typePieces.join(", ")} }${
      needsDefaultObject ? " = {}" : ""
    }`

    const pathWithParams = op.path.replace(
      /{([^}]+)}/g,
      (_m, n) => `\${encodePathParam(${localName(n)})}`
    )

    if (!hasQueryParams) {
      output.push(
        `  ${formatPropertyName(camelCaseOperationId)}: (${signature}) => \`${pathWithParams}\`,`
      )
      continue
    }

    output.push(
      `  ${formatPropertyName(camelCaseOperationId)}: (${signature}) => {`
    )

    output.push("    const params = new URLSearchParams()")
    for (const param of op.queryParams) {
      const accessor = localName(param.name)
      const schema = param.schema ?? {}

      if (schema?.type === "array") {
        const itemValueExpression = convertQueryParamValue(
          schema.items ?? {},
          "value"
        )

        if (param.required) {
          output.push(`    for (const value of ${accessor}) {`)
          output.push(
            `      params.append("${param.name}", ${itemValueExpression})`
          )
          output.push("    }")
        } else {
          output.push(`    if (${accessor} !== undefined) {`)
          output.push(`      for (const value of ${accessor}) {`)
          output.push(
            `        params.append("${param.name}", ${itemValueExpression})`
          )
          output.push("      }")
          output.push("    }")
        }

        continue
      }

      const valueExpression = convertQueryParamValue(schema, accessor)
      if (param.required) {
        output.push(`    params.set("${param.name}", ${valueExpression})`)
      } else {
        output.push(`    if (${accessor} !== undefined) {`)
        output.push(`      params.set("${param.name}", ${valueExpression})`)
        output.push("    }")
      }
    }

    output.push("    const _searchParams = params.toString()")
    output.push(
      `    return \`${pathWithParams}\${_searchParams ? \`?\${_searchParams}\` : ""}\``
    )
    output.push("  },")
  }

  output.push("} as const;")
  output.push("")

  // Generate header schemas
  output.push("// Header Schemas")
  output.push("export const headerSchemas = {")

  const isOas31 =
    typeof spec.openapi === "string" && spec.openapi.startsWith("3.1")

  for (const op of allOperations) {
    const camelCaseOperationId = names.operation(op.operationId)
    const schemaFields = (op.requestHeaders ?? [])
      .map((header) => {
        const { code: zodType, acceptsNull } = mapHeaderToZodType(
          header,
          spec.components?.schemas,
          isOas31
        )
        const finalType = header.required
          ? zodType
          : applyOptionalModifier(
              zodType,
              schemaOptions.optionalType,
              acceptsNull
            )
        return `    ${formatZodPropertyName(header.name, `headerSchemas.${camelCaseOperationId}`)}: ${finalType},`
      })
      .join("\n")

    const headerSchema = schemaFields
      ? `z.object({\n${schemaFields}\n  })`
      : "z.object({})"
    output.push(
      `  ${formatPropertyName(camelCaseOperationId)}: ${maybeCompileSchema(headerSchema, compileSchemas)},`
    )
  }

  output.push("} as const;")
  output.push("")

  // Generate header functions using Zod schemas
  output.push("// Header Functions")
  output.push("export const headers = {")

  for (const op of operations) {
    const camelCaseOperationId = names.operation(op.operationId)
    if (!op.requestHeaders || op.requestHeaders.length === 0) {
      output.push(
        `  ${formatPropertyName(camelCaseOperationId)}: () => ${
          isValidJSIdentifier(camelCaseOperationId)
            ? `headerSchemas.${camelCaseOperationId}`
            : `headerSchemas[${formatPropertyName(camelCaseOperationId)}]`
        }.parse({}),`
      )
      continue
    }

    output.push(
      `  ${formatPropertyName(camelCaseOperationId)}: (params: z.input<${
        isValidJSIdentifier(camelCaseOperationId)
          ? `typeof headerSchemas.${camelCaseOperationId}`
          : `(typeof headerSchemas)[${formatPropertyName(camelCaseOperationId)}]`
      }>) => {`
    )
    output.push(
      `    return ${
        isValidJSIdentifier(camelCaseOperationId)
          ? `headerSchemas.${camelCaseOperationId}`
          : `headerSchemas[${formatPropertyName(camelCaseOperationId)}]`
      }.parse(params)`
    )
    output.push("  },")
  }

  output.push("} as const;")
  output.push("")

  // Generate security schemes
  if (
    spec.components?.securitySchemes &&
    Object.keys(spec.components.securitySchemes).length > 0
  ) {
    output.push("// Security Schemes")
    output.push("export const securitySchemes = {")

    for (const [name, scheme] of Object.entries(
      spec.components.securitySchemes
    )) {
      if (!isRecord(scheme)) {
        throw new Error(`Invalid security scheme "${name}": expected an object`)
      }
      const s = scheme
      output.push(`  ${formatPropertyName(name)}: {`)
      output.push(`    type: ${JSON.stringify(s.type)},`)

      if (s.type === "http") {
        output.push(
          `    scheme: ${JSON.stringify(String(s.scheme).toLowerCase())},`
        )
        if (s.bearerFormat) {
          output.push(`    bearerFormat: ${JSON.stringify(s.bearerFormat)},`)
        }
      } else if (s.type === "apiKey") {
        output.push(`    name: ${JSON.stringify(s.name)},`)
        output.push(`    in: ${JSON.stringify(s.in)},`)
      } else if (s.type === "oauth2") {
        output.push(`    flows: ${JSON.stringify(s.flows)},`)
      } else if (s.type === "openIdConnect") {
        output.push(
          `    openIdConnectUrl: ${JSON.stringify(s.openIdConnectUrl)},`
        )
      }

      output.push("  },")
    }

    output.push("} as const;")
    output.push("")
  }

  // Generate request and response types before operation types
  generateRequestTypes(
    output,
    allOperations,
    spec,
    nameMap,
    schemaOptions,
    names
  )
  generateResponseTypes(
    output,
    allOperations,
    spec,
    nameMap,
    schemaOptions,
    names
  )

  // Generate operation types first (needed for type annotations)
  generateOperationTypes(output, operations, typesConfig, names)

  // Generate operation objects
  output.push("// Operation Objects")
  for (const op of operations) {
    const camelCaseOperationId = names.operation(op.operationId)
    const typeAnnotation = typesConfig.emit
      ? `: ${names.operationType(op.operationId, typesConfig.operationTypeSuffix)}`
      : ""
    output.push(`export const ${camelCaseOperationId}${typeAnnotation} = {`)
    output.push(`  method: "${op.method}",`)
    output.push(`  path: paths.${camelCaseOperationId},`)

    appendOperationField(output, "request", op.requestType, compileSchemas)
    appendOperationField(output, "response", op.responseType, compileSchemas)

    if (op.requestHeaders && op.requestHeaders.length > 0) {
      output.push(`  headers: headers.${camelCaseOperationId},`)
    }

    if (op.security !== undefined) {
      if (op.security.length === 0) {
        output.push("  security: [],")
      } else {
        const securityEntries = op.security.map((req) => {
          const entries = Object.entries(req)
            .map(([scheme, scopes]) => {
              return `${formatPropertyName(scheme)}: ${JSON.stringify(scopes)}`
            })
            .join(", ")
          return `{ ${entries} }`
        })
        output.push(`  security: [${securityEntries.join(", ")}],`)
      }
    }

    if (op.errors && hasAnyErrors(op.errors)) {
      appendErrorGroup(output, "errors", op.errors, compileSchemas)
    }

    output.push("} as const;")
    output.push("")
  }

  generateOperationMetadata(output, operations, names)

  const result: GenerateResult = {
    output: insertStripNullableHelper(output.join("\n")),
  }

  // If using file-based helpers, include helper file information
  if (
    typesConfig.emit &&
    typesConfig.helpers === "file" &&
    typesConfig.helpersOutput
  ) {
    result.helperFile = {
      path: typesConfig.helpersOutput,
      content: generateHelperFile(),
    }
  }

  return result
}

/**
 * Generates TypeScript client code from an OpenAPI specification.
 *
 * @param spec - The OpenAPI specification object.
 * @param options - Configuration options controlling code generation behavior.
 * @returns Generated TypeScript code as a string.
 */
export function generate(
  spec: OpenAPISpec,
  options: GenerateOptions = {}
): string {
  return generateWithMetadata(spec, options).output
}

function appendOperationField(
  buffer: string[],
  key: string,
  value: string | undefined,
  compileSchemas: boolean
): void {
  if (!value) return
  buffer.push(`  ${key}: ${toZodValueReference(value, compileSchemas)},`)
}

function appendErrorGroup(
  buffer: string[],
  label: string,
  errors: OperationErrorMap,
  compileSchemas: boolean
): void {
  if (!errors || Object.keys(errors).length === 0) return
  buffer.push(`    ${label}: {`)
  for (const [name, typeName] of Object.entries(errors)) {
    buffer.push(
      `      ${formatPropertyName(name)}: ${toZodValueReference(typeName, compileSchemas)},`
    )
  }
  buffer.push("    },")
}

/**
 * Determines whether any error bucket in an operation error group contains entries.
 *
 * @param group - The operation error group to inspect (client, server, default, other buckets)
 * @returns `true` if at least one bucket has one or more entries, `false` otherwise.
 */
function hasAnyErrors(group: OperationErrorGroup): boolean {
  return group && Object.keys(group).length > 0
}

/**
 * Normalizes a {@link TypesConfig} into a {@link NormalizedTypesConfig}.
 * Defaults `operationTypeSuffix` to `"Operation"`, validates it as a valid
 * TypeScript identifier (or empty string), and throws an {@link Error} when
 * validation fails.
 *
 * @param config - The types configuration to normalize (may be undefined).
 * @returns A fully populated {@link NormalizedTypesConfig}.
 */
function normalizeTypesConfig(
  config: TypesConfig | undefined
): NormalizedTypesConfig {
  const operationTypeSuffix = config?.operationTypeSuffix ?? "Operation"

  if (
    operationTypeSuffix !== "" &&
    !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(operationTypeSuffix)
  ) {
    throw new Error(
      `Invalid operationTypeSuffix "${operationTypeSuffix}": must be a valid TypeScript identifier suffix (letters, digits, underscores, or $). Use "" for no suffix.`
    )
  }

  return {
    emit: config?.emit ?? true,
    helpers: config?.helpers ?? "package",
    helpersOutput: config?.helpersOutput ?? "./zenko-types",
    treeShake: config?.treeShake ?? true,
    optionalType: config?.optionalType ?? "optional",
    operationTypeSuffix,
  }
}

type NormalizedTypesConfig = {
  emit: boolean
  helpers: TypesHelperMode
  helpersOutput: string
  treeShake: boolean
  optionalType: "optional" | "nullable" | "nullish"
  operationTypeSuffix: string
}

/**
 * Appends helper type import or inline type declarations to the output buffer according to the types configuration.
 *
 * @param buffer - The output string buffer to which import lines or inline type declarations will be appended.
 * @param config - Normalized types configuration that controls whether to emit helpers and which helper mode to use (`package`, `file`, or `inline`). When `config.emit` is false no content is appended.
 */
function appendHelperTypesImport(
  buffer: string[],
  config: NormalizedTypesConfig,
  operations: Operation[]
) {
  if (!config.emit) return

  switch (config.helpers) {
    case "package":
      if (config.treeShake) {
        const usage = analyzeZenkoUsage(operations)
        const importStatement = generateZenkoImport(usage, "package")
        if (importStatement) {
          buffer.push(importStatement)
        }
      } else {
        buffer.push(
          'import type { PathFn, HeaderFn, OperationDefinition, OperationErrors } from "zenko";'
        )
      }
      return
    case "file":
      if (config.treeShake) {
        const usage = analyzeZenkoUsage(operations)
        const importStatement = generateZenkoImport(
          usage,
          "file",
          config.helpersOutput
        )
        if (importStatement) {
          buffer.push(importStatement)
        }
      } else {
        buffer.push(
          `import type { PathFn, HeaderFn, OperationDefinition, OperationErrors } from "${config.helpersOutput}";`
        )
      }
      return
    case "inline":
      buffer.push(
        "type PathFn<TArgs extends unknown[] = []> = (...args: TArgs) => string;"
      )
      buffer.push(
        'type RequestMethod = "get" | "put" | "post" | "delete" | "options" | "head" | "patch" | "trace";'
      )
      buffer.push(
        "type HeaderFn<TArgs extends unknown[] = [], TResult = Record<string, unknown> | Record<string, never>> = (...args: TArgs) => TResult;"
      )
      buffer.push(
        "type AnyHeaderFn = HeaderFn<any, unknown> | (() => unknown);"
      )
      buffer.push(
        "type OperationErrors<TError = unknown> = TError extends Record<string, unknown> ? TError : Record<string, TError>;"
      )
      buffer.push(
        "type SecurityRequirement = Readonly<Record<string, readonly string[]>>;"
      )
      buffer.push(
        "type OperationDefinition<TMethod extends RequestMethod, TPath extends (...args: any[]) => string, TRequest = undefined, TResponse = undefined, THeaders extends AnyHeaderFn | undefined = undefined, TErrors extends OperationErrors | undefined = undefined, TSecurity extends readonly SecurityRequirement[] | undefined = undefined> = {"
      )
      buffer.push("  method: TMethod")
      buffer.push("  path: TPath")
      buffer.push("  request?: TRequest")
      buffer.push("  response?: TResponse")
      buffer.push("  headers?: THeaders")
      buffer.push("  errors?: TErrors")
      buffer.push("  security?: TSecurity")
      buffer.push("}")
      buffer.push("")
  }
}

/**
 * Appends TypeScript operation type definitions to the output buffer.
 *
 * For each operation, emits an `export type <OperationId><Suffix> = OperationDefinition<...>` declaration
 * (where Suffix is configured via `config.operationTypeSuffix`, defaulting to "Operation")
 * (including the HTTP method literal, path fn, request/response types, headers type, and errors type)
 * into the provided `buffer` when `config.emit` is true.
 *
 * @param buffer - Mutable array of output lines to append the generated type declarations to
 * @param operations - Array of operations to generate operation-type exports for
 * @param config - Normalized types configuration; generation is skipped when `config.emit` is false
 */
function generateOperationTypes(
  buffer: string[],
  operations: Operation[],
  config: NormalizedTypesConfig,
  names: GeneratedNames
) {
  if (!config.emit) return

  buffer.push("// Operation Types")

  for (const op of operations) {
    const camelCaseOperationId = names.operation(op.operationId)
    const typeName = names.operationType(
      op.operationId,
      config.operationTypeSuffix
    )
    const headerType = op.requestHeaders?.length
      ? isValidJSIdentifier(camelCaseOperationId)
        ? `typeof headers.${camelCaseOperationId}`
        : `(typeof headers)[${formatPropertyName(camelCaseOperationId)}]`
      : "undefined"
    const requestType =
      !op.requestType && op.hasRequestBody
        ? "unknown"
        : wrapTypeReference(op.requestType)
    const responseType = wrapTypeReference(op.responseType)
    const errorsType = buildOperationErrorsType(op.errors)

    // Build security type - use inline literal to avoid self-referential typeof
    const securityType = (() => {
      if (op.security === undefined) return "undefined"
      if (op.security.length === 0) return "readonly []"

      const entries = op.security.map((req) => {
        const props = Object.entries(req)
          .map(
            ([scheme, scopes]) =>
              `readonly ${formatPropertyName(scheme)}: readonly ${JSON.stringify(scopes)}`
          )
          .join("; ")
        return `{ ${props} }`
      })
      return `readonly [${entries.join(", ")}]`
    })()

    buffer.push(`export type ${typeName} = OperationDefinition<`)
    buffer.push(`  "${op.method}",`)
    buffer.push(
      `  ${isValidJSIdentifier(camelCaseOperationId) ? `typeof paths.${camelCaseOperationId}` : `(typeof paths)[${formatPropertyName(camelCaseOperationId)}]`},`
    )
    buffer.push(`  ${requestType},`)
    buffer.push(`  ${responseType},`)
    buffer.push(`  ${headerType},`)
    buffer.push(`  ${errorsType},`)
    buffer.push(`  ${securityType}`)
    buffer.push(`>;`)
    buffer.push("")
  }
}

/**
 * Emits `operationMetadata` containing methods, path templates, and per-status response type names.
 */
function generateOperationMetadata(
  buffer: string[],
  operations: Operation[],
  names: GeneratedNames
) {
  buffer.push("// Operation Metadata")
  buffer.push("export const operationMetadata = {")

  for (const op of operations) {
    const camelCaseOperationId = names.operation(op.operationId)
    buffer.push(`  ${formatPropertyName(camelCaseOperationId)}: {`)
    buffer.push(`    method: ${JSON.stringify(op.method)},`)
    buffer.push(`    path: ${JSON.stringify(op.path)},`)
    if (op.successResponses && Object.keys(op.successResponses).length > 0) {
      buffer.push(
        `    successResponses: ${JSON.stringify(op.successResponses)},`
      )
    }
    if (op.errorResponses && Object.keys(op.errorResponses).length > 0) {
      buffer.push(`    errorResponses: ${JSON.stringify(op.errorResponses)},`)
    }
    if (op.errorStatusKeys && Object.keys(op.errorStatusKeys).length > 0) {
      buffer.push(`    errorStatusKeys: ${JSON.stringify(op.errorStatusKeys)},`)
    }
    buffer.push("  },")
  }

  buffer.push("} as const;")
  buffer.push("")
}

function buildOperationErrorsType(errors?: OperationErrorGroup): string {
  if (!errors || !hasAnyErrors(errors)) {
    return "OperationErrors"
  }

  const errorBucket = buildErrorBucket(errors)

  return `OperationErrors<${errorBucket}>`
}

function buildErrorBucket(bucket?: OperationErrorMap): string {
  if (!bucket || Object.keys(bucket).length === 0) {
    return "unknown"
  }

  const entries = Object.entries(bucket)
  const accessibleEntries = entries.map(([name, type]) => {
    const propertyKey = formatPropertyName(name)
    const valueType = wrapErrorValueType(type)
    return `${propertyKey}: ${valueType}`
  })

  return `{ ${accessibleEntries.join("; ")} }`
}

const IDENTIFIER_PATTERN = /^[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*$/u

function wrapTypeReference(typeName?: string): string {
  if (!typeName) return "undefined"
  const normalized = typeName.trim()
  if (normalized === "undefined") return "undefined"
  const zodType = typeKeywordToZodType(normalized)
  if (zodType) return zodType
  if (normalized.startsWith("typeof ")) return normalized

  const nullableMatch = normalized.match(/^(.+)\.nullable\(\)$/)
  if (nullableMatch) {
    return `z.ZodNullable<${wrapTypeReference(nullableMatch[1])}>`
  }

  const arrayMatch = normalized.match(/^z\.array\((.+)\)$/)
  if (arrayMatch) {
    return `z.ZodArray<${wrapTypeReference(arrayMatch[1])}>`
  }

  if (IDENTIFIER_PATTERN.test(normalized)) {
    return `typeof ${normalized}`
  }

  return normalized
}

function wrapErrorValueType(typeName?: string): string {
  if (!typeName) return "unknown"
  const normalized = typeName.trim()
  if (normalized === "undefined") return "undefined"
  const zodType = typeKeywordToZodType(normalized)
  if (zodType) return zodType
  if (normalized.startsWith("typeof ")) return normalized

  const nullableMatch = normalized.match(/^(.+)\.nullable\(\)$/)
  if (nullableMatch) {
    return `z.ZodNullable<${wrapErrorValueType(nullableMatch[1])}>`
  }

  const arrayMatch = normalized.match(/^z\.array\((.+)\)$/)
  if (arrayMatch) {
    return `z.ZodArray<${wrapErrorValueType(arrayMatch[1])}>`
  }

  if (IDENTIFIER_PATTERN.test(normalized)) {
    return `typeof ${normalized}`
  }
  return normalized
}

type HeaderPrimitiveKind = "string" | "number" | "boolean" | "array"

type HeaderTypeSet = {
  /** Allowed non-null types; `undefined` means unconstrained (e.g. `{ description: "doc" }`). */
  types?: Set<HeaderPrimitiveKind>
  /** Distinct allowed array item schemas (preserved as separate branches across unions). */
  arrayItems?: HeaderTypeSet[]
  /** Preserved overlapping `oneOf` branches that require an exact single match. */
  exclusiveBranches?: HeaderTypeSet[]
  /** Preserved `anyOf` branches when a nested branch uses `exclusiveBranches`. */
  unionBranches?: HeaderTypeSet[]
  /** True when an outer OAS 3.0 `nullable: true` widens `exclusiveBranches` to allow null. */
  outerNullable?: boolean
  acceptsNull: boolean
  /** True when null was explicitly admitted (e.g. `{ type: "null" }`, `nullable: true`). */
  explicitNull?: boolean
  composed: boolean
}

const HEADER_KIND_ORDER: readonly HeaderPrimitiveKind[] = [
  "string",
  "array",
  "number",
  "boolean",
]

function jsValueHeaderKind(value: unknown): HeaderPrimitiveKind {
  if (typeof value === "number") return "number"
  if (typeof value === "boolean") return "boolean"
  if (Array.isArray(value)) return "array"
  return "string"
}

function mapSingleHeaderTypeKind(schemaType: unknown): HeaderPrimitiveKind {
  switch (schemaType) {
    case "integer":
    case "number":
      return "number"
    case "boolean":
      return "boolean"
    case "array":
      return "array"
    default:
      return "string"
  }
}

function isImpossibleHeaderSet(set: HeaderTypeSet): boolean {
  return (
    !set.exclusiveBranches &&
    set.types !== undefined &&
    set.types.size === 0 &&
    !set.acceptsNull
  )
}

function headerSetsOverlap(a: HeaderTypeSet, b: HeaderTypeSet): boolean {
  if (isImpossibleHeaderSet(a) || isImpossibleHeaderSet(b)) return false
  if (a.acceptsNull && b.acceptsNull) return true
  if (a.types === undefined || b.types === undefined) return true
  return [...a.types].some((kind) => b.types!.has(kind))
}

function oneOfHeaderTypeSets(branches: HeaderTypeSet[]): HeaderTypeSet {
  if (branches.length === 0) {
    return {
      types: new Set(),
      acceptsNull: false,
      explicitNull: false,
      composed: true,
    }
  }
  if (branches.length === 1) {
    return { ...branches[0]!, composed: true }
  }
  let overlaps = branches.some(
    (branch) => branch.exclusiveBranches !== undefined
  )
  for (let i = 0; !overlaps && i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      if (headerSetsOverlap(branches[i]!, branches[j]!)) {
        overlaps = true
        break
      }
    }
  }
  if (!overlaps) {
    return unionHeaderTypeSets(branches)
  }
  const union = unionHeaderTypeSets(branches)
  const nullBranches = branches.filter((branch) => branch.acceptsNull)
  const acceptsNull = nullBranches.length === 1
  const explicitNull = acceptsNull && nullBranches[0]?.explicitNull === true
  return {
    types: union.types,
    arrayItems: union.arrayItems,
    acceptsNull,
    explicitNull,
    exclusiveBranches: branches.map((branch) => ({
      ...branch,
      composed: true,
    })),
    composed: true,
  }
}

function intersectHeaderTypeSets(sets: HeaderTypeSet[]): HeaderTypeSet {
  const exclusiveSets = sets.filter(
    (set) => set.exclusiveBranches !== undefined
  )
  if (exclusiveSets.length > 0) {
    const firstExclusive = exclusiveSets[0]!
    const rest = sets.filter((set) => set !== firstExclusive)
    if (rest.length > 0) {
      const restSet =
        rest.length === 1 ? rest[0]! : intersectHeaderTypeSets(rest)
      const narrowed = firstExclusive.exclusiveBranches!.map((branch) =>
        intersectHeaderTypeSets([branch, restSet])
      )
      const result = oneOfHeaderTypeSets(narrowed)
      if (firstExclusive.outerNullable && restSet.acceptsNull) {
        return {
          ...result,
          acceptsNull: true,
          explicitNull: true,
          ...(result.exclusiveBranches || result.unionBranches
            ? { outerNullable: true }
            : {}),
        }
      }
      return result
    }
    return firstExclusive
  }

  const unionBranchSets = sets.filter((set) => set.unionBranches !== undefined)
  if (unionBranchSets.length > 0) {
    const firstUnion = unionBranchSets[0]!
    const rest = sets.filter((set) => set !== firstUnion)
    if (rest.length > 0) {
      const restSet =
        rest.length === 1 ? rest[0]! : intersectHeaderTypeSets(rest)
      const narrowed = firstUnion.unionBranches!.map((branch) =>
        intersectHeaderTypeSets([branch, restSet])
      )
      const result = unionHeaderTypeSets(narrowed)
      if (firstUnion.outerNullable && restSet.acceptsNull) {
        return {
          ...result,
          acceptsNull: true,
          explicitNull: true,
          ...(result.exclusiveBranches || result.unionBranches
            ? { outerNullable: true }
            : {}),
        }
      }
      return result
    }
    return firstUnion
  }

  const acceptsNull = sets.every((set) => set.acceptsNull)
  const explicitNull =
    acceptsNull && sets.some((set) => set.explicitNull === true)
  let types: Set<HeaderPrimitiveKind> | undefined
  for (const set of sets) {
    if (set.types === undefined) continue
    types =
      types === undefined
        ? new Set(set.types)
        : new Set([...types].filter((kind) => set.types!.has(kind)))
  }
  let arrayItems: HeaderTypeSet[] | undefined
  if (types === undefined || types.has("array")) {
    for (const set of sets) {
      if (!set.arrayItems) continue
      if (!arrayItems) {
        arrayItems = set.arrayItems
      } else {
        const next: HeaderTypeSet[] = []
        for (const leftItem of arrayItems) {
          for (const rightItem of set.arrayItems) {
            next.push(intersectHeaderTypeSets([leftItem, rightItem]))
          }
        }
        arrayItems = next
      }
    }
  }
  return { types, arrayItems, acceptsNull, explicitNull, composed: true }
}

function unionHeaderTypeSets(sets: HeaderTypeSet[]): HeaderTypeSet {
  if (sets.length === 0) {
    return {
      types: new Set(),
      acceptsNull: false,
      explicitNull: false,
      composed: true,
    }
  }
  const acceptsNull = sets.some((set) => set.acceptsNull)
  const explicitNull = sets.some((set) => set.explicitNull === true)
  if (
    sets.some(
      (set) =>
        set.exclusiveBranches !== undefined || set.unionBranches !== undefined
    )
  ) {
    return {
      types: undefined,
      acceptsNull,
      explicitNull,
      unionBranches: sets.map((set) => ({ ...set, composed: true })),
      composed: true,
    }
  }
  let types: Set<HeaderPrimitiveKind> | undefined = new Set()
  for (const set of sets) {
    if (set.types === undefined) {
      types = undefined
      break
    }
    for (const kind of set.types) {
      types.add(kind)
    }
  }
  let arrayItems: HeaderTypeSet[] | undefined
  if (types === undefined || types.has("array")) {
    const collected: HeaderTypeSet[] = []
    for (const set of sets) {
      if (set.arrayItems) {
        collected.push(...set.arrayItems)
      }
    }
    if (collected.length > 0) {
      arrayItems = collected
    }
  }
  return { types, arrayItems, acceptsNull, explicitNull, composed: true }
}

function renderHeaderTypeSet(set: HeaderTypeSet): {
  code: string
  acceptsNull: boolean
} {
  if (set.exclusiveBranches) {
    const renderedBranches = set.exclusiveBranches.map((branch) =>
      renderHeaderTypeSet({ ...branch, composed: true })
    )
    const expr = `((branches) => { const union = z.union(branches); return z.custom<z.input<typeof union>>().superRefine((value, ctx) => { if (branches.filter((branch) => branch.safeParse(value).success).length > 1) { ctx.addIssue({ code: "custom", message: "Value must match exactly one schema in oneOf" }); } }).pipe(union); })([${renderedBranches.map((branch) => branch.code).join(", ")}] as const)`
    if (set.outerNullable) {
      return { code: `${expr}.nullable()`, acceptsNull: true }
    }
    return { code: expr, acceptsNull: set.acceptsNull }
  }
  if (set.unionBranches) {
    const renderedBranches = set.unionBranches.map((branch) =>
      renderHeaderTypeSet({ ...branch, composed: true })
    )
    const expr =
      renderedBranches.length === 1
        ? renderedBranches[0]!.code
        : `z.union([${renderedBranches.map((branch) => branch.code).join(", ")}])`
    if (set.outerNullable) {
      return { code: `${expr}.nullable()`, acceptsNull: true }
    }
    return { code: expr, acceptsNull: set.acceptsNull }
  }
  if (set.types === undefined) {
    return set.explicitNull
      ? { code: "z.string().nullable()", acceptsNull: true }
      : { code: "z.string()", acceptsNull: false }
  }
  const orderedKinds = HEADER_KIND_ORDER.filter((kind) => set.types!.has(kind))
  if (orderedKinds.length === 0) {
    return set.acceptsNull
      ? { code: "z.null()", acceptsNull: true }
      : { code: "z.never()", acceptsNull: false }
  }
  const hasString = set.types.has("string")
  const hasNumber = set.types.has("number")
  const hasBoolean = set.types.has("boolean")
  const codes: string[] = []
  for (const kind of orderedKinds) {
    switch (kind) {
      case "string":
        codes.push("z.string()")
        break
      case "array": {
        const itemSets = set.arrayItems ?? [
          {
            types: new Set<HeaderPrimitiveKind>(["string"]),
            acceptsNull: false,
            composed: false,
          },
        ]
        for (const itemSet of itemSets) {
          const rendered = renderHeaderTypeSet(itemSet)
          const arrayCode = `z.array(${rendered.code})`
          if (!codes.includes(arrayCode)) {
            codes.push(arrayCode)
          }
        }
        break
      }
      case "number":
        if (hasBoolean) {
          // Match real booleans before numeric coercion so `true` does not become `1`.
          codes.push("z.boolean()")
          codes.push(
            `z.unknown().refine((value): boolean => typeof value !== "boolean", { message: "Expected number" }).pipe(z.coerce.number())`
          )
        } else {
          codes.push("z.coerce.number()")
        }
        break
      case "boolean":
        if (!hasNumber || !hasString) {
          codes.push("z.coerce.boolean()")
        }
        break
    }
  }
  const baseCode =
    codes.length === 1 ? codes[0]! : `z.union([${codes.join(", ")}])`
  const hasCoerce = hasNumber || hasBoolean

  if (set.acceptsNull) {
    if (hasBoolean) {
      return {
        code: `z.unknown().refine((value): boolean => value !== undefined, { message: "Required" }).pipe(${baseCode}.nullable())`,
        acceptsNull: true,
      }
    }
    return { code: `${baseCode}.nullable()`, acceptsNull: true }
  }
  if (set.composed && hasCoerce) {
    const predicate = hasBoolean
      ? "value !== null && value !== undefined"
      : "value !== null"
    return {
      code: `z.unknown().refine((value): boolean => ${predicate}, { message: "Expected non-null value" }).pipe(${baseCode})`,
      acceptsNull: false,
    }
  }
  return { code: baseCode, acceptsNull: false }
}

function mapHeaderSchemaToTypeSet(
  schema: any,
  schemaRegistry?: Record<string, unknown>,
  isOas31 = false,
  visited = new Set<string>()
): HeaderTypeSet {
  if (schema === false) {
    return {
      types: new Set(),
      acceptsNull: false,
      explicitNull: false,
      composed: true,
    }
  }
  if (!schema || typeof schema !== "object") {
    return {
      types: undefined,
      acceptsNull: true,
      explicitNull: false,
      composed: false,
    }
  }

  const constraints: HeaderTypeSet[] = []

  if (typeof schema.$ref === "string") {
    const refName = extractRefName(schema.$ref)
    const target = !visited.has(refName) ? schemaRegistry?.[refName] : undefined
    const nextVisited = new Set(visited)
    nextVisited.add(refName)
    const refSet: HeaderTypeSet =
      target !== undefined
        ? {
            ...mapHeaderSchemaToTypeSet(
              target,
              schemaRegistry,
              isOas31,
              nextVisited
            ),
            composed: true,
          }
        : { types: new Set(["string"]), acceptsNull: false, composed: true }
    // OpenAPI 3.0 ignores sibling keywords next to $ref; OpenAPI 3.1 intersects them.
    if (!isOas31) return refSet
    constraints.push(refSet)
  }

  if (schema.const !== undefined) {
    constraints.push(
      schema.const === null
        ? {
            types: new Set(),
            acceptsNull: true,
            explicitNull: true,
            composed: true,
          }
        : {
            types: new Set([jsValueHeaderKind(schema.const)]),
            acceptsNull: false,
            composed: true,
          }
    )
  }

  if (Array.isArray(schema.enum)) {
    const enumTypes = new Set<HeaderPrimitiveKind>()
    let enumHasNull = false
    for (const value of schema.enum) {
      if (value === null) {
        enumHasNull = true
      } else {
        enumTypes.add(jsValueHeaderKind(value))
      }
    }
    constraints.push({
      types: enumTypes,
      acceptsNull: enumHasNull,
      explicitNull: enumHasNull,
      composed: false,
    })
  }

  if (typeof schema.type === "string") {
    if (schema.type === "null") {
      constraints.push({
        types: new Set(),
        acceptsNull: true,
        explicitNull: true,
        composed: false,
      })
    } else {
      const kind = mapSingleHeaderTypeKind(schema.type)
      const arrayItems =
        kind === "array"
          ? [
              schema.items !== undefined
                ? mapHeaderSchemaToTypeSet(
                    schema.items,
                    schemaRegistry,
                    isOas31,
                    visited
                  )
                : {
                    types: new Set<HeaderPrimitiveKind>(["string"]),
                    acceptsNull: false,
                    composed: false,
                  },
            ]
          : undefined
      constraints.push({
        types: new Set([kind]),
        arrayItems,
        acceptsNull: false,
        composed: false,
      })
    }
  } else if (Array.isArray(schema.type)) {
    const types = new Set<HeaderPrimitiveKind>()
    let hasNull = false
    for (const memberType of schema.type) {
      if (memberType === "null") {
        hasNull = true
      } else {
        types.add(mapSingleHeaderTypeKind(memberType))
      }
    }
    const arrayItems = types.has("array")
      ? [
          schema.items !== undefined
            ? mapHeaderSchemaToTypeSet(
                schema.items,
                schemaRegistry,
                isOas31,
                visited
              )
            : {
                types: new Set<HeaderPrimitiveKind>(["string"]),
                acceptsNull: false,
                composed: false,
              },
        ]
      : undefined
    constraints.push({
      types,
      arrayItems,
      acceptsNull: hasNull,
      explicitNull: hasNull,
      composed: true,
    })
  }

  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map((part: any) =>
      mapHeaderSchemaToTypeSet(part, schemaRegistry, isOas31, visited)
    )
    constraints.push(intersectHeaderTypeSets(parts))
  }

  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf.map((branch: any) =>
      mapHeaderSchemaToTypeSet(branch, schemaRegistry, isOas31, visited)
    )
    constraints.push(oneOfHeaderTypeSets(branches))
  }

  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf.map((branch: any) =>
      mapHeaderSchemaToTypeSet(branch, schemaRegistry, isOas31, visited)
    )
    constraints.push(unionHeaderTypeSets(branches))
  }

  if (constraints.length === 0) {
    if (schema.nullable === true) {
      return {
        types: new Set(["string"]),
        acceptsNull: true,
        explicitNull: true,
        composed: false,
      }
    }
    return {
      types: undefined,
      acceptsNull: true,
      explicitNull: false,
      composed: false,
    }
  }

  let result =
    constraints.length === 1
      ? constraints[0]!
      : intersectHeaderTypeSets(constraints)
  if (schema.nullable === true) {
    result = {
      ...result,
      acceptsNull: true,
      explicitNull: true,
      ...(result.exclusiveBranches || result.unionBranches
        ? { outerNullable: true }
        : {}),
    }
  }
  return result
}

function mapHeaderToZodType(
  header: RequestHeader,
  schemaRegistry?: Record<string, unknown>,
  isOas31 = false
): { code: string; acceptsNull: boolean } {
  return renderHeaderTypeSet(
    mapHeaderSchemaToTypeSet(header.schema ?? {}, schemaRegistry, isOas31)
  )
}

function mapQueryType(param: QueryParam): string {
  return mapQuerySchemaType(param.schema)
}

function mapQuerySchemaType(schema: any): string {
  if (!schema) return "string"

  if (schema.type === "array") {
    const itemType = mapQuerySchemaType(schema.items)
    return `Array<${itemType}>`
  }

  switch (schema.type) {
    case "integer":
    case "number":
      return "number"
    case "boolean":
      return "boolean"
    default:
      return "string"
  }
}

const generatedPathLocals = new Set([
  "encodePathParam",
  "params",
  "value",
  "_searchParams",
])

/**
 * Picks a distinct local variable for each parameter of a generated path
 * function, avoiding the function's own locals.
 */
function allocateLocalNames(names: string[]): Map<string, string> {
  const used = new Set(generatedPathLocals)
  const locals = new Map<string, string>()
  for (const name of names) {
    if (locals.has(name)) continue
    let local = isValidJSIdentifier(name) ? name : toCamelCase(name)
    if (!isValidJSIdentifier(local)) local = `_${local}`
    while (used.has(local)) local = `_${local}`
    used.add(local)
    locals.set(name, local)
  }
  return locals
}

function convertQueryParamValue(schema: any, accessor: string): string {
  if (!schema) {
    return `String(${accessor})`
  }

  switch (schema.type) {
    case "integer":
    case "number":
      return `String(${accessor})`
    case "boolean":
      return `${accessor} ? "true" : "false"`
    default:
      return `String(${accessor})`
  }
}

/**
 * Names the stripNullable helper so it collides with nothing in the file,
 * and declares it after the zod import when the file uses it.
 */
function insertStripNullableHelper(code: string): string {
  if (!code.includes(STRIP_NULLABLE)) return code
  const isUsed = (name: string) =>
    new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(
      code.replaceAll(STRIP_NULLABLE, "")
    )
  let prefix = ""
  while (isUsed(`${prefix}stripNullable`) || isUsed(`${prefix}StripNullable`)) {
    prefix += "_"
  }
  const zodImport = 'import { z } from "zod";\n'
  return code
    .replaceAll(STRIP_NULLABLE, `${prefix}stripNullable`)
    .replace(
      zodImport,
      `${zodImport}\n${stripNullableHelper(`${prefix}stripNullable`, `${prefix}StripNullable`)}\n`
    )
}
