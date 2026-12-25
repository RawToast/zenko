import { isRecord } from "./is-record"
import type { OpenAPISpec } from "../zenko"

function isPathMap(value: unknown): value is OpenAPISpec["paths"] {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, item]) => key.startsWith("x-") || isRecord(item)
    )
  )
}

// OpenAPI 3.1 permits documents with only webhooks or components.
export function readSpecObject(value: unknown): OpenAPISpec {
  if (!isRecord(value)) throw new Error("Expected an OpenAPI document object")
  const paths = value.paths ?? {}
  const { webhooks, ...document } = value
  if (!isPathMap(paths) || (webhooks != null && !isPathMap(webhooks))) {
    throw new Error(
      "Expected OpenAPI paths and webhooks to contain path item objects"
    )
  }
  return {
    ...document,
    info: value.info,
    paths,
    ...(webhooks != null && { webhooks }),
  }
}
