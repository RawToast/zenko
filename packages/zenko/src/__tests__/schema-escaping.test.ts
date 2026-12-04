import * as fs from "fs"
import * as path from "path"

import { afterAll, describe, expect, test } from "bun:test"
import ts from "typescript"

import { generate, type GenerateOptions, type OpenAPISpec } from "../zenko"

type Parser = { safeParse: (value: unknown) => { success: boolean } }
type GeneratedModule = Record<string, Parser>

const spec = {
  openapi: "3.0.3",
  info: { title: "Test", version: "1.0.0" },
  paths: {
    "/items": {
      get: {
        operationId: "listItems",
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/Plain" },
                  nullable: true,
                },
              },
            },
          },
          "400": {
            description: "bad request",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/Extra" },
                  nullable: true,
                },
              },
            },
          },
        },
      },
    },
    "/count": {
      get: {
        operationId: "getCount",
        responses: {
          "200": {
            description: "ok",
            content: {
              "text/plain": { schema: { type: "integer", enum: [1, 2] } },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Item: {
        type: "object",
        required: ["name"],
        properties: {
          status: { type: "string", enum: ['say "hi"', "back\\slash"] },
          level: { type: "integer", enum: [1, 2, -3] },
          flag: { type: "boolean", enum: [true, false] },
          name: { type: "string", nullable: true },
          box: { $ref: "#/components/schemas/Box" },
          'quoted "key"': { type: "string" },
        },
      },
      Quote: { type: "string", enum: ['say "hi"', "back\\slash"] },
      Level: { type: "integer", enum: [1, 2, -3] },
      Box: {
        type: "object",
        nullable: true,
        properties: { size: { type: "number" } },
      },
      default: {
        type: "object",
        properties: { x: { type: "string" } },
      },
      string: { type: "string" },
      "report-1-day": { type: "string" },
      Tagged: {
        allOf: [
          { type: "object", properties: { id: { type: "integer" } } },
          {
            type: "object",
            nullable: true,
            properties: { tag: { type: "string" } },
          },
        ],
      },
      Plain: { type: "object", properties: { id: { type: "integer" } } },
      Extra: { type: "object", properties: { note: { type: "string" } } },
      Merged: {
        allOf: [
          { $ref: "#/components/schemas/Plain", nullable: true },
          { $ref: "#/components/schemas/Extra" },
        ],
      },
      Shape: { type: "object", enum: [{ key: 1 }, { key: 2 }] },
      Cat: {
        type: "object",
        nullable: true,
        required: ["kind"],
        properties: { kind: { type: "string", enum: ["cat"] } },
      },
      Dog: {
        type: "object",
        required: ["kind"],
        properties: { kind: { type: "string", enum: ["dog"] } },
      },
      Pet: {
        oneOf: [
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
        discriminator: { propertyName: "kind" },
      },
      NestedCat: { allOf: [{ $ref: "#/components/schemas/Cat" }] },
      NestedPet: {
        oneOf: [
          { $ref: "#/components/schemas/NestedCat" },
          { $ref: "#/components/schemas/Dog" },
        ],
        discriminator: { propertyName: "kind" },
      },
      State: { type: "string", nullable: true, enum: ["ready", null] },
      "Legacy-Status": { type: "integer" },
      LegacyStatus: { type: "string" },
      async: { type: "string" },
      int: { type: "integer" },
      _default: { type: "integer" },
      Refs: {
        type: "object",
        properties: {
          plain: { $ref: "#/components/schemas/_default" },
          reserved: { $ref: "#/components/schemas/default" },
        },
      },
    },
  },
} as unknown as OpenAPISpec

const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".generated-"))

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function writeGenerated(name: string, options?: GenerateOptions): string {
  const file = path.join(tempDir, `${name}.ts`)
  fs.writeFileSync(
    file,
    generate(spec, { types: { helpers: "inline" }, ...options })
  )
  return file
}

function typeErrors(file: string): string[] {
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  })
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
}

async function load(file: string): Promise<GeneratedModule> {
  return (await import(file)) as GeneratedModule
}

function parses(parser: Parser | undefined, value: unknown): boolean {
  if (!parser) throw new Error("schema was not exported")
  return parser.safeParse(value).success
}

describe("schema escaping and OpenAPI 3.0 nullable", () => {
  const file = writeGenerated("default-options")
  const openEnumFile = writeGenerated("open-enums", { openEnums: true })

  test("generated module typechecks", () => {
    expect(typeErrors(file)).toEqual([])
    expect(typeErrors(openEnumFile)).toEqual([])
  })

  test("string enum values keep their quotes and backslashes", async () => {
    const { Item, Quote } = await load(file)
    for (const parser of [Item, Quote]) {
      const wrap = (v: string) =>
        parser === Item ? { name: "a", status: v } : v
      expect(parses(parser, wrap('say "hi"'))).toBe(true)
      expect(parses(parser, wrap("back\\slash"))).toBe(true)
      expect(parses(parser, wrap("backslash"))).toBe(false)
    }
  })

  test("property names keep their quotes", async () => {
    const { Item } = await load(file)
    expect(parses(Item, { name: "a", 'quoted "key"': "b" })).toBe(true)
    expect(parses(Item, { name: "a", 'quoted "key"': 1 })).toBe(false)
  })

  test("open enums keep escaped known values", async () => {
    const { Quote } = await load(openEnumFile)
    expect(parses(Quote, 'say "hi"')).toBe(true)
    expect(parses(Quote, "anything else")).toBe(true)
  })

  test("open enums with a null member stay open", async () => {
    const { State } = await load(openEnumFile)
    expect(parses(State, "ready")).toBe(true)
    expect(parses(State, "future")).toBe(true)
    expect(parses(State, null)).toBe(true)
  })

  test("numeric and boolean enums validate the original values", async () => {
    const { Item, Level } = await load(file)
    expect(parses(Item, { name: "a", level: 1 })).toBe(true)
    expect(parses(Item, { name: "a", level: -3 })).toBe(true)
    expect(parses(Item, { name: "a", level: "1" })).toBe(false)
    expect(parses(Item, { name: "a", flag: false })).toBe(true)
    expect(parses(Item, { name: "a", flag: "false" })).toBe(false)
    expect(parses(Level, 2)).toBe(true)
    expect(parses(Level, 4)).toBe(false)
    expect(parses(Level, "2")).toBe(false)
  })

  test("nullable: true accepts null", async () => {
    const { Item, Box } = await load(file)
    expect(parses(Item, { name: null })).toBe(true)
    expect(parses(Item, { name: "a", box: null })).toBe(true)
    expect(parses(Item, { name: undefined })).toBe(false)
    expect(parses(Box, null)).toBe(true)
    expect(parses(Box, { size: 1 })).toBe(true)
  })

  test("allOf with a nullable part validates the intersection", async () => {
    const { Tagged } = await load(file)
    expect(parses(Tagged, { id: 1, tag: "a" })).toBe(true)
    expect(parses(Tagged, { id: "1" })).toBe(false)
    expect(parses(Tagged, null)).toBe(false)
  })

  test("$ref siblings are ignored, so allOf still merges", async () => {
    const { Merged } = await load(file)
    expect(parses(Merged, { id: 1, note: "n" })).toBe(true)
    expect(parses(Merged, { id: "1" })).toBe(false)
  })

  test("a nullable discriminated union option still validates", async () => {
    const { Pet, NestedPet } = await load(file)
    for (const parser of [Pet, NestedPet]) {
      expect(parses(parser, { kind: "cat" })).toBe(true)
      expect(parses(parser, { kind: "dog" })).toBe(true)
      expect(parses(parser, { kind: "bird" })).toBe(false)
    }
  })

  test("operation responses keep nullable and text enums", async () => {
    const generated = (await load(file)) as unknown as Record<
      string,
      { response: Parser; errors?: Record<string, Parser> }
    >
    expect(parses(generated["listItems"]?.response, null)).toBe(true)
    expect(parses(generated["listItems"]?.errors?.["badRequest"], null)).toBe(
      true
    )
    expect(parses(generated["listItems"]?.response, [{ id: 1 }])).toBe(true)
    expect(parses(generated["getCount"]?.response, "1")).toBe(true)
    expect(parses(generated["getCount"]?.response, "3")).toBe(false)
  })

  test("schema names become unique valid identifiers", async () => {
    const generated = await load(file)
    expect(parses(generated["__default"], { x: "a" })).toBe(true)
    expect(parses(generated["_default"], 7)).toBe(true)
    expect(parses(generated["_string"], "a")).toBe(true)
    expect(parses(generated["report_1Day"], "a")).toBe(true)
    expect(parses(generated["async"], "a")).toBe(true)
    expect(parses(generated["int"], 1)).toBe(true)
    expect(parses(generated["LegacyStatus"], "a")).toBe(true)
    expect(parses(generated["_LegacyStatus"], 1)).toBe(true)
    const { Refs } = generated
    expect(parses(Refs, { plain: 7, reserved: { x: "a" } })).toBe(true)
    expect(parses(Refs, { plain: "7" })).toBe(false)
  })
})
