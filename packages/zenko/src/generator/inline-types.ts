import type { GeneratedNames } from "../utils/generated-names"
import {
  collectInlineRequestTypes,
  collectInlineResponseTypes,
} from "../utils/collect-inline-types"
import { textEnumSource } from "../utils/schema-utils"
import { generateZodSchema, isOpenEnum } from "../core/schema-generator"
import type { SchemaOptions } from "../core/schema-generator"
import type { Operation } from "../types/operation"
import type { OpenAPISpec } from "../zenko"

export function generateRequestTypes(
  output: string[],
  operations: Operation[],
  spec: OpenAPISpec,
  nameMap: Map<string, string>,
  schemaOptions: SchemaOptions,
  names: GeneratedNames
) {
  const requestTypesToGenerate = collectInlineRequestTypes(
    operations,
    spec,
    names
  )

  if (requestTypesToGenerate.size > 0) {
    output.push("// Generated Request Types")
    output.push("")

    for (const [typeName, schema] of requestTypesToGenerate) {
      const generatedSchema = generateZodSchema(
        typeName,
        schema,
        new Set(),
        schemaOptions,
        nameMap,
        spec.components?.schemas
      )
      output.push(generatedSchema)
      output.push("")
      output.push(`export type ${typeName} = z.infer<typeof ${typeName}>;`)
      output.push("")
    }
  }
}

export function generateResponseTypes(
  output: string[],
  operations: Operation[],
  spec: OpenAPISpec,
  nameMap: Map<string, string>,
  schemaOptions: SchemaOptions,
  names: GeneratedNames
) {
  const responseTypesToGenerate = collectInlineResponseTypes(
    operations,
    spec,
    names
  )

  if (responseTypesToGenerate.size > 0) {
    output.push("// Generated Response Types")
    output.push("")

    for (const [typeName, schema] of responseTypesToGenerate) {
      const source = nameMap.get(schema[textEnumSource])
      const open =
        source !== undefined && isOpenEnum(source, schemaOptions.openEnums)
      const generatedSchema = generateZodSchema(
        typeName,
        schema,
        new Set(),
        open ? { ...schemaOptions, openEnums: true } : schemaOptions,
        nameMap,
        spec.components?.schemas
      )
      output.push(generatedSchema)
      output.push("")
      output.push(`export type ${typeName} = z.infer<typeof ${typeName}>;`)
      output.push("")
    }
  }
}
