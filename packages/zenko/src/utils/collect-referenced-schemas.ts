import { extractDependencies } from "./topological-sort"
import {
  findContentType,
  normalizeResponseSchema,
  resolveParameter,
} from "./schema-utils"
import { buildOperationLookup } from "./operation-lookup"
import type { Operation } from "../types/operation"
import type { OpenAPISpec } from "../zenko"

/**
 * Collects all component schema names referenced by the given operations.
 * Traverses request/response types, parameters, headers, and errors, following $ref chains.
 *
 * @param operations - Processed operations to analyze
 * @param spec - The OpenAPI specification
 * @returns Set of original schema names that are referenced
 */
export function collectReferencedSchemas(
  operations: Operation[],
  spec: OpenAPISpec
): Set<string> {
  const referenced = new Set<string>()
  const dependencyCache = new Map<any, string[]>()
  const getDependencies = (schema: any) => {
    if (!schema) return []
    if (dependencyCache.has(schema)) return dependencyCache.get(schema) ?? []
    const deps = extractDependencies(
      schema,
      "selection",
      spec.openapi?.startsWith("3.1")
    )
    dependencyCache.set(schema, deps)
    return deps
  }

  const operationLookup = buildOperationLookup(spec)

  // Collect from operations and raw spec
  for (const op of operations) {
    const rawOperation = operationLookup.get(op.operationId)
    if (!rawOperation) continue

    // Request body schema
    const requestContent = rawOperation.requestBody?.content
    const requestBody =
      requestContent?.["application/json"]?.schema ??
      requestContent?.["multipart/form-data"]?.schema ??
      requestContent?.["application/x-www-form-urlencoded"]?.schema
    for (const dep of getDependencies(requestBody)) referenced.add(dep)

    // Response schemas
    const responses = rawOperation.responses || {}
    for (const [, response] of Object.entries(responses)) {
      const content = response?.content
      if (!content) continue

      const contentType = findContentType(content)
      const rawSchema = content[contentType]?.schema
      // Retain named components in filtered clients even when a text body
      // gets a separate string validator. Inline text schemas need no refs.
      const responseSchema = normalizeResponseSchema(contentType, rawSchema)
      for (const dep of getDependencies(responseSchema)) referenced.add(dep)
    }

    for (const param of op.queryParams) {
      for (const dep of getDependencies(param.schema)) referenced.add(dep)
    }
    for (const header of op.requestHeaders || []) {
      for (const dep of getDependencies(header.schema)) referenced.add(dep)
    }
    for (const param of rawOperation.parameters || []) {
      const resolvedParam = resolveParameter(param, spec)
      for (const dep of getDependencies(resolvedParam?.schema))
        referenced.add(dep)
    }
  }

  // Build closure: follow $ref chains in components/schemas
  const visited = new Set<string>()
  const toVisit = Array.from(referenced)

  while (toVisit.length > 0) {
    const schemaName = toVisit.pop()!
    if (visited.has(schemaName)) continue
    visited.add(schemaName)

    const schema = spec.components?.schemas?.[schemaName]
    if (!schema) continue

    // Extract dependencies from this schema
    const dependencies = getDependencies(schema)
    for (const dep of dependencies) {
      if (spec.components?.schemas?.[dep] && !visited.has(dep)) {
        referenced.add(dep)
        toVisit.push(dep)
      }
    }
  }

  return referenced
}
