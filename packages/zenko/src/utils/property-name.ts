import { toCamelCase } from "./string-utils"

/**
 * Checks if a string is a valid JavaScript identifier
 */
export function isValidJSIdentifier(name: string): boolean {
  // Check if name is empty
  if (!name) return false

  // Check if first character is valid (letter, underscore, or $)
  const firstChar = name.at(0)
  if (firstChar === undefined) return false
  if (!/[a-zA-Z_$]/.test(firstChar)) return false

  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) return false

  // Check if it's a reserved word
  const reservedWords = new Set([
    "abstract",
    "arguments",
    "await",
    "boolean",
    "break",
    "byte",
    "case",
    "catch",
    "char",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "double",
    "else",
    "enum",
    "eval",
    "export",
    "extends",
    "false",
    "final",
    "finally",
    "float",
    "for",
    "function",
    "goto",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "int",
    "interface",
    "let",
    "long",
    "native",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "short",
    "static",
    "super",
    "switch",
    "synchronized",
    "this",
    "throw",
    "throws",
    "transient",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "volatile",
    "while",
    "with",
    "yield",
    "async",
  ])

  return !reservedWords.has(name)
}

/**
 * Formats a property name for use in JavaScript/TypeScript object literals
 * Quotes the name if it's not a valid JavaScript identifier
 */
export function formatPropertyName(name: string): string {
  return isValidJSIdentifier(name) ? name : JSON.stringify(name)
}

/**
 * Reserved names that JavaScript still accepts as an export. 0.2.1 emitted
 * them unchanged, which ran but failed type-checking, so generated code
 * re-exports the renamed schema under the original name.
 */
export const runtimeExportableSchemaNames: ReadonlySet<string> = new Set([
  "any",
  "as",
  "bigint",
  "boolean",
  "never",
  "number",
  "object",
  "string",
  "symbol",
  "undefined",
  "unknown",
])

// Names TypeScript rejects as both a `const` and a `type` name in a module,
// plus `z`, which would shadow the zod import.
const reservedSchemaNames = new Set([
  "any",
  "arguments",
  "as",
  "await",
  "bigint",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "never",
  "new",
  "null",
  "number",
  "object",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "unknown",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "z",
])

function isUsableSchemaName(name: string): boolean {
  return (
    /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) && !reservedSchemaNames.has(name)
  )
}

/**
 * Maps each component schema name to a unique identifier usable as both a
 * `const` and a `type` name. Names that are already usable claim their
 * identifier first, then camelCased names that are usable. The rest have
 * invalid characters replaced with `_` and get `_` prefixes until they are
 * usable and unique.
 */
export function buildSchemaNameMap(names: string[]): Map<string, string> {
  const nameMap = new Map<string, string>()
  const taken = new Set<string>()
  const claim = (name: string, identifier: string) => {
    nameMap.set(name, identifier)
    taken.add(identifier)
  }

  for (const name of names) {
    if (isUsableSchemaName(name) && toCamelCase(name) === name) {
      claim(name, name)
    }
  }

  for (const name of names) {
    const identifier = toCamelCase(name)
    if (
      !nameMap.has(name) &&
      isUsableSchemaName(identifier) &&
      !taken.has(identifier)
    ) {
      claim(name, identifier)
    }
  }

  for (const name of names) {
    if (nameMap.has(name)) continue
    let identifier = toCamelCase(name).replace(/[^a-zA-Z0-9_$]/g, "_")
    while (!isUsableSchemaName(identifier) || taken.has(identifier)) {
      identifier = `_${identifier}`
    }
    claim(name, identifier)
  }

  return nameMap
}
