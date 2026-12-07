#!/usr/bin/env node

import * as fs from "fs"
import * as path from "path"
import { pathToFileURL } from "url"
import {
  generateWithMetadata,
  type OpenAPISpec,
  type TypesConfig,
  type EnumConfig,
  type SchemaVersion,
} from "./zenko.js"
import { generateTreatyModule } from "./treaty-generator.js"

const treatyWarning =
  "Warning: treaty generation is experimental and may change without notice."

type CliConfigEntry = {
  input: string
  output: string
  experimental?: {
    treaty?: { output: string }
  }
  strictDates?: boolean
  strictNumeric?: boolean
  dateTimeOffset?: boolean | string[]
  types?: TypesConfig
  operationIds?: string[]
  openEnums?: boolean | string[] | EnumConfig
  schemaVersion?: SchemaVersion
}

type CliConfigFile = {
  schemas: CliConfigEntry[]
  types?: TypesConfig
}

type ParsedArgs = {
  showHelp: boolean
  strictDates: boolean
  strictNumeric: boolean
  schemaVersion?: SchemaVersion
  configPath?: string
  positional: string[]
}

type ParsedWithCommand = ParsedArgs & {
  command: "generate" | "treaty"
}

function deriveCommand(parsed: ParsedArgs): ParsedWithCommand {
  if (parsed.positional[0] === "treaty") {
    return {
      ...parsed,
      command: "treaty",
      positional: parsed.positional.slice(1),
    }
  }
  return { ...parsed, command: "generate" }
}

async function main() {
  const args = process.argv.slice(2)
  const parsed = deriveCommand(parseArgs(args))

  if (parsed.showHelp) {
    printHelp()
    process.exit(0)
    return
  }

  try {
    if (parsed.command === "treaty") {
      if (parsed.configPath) {
        console.error("❌ Error: zenko treaty does not support --config")
        process.exit(1)
        return
      }
      if (parsed.positional.length !== 2) {
        printHelp()
        process.exit(1)
        return
      }
      const [inputFile, outputFile] = parsed.positional
      if (!inputFile || !outputFile) {
        printHelp()
        process.exit(1)
        return
      }
      console.warn(treatyWarning)
      await generateTreatySingle({ inputFile, outputFile })
      return
    }

    if (!parsed.configPath && parsed.positional.length === 0) {
      printHelp()
      process.exit(1)
      return
    }

    if (parsed.configPath) {
      await runFromConfig(parsed)
    } else {
      if (parsed.positional.length !== 2) {
        printHelp()
        process.exit(1)
        return
      }

      const [inputFile, outputFile] = parsed.positional
      if (!inputFile || !outputFile) {
        printHelp()
        process.exit(1)
        return
      }
      await generateSingle({
        inputFile,
        outputFile,
        strictDates: parsed.strictDates,
        strictNumeric: parsed.strictNumeric,
        schemaVersion: parsed.schemaVersion,
      })
    }
  } catch (error) {
    console.error("❌ Error:", error)
    process.exit(1)
  }
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    showHelp: false,
    strictDates: false,
    strictNumeric: false,
    positional: [],
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!

    if (arg === "-h" || arg === "--help") {
      parsed.showHelp = true
      continue
    }

    if (arg === "--strict-dates") {
      parsed.strictDates = true
      continue
    }

    if (arg === "--strict-numeric") {
      parsed.strictNumeric = true
      continue
    }

    if (arg === "--schema-version") {
      const next = args[index + 1]
      if (!next || !["auto", "oas2", "oas3"].includes(next)) {
        throw new Error("--schema-version requires auto, oas2, or oas3")
      }
      parsed.schemaVersion = next as SchemaVersion
      index += 1
      continue
    }

    if (arg === "--config" || arg === "-c") {
      const next = args[index + 1]
      if (!next) {
        throw new Error("--config flag requires a file path")
      }
      parsed.configPath = next
      index += 1
      continue
    }

    parsed.positional.push(arg)
  }

  return parsed
}

function printHelp() {
  console.log("Usage:")
  console.log("  zenko <input-file> <output-file> [options]")
  console.log("  zenko --config <config-file> [options]")
  console.log("")
  console.log("Options:")
  console.log("  -h, --help          Show this help message")
  console.log(
    "  --strict-dates      Use ISO datetime parsing (can be set per config entry)"
  )
  console.log(
    "  --strict-numeric    Preserve numeric min/max bounds (can be set per config entry)"
  )
  console.log(
    "  --schema-version    Swagger/OpenAPI version handling: auto, oas2, or oas3"
  )
  console.log(
    "  -c, --config        Path to config file (JSON, YAML, or JS module)"
  )
  console.log("")
  console.log("Config file format:")
  console.log(
    '  {"types"?: { emit?, helpers?, helpersOutput?, optionalType?, treeShake? }, "schemas": [{ input, output, strictDates?, strictNumeric?, dateTimeOffset?, schemaVersion?, types? }] }'
  )
}

async function generateTreatySingle(options: {
  inputFile: string
  outputFile: string
}) {
  const resolvedInput = path.resolve(options.inputFile)
  const resolvedOutput = path.resolve(options.outputFile)
  const importPath = relativeImportForTreaty(
    path.dirname(resolvedOutput),
    resolvedInput
  )
  const output = await generateTreatyModule({
    inputFile: resolvedInput,
    importPath,
  })

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true })
  fs.writeFileSync(resolvedOutput, output, { encoding: "utf8" })

  console.log(`✅ Generated treaty client in ${resolvedOutput}`)
}

function relativeImportForTreaty(outDir: string, inputPath: string): string {
  let rel = path.relative(outDir, inputPath).replace(/\\/g, "/")
  if (!rel.startsWith(".")) {
    rel = `./${rel}`
  }
  return rel.replace(/\.tsx?$/, "")
}

async function runFromConfig(parsed: ParsedArgs) {
  const configPath = parsed.configPath!
  const resolvedConfigPath = path.resolve(configPath)
  const config = await loadConfig(resolvedConfigPath)
  validateConfig(config)

  const baseDir = path.dirname(resolvedConfigPath)
  const baseTypesConfig = config.types

  if (config.schemas.some((entry) => entry.experimental?.treaty?.output)) {
    console.warn(treatyWarning)
  }

  for (const entry of config.schemas) {
    const inputFile = resolvePath(entry.input, baseDir)
    const outputFile = resolvePath(entry.output, baseDir)
    const typesConfig = resolveTypesConfig(baseTypesConfig, entry.types)
    await generateSingle({
      inputFile,
      outputFile,
      strictDates: entry.strictDates ?? parsed.strictDates,
      strictNumeric: entry.strictNumeric ?? parsed.strictNumeric,
      dateTimeOffset: entry.dateTimeOffset,
      typesConfig,
      operationIds: entry.operationIds,
      openEnums: entry.openEnums,
      schemaVersion: entry.schemaVersion,
    })

    if (entry.experimental?.treaty?.output) {
      const treatyFile = resolvePath(entry.experimental.treaty.output, baseDir)
      await generateTreatySingle({
        inputFile: outputFile,
        outputFile: treatyFile,
      })
    }
  }
}

async function loadConfig(filePath: string): Promise<unknown> {
  const extension = path.extname(filePath).toLowerCase()

  if (extension === ".json") {
    const content = fs.readFileSync(filePath, "utf8")
    return JSON.parse(content)
  }

  if (extension === ".yaml" || extension === ".yml") {
    const content = fs.readFileSync(filePath, "utf8")
    return Bun.YAML.parse(content)
  }

  const fileUrl = pathToFileURL(filePath).href
  const module = await import(fileUrl)
  return module.default ?? module.config ?? module
}

function validateConfig(config: unknown): asserts config is CliConfigFile {
  if (!config || typeof config !== "object") {
    throw new Error("Config file must export an object")
  }

  if (!Array.isArray((config as CliConfigFile).schemas)) {
    throw new Error("Config file must contain a 'schemas' array")
  }

  for (const entry of (config as CliConfigFile).schemas) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Each schema entry must be an object")
    }
    if ("treatyOutput" in entry) {
      throw new Error(
        "The treatyOutput config key was removed; use experimental.treaty.output instead"
      )
    }
    if (typeof entry.input !== "string" || typeof entry.output !== "string") {
      throw new Error("Each schema entry requires 'input' and 'output' paths")
    }
    if ("experimental" in entry && !isValidExperimental(entry.experimental)) {
      throw new Error("'experimental' must be { treaty?: { output: string } }")
    }
  }
}

function isValidExperimental(value: unknown): boolean {
  if (!isRecord(value)) return false
  const { treaty, ...unknownKeys } = value
  if (Object.keys(unknownKeys).length > 0) return false
  if (treaty === undefined) return true
  return (
    isRecord(treaty) &&
    typeof treaty.output === "string" &&
    treaty.output !== ""
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolvePath(filePath: string, baseDir: string): string {
  return path.isAbsolute(filePath) ? filePath : path.join(baseDir, filePath)
}

function resolveTypesConfig(
  baseConfig: TypesConfig | undefined,
  entryConfig: TypesConfig | undefined
): TypesConfig | undefined {
  if (!baseConfig && !entryConfig) return undefined
  return {
    ...baseConfig,
    ...entryConfig,
  }
}

async function generateSingle(options: {
  inputFile: string
  outputFile: string
  strictDates: boolean
  strictNumeric: boolean
  dateTimeOffset?: boolean | string[]
  typesConfig?: TypesConfig
  operationIds?: string[]
  openEnums?: boolean | string[] | EnumConfig
  schemaVersion?: SchemaVersion
}) {
  const {
    inputFile,
    outputFile,
    strictDates,
    strictNumeric,
    dateTimeOffset,
    typesConfig,
    operationIds,
    openEnums,
    schemaVersion,
  } = options
  const resolvedInput = path.resolve(inputFile)
  const resolvedOutput = path.resolve(outputFile)

  const spec = readSpec(resolvedInput)
  const result = generateWithMetadata(spec, {
    strictDates,
    strictNumeric,
    dateTimeOffset,
    types: typesConfig,
    operationIds,
    openEnums,
    schemaVersion,
  })

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true })
  fs.writeFileSync(resolvedOutput, result.output)

  console.log(`✅ Generated TypeScript types in ${resolvedOutput}`)
  console.log(`📄 Processed ${Object.keys(spec.paths || {}).length} paths`)
  if (spec.webhooks) {
    console.log(`🪝 Processed ${Object.keys(spec.webhooks).length} webhooks`)
  }

  // Write helper file if needed
  if (result.helperFile) {
    const helperPath = path.isAbsolute(result.helperFile.path)
      ? result.helperFile.path
      : path.resolve(path.dirname(resolvedOutput), result.helperFile.path)

    // Resolve both paths to absolute paths for comparison
    const absoluteResolvedOutput = path.resolve(resolvedOutput)
    const absoluteHelperPath = path.resolve(helperPath)

    // Check if helper file would overwrite the main output
    if (absoluteResolvedOutput === absoluteHelperPath) {
      console.warn(
        `⚠️  Skipping helper file generation: would overwrite main output at ${absoluteResolvedOutput}`
      )
      return
    }

    fs.mkdirSync(path.dirname(helperPath), { recursive: true })
    fs.writeFileSync(helperPath, result.helperFile.content, {
      encoding: "utf8",
    })

    console.log(`📦 Generated helper types in ${helperPath}`)
  }
}

function readSpec(filePath: string): OpenAPISpec {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Input file not found: ${filePath}`)
  }

  const content = fs.readFileSync(filePath, "utf8")

  if (filePath.endsWith(".yaml") || filePath.endsWith(".yml")) {
    return Bun.YAML.parse(content) as OpenAPISpec
  }

  return JSON.parse(content) as OpenAPISpec
}

main().catch((error) => {
  console.error("❌ Error:", error)
  process.exit(1)
})
