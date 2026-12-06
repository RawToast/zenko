import { GeneratedNames } from "../utils/generated-names"
import { extractRefName } from "../utils/topological-sort"
import { capitalize } from "../utils/string-utils"
import { isErrorStatus, mapStatusToIdentifier } from "../utils/http-status"
import {
  findContentType,
  normalizeResponseSchema,
  resolveParameter,
  CONTENT_TYPE_MAP,
} from "../utils/schema-utils"
import type { RequestMethod } from "../types"
import type {
  Operation,
  OperationErrorGroup,
  OperationResponseMap,
  PathParam,
  QueryParam,
  RequestHeader,
  SecurityRequirement,
} from "../types/operation"
import type { OpenAPISpec } from "../zenko"

export type ParsedOperation = Operation & {
  source: "path" | "webhook"
}

/**
 * Converts an OpenAPI spec into a flat list of Operation objects describing each path, method, and webhook operation.
 *
 * @param spec - The OpenAPI document to parse
 * @param nameMap - Optional map from internal reference names to public type names used when resolving referenced request/response schemas
 * @returns An array of Operation objects containing operationId, path, HTTP method, extracted path/query/header parameters, request type (if any), resolved success response type (if any), and grouped error types
 */
export function parseOperations(
  spec: OpenAPISpec,
  nameMap?: Map<string, string>,
  options: { names?: GeneratedNames; operationIds?: Set<string> } = {}
): ParsedOperation[] {
  const operations: ParsedOperation[] = []
  const names = options.names ?? new GeneratedNames([], nameMap?.values() ?? [])

  if (spec.paths) {
    for (const [path, pathItem] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        const normalizedMethod = method.toLowerCase()
        if (!isRequestMethod(normalizedMethod)) continue
        if (!(operation as { operationId?: string }).operationId) continue

        if (
          options.operationIds &&
          !options.operationIds.has(
            (operation as { operationId: string }).operationId
          )
        )
          continue
        const pathParams = extractPathParams(path)
        const requestType = getRequestType(operation, nameMap, names)
        const {
          successResponse,
          errors,
          successResponses,
          errorResponses,
          errorStatusKeys,
          inlineErrorTypes,
        } = getResponseTypes(
          operation,
          (operation as { operationId: string }).operationId,
          nameMap,
          names
        )
        const resolvedParameters = collectParameters(pathItem, operation, spec)
        const requestHeaders = getRequestHeaders(resolvedParameters)
        const queryParams = getQueryParams(resolvedParameters)
        const security = getOperationSecurity(operation, spec)

        operations.push({
          source: "path",
          operationId: (operation as { operationId: string }).operationId,
          path,
          method: normalizedMethod,
          pathParams,
          queryParams,
          requestType,
          responseType: successResponse,
          successResponses,
          errorResponses,
          errorStatusKeys,
          inlineErrorTypes,
          requestHeaders,
          errors,
          security,
        })
      }
    }
  }

  if (spec.webhooks) {
    for (const [webhookName, webhookItem] of Object.entries(spec.webhooks)) {
      for (const [method, operation] of Object.entries(webhookItem)) {
        const normalizedMethod = method.toLowerCase()
        if (!isRequestMethod(normalizedMethod)) continue
        if (!(operation as { operationId?: string }).operationId) continue

        const path = webhookName
        if (
          options.operationIds &&
          !options.operationIds.has(
            (operation as { operationId: string }).operationId
          )
        )
          continue
        const pathParams = extractPathParams(path)
        const requestType = getRequestType(operation, nameMap, names)
        const {
          successResponse,
          errors,
          successResponses,
          errorResponses,
          errorStatusKeys,
          inlineErrorTypes,
        } = getResponseTypes(
          operation,
          (operation as { operationId: string }).operationId,
          nameMap,
          names
        )
        const resolvedParameters = collectParameters(
          webhookItem,
          operation,
          spec
        )
        const requestHeaders = getRequestHeaders(resolvedParameters)
        const queryParams = getQueryParams(resolvedParameters)
        const security = getOperationSecurity(operation, spec)

        operations.push({
          source: "webhook",
          operationId: (operation as { operationId: string }).operationId,
          path,
          method: normalizedMethod,
          pathParams,
          queryParams,
          requestType,
          responseType: successResponse,
          successResponses,
          errorResponses,
          errorStatusKeys,
          inlineErrorTypes,
          requestHeaders,
          errors,
          security,
        })
      }
    }
  }

  return operations
}

function collectParameters(
  pathItem: Record<string, unknown>,
  operation: unknown,
  spec: OpenAPISpec
): any[] {
  const parametersMap = new Map<string, any>()

  const addParameters = (params: unknown) => {
    if (!Array.isArray(params)) return

    for (const param of params) {
      const resolved = resolveParameter(param, spec)
      if (!resolved) continue
      const key = `${resolved.in}:${resolved.name}`
      parametersMap.set(key, resolved)
    }
  }

  addParameters((pathItem as any).parameters)
  addParameters((operation as any).parameters)

  return Array.from(parametersMap.values())
}

/**
 * Extracts path parameter descriptors from a path template.
 *
 * @param path - URL path template containing parameters in `{name}` braces
 * @returns An array of PathParam objects for each `{name}` occurrence; each entry contains `name` and `type` ("string")
 */
function extractPathParams(path: string): PathParam[] {
  const params: PathParam[] = []
  const matches = path.match(/{([^}]+)}/g)

  if (matches) {
    for (const match of matches) {
      const paramName = match.slice(1, -1)
      params.push({
        name: paramName,
        type: "string",
      })
    }
  }

  return params
}

/**
 * Resolve the TypeScript type name for an operation's request body.
 *
 * @param operation - The OpenAPI OperationObject to inspect for a request body
 * @param nameMap - Optional map from internal `$ref` names to public type names; used when the request schema is a `$ref`
 * @returns The resolved request type name, or `undefined` when the operation has no request body
 */
function getRequestType(
  operation: any,
  nameMap: Map<string, string> | undefined,
  names: GeneratedNames
): string | undefined {
  const requestBodySchema = getRequestBodySchema(operation)
  if (!requestBodySchema) return undefined

  if (requestBodySchema.$ref) {
    const refName = extractRefName(requestBodySchema.$ref)
    return nameMap?.get(refName) || refName
  }

  const typeName = names.inline(operation.operationId, "Request")
  return typeName
}

/**
 * Selects the preferred request body schema from an OpenAPI Operation's content.
 *
 * @param operation - OpenAPI Operation object to inspect for a `requestBody`
 * @returns The first available schema for content types `application/json`, `multipart/form-data`, or `application/x-www-form-urlencoded`, or `undefined` if none is present
 */
function getRequestBodySchema(operation: any): any | undefined {
  const content: Record<string, any> | undefined =
    operation?.requestBody?.content
  if (!content || Object.keys(content).length === 0) return undefined

  const preferredTypes = [
    "application/json",
    "multipart/form-data",
    "application/x-www-form-urlencoded",
  ]

  for (const t of preferredTypes) {
    const schema = content[t]?.schema
    if (schema) return schema
  }

  return undefined
}

/**
 * Determines the primary success response type and grouped error types for an operation.
 *
 * @param operation - The OpenAPI operation object to analyze (operation.responses is inspected).
 * @param operationId - Identifier used to derive fallback type names when a schema cannot be resolved.
 * @param nameMap - Optional map from internal reference names to public type names used to resolve referenced schemas.
 * @returns An object containing `successResponse`, the chosen success response type name (if any), and `errors`, a mapping of error identifiers to error type names (if any).
 */
function getResponseTypes(
  operation: any,
  operationId: string,
  nameMap: Map<string, string> | undefined,
  names: GeneratedNames
): {
  successResponse?: string
  errors?: OperationErrorGroup
  successResponses?: OperationResponseMap
  errorResponses?: OperationResponseMap
  errorStatusKeys?: Record<string, string>
  inlineErrorTypes: Record<string, unknown>
} {
  const responses = operation.responses ?? {}
  const successCodes = new Map<string, string>()
  const errorEntries: Array<{ code: string; schema: any }> = []

  for (const [statusCode, response] of Object.entries(responses)) {
    const content = (response as any)?.content
    if (!content || Object.keys(content).length === 0) {
      if (statusCode === "204" || /^3\d\d$/.test(statusCode)) {
        successCodes.set(statusCode, "undefined")
      } else if (isErrorStatus(statusCode)) {
        errorEntries.push({
          code: statusCode,
          schema: "undefined",
        })
      }
      continue
    }

    const contentType = findContentType(content)
    const rawSchema = content[contentType]?.schema
    const resolvedSchema = normalizeResponseSchema(contentType, rawSchema)

    if (!resolvedSchema) {
      const inferredType = inferResponseType(contentType, statusCode)
      if (inferredType) {
        if (isErrorStatus(statusCode)) {
          errorEntries.push({
            code: statusCode,
            schema: inferredType,
          })
        } else if (/^2\d\d$/.test(statusCode)) {
          successCodes.set(statusCode, inferredType)
        }
      }
      continue
    }

    if (isErrorStatus(statusCode)) {
      errorEntries.push({ code: statusCode, schema: resolvedSchema })
      continue
    }

    if (/^2\d\d$/.test(statusCode)) {
      successCodes.set(statusCode, resolvedSchema)
    }
  }

  const successResponse = selectSuccessResponse(
    successCodes,
    operationId,
    nameMap,
    names
  )
  const inlineErrorTypes: Record<string, unknown> = {}
  const errorTypes = errorEntries.map(({ code, schema }) => {
    const fallbackName = names.inlineError(
      operationId,
      capitalize(mapStatusToIdentifier(code))
    )
    const typeName = resolveResponseType(schema, fallbackName, nameMap)
    if (typeName === fallbackName) inlineErrorTypes[typeName] = schema
    return { code, typeName }
  })
  const errors = errorTypes.length
    ? Object.fromEntries(
        errorTypes.map(({ code, typeName }) => [
          mapStatusToIdentifier(code),
          typeName,
        ])
      )
    : undefined
  const successResponses = buildSuccessResponsesMap(
    successCodes,
    operationId,
    nameMap,
    names
  )
  const errorResponses = errorTypes.length
    ? Object.fromEntries(
        errorTypes.map(({ code, typeName }) => [code, typeName])
      )
    : undefined
  const errorStatusKeys = buildErrorStatusKeys(errorEntries)

  return {
    successResponse,
    errors,
    successResponses,
    errorResponses,
    errorStatusKeys,
    inlineErrorTypes,
  }
}

function buildErrorStatusKeys(
  errorEntries: Array<{ code: string; schema: any }>
): Record<string, string> | undefined {
  if (errorEntries.length === 0) return undefined
  const map: Record<string, string> = {}
  for (const { code } of errorEntries) {
    map[code] = mapStatusToIdentifier(code)
  }
  return map
}

function buildSuccessResponsesMap(
  successCodes: Map<string, unknown>,
  operationId: string,
  nameMap: Map<string, string> | undefined,
  names: GeneratedNames
): OperationResponseMap | undefined {
  if (successCodes.size === 0) return undefined

  const map: OperationResponseMap = {}
  for (const [code, schema] of successCodes) {
    if (typeof schema === "string") {
      map[code] = schema
    } else {
      map[code] = resolveResponseType(
        schema,
        names.inline(operationId, `Status${code}`),
        nameMap
      )
    }
  }
  return map
}

function selectSuccessResponse(
  responses: Map<string, any>,
  operationId: string,
  nameMap: Map<string, string> | undefined,
  names: GeneratedNames
): string | undefined {
  if (responses.size === 0) return undefined

  const preferredOrder = ["200", "201", "204"]
  for (const code of preferredOrder) {
    const schema = responses.get(code)
    if (schema) {
      if (typeof schema === "string") {
        return schema
      }
      return resolveResponseType(
        schema,
        names.inline(operationId, "Response"),
        nameMap
      )
    }
  }

  const [, firstSchema] = responses.entries().next().value ?? []
  if (!firstSchema) return undefined

  if (typeof firstSchema === "string") {
    return firstSchema
  }

  return resolveResponseType(
    firstSchema,
    names.inline(operationId, "Response"),
    nameMap
  )
}

function resolveResponseType(
  schema: any,
  fallbackName: string,
  nameMap?: Map<string, string>
): string {
  if (typeof schema === "string") {
    return schema
  }
  if (schema.$ref) {
    const refName = extractRefName(schema.$ref)
    return nameMap?.get(refName) || refName
  }
  if (schema.type === "array" && schema.items?.$ref) {
    const itemRef = extractRefName(schema.items.$ref)
    const sanitizedItemRef = nameMap?.get(itemRef) || itemRef
    const arrayType = `z.array(${sanitizedItemRef})`
    return schema.nullable === true ? `${arrayType}.nullable()` : arrayType
  }
  if (schema.allOf && Array.isArray(schema.allOf)) {
    return fallbackName
  }
  return fallbackName
}

function getRequestHeaders(parameters: any[]): RequestHeader[] {
  const headers: RequestHeader[] = []

  for (const param of parameters ?? []) {
    if ((param as any).in === "header") {
      headers.push({
        name: (param as any).name,
        description: (param as any).description,
        schema: (param as any).schema,
        required: (param as any).required,
      })
    }
  }

  return headers
}

function getQueryParams(parameters: any[]): QueryParam[] {
  const queryParams: QueryParam[] = []

  for (const param of parameters ?? []) {
    if ((param as any).in === "query") {
      queryParams.push({
        name: (param as any).name,
        description: (param as any).description,
        schema: (param as any).schema,
        required: (param as any).required,
      })
    }
  }

  return queryParams
}

function getOperationSecurity(
  operation: unknown,
  spec: OpenAPISpec
): SecurityRequirement[] | undefined {
  const opSecurity = (operation as any).security

  // Explicit per-operation security (including empty array = no auth)
  if (Array.isArray(opSecurity)) {
    if (opSecurity.length === 0) return []
    return opSecurity as SecurityRequirement[]
  }

  // Fall back to global security
  if (Array.isArray(spec.security) && spec.security.length > 0) {
    return spec.security as SecurityRequirement[]
  }

  return undefined
}

function isRequestMethod(method: string): method is RequestMethod {
  switch (method) {
    case "get":
    case "put":
    case "post":
    case "delete":
    case "options":
    case "head":
    case "patch":
    case "trace":
      return true
    default:
      return false
  }
}

function inferResponseType(
  contentType: string,
  statusCode: string
): string | undefined {
  if (statusCode === "204" || /^3\d\d$/.test(statusCode)) {
    return "undefined"
  }

  if (contentType in CONTENT_TYPE_MAP) {
    return CONTENT_TYPE_MAP[contentType]
  }

  return "unknown"
}
