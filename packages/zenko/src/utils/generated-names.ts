import { buildSchemaNameMap, isUsableSchemaName } from "./property-name"
import { capitalize, toCamelCase } from "./string-utils"

/** One module namespace, shared by declarations and all their references. */
export class GeneratedNames {
  readonly schemas: Map<string, string>
  private readonly taken: Set<string>
  private readonly allocated = new Map<string, string>()

  constructor(componentNames: string[], reservedNames: Iterable<string>) {
    const reserved = new Set(reservedNames)
    this.schemas = buildSchemaNameMap(componentNames, reserved)
    this.taken = new Set([...reserved, ...this.schemas.values()])
  }

  private claim(
    key: readonly string[],
    preferred: string,
    collisionSuffix = ""
  ): string {
    const identity = JSON.stringify(key)
    const existing = this.allocated.get(identity)
    if (existing !== undefined) return existing
    let name = preferred.replace(/[^\p{ID_Continue}$\u200C\u200D]/gu, "_")
    while (!isUsableSchemaName(name)) name = `_${name}`
    while (this.taken.has(name)) {
      name = collisionSuffix ? `${name}${collisionSuffix}` : `_${name}`
    }
    this.taken.add(name)
    this.allocated.set(identity, name)
    return name
  }

  operation(id: string): string {
    return this.claim(["operation", id], toCamelCase(id))
  }

  operationType(id: string, suffix: string): string {
    const operation = this.operation(id)
    const preferred = `${capitalize(operation)}${suffix}`
    // TypeScript permits an operation's own value and type to share a name.
    if (preferred === operation) return operation
    return this.claim(["operationType", id], preferred)
  }

  inline(id: string, kind: string): string {
    return this.claim(
      ["inline", id, kind],
      `${capitalize(toCamelCase(id))}${kind}`
    )
  }

  inlineError(id: string, kind: string): string {
    return this.claim(
      ["error", id, kind],
      `${capitalize(toCamelCase(id))}${kind}`,
      "Body"
    )
  }

  enumKnown(schemaName: string): string {
    return this.claim(["enumKnown", schemaName], `${schemaName}Known`)
  }
}
