import { isUsableSchemaName } from "./property-name"

/** Compile complete validators once, preserving aliases to existing schemas. */
export function maybeCompileSchema(
  code: string,
  compileSchemas = false
): string {
  if (!compileSchemas || isUsableSchemaName(code)) return code
  return `z.compile(${code})`
}

/**
 * Converts a response/request type name into a Zod value expression for
 * operation object fields. TypeScript type keywords become Zod schemas
 * (e.g. "unknown" -> "z.unknown()"); named schemas pass through unchanged.
 * The "undefined" keyword is left as-is so empty error bodies stay `undefined`.
 */
export function toZodValueReference(
  typeName: string,
  compileSchemas = false
): string {
  const normalized = typeName.trim()
  if (normalized === "undefined") return "undefined"
  switch (normalized) {
    case "unknown":
    case "string":
    case "number":
    case "boolean":
    case "null":
    case "any":
    case "never":
    case "void":
    case "bigint":
      return maybeCompileSchema(`z.${normalized}()`, compileSchemas)
    default:
      return typeName
  }
}

/**
 * Maps a TypeScript type keyword to the corresponding Zod type constructor
 * name used in generated `OperationDefinition` type arguments.
 */
export function typeKeywordToZodType(typeName: string): string | undefined {
  switch (typeName) {
    case "string":
      return "z.ZodString"
    case "number":
      return "z.ZodNumber"
    case "boolean":
      return "z.ZodBoolean"
    case "unknown":
      return "z.ZodUnknown"
    case "any":
      return "z.ZodAny"
    case "null":
      return "z.ZodNull"
    case "never":
      return "z.ZodNever"
    case "void":
      return "z.ZodVoid"
    case "bigint":
      return "z.ZodBigInt"
    default:
      return undefined
  }
}
