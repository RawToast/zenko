import { execFileSync } from "child_process"
import * as fs from "fs"
import * as path from "path"

import { afterAll, describe, expect, test } from "bun:test"
import type { ZodType } from "zod"

import { issue86JsonPath, schemaEdgeCasesYamlPath } from "@zenko/specs"

import { parseYaml } from "../utils/yaml"
import { generate, type GenerateOptions, type OpenAPISpec } from "../zenko"

type Parser = Pick<ZodType, "safeParse">
type GeneratedModule = Record<string, Parser>

const spec = parseYaml(
  fs.readFileSync(schemaEdgeCasesYamlPath, "utf8")
) as OpenAPISpec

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

function expectTypecheck(file: string): void {
  const { exitCode, stdout, stderr } = Bun.spawnSync([
    process.execPath,
    "run",
    "tsrs",
    "--ignoreConfig",
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--target",
    "esnext",
    "--module",
    "esnext",
    "--moduleResolution",
    "bundler",
    file,
  ])
  expect(exitCode, stdout.toString() + stderr.toString()).toBe(0)
}

async function load(file: string): Promise<GeneratedModule> {
  return (await import(file)) as GeneratedModule
}

function parses(parser: Parser | undefined, value: unknown): boolean {
  if (!parser) throw new Error("schema was not exported")
  return parser.safeParse(value).success
}

describe("issue #86 spec through the CLI", () => {
  const file = path.join(tempDir, "issue-86.ts")
  execFileSync("bun", [
    "run",
    path.join(import.meta.dir, "../cli.ts"),
    issue86JsonPath,
    file,
  ])

  test("generated file typechecks", () => {
    expectTypecheck(file)
  })

  test("validates the values from the issue", async () => {
    const generated = await load(file)
    const { Item } = generated
    expect(parses(Item, { name: "a", level: 1 })).toBe(true)
    expect(parses(Item, { name: "a", level: "1" })).toBe(false)
    expect(parses(Item, { name: null })).toBe(true)
    expect(parses(Item, { name: "a", status: 'say "hi"' })).toBe(true)
    expect(parses(Item, { name: "a", status: "back\\slash" })).toBe(true)
    expect(parses(generated["_default"], { x: "a" })).toBe(true)
  })
})

describe("schema escaping and OpenAPI 3.0 nullable", () => {
  const file = writeGenerated("default-options")
  const openEnumFile = writeGenerated("open-enums", { openEnums: true })

  test("generated module typechecks", () => {
    expectTypecheck(file)
    expectTypecheck(openEnumFile)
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
    expect(
      (State as unknown as { parse: (v: unknown) => unknown }).parse("null")
    ).toBe("null")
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

  test("allOf with a nullable part keeps merge semantics", async () => {
    const { MergedDefaults } = await load(file)
    const result = MergedDefaults?.safeParse({}) as {
      success: boolean
      data?: unknown
    }
    expect(result.success).toBe(true)
    expect(result.data).toEqual({ name: "second" })
    expect(parses(MergedDefaults, null)).toBe(false)
  })

  test("nested nullable allOf parts merge", async () => {
    const { ChainC, AliasMerged, SelfNullableMerged, SingleAnyMerged } =
      await load(file)
    expect(parses(ChainC, { a: "x", b: "y", c: "z" })).toBe(true)
    expect(parses(ChainC, null)).toBe(false)
    expect(parses(AliasMerged, { a: "x", d: "w" })).toBe(true)
    expect(parses(SelfNullableMerged, { i: "a", j: "b", k: "c" })).toBe(true)
    expect(parses(SingleAnyMerged, { p: "a", q: "b" })).toBe(true)
  })

  test("intersections admit null when every part does", async () => {
    const { NullableIntersection, NullableEnumIntersection } = await load(file)
    expect(parses(NullableIntersection, null)).toBe(true)
    expect(parses(NullableIntersection, "a")).toBe(true)
    expect(parses(NullableEnumIntersection, null)).toBe(true)
    expect(parses(NullableEnumIntersection, "a")).toBe(true)
    expect(parses(NullableEnumIntersection, "b")).toBe(false)
  })

  test("refinements survive an outer nullable", async () => {
    const { NotDenied } = await load(file)
    expect(parses(NotDenied, "allow")).toBe(true)
    expect(parses(NotDenied, null)).toBe(true)
    expect(parses(NotDenied, "deny")).toBe(false)
    const { Allowed } = await load(file)
    expect(parses(Allowed, { status: "allowed" })).toBe(true)
    expect(parses(Allowed, null)).toBe(true)
    expect(parses(Allowed, { status: "denied" })).toBe(false)
    const { Account } = await load(file)
    expect(parses(Account, { id: "1", status: "allowed" })).toBe(true)
    expect(parses(Account, { id: "1", status: "denied" })).toBe(false)
    expect(parses(Account, null)).toBe(false)
  })

  test("$ref siblings are ignored, so allOf still merges", async () => {
    const { Merged } = await load(file)
    expect(parses(Merged, { id: 1, note: "n" })).toBe(true)
    expect(parses(Merged, { id: "1" })).toBe(false)
  })

  test("a nullable discriminated union option still validates", async () => {
    const generated = await load(file)
    const unions = [
      "Pet",
      "NestedPet",
      "InheritedPet",
      "ShapePet",
      "SingleShapePet",
    ]
    for (const parser of unions.map((name) => generated[name])) {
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
    expect(parses(generated["getPermissions"]?.response, "read,write")).toBe(
      true
    )
    expect(parses(generated["getReadiness"]?.response, "null")).toBe(true)
  })

  test("schema names become unique valid identifiers", async () => {
    const generated = await load(file)
    expect(parses(generated["__default"], { x: "a" })).toBe(true)
    expect(parses(generated["_default"], 7)).toBe(true)
    expect(parses(generated["_string"], "a")).toBe(true)
    expect(parses(generated["report1Day"], "a")).toBe(true)
    expect(parses(generated["async"], "a")).toBe(true)
    expect(parses(generated["int"], 1)).toBe(true)
    expect(parses(generated["LegacyStatus"], "a")).toBe(true)
    expect(parses(generated["_LegacyStatus"], 1)).toBe(true)
    const { Refs } = generated
    expect(parses(Refs, { plain: 7, reserved: { x: "a" } })).toBe(true)
    expect(parses(Refs, { plain: "7" })).toBe(false)
  })

  test("the nullable helper keeps public names", async () => {
    const generated = await load(file)
    expect(parses(generated["stripNullable"], "a")).toBe(true)
    expect(parses(generated["StripNullable"], 1)).toBe(true)
    expect(generated["_stripNullable"]).toHaveProperty("path")
    expect(parses(generated["JobParameters"], { p: "a", job: "b" })).toBe(true)
  })
})

function generateInline(
  name: string,
  schemas: Record<string, unknown>,
  openapi = "3.0.3",
  options?: GenerateOptions
): string {
  const file = path.join(tempDir, `${name}.ts`)
  const inlineSpec = {
    openapi,
    info: { title: name, version: "1.0.0" },
    paths: {},
    components: { schemas },
  } as unknown as OpenAPISpec
  fs.writeFileSync(file, generate(inlineSpec, options))
  return file
}

describe("inline specs", () => {
  test("a false allOf part keeps its 0.2.1 output", async () => {
    const file = generateInline(
      "false-part",
      { FalseFirst: { allOf: [false, { type: "number" }] } },
      "3.1.0"
    )
    const { FalseFirst } = await load(file)
    expect(parses(FalseFirst, 1)).toBe(true)
    expect(parses(FalseFirst, {})).toBe(false)
  })

  test("spec strings never declare the nullable helper", () => {
    const file = generateInline("helper-literal", {
      Literal: { type: "string", enum: ["stripNullable(x)"] },
    })
    expect(fs.readFileSync(file, "utf8")).not.toContain("function ")
  })

  test("open enums keep 0.2.1 strings and real literals", async () => {
    const file = generateInline(
      "mixed-open",
      {
        Retry: { enum: [false, "linear", null] },
        Status: { enum: ["ready", 1] },
        Shape: { enum: ["inherit", { enabled: false }, ["read", "write"]] },
        Count: { enum: [1, 2] },
        HttpStatus: {
          type: "integer",
          enum: Array.from({ length: 64 }, (_, i) => 200 + i),
        },
      },
      "3.1.0",
      { openEnums: ["Retry", "Status", "Shape", "Count", "HttpStatus"] }
    )
    expectTypecheck(file)
    const { Retry, Status, Shape, Count, HttpStatus } = (await load(
      file
    )) as unknown as Record<string, { parse: (value: unknown) => unknown }>
    expect(Retry?.parse(false)).toBe(false)
    expect(Retry?.parse(null)).toBe(null)
    expect(Retry?.parse("linear")).toBe("linear")
    expect(Retry?.parse("jitter")).toBe("Unknown:jitter")
    expect(Status?.parse(1)).toBe(1)
    expect(Status?.parse("future")).toBe("Unknown:future")
    expect(Shape?.parse("inherit")).toBe("inherit")
    expect(Shape?.parse("read")).toBe("Unknown:read")
    expect(Shape?.parse({ enabled: false })).toEqual({ enabled: false })
    expect(Shape?.parse(["read", "write"])).toEqual(["read", "write"])
    expect(Shape?.parse("[object Object]")).toBe("[object Object]")
    expect(Shape?.parse("read,write")).toBe("read,write")
    expect(() => Shape?.parse({ enabled: true })).toThrow()
    expect(Retry?.parse("false")).toBe("false")
    expect(Status?.parse("1")).toBe("1")
    expect(Count?.parse(2)).toBe(2)
    expect(Count?.parse("2")).toBe("2")
    expect(Count?.parse("9")).toBe("Unknown:9")
    expect(HttpStatus?.parse(263)).toBe(263)
    expect(HttpStatus?.parse("999")).toBe("Unknown:999")
  })

  test("structured enum members match their real values", async () => {
    const policy = {
      type: ["string", "object"],
      properties: { seconds: { type: "integer" } },
      enum: ["inherit", { seconds: 30 }, { seconds: 60 }],
    }
    const file = generateInline(
      "mixed-closed",
      {
        CachePolicy: policy,
        Access: { enum: ["inherit", ["read"], ["read", "write"]] },
        Limit: { enum: [1, { max: 2 }] },
        Settings: { type: "object", properties: { policy } },
        Nested: { enum: [{ "a-b": [1, null, {}], c: [] }] },
      },
      "3.1.0"
    )
    fs.appendFileSync(
      file,
      [
        "",
        "export const policy: CachePolicy = { seconds: 30 };",
        'export const access: Access = ["read", "write"];',
        "// @ts-expect-error the 0.2.1 string is not a member",
        'export const legacy: Access = "read,write";',
        "",
      ].join("\n")
    )
    expectTypecheck(file)
    const { CachePolicy, Access, Limit, Settings, Nested } = await load(file)
    expect(parses(CachePolicy, "inherit")).toBe(true)
    expect(parses(CachePolicy, { seconds: 30 })).toBe(true)
    expect(parses(CachePolicy, "[object Object]")).toBe(false)
    expect(parses(CachePolicy, { seconds: 45 })).toBe(false)
    expect(parses(CachePolicy, { seconds: 30, extra: true })).toBe(false)
    expect(parses(Access, ["read"])).toBe(true)
    expect(parses(Access, ["read", "write"])).toBe(true)
    expect(parses(Access, "read,write")).toBe(false)
    expect(parses(Access, ["write", "read"])).toBe(false)
    expect(parses(Access, ["read", "write", "admin"])).toBe(false)
    expect(parses(Limit, 1)).toBe(true)
    expect(parses(Limit, { max: 2 })).toBe(true)
    expect(parses(Limit, "1")).toBe(false)
    expect(parses(Settings, { policy: { seconds: 60 } })).toBe(true)
    expect(parses(Settings, { policy: { seconds: 45 } })).toBe(false)
    expect(parses(Nested, { "a-b": [1, null, {}], c: [] })).toBe(true)
    expect(parses(Nested, { "a-b": [1, null, { x: 1 }], c: [] })).toBe(false)
  })

  test("inline enums and consts match their real values", async () => {
    const file = generateInline("inline-enums", {
      Wrapper: {
        type: "object",
        properties: {
          mode: { enum: [{ seconds: 30 }, { seconds: 60 }] },
          level: { enum: [1] },
          scope: { enum: [["read", "write"]] },
          limit: { enum: [{ max: 2 }] },
          fixed: { const: { max: 2 } },
        },
        required: ["mode"],
      },
      Fixed: {
        type: "object",
        properties: { max: { type: "integer" } },
        const: { max: 2 },
      },
      Agreed: {
        const: { max: 2 },
        allOf: [{ type: "object", properties: { max: { type: "integer" } } }],
      },
      Conflict: { const: "bad", allOf: [{ enum: ["good"] }] },
      EnumSibling: { const: { max: 2 }, enum: [{ max: 1 }] },
      RefSibling: { const: "a", $ref: "#/components/schemas/Letter" },
      Letter: { type: "string", enum: ["x"] },
      PrimitiveObject: { type: "object", const: "a" },
      Plain: { type: "object", properties: { key: { type: "string" } } },
      RefShape: {
        $ref: "#/components/schemas/Plain",
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        const: { key: "k" },
      },
    })
    fs.appendFileSync(
      file,
      [
        "",
        'export const scope: Wrapper["scope"] = ["read", "write"];',
        "// @ts-expect-error a one-member array enum is the whole array",
        'export const item: Wrapper["scope"] = "write";',
        "",
      ].join("\n")
    )
    expectTypecheck(file)
    const {
      Wrapper,
      Fixed,
      Agreed,
      Conflict,
      EnumSibling,
      RefSibling,
      PrimitiveObject,
      RefShape,
    } = await load(file)
    const mode = { seconds: 30 }
    expect(
      parses(Wrapper, {
        mode,
        level: 1,
        scope: ["read", "write"],
        limit: { max: 2 },
        fixed: { max: 2 },
      })
    ).toBe(true)
    expect(parses(Wrapper, { mode: "[object Object]" })).toBe(false)
    expect(parses(Wrapper, { mode, level: "1" })).toBe(false)
    expect(parses(Wrapper, { mode, scope: "write" })).toBe(false)
    expect(parses(Wrapper, { mode, limit: "[object Object]" })).toBe(false)
    expect(parses(Wrapper, { mode, fixed: { max: 3 } })).toBe(false)
    expect(parses(Fixed, { max: 2 })).toBe(true)
    expect(parses(Fixed, { max: 3 })).toBe(false)
    expect(parses(Agreed, { max: 2 })).toBe(true)
    expect(parses(Agreed, { max: 3 })).toBe(false)
    expect(parses(Agreed, { max: 2, extra: 1 })).toBe(false)
    expect(parses(Conflict, "bad")).toBe(false)
    expect(parses(Conflict, "good")).toBe(false)
    expect(parses(EnumSibling, { max: 2 })).toBe(false)
    expect(parses(RefSibling, "a")).toBe(false)
    expect(parses(PrimitiveObject, "a")).toBe(false)
    expect(parses(RefShape, {})).toBe(false)
  })

  test("an empty open enum accepts every string as unknown", async () => {
    const file = generateInline(
      "empty-open",
      { Upcoming: { type: "string", enum: [] } },
      "3.0.3",
      { openEnums: true }
    )
    fs.appendFileSync(
      file,
      "\nexport const known: readonly string[] = Upcoming.options[0].options;\n"
    )
    expectTypecheck(file)
    const { Upcoming } = (await load(file)) as unknown as Record<
      string,
      { parse: (value: unknown) => unknown }
    >
    expect(Upcoming?.parse("draft")).toBe("Unknown:draft")
  })

  test("open enums keep the 0.2.1 option order", async () => {
    const file = generateInline(
      "open-order",
      { Count: { enum: [1, 2] } },
      "3.1.0",
      { openEnums: true }
    )
    fs.appendFileSync(
      file,
      '\nexport const draft: string = Count.options[1].parse("draft");\n'
    )
    expectTypecheck(file)
    const { draft } = (await load(file)) as unknown as { draft: string }
    expect(draft).toBe("Unknown:draft")
  })

  for (const [optionalType, expected] of [
    ["optional", { name: null, choice: null, status: null, payload: null }],
    [
      "nullish",
      {
        name: null,
        tags: null,
        choice: null,
        status: null,
        meta: null,
        payload: null,
      },
    ],
  ] as const) {
    test(`null defaults apply only where the field accepts null (${optionalType})`, async () => {
      const file = generateInline(
        `null-defaults-${optionalType}`,
        {
          Nickname: { type: "string", nullable: true },
          Profile: {
            type: "object",
            properties: {
              name: {
                allOf: [{ $ref: "#/components/schemas/Nickname" }],
                default: null,
              },
              tags: {
                type: "array",
                items: { type: "string", nullable: true },
                default: null,
              },
              choice: {
                anyOf: [
                  { type: "string", nullable: true },
                  { type: "integer" },
                ],
                default: null,
              },
              status: { enum: ["on", 1, null], default: null },
              payload: { default: null },
              meta: {
                type: "object",
                properties: { note: { type: "string", nullable: true } },
                default: null,
              },
            },
          },
        },
        "3.0.3",
        { types: { optionalType } }
      )
      expectTypecheck(file)
      const { Profile } = (await load(file)) as unknown as Record<
        string,
        { parse: (value: unknown) => unknown }
      >
      expect(Profile?.parse({})).toEqual(expected)
    })
  }

  test("3.1 null defaults apply where the validator accepts null", async () => {
    const file = generateInline(
      "null-defaults-3-1",
      {
        NullValue: { type: "null" },
        NullLiteral: { const: null },
        Answer: { type: ["string", "null"], const: "yes" },
        Maybe: { anyOf: [{ type: "string" }, { type: "null" }] },
        Box: {
          type: "object",
          properties: {
            typed: {
              allOf: [{ $ref: "#/components/schemas/NullValue" }],
              default: null,
            },
            literal: {
              allOf: [{ $ref: "#/components/schemas/NullLiteral" }],
              default: null,
            },
            maybe: {
              allOf: [{ $ref: "#/components/schemas/Maybe" }],
              default: null,
            },
            nonEmpty: {
              type: ["string", "null"],
              not: { type: "string", maxLength: 0 },
              default: null,
            },
            union: { type: ["string", "null"], default: null },
            refined: {
              type: ["string", "null"],
              not: { const: "" },
              default: null,
            },
            both: {
              type: ["string", "null"],
              allOf: [
                { type: ["string", "null"] },
                { type: ["string", "null"], minLength: 1 },
              ],
              default: null,
            },
            answer: { $ref: "#/components/schemas/Answer", default: null },
          },
        },
      },
      "3.1.0"
    )
    expectTypecheck(file)
    const { Box } = (await load(file)) as unknown as Record<
      string,
      { parse: (value: unknown) => unknown }
    >
    const defaults = {
      typed: null,
      literal: null,
      maybe: null,
      nonEmpty: null,
      union: null,
      refined: null,
      both: null,
    }
    expect(Box?.parse({})).toEqual(defaults)
    expect(Box?.parse(defaults)).toEqual(defaults)
  })

  test("null defaults follow the dictionary and literal validators", async () => {
    const entries = { type: "object", additionalProperties: { type: "null" } }
    const literal = { enum: [[null, "ok"]] }
    const file = generateInline("dictionary-and-literal-defaults", {
      Box: {
        type: "object",
        properties: {
          map: { ...entries, default: null },
          nullableMap: { ...entries, nullable: true, default: null },
          literal: { ...literal, default: null },
          excluded: { not: literal, default: null },
        },
      },
    })
    expectTypecheck(file)
    const { Box } = await load(file)
    const defaults = { nullableMap: null, excluded: null }
    expect(Box?.safeParse({})).toEqual({ success: true, data: defaults })
    expect(parses(Box, defaults)).toBe(true)
    expect(parses(Box, { map: { key: null } })).toBe(true)
    expect(parses(Box, { map: null })).toBe(false)
    expect(parses(Box, { literal: null })).toBe(false)
    expect(parses(Box, { literal: [null, "ok"] })).toBe(true)
    expect(parses(Box, { excluded: [null, "ok"] })).toBe(false)
  })

  test("defaults the validator rejects are not applied", async () => {
    const sort = { allOf: [{ $ref: "#/components/schemas/Sort" }] }
    const mode = {
      type: "object",
      required: ["mode"],
      properties: { mode: { enum: ["on", "off"] } },
    }
    const file = generateInline(
      "rejected-defaults",
      {
        Sort: { type: "string", enum: ["asc", "desc"] },
        Option: { type: "object", properties: { kind: { type: "string" } } },
        AnyOption: {
          anyOf: [{ type: "object", properties: { kind: { type: "string" } } }],
        },
        OneOption: {
          oneOf: [{ type: "object", properties: { kind: { type: "string" } } }],
        },
        Choice: {
          oneOf: [
            { $ref: "#/components/schemas/Option" },
            { $ref: "#/components/schemas/AnyOption" },
            { $ref: "#/components/schemas/OneOption" },
          ],
          discriminator: { propertyName: "kind" },
        },
        Box: {
          type: "object",
          properties: {
            enumOk: { enum: ["a", "b"], default: "a" },
            enumBad: { enum: ["a", "b"], default: "c" },
            constBad: { const: "a", default: "b" },
            objectConstOk: { const: { a: 1 }, default: { a: 1 } },
            objectConstBad: { const: { a: 1 }, default: { a: 2 } },
            refOk: { ...sort, default: "asc" },
            refBad: { ...sort, default: "ASC" },
            typeBad: { type: "integer", default: "10" },
            fractionBad: { type: "integer", default: 1.5 },
            itemsBad: {
              type: "array",
              items: { enum: ["x"] },
              default: ["y"],
            },
            nestedOk: { ...mode, default: { mode: "on" } },
            nestedBad: { ...mode, default: { mode: "auto" } },
            nestedMissing: { ...mode, default: {} },
            nullChild: {
              type: "object",
              properties: { inner: { type: "null", default: null } },
              default: {},
            },
            optionOk: {
              $ref: "#/components/schemas/Option",
              default: { kind: "x" },
            },
            optionMissing: {
              $ref: "#/components/schemas/Option",
              default: {},
            },
            anyOptionOk: {
              $ref: "#/components/schemas/AnyOption",
              default: { kind: "x" },
            },
            anyOptionMissing: {
              $ref: "#/components/schemas/AnyOption",
              default: {},
            },
            oneOptionMissing: {
              $ref: "#/components/schemas/OneOption",
              default: {},
            },
            shapeBad: {
              properties: { a: { type: "string" } },
              default: ["a"],
            },
            unionOk: {
              anyOf: [{ type: "string" }, { type: "integer" }],
              default: 5,
            },
          },
        },
      },
      "3.1.0"
    )
    expectTypecheck(file)
    const { Box } = await load(file)
    expect(Box?.safeParse({})).toEqual({
      success: true,
      data: {
        enumOk: "a",
        objectConstOk: { a: 1 },
        refOk: "asc",
        nestedOk: { mode: "on" },
        optionOk: { kind: "x" },
        anyOptionOk: { kind: "x" },
        unionOk: 5,
      },
    })
  })

  test("defaults the emitted validator accepts are kept", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    const kind = (value?: string) => ({
      type: "object",
      required: ["kind"],
      properties: { kind: value ? { const: value } : { type: "string" } },
    })
    const pet = {
      oneOf: [ref("Cat"), ref("Dog")],
      discriminator: {
        propertyName: "kind",
        mapping: { kitten: "#/components/schemas/Cat" },
      },
    }
    const file = generateInline(
      "accepted-defaults",
      {
        Cat: kind("cat"),
        Dog: kind("dog"),
        Count: { type: "integer", enum: [1, 2] },
        Pinned: { enum: ["a", "b"], const: "a" },
        Optional: { type: "object", properties: { key: { type: "string" } } },
        RequiresKey: { type: "object", required: ["key"] },
        Combined: { allOf: [ref("Optional"), ref("RequiresKey")] },
        Box: {
          type: "object",
          properties: {
            mapped: { ...pet, default: { kind: "kitten" } },
            unmapped: { ...pet, default: { kind: "lion" } },
            openLegacy: { allOf: [ref("Count")], default: "1" },
            openUnknown: { allOf: [ref("Count")], default: "Unknown:3" },
            openBad: { allOf: [ref("Count")], default: true },
            namedEnum: { allOf: [ref("Pinned")], default: "b" },
            anyOfWins: {
              type: "string",
              anyOf: [{ type: "integer" }],
              default: 1,
            },
            overridden: {
              allOf: [
                { type: "object", properties: { x: { default: "a" } } },
                { type: "object", properties: { x: { type: "string" } } },
              ],
              default: {},
            },
            requiredByPart: {
              allOf: [
                { type: "object", properties: { key: { type: "string" } } },
                { type: "object", required: ["key"] },
              ],
              default: {},
            },
            skippedChild: {
              type: "object",
              properties: { inner: { type: "string", default: null } },
              default: {},
            },
            combined: { ...ref("Combined"), default: {} },
          },
        },
      },
      "3.1.0",
      { openEnums: ["Count"] }
    )
    expectTypecheck(file)
    const { Box } = await load(file)
    expect(Box?.safeParse({})).toEqual({
      success: true,
      data: {
        mapped: { kind: "kitten" },
        openLegacy: "1",
        openUnknown: "Unknown:3",
        namedEnum: "b",
        anyOfWins: 1,
        overridden: {},
        skippedChild: {},
        combined: {},
      },
    })
  })

  test("defaults in recursive schemas follow the emitted validators", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    const file = generateInline(
      "recursive-defaults",
      {
        Node: {
          type: "object",
          properties: {
            child: {
              anyOf: [
                { type: "null" },
                {
                  type: "object",
                  properties: { parent: { ...ref("Node"), default: {} } },
                },
              ],
              default: null,
            },
          },
        },
        Other: {
          anyOf: [
            { type: "null" },
            { type: "object", properties: { item: ref("Item") } },
          ],
        },
        Item: {
          type: "object",
          properties: { child: { ...ref("Other"), default: null } },
        },
        Holder: {
          type: "object",
          properties: { item: { ...ref("Item"), default: {} } },
        },
        Required: {
          type: "object",
          required: ["x"],
          properties: { x: { type: "string" } },
        },
        Linked: {
          type: "object",
          properties: { x: { type: "string" }, box: ref("Box") },
        },
        Box: {
          type: "object",
          properties: {
            item: { allOf: [ref("Required"), ref("Linked")], default: {} },
          },
        },
      },
      "3.1.0"
    )
    expectTypecheck(file)
    const { Node, Item, Holder, Box } = await load(file)
    expect(Node?.safeParse({})).toEqual({
      success: true,
      data: { child: null },
    })
    // Item is emitted before Other, so its null default is not applied.
    expect(Item?.safeParse({})).toEqual({ success: true, data: {} })
    expect(Holder?.safeParse({})).toEqual({ success: true, data: { item: {} } })
    // Linked refers back to Box, so the allOf is an intersection and `x`
    // stays required.
    expect(Box?.safeParse({})).toEqual({ success: true, data: {} })
  })

  test("a shared allOf keeps each component's merge decision", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    // One object in two places, as a YAML anchor produces.
    const shared = { allOf: [ref("Required"), ref("Linked")] }
    const file = generateInline(
      "shared-allof",
      {
        Required: {
          type: "object",
          required: ["x"],
          properties: { x: { type: "string" } },
        },
        Linked: {
          type: "object",
          properties: { x: { type: "string" }, box: ref("Box") },
        },
        Box: { type: "object", properties: { item: shared } },
        Other: { type: "object", properties: { item: shared } },
        Holder: {
          type: "object",
          properties: { box: { ...ref("Box"), default: { item: {} } } },
        },
      },
      "3.1.0"
    )
    expectTypecheck(file)
    const { Holder } = await load(file)
    // Box intersects the parts, so `x` stays required and the default is
    // dropped.
    expect(Holder?.safeParse({})).toEqual({ success: true, data: {} })
  })

  test("a shared property keeps each component's default decision", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    // One object in two places, as a YAML anchor produces.
    const shared = { ...ref("Node"), default: {} }
    const file = generateInline(
      "shared-property",
      {
        Node: {
          type: "object",
          properties: {
            q: { ...ref("NullValue"), default: null },
            link: ref("Early"),
          },
        },
        NullValue: { type: "null" },
        Early: { type: "object", properties: { p: shared } },
        Late: { type: "object", properties: { p: shared } },
        Holder: {
          type: "object",
          properties: { value: { ...ref("Early"), default: {} } },
        },
      },
      "3.1.0"
    )
    expectTypecheck(file)
    const { Holder } = await load(file)
    // Early applies its default for `p`, so `{}` lacks a key its output
    // requires and the outer default is dropped.
    expect(Holder?.safeParse({})).toEqual({ success: true, data: {} })
  })

  test("an allOf reads a referenced part's defaults from that component", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    const empty = { type: "object", properties: {} }
    const file = generateInline("allof-ref-default", {
      A: {
        type: "object",
        properties: {
          x: { type: "string", default: "x" },
          inner: { allOf: [ref("Leaf")], default: {} },
        },
      },
      Leaf: {
        type: "object",
        properties: { y: { type: "string", default: "y" } },
      },
      B: {
        type: "object",
        properties: {
          one: { allOf: [ref("A")], default: {} },
          two: { allOf: [ref("A"), empty], default: {} },
          kept: { allOf: [ref("A"), empty], default: { x: "x" } },
        },
      },
    })
    expectTypecheck(file)
    const { B } = await load(file)
    // `A` applies its default for `x`, so `{}` lacks a key its output requires
    // and is dropped. `inner` drops its own default, so it stays optional.
    expect(B?.safeParse({})).toEqual({
      success: true,
      data: { kept: { x: "x" } },
    })
  })

  test("Swagger 2 x-nullable accepts null", async () => {
    const file = path.join(tempDir, "swagger-x-nullable.ts")
    const swagger = {
      swagger: "2.0",
      info: { title: "x-nullable", version: "1.0.0" },
      paths: {
        "/code": {
          get: {
            operationId: "getCode",
            produces: ["text/plain"],
            responses: {
              "200": {
                description: "ok",
                schema: { $ref: "#/definitions/Code", "x-nullable": true },
              },
            },
          },
        },
      },
      definitions: {
        Owner: { type: "object", properties: { id: { type: "integer" } } },
        Code: { type: "string", enum: ["a", "b"] },
        Literal: { enum: [{ "x-nullable": true }] },
        Pet: {
          type: "object",
          required: ["name", "owner", "tag"],
          properties: {
            name: { type: "string", "x-nullable": true },
            owner: { $ref: "#/definitions/Owner", "x-nullable": true },
            tag: { type: "string", "x-nullable": false },
            code: {
              $ref: "#/definitions/Code",
              "x-nullable": true,
              default: "a",
            },
            "x-nullable": { type: "boolean" },
            flags: {
              type: "object",
              properties: { "x-nullable": { type: "boolean" } },
              default: { "x-nullable": true },
            },
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(swagger))
    expectTypecheck(file)
    const { Pet, Literal } = await load(file)
    const { getCode } = (await import(file)) as {
      getCode: { response: Parser }
    }
    // A text body keeps the reference, so x-nullable does not apply there.
    expect(parses(getCode.response, "a")).toBe(true)
    expect(parses(getCode.response, "c")).toBe(false)
    expect(parses(Literal, { "x-nullable": true })).toBe(true)
    expect(parses(Literal, { nullable: true })).toBe(false)
    expect(
      Pet?.safeParse({ name: null, owner: null, tag: "a", "x-nullable": true })
    ).toEqual({
      success: true,
      data: {
        name: null,
        owner: null,
        tag: "a",
        code: "a",
        "x-nullable": true,
        flags: { "x-nullable": true },
      },
    })
    expect(parses(Pet, { name: "a", owner: null, tag: "a", code: null })).toBe(
      true
    )
    expect(parses(Pet, { name: null, owner: null, tag: "a" })).toBe(true)
    expect(parses(Pet, { name: "Rex", owner: { id: 1 }, tag: "a" })).toBe(true)
    expect(parses(Pet, { name: "Rex", owner: { id: "1" }, tag: "a" })).toBe(
      false
    )
    expect(parses(Pet, { name: "Rex", owner: { id: 1 }, tag: null })).toBe(
      false
    )
  })

  test("a nullable reference in an OAS3 text response stays a string", async () => {
    const file = path.join(tempDir, "text-nullable-ref.ts")
    const oas3 = {
      openapi: "3.0.3",
      info: { title: "text-nullable-ref", version: "1.0.0" },
      paths: {
        "/count": {
          get: {
            operationId: "getCount",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "text/plain": {
                    schema: {
                      allOf: [{ $ref: "#/components/schemas/Count" }],
                      nullable: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
      components: { schemas: { Count: { type: "integer" } } },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(oas3))
    expectTypecheck(file)
    const { getCount } = (await import(file)) as {
      getCount: { response: Parser }
    }
    expect(parses(getCount.response, "1")).toBe(true)
    expect(parses(getCount.response, null)).toBe(true)
  })

  test("a negated reference to a nullable parent skips the null default", async () => {
    const file = generateInline("recursive-not-default", {
      Tree: {
        type: "object",
        nullable: true,
        properties: {
          other: { not: { $ref: "#/components/schemas/Tree" }, default: null },
        },
      },
    })
    expectTypecheck(file)
    const { Tree } = await load(file)
    expect(Tree?.safeParse({})).toEqual({ success: true, data: {} })
    expect(parses(Tree, { other: null })).toBe(false)
  })

  test("not checks the input before the base schema strips keys", async () => {
    const file = generateInline(
      "not-original-input",
      {
        Holder: {
          type: "object",
          properties: {
            nonEmpty: { type: "object", not: { enum: [{}] } },
            noA: {
              type: "object",
              not: {
                type: "object",
                properties: { a: { type: "string" } },
                required: ["a"],
              },
            },
            word: { type: "string", not: { enum: ["banned"] } },
          },
        },
      },
      "3.1.0"
    )
    fs.appendFileSync(
      file,
      [
        "",
        'export const input: z.input<typeof Holder> = { nonEmpty: {}, word: "ok" };',
        "// @ts-expect-error the input type is still the base schema's",
        "export const wrong: z.input<typeof Holder> = { word: 1 };",
        "",
      ].join("\n")
    )
    expectTypecheck(file)
    const { Holder } = await load(file)
    expect(Holder?.safeParse({ nonEmpty: { a: 1 } })).toEqual({
      success: true,
      data: { nonEmpty: {} },
    })
    expect(parses(Holder, { nonEmpty: {} })).toBe(false)
    expect(parses(Holder, { noA: { a: "x" } })).toBe(false)
    expect(parses(Holder, { noA: { b: 1 } })).toBe(true)
    expect(parses(Holder, { word: "banned" })).toBe(false)
    expect(parses(Holder, { word: "ok" })).toBe(true)
  })

  test("binary null defaults are safe with and without Blob", () => {
    const binary = { $ref: "#/components/schemas/Binary" }
    const file = generateInline("binary-defaults", {
      Binary: { type: "string", format: "binary" },
      Box: {
        type: "object",
        properties: {
          file: { ...binary, default: null },
          excluded: {
            not: { anyOf: [binary, { type: "string" }] },
            default: null,
          },
          either: { anyOf: [binary, { type: "null" }], default: null },
          neither: {
            not: { allOf: [binary, { type: "number" }] },
            default: null,
          },
        },
      },
    })
    expectTypecheck(file)
    // The generated module selects its binary validator at import time.
    for (const hasBlob of [true, false]) {
      const script = [
        hasBlob ? "" : 'Reflect.deleteProperty(globalThis, "Blob")',
        `const { Box } = await import(${JSON.stringify(file)})`,
        "console.log(JSON.stringify([Box.parse({}), Box.safeParse({ file: null }).success]))",
      ].join("\n")
      const { stdout, stderr, exitCode } = Bun.spawnSync([
        process.execPath,
        "-e",
        script,
      ])
      expect(exitCode, stderr.toString()).toBe(0)
      expect(JSON.parse(stdout.toString())).toEqual([
        { either: null, neither: null },
        !hasBlob,
      ])
    }
  })

  test("renamed discriminated options keep the discriminator required", async () => {
    const option = (value: string) => ({
      type: "object",
      properties: { kind: { type: "string" }, [value]: {} },
    })
    const file = generateInline("renamed-discriminator", {
      string: option("text"),
      "event-count": option("count"),
      Choice: {
        oneOf: [
          { $ref: "#/components/schemas/string" },
          { $ref: "#/components/schemas/event-count" },
        ],
        discriminator: { propertyName: "kind" },
      },
    })
    expectTypecheck(file)
    const { Choice } = await load(file)
    expect(parses(Choice, { kind: "text", text: "hello" })).toBe(true)
    expect(parses(Choice, { text: "hello" })).toBe(false)
    expect(parses(Choice, { kind: "count", count: 1 })).toBe(true)
    expect(parses(Choice, { count: 1 })).toBe(false)
  })

  test("a discriminator requires only the option's own property", async () => {
    const kind = { kind: { type: "string" } }
    const nested = { type: "object", properties: kind }
    const file = generateInline("nested-discriminator", {
      Text: {
        type: "object",
        properties: {
          ...kind,
          details: nested,
          items: { type: "array", items: nested },
          extra: { type: "object", additionalProperties: nested },
        },
      },
      Image: {
        allOf: [nested, { type: "object", properties: { meta: nested } }],
      },
      Mixed: {
        anyOf: [{ type: "object", properties: { ...kind, inner: nested } }],
      },
      Choice: {
        oneOf: ["Text", "Image", "Mixed"].map((name) => ({
          $ref: `#/components/schemas/${name}`,
        })),
        discriminator: { propertyName: "kind" },
      },
    })
    expectTypecheck(file)
    const { Text, Image, Mixed, Choice } = await load(file)
    const text = { kind: "t", details: {}, items: [{}], extra: { x: {} } }
    expect(parses(Text, text)).toBe(true)
    expect(parses(Text, { details: {} })).toBe(false)
    expect(parses(Image, { kind: "i", meta: {} })).toBe(true)
    expect(parses(Image, { meta: {} })).toBe(false)
    expect(parses(Mixed, { kind: "m", inner: {} })).toBe(true)
    expect(parses(Mixed, { inner: {} })).toBe(false)
    expect(parses(Choice, text)).toBe(true)
  })

  test("required names from an allOf do not change a negated part", async () => {
    const file = generateInline("allof-not-required", {
      Item: {
        allOf: [
          { type: "object", required: ["flag"] },
          {
            not: {
              type: "object",
              properties: { flag: { type: "string" } },
            },
          },
        ],
      },
    })
    expectTypecheck(file)
    const { Item } = await load(file)
    expect(parses(Item, {})).toBe(false)
    expect(parses(Item, { flag: 1 })).toBe(true)
  })

  test("required next to a $ref does not reach union branches", async () => {
    const file = generateInline("ref-sibling-required", {
      Base: { type: "object" },
      Alias: { $ref: "#/components/schemas/Base", required: ["x"] },
      Wrapper: {
        allOf: [
          { $ref: "#/components/schemas/Alias" },
          {
            anyOf: [{ type: "object", properties: { x: { type: "string" } } }],
          },
        ],
      },
      // The allOf emits `$ref` and `required` as one part, which is Base.
      AllOfAlias: {
        $ref: "#/components/schemas/Base",
        allOf: [{ type: "object" }],
        required: ["x"],
      },
      AllOfWrapper: {
        allOf: [
          { $ref: "#/components/schemas/AllOfAlias" },
          { type: "object", properties: { x: { type: "string" } } },
        ],
      },
    })
    expectTypecheck(file)
    const { Wrapper, AllOfAlias, AllOfWrapper } = await load(file)
    expect(parses(Wrapper, {})).toBe(true)
    expect(parses(AllOfAlias, {})).toBe(true)
    expect(parses(AllOfWrapper, {})).toBe(true)
  })

  test("a component built as an object keeps its required list next to a $ref", async () => {
    const x = { x: { type: "string" } }
    const file = generateInline(
      "ref-sibling-object",
      {
        Base: { type: "object", properties: x },
        Alias: {
          $ref: "#/components/schemas/Base",
          properties: x,
          required: ["x"],
        },
        Wrapper: {
          allOf: [
            { $ref: "#/components/schemas/Alias" },
            { type: "object", properties: x },
          ],
        },
      },
      "3.1.0"
    )
    expectTypecheck(file)
    const { Alias, Wrapper } = await load(file)
    expect(parses(Alias, {})).toBe(false)
    expect(parses(Wrapper, {})).toBe(false)
    expect(parses(Wrapper, { x: "a" })).toBe(true)
  })

  for (const optionalType of ["nullable", "nullish"] as const) {
    test(`optional nullable fields keep one nullable layer (${optionalType})`, async () => {
      const file = generateInline(
        `optional-${optionalType}`,
        {
          Nickname: { type: "string", nullable: true },
          DisplayName: { $ref: "#/components/schemas/Nickname" },
          Status: { type: "string", enum: ["ready", null] },
          Address: {
            type: "object",
            nullable: true,
            properties: { city: { type: "string" } },
          },
          ShippingAddress: {
            $ref: "#/components/schemas/Address",
            type: "object",
            properties: { city: { type: "string" } },
          },
          Profile: {
            type: "object",
            properties: {
              mode: { type: "string", nullable: true, enum: ["read", "write"] },
              nickname: { $ref: "#/components/schemas/Nickname" },
              comment: { anyOf: [{ $ref: "#/components/schemas/Nickname" }] },
              note: { oneOf: [{ type: "string", nullable: true }] },
              alias: { $ref: "#/components/schemas/DisplayName" },
              composition: {
                type: "string",
                nullable: true,
                anyOf: [{ $ref: "#/components/schemas/Nickname" }],
              },
              inlineComposition: {
                nullable: true,
                oneOf: [{ type: "string", nullable: true }],
              },
              status: { $ref: "#/components/schemas/Status" },
              shipping: { $ref: "#/components/schemas/ShippingAddress" },
              plain: { type: "string" },
              label: { type: ["string", "null"], nullable: true },
            },
          },
        },
        "3.1.0",
        { types: { optionalType }, openEnums: ["Status"] }
      )
      const unwrap =
        optionalType === "nullish" ? ".unwrap().unwrap()" : ".unwrap()"
      fs.appendFileSync(
        file,
        `\nexport const modes: readonly string[] = Profile.shape.mode${unwrap}.options;\n` +
          `export const nick: string = Profile.shape.nickname${unwrap}.min(2).parse("Ada");\n` +
          `export const comment: string = Profile.shape.comment${unwrap}.min(2).parse("ok");\n` +
          `export const note: string = Profile.shape.note${unwrap}.min(2).parse("ok");\n` +
          `export const alias: string = Profile.shape.alias${unwrap}.min(2).parse("ok");\n` +
          `export const composition: string = Profile.shape.composition${unwrap}.min(2).parse("ok");\n` +
          `export const inlineComposition: string = Profile.shape.inlineComposition${unwrap}.min(2).parse("ok");\n` +
          `export const known: readonly string[] = Profile.shape.status${unwrap}.options[0].options;\n` +
          `export const shipping: Profile["shipping"] = Profile.shape.shipping.parse(null);\n` +
          `export const plain: string | null | undefined = Profile.shape.plain.parse(null);\n` +
          `export const label: string = Profile.shape.label${unwrap}.options[0].min(2).parse("ok");\n`
      )
      expectTypecheck(file)
      const generated = (await load(file)) as unknown as Record<string, unknown>
      expect(generated["modes"]).toEqual(["read", "write"])
      expect(generated["nick"]).toBe("Ada")
      expect(generated["comment"]).toBe("ok")
      expect(generated["note"]).toBe("ok")
      expect(generated["alias"]).toBe("ok")
      expect(generated["composition"]).toBe("ok")
      expect(generated["inlineComposition"]).toBe("ok")
      expect(generated["known"]).toEqual(["ready", "null"])
      expect(generated["label"]).toBe("ok")
      expect(generated["shipping"]).toBe(null)
    })
  }

  test("inline bodies keep one nullable layer", async () => {
    const body = {
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              nickname: { $ref: "#/components/schemas/Nickname" },
            },
          },
        },
      },
    }
    const file = path.join(tempDir, "inline-bodies.ts")
    const spec = {
      openapi: "3.0.3",
      info: { title: "inline bodies", version: "1.0.0" },
      paths: {
        "/profile": {
          post: {
            operationId: "createProfile",
            requestBody: body,
            responses: { "200": { description: "ok", ...body } },
          },
        },
      },
      components: { schemas: { Nickname: { type: "string", nullable: true } } },
    } as unknown as OpenAPISpec
    fs.writeFileSync(
      file,
      generate(spec, {
        types: { optionalType: "nullish", helpers: "inline" },
      }) +
        '\nexport const request: string = CreateProfileRequest.shape.nickname.unwrap().unwrap().min(2).parse("Ada");\n' +
        'export const response: string = CreateProfileResponse200.shape.nickname.unwrap().unwrap().min(2).parse("Ada");\n'
    )
    expectTypecheck(file)
    const generated = (await load(file)) as unknown as Record<string, unknown>
    expect(generated["request"]).toBe("Ada")
    expect(generated["response"]).toBe("Ada")
  })

  test("open enum prefixes are emitted literally", async () => {
    const unknownPrefix = "\u0000stripNullable`${x}\\"
    const file = generateInline(
      "prefix",
      { Status: { type: "string", enum: ["ok"] } },
      "3.0.3",
      { openEnums: { open: true, unknownPrefix } }
    )
    expectTypecheck(file)
    const { Status } = (await load(file)) as unknown as Record<
      string,
      { parse: (value: unknown) => unknown }
    >
    expect(Status?.parse("new")).toBe(`${unknownPrefix}new`)
  })

  test("shared references are resolved once", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    const schemas: Record<string, unknown> = {
      A0: { type: "object", properties: { a: { type: "string" } } },
      B0: { type: "object", properties: { b: { type: "string" } } },
    }
    for (let i = 1; i <= 40; i++) {
      for (const tag of ["A", "B"]) {
        schemas[`${tag}${i}`] = {
          type: "object",
          properties: { [`${tag}${i}`]: { type: "number" } },
          anyOf: [ref(`A${i - 1}`), ref(`B${i - 1}`)],
        }
      }
    }
    schemas["A0"] = { ...(schemas["A0"] as object), anyOf: [ref("B0")] }
    schemas["B0"] = { ...(schemas["B0"] as object), anyOf: [ref("A0")] }
    schemas["Pair"] = {
      allOf: [
        ref("A40"),
        { type: "object", properties: { other: { type: "string" } } },
      ],
    }
    const { Pair } = await load(generateInline("graph", schemas))
    expect(parses(Pair, { other: "s" })).toBe(true)
  })
})

describe("nullable resolution", () => {
  test("nested nullable aliases stay one layer deep", () => {
    const schemas: Record<string, unknown> = {
      A0: {
        type: "object",
        nullable: true,
        properties: { a: { type: "string" } },
      },
    }
    for (let i = 1; i <= 95; i++) {
      schemas[`A${i}`] = {
        nullable: true,
        allOf: [{ $ref: `#/components/schemas/A${i - 1}` }],
      }
    }
    schemas["Merged"] = {
      allOf: [
        { $ref: "#/components/schemas/A95" },
        { type: "object", properties: { b: { type: "string" } } },
      ],
    }
    expectTypecheck(generateInline("aliases", schemas))
  })

  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
  const merge = (name: string) => ({
    allOf: [
      ref(name),
      { type: "object", properties: { n: { type: "number" } } },
    ],
  })
  const cycle = {
    B: { additionalProperties: true, anyOf: [ref("A")] },
    A: {
      additionalProperties: true,
      anyOf: [ref("B")],
      oneOf: [{ type: "object", nullable: true }],
    },
  }

  test("a reference cycle does not hide a nullable component", async () => {
    for (const [name, schemas] of [
      ["cycle-pq", { ...cycle, P: merge("A"), Q: merge("B") }],
      ["cycle-qp", { ...cycle, Q: merge("B"), P: merge("A") }],
    ] as const) {
      const { P, Q } = await load(generateInline(name, schemas))
      expect(parses(P, { n: 1 })).toBe(true)
      expect(parses(Q, { n: 1 })).toBe(true)
    }
  })

  test("each generation reads the spec as it is", async () => {
    const schemas: Record<string, any> = {
      A: { type: "object", properties: { a: { type: "string" } } },
      P: merge("A"),
    }
    const inlineSpec = {
      openapi: "3.0.3",
      info: { title: "edit", version: "1.0.0" },
      paths: {},
      components: { schemas },
    } as unknown as OpenAPISpec
    generate(inlineSpec)
    schemas["A"].nullable = true
    const file = path.join(tempDir, "edited.ts")
    fs.writeFileSync(file, generate(inlineSpec))
    const { P } = await load(file)
    expect(parses(P, { n: 1 })).toBe(true)
  })
})

describe("names TypeScript rejects as type aliases", () => {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
  const response = (content: Record<string, unknown>) => ({
    description: "ok",
    content,
  })

  test("are prefixed, with open enum options", async () => {
    const file = generateInline(
      "value-names",
      { as: { type: "string", enum: ["ready"] } },
      "3.0.3",
      { openEnums: ["_as"] }
    )
    expectTypecheck(file)
    const generated = (await load(file)) as unknown as Record<
      string,
      Parser & { parse: (value: unknown) => unknown }
    >
    expect(generated["_as"]?.parse("future")).toBe("Unknown:future")
  })

  test("do not shadow type keywords in operations", async () => {
    const file = path.join(tempDir, "keyword-names.ts")
    const keywordSpec = {
      openapi: "3.0.3",
      info: { title: "keywords", version: "1.0.0" },
      paths: {
        "/refs": {
          get: {
            operationId: "getRefs",
            responses: {
              "200": response({
                "application/json": { schema: ref("string") },
              }),
              "400": response({
                "application/json": { schema: ref("undefined") },
              }),
            },
          },
        },
        "/text": {
          get: {
            operationId: "getText",
            responses: {
              "200": response({ "text/plain": {} }),
              "400": response({ "text/plain": {} }),
              "404": { description: "missing" },
            },
          },
        },
      },
      components: {
        schemas: {
          string: { type: "integer" },
          undefined: { type: "integer" },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(
      file,
      generate(keywordSpec, { types: { helpers: "inline" } }) +
        `
const checks: [z.ZodNumber, z.ZodNumber, z.ZodString, z.ZodString, undefined] = [
  getRefs.response!,
  getRefs.errors!.badRequest,
  getText.response!,
  getText.errors!.badRequest,
  getText.errors!.notFound,
];
void checks;
`
    )
    expectTypecheck(file)
    const { getRefs, getText } = (await load(file)) as unknown as Record<
      string,
      { response: Parser; errors: Record<string, Parser | undefined> }
    >
    expect(parses(getRefs?.response, 1)).toBe(true)
    expect(parses(getRefs?.errors["badRequest"], 1)).toBe(true)
    expect(parses(getText?.response, "hello")).toBe(true)
    expect(parses(getText?.errors["badRequest"], "hello")).toBe(true)
    expect(getText?.errors["notFound"]).toBeUndefined()
  })

  test("drop characters toCamelCase removes", async () => {
    const file = generateInline("unicode-name", { Café: { type: "string" } })
    expectTypecheck(file)
    expect(parses((await load(file))["Caf"], "ok")).toBe(true)
  })
})

describe("operation filtering", () => {
  test("unselected schemas do not take names", async () => {
    const file = path.join(tempDir, "filtered.ts")
    const filteredSpec = {
      openapi: "3.0.3",
      info: { title: "filtered", version: "1.0.0" },
      paths: {
        "/pets": {
          get: {
            operationId: "getPet",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Pet-Name" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          "Pet-Name": { type: "string" },
          PetName: { type: "number" },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(
      file,
      generate(filteredSpec, {
        operationIds: ["getPet"],
        types: { helpers: "inline" },
      })
    )
    expectTypecheck(file)
    const { PetName, getPet } = (await load(file)) as unknown as Record<
      string,
      Parser & { response: Parser }
    >
    expect(parses(PetName, "rex")).toBe(true)
    expect(parses(getPet?.response, "rex")).toBe(true)
  })
})

describe("allOf with validators that cannot be merged", () => {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
  const field = (name: string) => ({
    type: "object",
    properties: { [name]: { type: "string" } },
    required: [name],
  })

  test("loads a recursive extension and validates nested children", async () => {
    const file = generateInline("recursive-extension", {
      Tree: {
        allOf: [{ type: "object" }],
        properties: { child: ref("Branch") },
      },
      Branch: { allOf: [ref("Tree"), field("label")] },
      Root: { allOf: [field("id"), ref("Branch")] },
    })
    const { Root } = await load(file)
    const tree = { id: "root", label: "a", child: { label: "b" } }
    expect(Root?.safeParse(tree)).toMatchObject({ success: true, data: tree })
    expect(parses(Root, { ...tree, child: {} })).toBe(false)
    expect(parses(Root, { ...tree, id: 1 })).toBe(false)
    expectTypecheck(file)
  })

  test("a discriminator on a base object preserves inherited field types", async () => {
    const Pet = {
      ...field("name"),
      discriminator: {
        propertyName: "name",
        mapping: { cat: ref("Cat").$ref },
      },
    }
    const Cat = { allOf: [ref("Pet"), field("color")] }
    for (const [i, schemas] of [
      { Pet, Cat },
      { Cat, Pet },
    ].entries()) {
      const file = generateInline(`inherited-pet-${i}`, schemas)
      fs.appendFileSync(
        file,
        "\nexport const petName = (cat: Cat): string => cat.name;\n"
      )
      expectTypecheck(file)
      const generated = await load(file)
      expect(parses(generated.Cat, { name: "cat", color: "gray" })).toBe(true)
      expect(parses(generated.Cat, { color: "gray" })).toBe(false)
    }
  })

  test("a recursive mapped union validates its nested options", async () => {
    const file = generateInline("mapped-tree", {
      Group: {
        type: "object",
        required: ["child"],
        properties: { kind: { type: "string" }, child: ref("Node") },
      },
      Leaf: {
        type: "object",
        required: ["value"],
        properties: {
          kind: { type: "string" },
          value: { type: "string" },
        },
      },
      Node: {
        oneOf: [ref("Leaf")],
        discriminator: {
          propertyName: "kind",
          mapping: {
            leaf: ref("Leaf").$ref,
            group: ref("Group").$ref,
          },
        },
      },
    })
    const { Node } = await load(file)
    const tree = { kind: "group", child: { kind: "leaf", value: "ok" } }
    expect(Node?.safeParse(tree)).toMatchObject({ success: true, data: tree })
    expect(parses(Node, { ...tree, child: { kind: "leaf" } })).toBe(false)
    expect(parses(Node, { ...tree, kind: "other" })).toBe(false)
    expectTypecheck(file)
  })

  test("validates each union branch and keeps object refinements", async () => {
    const file = generateInline("union-refinement", {
      Choice: {
        allOf: [
          { type: "object", anyOf: [field("left"), field("right")] },
          field("id"),
        ],
      },
      Checked: {
        allOf: [
          field("id"),
          {
            ...field("name"),
            not: {
              properties: { name: { const: "reserved" } },
              required: ["name"],
            },
          },
        ],
      },
    })
    const { Choice, Checked } = await load(file)
    for (const value of [
      { id: "x", left: "a" },
      { id: "x", right: "b" },
    ]) {
      expect(Choice?.safeParse(value)).toMatchObject({
        success: true,
        data: value,
      })
    }
    expect(parses(Choice, { id: "x" })).toBe(false)
    expect(parses(Choice, { left: "a" })).toBe(false)
    expect(parses(Checked, { id: "x", name: "valid" })).toBe(true)
    expect(parses(Checked, { id: "x", name: "reserved" })).toBe(false)
    expectTypecheck(file)
  })
})

describe("recursive nullable allOf", () => {
  test("loads and validates", async () => {
    const file = path.join(tempDir, "recursive.ts")
    const recursiveSpec = {
      openapi: "3.0.3",
      info: { title: "Recursive", version: "1.0.0" },
      paths: {},
      components: {
        schemas: {
          Node: {
            type: "object",
            nullable: true,
            properties: {
              child: { allOf: [{ $ref: "#/components/schemas/Node" }, {}] },
            },
          },
          Base: {
            nullable: true,
            anyOf: [
              {
                type: "object",
                properties: {
                  child: { $ref: "#/components/schemas/Extended" },
                },
              },
            ],
          },
          Extended: {
            allOf: [
              { $ref: "#/components/schemas/Base" },
              { type: "object", properties: { name: { type: "string" } } },
            ],
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(recursiveSpec))
    const { Node, Base } = await load(file)
    expect(parses(Node, { child: {} })).toBe(true)
    expect(parses(Node, null)).toBe(true)
    expect(parses(Base, { child: { name: "a" } })).toBe(true)
  })
})
