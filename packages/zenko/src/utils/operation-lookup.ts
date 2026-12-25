import { isRecord } from "./is-record"
import type { OpenAPISpec } from "../zenko"

export type OpenAPISchema = {
  $ref?: string
  allOf?: OpenAPISchema[]
  oneOf?: OpenAPISchema[]
  anyOf?: OpenAPISchema[]
  [key: string]: unknown
}

export type OpenAPIOperation = {
  security?: Record<string, string[]>[]
  operationId: string
  requestBody?: { content?: Record<string, { schema?: OpenAPISchema }> }
  responses?: Record<
    string,
    { content?: Record<string, { schema?: OpenAPISchema }> }
  >
  parameters?: unknown[]
}

export type OperationLookupSpec = {
  openapi?: string
  components?: OpenAPISpec["components"]
  paths?: OpenAPISpec["paths"]
  webhooks?: OpenAPISpec["webhooks"]
}

export function isOperation(value: unknown): value is OpenAPIOperation {
  return (
    isRecord(value) &&
    typeof value.operationId === "string" &&
    value.operationId.length > 0
  )
}

type OperationLookup = Map<string, OpenAPIOperation>

export function buildOperationLookup(
  spec: OperationLookupSpec
): OperationLookup {
  const lookup = new Map<string, OpenAPIOperation>()

  for (const [, pathItem] of Object.entries(spec.paths || {})) {
    for (const [, operation] of Object.entries(pathItem)) {
      if (isOperation(operation)) lookup.set(operation.operationId, operation)
    }
  }

  for (const [, pathItem] of Object.entries(spec.webhooks || {})) {
    for (const [, operation] of Object.entries(pathItem)) {
      if (isOperation(operation)) lookup.set(operation.operationId, operation)
    }
  }

  return lookup
}
