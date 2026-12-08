export function topologicalSort(
  schemas: Record<string, any>,
  refSiblings = false
): string[] {
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const result: string[] = []

  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (visiting.has(name)) {
      // Circular dependency detected, just add it anyway
      return
    }

    visiting.add(name)

    // Find dependencies of this schema
    const schema = schemas[name]
    const dependencies = extractDependencies(schema, "validator", refSiblings)

    // Visit dependencies first
    for (const dep of dependencies) {
      if (schemas[dep]) {
        visit(dep)
      }
    }

    visiting.delete(name)
    visited.add(name)
    result.push(name)
  }

  // Visit all schemas
  for (const name of Object.keys(schemas)) {
    visit(name)
  }

  return result
}

// A mapping on a base object names its subtypes for selection, but only
// a discriminated oneOf emits references to the mapped validators.
export function discriminatorMappingRefs(
  schema: any,
  scope: "selection" | "validator"
): string[] {
  if (
    scope === "validator" &&
    !(Array.isArray(schema.oneOf) && schema.discriminator?.propertyName)
  ) {
    return []
  }
  return Object.values(schema.discriminator?.mapping ?? {}).filter(
    (ref): ref is string => typeof ref === "string"
  )
}

export function extractDependencies(
  schema: any,
  scope: "selection" | "validator" = "selection",
  refSiblings = false
): string[] {
  const dependencies: string[] = []

  const traverse = (obj: any): void => {
    if (typeof obj !== "object" || obj === null) return

    if (obj.$ref && typeof obj.$ref === "string") {
      const refName = extractRefName(obj.$ref)
      dependencies.push(refName)
      if (!refSiblings) return
    }

    if (Array.isArray(obj)) {
      obj.forEach(traverse)
    } else {
      for (const [key, child] of Object.entries(obj)) {
        if (key === "discriminator") {
          for (const ref of discriminatorMappingRefs(obj, scope)) {
            dependencies.push(extractRefName(ref))
          }
        }
        traverse(child)
      }
    }
  }

  traverse(schema)
  return [...new Set(dependencies)] // Remove duplicates
}

export function extractRefName(ref: string): string {
  const name = ref.split("/").pop() || "Unknown"
  // Strip .yml and .yaml extensions from external file refs
  return name.replace(/\.(yml|yaml)$/i, "")
}
