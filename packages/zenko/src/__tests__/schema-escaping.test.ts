import { execFileSync } from "child_process"
import * as fs from "fs"
import * as path from "path"

import { afterAll, describe, expect, test } from "bun:test"
import type { ZodType } from "zod"

import {
  fireblocksV2YamlPath,
  issue86JsonPath,
  schemaEdgeCasesYamlPath,
} from "@zenko/specs"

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

describe("unsupported __proto__ fields", () => {
  const field = { ["__proto__"]: { type: "string" } }
  const literal = { ["__proto__"]: "value" }
  const message =
    'Cannot generate schema "Payload" with property "__proto__". Zod skips this property during object validation.'

  test.each([
    ["object property", { type: "object", properties: field }, false],
    ["nested const", { const: [literal] }, false],
    ["enum member", { enum: [literal] }, false],
    ["open enum member", { enum: [literal] }, true],
  ] as const)(
    "identifies the schema containing the %s",
    (_, schema, openEnums) => {
      const spec = {
        info: {},
        paths: {},
        components: { schemas: { Payload: schema } },
      }
      expect(() => generate(spec, { openEnums })).toThrow(message)
    }
  )

  test("reports a Swagger 2 property after normalization", () => {
    const spec = {
      swagger: "2.0",
      info: {},
      paths: {},
      definitions: { Payload: { properties: field } },
    }
    expect(() => generate(spec)).toThrow(message)
  })

  test("allows the same text as a string value", () => {
    const spec = {
      info: {},
      paths: {},
      components: { schemas: { Tag: { const: "__proto__" } } },
    }
    expect(generate(spec)).toContain('z.literal("__proto__")')
  })
})

test("Fireblocks provider parses an open capability with allOf required fields", async () => {
  const fireblocks = parseYaml(fs.readFileSync(fireblocksV2YamlPath, "utf8"))
  const provider = fireblocks.components?.schemas
    ?.AccountBasedAccessProvider as {
    example: Record<string, unknown>
  }
  const file = path.join(tempDir, "fireblocks-open.ts")
  fs.writeFileSync(file, generate(fireblocks, { openEnums: true }))
  const { AccountBasedAccessProvider } = await load(file)
  expect(AccountBasedAccessProvider?.safeParse(provider.example)).toMatchObject(
    {
      success: true,
      data: { manifest: { capabilities: ["Unknown:SPOT_TRADING"] } },
    }
  )
  const missing = { ...provider.example }
  delete missing.connected
  expect(parses(AccountBasedAccessProvider, missing)).toBe(false)
})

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
  test("a nullable required-only allOf part preserves the open enum output", async () => {
    const file = generateInline(
      "nullable-required-part",
      {
        Capability: { type: "string", enum: ["TRADING"] },
        Provider: {
          allOf: [
            {
              type: "object",
              properties: {
                capability: { $ref: "#/components/schemas/Capability" },
              },
            },
            { required: ["capability"], nullable: true },
          ],
        },
      },
      "3.0.3",
      { openEnums: true }
    )
    const { Provider } = await load(file)
    expect(Provider?.safeParse({ capability: "SPOT_TRADING" })).toEqual({
      success: true,
      data: { capability: "Unknown:SPOT_TRADING" },
    })
    expect(parses(Provider, {})).toBe(false)
    expect(parses(Provider, null)).toBe(false)
  })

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
    // This fixture is OpenAPI 3.0, which ignores every $ref sibling.
    expect(parses(RefShape, {})).toBe(true)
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
              "400": {
                description: "bad code",
                schema: { $ref: "#/definitions/MaybeError" },
              },
            },
          },
        },
      },
      definitions: {
        Owner: { type: "object", properties: { id: { type: "integer" } } },
        Code: { type: "string", enum: ["a", "b"] },
        MaybeError: { $ref: "#/definitions/ErrorCode", "x-nullable": true },
        ErrorCode: { type: "integer", enum: [1, 2] },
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
      getCode: { response: Parser; errors: { badRequest: Parser } }
    }
    expect(parses(getCode.response, null)).toBe(true)
    expect(parses(getCode.response, "a")).toBe(true)
    expect(parses(getCode.response, "c")).toBe(false)
    expect(parses(getCode.errors.badRequest, "1")).toBe(true)
    expect(parses(getCode.errors.badRequest, null)).toBe(true)
    expect(parses(getCode.errors.badRequest, "3")).toBe(false)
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

  test("inline bodies check property defaults against referenced components", async () => {
    const ref = { $ref: "#/components/schemas/S" }
    const schema = {
      type: "object",
      properties: {
        skipped: { ...ref, default: "b" },
        kept: { ...ref, default: "a" },
      },
    }
    const content = { "application/json": { schema } }
    const spec: OpenAPISpec = {
      openapi: "3.1.0",
      info: { title: "Inline defaults", version: "1" },
      components: { schemas: { S: { type: "string", enum: ["a"] } } },
      paths: {
        "/things": {
          post: {
            operationId: "createThing",
            requestBody: { content },
            responses: {
              "200": { description: "OK", content },
              "400": { description: "Bad request", content },
            },
          },
        },
      },
    }
    const file = path.join(tempDir, "inline-ref-defaults.ts")
    fs.writeFileSync(file, generate(spec, { types: { helpers: "inline" } }))
    expectTypecheck(file)
    const { createThing } = (await import(file)) as {
      createThing: {
        request: Parser
        response: Parser
        errors: { badRequest: Parser }
      }
    }
    for (const body of [
      createThing.request,
      createThing.response,
      createThing.errors.badRequest,
    ]) {
      expect(body.safeParse({})).toEqual({ success: true, data: { kept: "a" } })
      expect(parses(body, { skipped: "b" })).toBe(false)
    }
  })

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

  test("an inline body ignores discriminators of unselected schemas", async () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    const body = (schema: unknown) => ({
      requestBody: { content: { "application/json": { schema } } },
      responses: { "200": { description: "ok" } },
    })
    const file = path.join(tempDir, "filtered-discriminator.ts")
    const filteredSpec = {
      openapi: "3.0.3",
      info: { title: "filtered-discriminator", version: "1.0.0" },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            ...body({
              type: "object",
              properties: { kind: { type: "string" }, b: { type: "number" } },
            }),
          },
        },
        "/pets": { post: { operationId: "createPet", ...body(ref("Pet")) } },
      },
      components: {
        schemas: {
          CreateItemRequest: {
            type: "object",
            properties: { kind: { type: "string", enum: ["a"] } },
          },
          Other: {
            type: "object",
            properties: { kind: { type: "string", enum: ["b"] } },
          },
          Pet: {
            oneOf: [ref("CreateItemRequest"), ref("Other")],
            discriminator: { propertyName: "kind" },
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(
      file,
      generate(filteredSpec, { operationIds: ["createItem"] })
    )
    const { CreateItemRequest } = await load(file)
    expect(parses(CreateItemRequest, { b: 1 })).toBe(true)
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

describe("allOf with a part that forbids additional properties", () => {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
  const object = (name: string) => ({
    type: "object",
    properties: { [name]: { type: "number" } },
  })

  test("intersections reject undeclared keys before they are stripped", async () => {
    const choice = { oneOf: [object("b"), { type: "string" }] }
    const refined = { ...object("b"), not: { required: ["z"] } }
    const file = generateInline("closed-intersections", {
      Strict: { ...object("a"), additionalProperties: false },
      First: { allOf: [ref("Strict"), choice] },
      Last: { allOf: [choice, ref("Strict")] },
      Required: { allOf: [ref("Strict"), { required: ["a"] }, choice] },
      Refined: { allOf: [ref("Strict"), refined] },
      Nested: { allOf: [ref("Refined"), object("c")] },
      Passthrough: {
        allOf: [ref("Strict"), { ...refined, additionalProperties: true }],
      },
      Holder: { type: "object", properties: { value: ref("First") } },
      Nullable: {
        allOf: [
          { ...refined, nullable: true },
          { ...object("a"), additionalProperties: false, nullable: true },
        ],
      },
      Open: { allOf: [object("a"), refined] },
    })
    const generated = await load(file)
    for (const name of [
      "First",
      "Last",
      "Required",
      "Refined",
      "Nested",
      "Passthrough",
    ]) {
      const parser = generated[name]
      expect(parser?.safeParse({ a: 1 }), name).toEqual({
        success: true,
        data: { a: 1 },
      })
      expect(parses(parser, { a: 1, extra: 2 }), name).toBe(false)
      expect(parses(parser, { a: "bad" }), name).toBe(false)
    }
    expect(parses(generated.Refined, { a: 1, b: 2 })).toBe(true)
    expect(parses(generated.First, { a: 1, b: 2 })).toBe(true)
    expect(parses(generated.Last, { a: 1, b: 2 })).toBe(true)
    expect(parses(generated.Required, {})).toBe(false)
    expect(parses(generated.Nested, { a: 1, b: 2, c: 3 })).toBe(true)
    expect(parses(generated.Nullable, null)).toBe(true)
    expect(parses(generated.Nullable, { a: 1, extra: 2 })).toBe(false)
    expect(generated.Open?.safeParse({ a: 1, extra: 2 })).toEqual({
      success: true,
      data: { a: 1 },
    })
    const nested = generated.Holder?.safeParse({ value: { a: 1, extra: 2 } })
    expect(nested).toMatchObject({
      success: false,
      error: {
        issues: [
          { code: "unrecognized_keys", path: ["value"], keys: ["extra"] },
        ],
      },
    })
    expectTypecheck(file)
  })

  test.each(["enum", "const"])(
    "intersections preserve exact object %s values",
    async (keyword) => {
      const exact =
        keyword === "enum" ? { enum: [{ a: 1 }] } : { const: { a: 1 } }
      const file = generateInline(
        `exact-intersection-${keyword}`,
        {
          Exact: exact,
          Alias: { allOf: [ref("Exact")] },
          RequiredAlias: { allOf: [ref("Exact"), { required: ["a"] }] },
          First: { allOf: [ref("Exact"), object("b")] },
          Last: { allOf: [object("b"), ref("Exact")] },
          Nested: { allOf: [ref("First"), object("c")] },
          Aliased: { allOf: [ref("Alias"), object("b")] },
          Required: { allOf: [ref("RequiredAlias"), object("b")] },
          Union: {
            allOf: [{ anyOf: [ref("Exact"), { type: "string" }] }, object("b")],
          },
        },
        "3.1.0"
      )
      const generated = await load(file)
      for (const name of [
        "First",
        "Last",
        "Nested",
        "Aliased",
        "Required",
        "Union",
      ]) {
        const parser = generated[name]
        expect(parser?.safeParse({ a: 1 }), name).toEqual({
          success: true,
          data: { a: 1 },
        })
        for (const value of [
          { a: 1, extra: 2 },
          { a: 1, b: 2 },
          { a: 1, c: 3 },
          { a: 2 },
          {},
        ]) {
          expect(parses(parser, value), name).toBe(false)
        }
      }
      expectTypecheck(file)
    }
  )

  test("nested intersections preserve transformed values and defaults", async () => {
    const file = generateInline(
      "closed-intersection-transforms",
      {
        State: { type: "string", enum: ["known"] },
        Strict: {
          type: "object",
          properties: {
            state: ref("State"),
            count: { type: "number", default: 1 },
          },
          additionalProperties: false,
        },
        Base: {
          allOf: [ref("Strict"), { ...object("b"), not: { required: ["z"] } }],
        },
        Extended: { allOf: [ref("Base"), object("c")] },
      },
      "3.1.0",
      { openEnums: true }
    )
    const { Extended } = await load(file)
    expect(Extended?.safeParse({ state: "new", b: 2, c: 3 })).toEqual({
      success: true,
      data: { state: "Unknown:new", count: 1, b: 2, c: 3 },
    })
    expect(parses(Extended, { state: "new", c: 3, extra: 4 })).toBe(false)
    fs.appendFileSync(
      file,
      `
export const readCount = (value: Extended): number => value.count;
export const inputWithoutDefault: z.input<typeof Extended> = { state: "new", c: 3 };
// @ts-expect-error The generated field must keep its numeric type.
export const invalidInput: z.input<typeof Extended> = { c: "bad" };
`
    )
    expectTypecheck(file)
  })

  test("an intersection checks the selected discriminated option, including mapping-only refs", async () => {
    const file = generateInline("closed-discriminated-intersection", {
      Strict: { ...object("a"), additionalProperties: false },
      Open: object("c"),
      Combined: {
        allOf: [
          {
            oneOf: [ref("Open")],
            discriminator: {
              propertyName: "kind",
              mapping: { closed: ref("Strict").$ref, open: ref("Open").$ref },
            },
          },
          object("b"),
        ],
      },
    })
    const { Combined } = await load(file)
    expect(Combined?.safeParse({ kind: "closed", a: 1, b: 2 })).toEqual({
      success: true,
      data: { kind: "closed", a: 1, b: 2 },
    })
    expect(parses(Combined, { kind: "closed", a: 1, extra: 2 })).toBe(false)
    expect(Combined?.safeParse({ kind: "open", c: 1, extra: 2 })).toEqual({
      success: true,
      data: { kind: "open", c: 1 },
    })
    expectTypecheck(file)
  })

  test("rejects keys no part declares, whatever the part order", async () => {
    const file = generateInline("closed-allof", {
      Strict: { ...object("a"), additionalProperties: false },
      StrictFirst: { allOf: [ref("Strict"), object("b")] },
      StrictLast: { allOf: [object("b"), ref("Strict")] },
      Extended: { allOf: [ref("StrictFirst"), object("c")] },
      Nested: { allOf: [{ allOf: [ref("Strict"), object("b")] }, object("c")] },
      Wrapped: {
        allOf: [{ type: "object", oneOf: [ref("Strict")] }, object("b")],
      },
      Open: { allOf: [object("a"), object("b")] },
    })
    const { StrictFirst, StrictLast, Extended, Nested, Wrapped, Open } =
      await load(file)
    for (const schema of [StrictFirst, StrictLast, Wrapped]) {
      expect(schema?.safeParse({ a: 1, b: 2 })).toEqual({
        success: true,
        data: { a: 1, b: 2 },
      })
      expect(parses(schema, { a: 1, extra: 2 })).toBe(false)
    }
    for (const schema of [Extended, Nested]) {
      expect(parses(schema, { a: 1, b: 2, c: 3 })).toBe(true)
      expect(parses(schema, { a: 1, extra: 2 })).toBe(false)
    }
    expect(Open?.safeParse({ a: 1, extra: 2 })).toEqual({
      success: true,
      data: { a: 1 },
    })
    expectTypecheck(file)
  })

  test("a discriminated option keeps rejecting keys it does not declare", async () => {
    const file = generateInline("closed-discriminated-option", {
      Cat: {
        type: "object",
        properties: { kind: { type: "string" }, meows: { type: "boolean" } },
        additionalProperties: false,
      },
      Dog: {
        type: "object",
        properties: { kind: { type: "string" }, barks: { type: "boolean" } },
      },
      Pet: {
        oneOf: [ref("Cat"), ref("Dog")],
        discriminator: {
          propertyName: "kind",
          mapping: {
            cat: "#/components/schemas/Cat",
            dog: "#/components/schemas/Dog",
          },
        },
      },
    })
    const { Pet } = await load(file)
    expect(parses(Pet, { kind: "cat", meows: true })).toBe(true)
    expect(parses(Pet, { kind: "cat", meows: true, extra: 1 })).toBe(false)
    expect(Pet?.safeParse({ kind: "dog", barks: true, extra: 1 })).toEqual({
      success: true,
      data: { kind: "dog", barks: true },
    })
    expectTypecheck(file)
  })

  test.each(["strip", "passthrough", "catchall"])(
    "an open union branch cannot contribute an inactive key (%s)",
    async (mode) => {
      const branch = (kind: string, key: string) => ({
        type: "object",
        properties: { kind: { const: kind }, [key]: { type: "number" } },
        required: ["kind"],
        additionalProperties:
          mode === "strip" ? undefined : mode === "passthrough" ? true : {},
      })
      const branches = [branch("left", "b"), branch("right", "a")]
      const file = generateInline(
        `open-union-${mode}`,
        {
          Strict: { ...object("id"), additionalProperties: false },
          Choice: { oneOf: branches, discriminator: { propertyName: "kind" } },
          Combined: { allOf: [ref("Strict"), ref("Choice")] },
          Reversed: { allOf: [{ anyOf: branches }, ref("Strict")] },
        },
        "3.1.0"
      )
      const { Combined, Reversed } = await load(file)
      for (const parser of [Combined, Reversed]) {
        for (const value of [
          { id: 1, kind: "left", b: 2 },
          { id: 1, kind: "right", a: 2 },
        ]) {
          expect(parser?.safeParse(value)).toEqual({
            success: true,
            data: value,
          })
        }
        expect(parser?.safeParse({ id: 1, kind: "right", b: 2 })).toMatchObject(
          {
            success: false,
            error: {
              issues: [{ code: "unrecognized_keys", path: [], keys: ["b"] }],
            },
          }
        )
      }
      expectTypecheck(file)
    }
  )

  test("a nested union keeps keys when its sibling supplies a rejected field", async () => {
    const file = generateInline(
      "nested-strict-choice",
      {
        Strict: { ...object("id"), additionalProperties: false },
        Choice: {
          oneOf: ["a", "b"].map((key) => ({
            type: "object",
            properties: { kind: { const: key }, [key]: { type: "number" } },
            required: ["kind"],
            additionalProperties: false,
          })),
          discriminator: { propertyName: "kind" },
        },
        Inner: { allOf: [ref("Choice"), object("id")] },
        Combined: { allOf: [ref("Strict"), ref("Inner")] },
      },
      "3.1.0"
    )
    const { Combined } = await load(file)
    const value = { id: 1, kind: "a", a: 2 }
    expect(Combined?.safeParse(value)).toEqual({ success: true, data: value })
    expect(parses(Combined, { ...value, b: 3 })).toBe(false)
  })

  test("an inactive branch cannot contribute keys through another allOf operand", async () => {
    const file = generateInline(
      "repeated-union-keys",
      {
        Choice: {
          oneOf: [
            {
              type: "object",
              properties: { kind: { const: "left" }, a: { type: "number" } },
              required: ["kind"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: { kind: { const: "right" }, b: { type: "number" } },
              required: ["kind"],
              additionalProperties: false,
            },
          ],
          discriminator: { propertyName: "kind" },
        },
        Combined: { allOf: [ref("Choice"), ref("Choice"), object("c")] },
      },
      "3.1.0"
    )
    const { Combined } = await load(file)
    for (const value of [
      { kind: "left", a: 1, c: 3 },
      { kind: "right", b: 2, c: 3 },
    ]) {
      expect(Combined?.safeParse(value)).toEqual({ success: true, data: value })
    }
    expect(parses(Combined, { kind: "left", a: 1, b: 2, c: 3 })).toBe(false)
    expect(parses(Combined, { kind: "right", a: 1, b: 2, c: 3 })).toBe(false)
    expectTypecheck(file)
  })

  test.each(["merge", "intersection"])(
    "an inline operation body rejects undeclared keys through %s",
    async (kind) => {
      const schema = {
        allOf: [
          ref("Strict"),
          kind === "merge"
            ? object("b")
            : { oneOf: [object("b"), { type: "string" }] },
        ],
      }
      const file = path.join(tempDir, `closed-allof-body-${kind}.ts`)
      const inlineSpec = {
        openapi: "3.0.3",
        info: { title: "closed-allof-body", version: "1.0.0" },
        paths: {
          "/items": {
            post: {
              operationId: "createItem",
              requestBody: { content: { "application/json": { schema } } },
              responses: {
                "200": {
                  description: "ok",
                  content: { "application/json": { schema } },
                },
              },
            },
          },
        },
        components: {
          schemas: { Strict: { ...object("a"), additionalProperties: false } },
        },
      } as unknown as OpenAPISpec
      fs.writeFileSync(file, generate(inlineSpec))
      const { CreateItemRequest, CreateItemResponse200 } = await load(file)
      for (const body of [CreateItemRequest, CreateItemResponse200]) {
        expect(parses(body, { a: 1, b: 2 })).toBe(true)
        expect(parses(body, { a: 1, extra: 2 })).toBe(false)
      }
      expectTypecheck(file)
    }
  )

  test("skips a default with a key no part declares", async () => {
    const file = generateInline(
      "closed-allof-default",
      {
        Strict: { ...object("a"), additionalProperties: false },
        StrictFirst: { allOf: [ref("Strict"), object("b")] },
        Holder: {
          type: "object",
          properties: {
            valid: { ...ref("StrictFirst"), default: { a: 1, b: 2 } },
            extra: { ...ref("StrictFirst"), default: { a: 1, extra: 2 } },
          },
        },
      },
      "3.1.0"
    )
    const { Holder } = await load(file)
    expect(Holder?.safeParse({})).toEqual({
      success: true,
      data: { valid: { a: 1, b: 2 } },
    })
    expectTypecheck(file)
  })

  // `x` options that extend a closed part, and a closed part beside an inline
  // part and a union.
  const pet = (option: string) => ({
    oneOf: [ref(option), ref("Other")],
    discriminator: {
      propertyName: "kind",
      mapping: {
        x: `#/components/schemas/${option}`,
        y: "#/components/schemas/Other",
      },
    },
  })
  const closed = (name: string) => ({
    ...object(name),
    additionalProperties: false,
  })
  const closedParts = {
    Strict: closed("a"),
    StrictFirst: { allOf: [ref("Strict"), object("b")] },
    StrictLast: { allOf: [object("b"), ref("Strict")] },
    Other: object("c"),
    FirstPet: pet("StrictFirst"),
    LastPet: pet("StrictLast"),
    Refined: {
      type: "object",
      not: { required: ["z"] },
      properties: { c: { type: "string" } },
      allOf: [ref("StrictFirst")],
    },
    ClosedOptions: {
      allOf: [{ anyOf: [closed("p"), closed("q")] }, object("b")],
    },
    Choice: {
      allOf: [
        ref("Strict"),
        object("d"),
        { anyOf: [object("p"), { properties: { q: { type: "string" } } }] },
      ],
    },
  }
  const withDefault = (name: string, value: unknown) => ({
    ...ref(name),
    default: value,
  })

  test("checks defaults against the final shape of a nested strict merge", async () => {
    const valid = { a: 1, b: "updated", c: 3 }
    const extra = { ...valid, unknown: 4 }
    const wrongType = { ...valid, a: "wrong" }
    const file = generateInline(
      "nested-strict-default",
      {
        Strict: closed("a"),
        Base: { allOf: [ref("Strict"), object("b")] },
        Extended: {
          allOf: [
            ref("Base"),
            {
              type: "object",
              properties: {
                b: { type: "string" },
                c: { type: "number" },
              },
            },
          ],
        },
        Holder: {
          type: "object",
          properties: {
            valid: withDefault("Extended", valid),
            extra: withDefault("Extended", extra),
            wrongType: withDefault("Extended", wrongType),
          },
        },
      },
      "3.1.0"
    )
    const { Extended, Holder } = await load(file)
    expect(parses(Extended, valid)).toBe(true)
    expect(parses(Extended, extra)).toBe(false)
    expect(parses(Extended, wrongType)).toBe(false)
    expect(Holder?.safeParse({})).toEqual({ success: true, data: { valid } })
    expectTypecheck(file)
  })

  test("keeps a default accepted by a strict object intersected with a refined object", async () => {
    const valid = { a: 1, b: 2 }
    const invalid = { ...valid, z: 3 }
    const file = generateInline(
      "refined-strict-default",
      {
        Strict: closed("a"),
        Combined: {
          allOf: [ref("Strict"), { ...object("b"), not: { required: ["z"] } }],
        },
        Holder: {
          type: "object",
          properties: {
            valid: withDefault("Combined", valid),
            invalid: withDefault("Combined", invalid),
          },
        },
      },
      "3.1.0"
    )
    const { Combined, Holder } = await load(file)
    expect(parses(Combined, valid)).toBe(true)
    expect(parses(Combined, invalid)).toBe(false)
    expect(Holder?.safeParse({})).toEqual({ success: true, data: { valid } })
  })

  test("keeps a valid default whose keys another allOf part declares", async () => {
    const file = generateInline(
      "closed-allof-option-default",
      {
        ...closedParts,
        Holder: {
          type: "object",
          properties: {
            first: withDefault("FirstPet", { kind: "x", a: 1, b: 2 }),
            last: withDefault("LastPet", { kind: "x", a: 1, b: 2 }),
            choice: withDefault("Choice", { a: 1, d: 2 }),
            refined: withDefault("Refined", { a: 1, b: 2, c: "ok" }),
          },
        },
      },
      "3.1.0"
    )
    const { Holder } = await load(file)
    const result = Holder?.safeParse({})
    expect(result).toEqual({
      success: true,
      data: {
        first: { kind: "x", a: 1, b: 2 },
        last: { kind: "x", a: 1, b: 2 },
        choice: { a: 1, d: 2 },
        refined: { a: 1, b: 2, c: "ok" },
      },
    })
    // `.default()` skips validation, so check the defaults themselves.
    expect(Holder?.safeParse(result?.data).success).toBe(true)
    expectTypecheck(file)
  })

  test("skips an invalid default on an allOf with a closed part", async () => {
    const file = generateInline(
      "closed-allof-option-invalid-default",
      {
        ...closedParts,
        Holder: {
          type: "object",
          properties: {
            unmapped: withDefault("FirstPet", { kind: "z", a: 1, b: 2 }),
            closedPartType: withDefault("FirstPet", { kind: "x", a: "bad" }),
            openPartType: withDefault("FirstPet", { kind: "x", b: "bad" }),
            otherOption: withDefault("FirstPet", { kind: "y", c: "bad" }),
            firstUndeclared: withDefault("FirstPet", { kind: "x", z: 1 }),
            lastUndeclared: withDefault("LastPet", { kind: "x", z: 1 }),
            choiceUndeclared: withDefault("Choice", { a: 1, d: 2, z: 1 }),
            choiceOtherBranch: withDefault("Choice", { a: 1, p: 2, q: 3 }),
            closedOption: withDefault("ClosedOptions", { p: 1, b: 1 }),
          },
        },
      },
      "3.1.0"
    )
    const { Holder } = await load(file)
    expect(Holder?.safeParse({})).toEqual({ success: true, data: {} })
    expectTypecheck(file)
  })
})

describe("nullable headers", () => {
  test("accepts null for nullable headers in OAS 3.0 across refs, compositions and coercion", async () => {
    const file = path.join(tempDir, "nullable-headers-oas30.ts")
    const spec = {
      openapi: "3.0.3",
      info: { title: "Nullable headers OAS 3.0", version: "1.0.0" },
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            parameters: [
              {
                name: "X-Nullable-Str",
                in: "header",
                required: true,
                schema: { type: "string", nullable: true },
              },
              {
                name: "X-Nullable-Int",
                in: "header",
                required: true,
                schema: { type: "integer", nullable: true },
              },
              {
                name: "X-Nullable-Bool",
                in: "header",
                required: true,
                schema: { type: "boolean", nullable: true },
              },
              {
                name: "X-Nullable-Arr",
                in: "header",
                required: true,
                schema: {
                  type: "array",
                  nullable: true,
                  items: { type: "string" },
                },
              },
              {
                name: "X-Nullable-Items",
                in: "header",
                required: true,
                schema: {
                  type: "array",
                  items: { type: "string", nullable: true },
                },
              },
              {
                name: "X-OneOf-Null",
                in: "header",
                required: true,
                schema: { oneOf: [{ type: "string" }, { type: "null" }] },
              },
              {
                name: "X-OneOf-Sibling-Str",
                in: "header",
                required: true,
                schema: {
                  type: "string",
                  oneOf: [{ type: "string" }, { type: "null" }],
                },
              },
              {
                name: "X-OneOf-Bool-Str",
                in: "header",
                required: true,
                schema: {
                  oneOf: [{ type: "boolean" }, { type: "string" }],
                },
              },
              {
                name: "X-Ref-Nullable",
                in: "header",
                required: true,
                schema: { $ref: "#/components/schemas/NullableToken" },
              },
              {
                name: "X-Ref-Int",
                in: "header",
                required: true,
                schema: { $ref: "#/components/schemas/Count" },
              },
              {
                name: "X-Ref-Sibling-Ignored",
                in: "header",
                required: true,
                schema: {
                  $ref: "#/components/schemas/Token",
                  nullable: true,
                },
              },
              {
                name: "X-AllOf-Nullable",
                in: "header",
                required: true,
                schema: {
                  allOf: [{ $ref: "#/components/schemas/Token" }],
                  nullable: true,
                },
              },
              {
                name: "X-AllOf-Doc",
                in: "header",
                required: true,
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/NullableToken" },
                    { description: "documented" },
                  ],
                },
              },
              {
                name: "X-AllOf-NullOnly",
                in: "header",
                required: true,
                schema: {
                  allOf: [{ type: "null" }, { type: "string", nullable: true }],
                },
              },
              {
                name: "X-AllOf-NonNull-Int",
                in: "header",
                required: true,
                schema: {
                  allOf: [
                    { type: "integer", nullable: true },
                    { type: "integer" },
                  ],
                },
              },
              {
                name: "X-AllOf-NonNull-Str",
                in: "header",
                required: true,
                schema: {
                  allOf: [
                    { type: "string", nullable: true },
                    { type: "string" },
                  ],
                },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
      },
      components: {
        schemas: {
          Token: { type: "string" },
          Count: { type: "integer" },
          NullableToken: { type: "string", nullable: true },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(spec))
    expectTypecheck(file)
    const { headerSchemas } = (await import(file)) as {
      headerSchemas: { listItems: Parser }
    }
    const base = {
      "X-Nullable-Str": null,
      "X-Nullable-Int": null,
      "X-Nullable-Bool": null,
      "X-Nullable-Arr": null,
      "X-Nullable-Items": ["a", null],
      "X-OneOf-Null": null,
      "X-OneOf-Sibling-Str": "ok",
      "X-OneOf-Bool-Str": "false",
      "X-Ref-Nullable": null,
      "X-Ref-Int": "7",
      "X-Ref-Sibling-Ignored": "tok",
      "X-AllOf-Nullable": null,
      "X-AllOf-Doc": null,
      "X-AllOf-NullOnly": null,
      "X-AllOf-NonNull-Int": "3",
      "X-AllOf-NonNull-Str": "v",
    }
    expect(headerSchemas.listItems.safeParse(base)).toEqual({
      success: true,
      data: {
        ...base,
        "X-Ref-Int": 7,
        "X-AllOf-NonNull-Int": 3,
      },
    })
    expect(
      headerSchemas.listItems.safeParse({
        ...base,
        "X-Nullable-Str": "ok",
        "X-Nullable-Int": "42",
        "X-Nullable-Bool": "true",
        "X-Nullable-Arr": ["x"],
        "X-OneOf-Null": "v",
        "X-OneOf-Bool-Str": false,
      })
    ).toEqual({
      success: true,
      data: {
        ...base,
        "X-Nullable-Str": "ok",
        "X-Nullable-Int": 42,
        "X-Nullable-Bool": true,
        "X-Nullable-Arr": ["x"],
        "X-OneOf-Null": "v",
        "X-OneOf-Bool-Str": false,
        "X-Ref-Int": 7,
        "X-AllOf-NonNull-Int": 3,
      },
    })
    // Required nullable headers reject undefined (including booleans)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-Nullable-Str": undefined })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-Nullable-Bool": undefined })
    ).toBe(false)
    // Non-nullable array with nullable items still rejects null array
    expect(
      parses(headerSchemas.listItems, { ...base, "X-Nullable-Items": null })
    ).toBe(false)
    // Sibling type restriction narrows union nullability
    expect(
      parses(headerSchemas.listItems, { ...base, "X-OneOf-Sibling-Str": null })
    ).toBe(false)
    // Non-nullable union with coercing branch rejects null
    expect(
      parses(headerSchemas.listItems, { ...base, "X-OneOf-Bool-Str": null })
    ).toBe(false)
    // Non-nullable numeric $ref rejects null instead of coercing to 0
    expect(
      parses(headerSchemas.listItems, { ...base, "X-Ref-Int": null })
    ).toBe(false)
    // Sibling nullable next to $ref is ignored in OAS 3.0
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Ref-Sibling-Ignored": null,
      })
    ).toBe(false)
    // allOf with a null-only branch rejects non-null strings
    expect(
      parses(headerSchemas.listItems, { ...base, "X-AllOf-NullOnly": "bad" })
    ).toBe(false)
    // allOf with a non-nullable branch rejects null (including numeric coercion)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-AllOf-NonNull-Int": null })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-AllOf-NonNull-Str": null })
    ).toBe(false)
  })

  test("handles OAS 3.1 type arrays, allOf narrowing and $ref sibling constraints on headers", async () => {
    const file = path.join(tempDir, "nullable-headers-oas31.ts")
    const spec = {
      openapi: "3.1.0",
      info: { title: "Nullable headers OAS 3.1", version: "1.0.0" },
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            parameters: [
              {
                name: "X-Type-Array",
                in: "header",
                required: true,
                schema: { type: ["integer", "null"] },
              },
              {
                name: "X-Null-Only",
                in: "header",
                required: true,
                schema: { type: "null" },
              },
              {
                name: "X-Ref-Narrowed",
                in: "header",
                required: true,
                schema: {
                  $ref: "#/components/schemas/MaybeToken",
                  type: "string",
                },
              },
              {
                name: "X-AllOf-NullOnly",
                in: "header",
                required: true,
                schema: {
                  allOf: [{ type: ["string", "null"] }, { type: "null" }],
                },
              },
              {
                name: "X-AllOf-Enum-NonNull",
                in: "header",
                required: true,
                schema: {
                  allOf: [{ type: ["string", "null"] }, { enum: ["on"] }],
                },
              },
              {
                name: "X-AllOf-Int-NonNull",
                in: "header",
                required: true,
                schema: {
                  allOf: [{ type: "integer" }, { type: ["integer", "null"] }],
                },
              },
              {
                name: "X-Ref-BoolStr-Narrowed",
                in: "header",
                required: true,
                schema: {
                  $ref: "#/components/schemas/BoolOrStr",
                  type: "string",
                },
              },
              {
                name: "X-AllOf-Order-Narrow",
                in: "header",
                required: true,
                schema: {
                  allOf: [
                    { type: ["number", "string", "null"] },
                    { type: "number" },
                  ],
                },
              },
              {
                name: "X-Enum-Overrides-NullType",
                in: "header",
                required: true,
                schema: {
                  type: ["string", "null"],
                  enum: ["on"],
                },
              },
              {
                name: "X-Nested-Union-Coerce",
                in: "header",
                required: true,
                schema: {
                  oneOf: [
                    { oneOf: [{ type: "boolean" }, { type: "string" }] },
                    { type: "array", items: { type: "string" } },
                  ],
                },
              },
              {
                name: "X-Nested-AnyOf-Int",
                in: "header",
                required: true,
                schema: {
                  anyOf: [{ oneOf: [{ type: "integer" }, { type: "string" }] }],
                },
              },
              {
                name: "X-Nullable-Bool-Union",
                in: "header",
                required: true,
                schema: {
                  type: ["boolean", "string", "null"],
                },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
        "/impossible": {
          get: {
            operationId: "impossibleHeader",
            parameters: [
              {
                name: "X-Impossible",
                in: "header",
                required: true,
                schema: {
                  oneOf: [{ allOf: [{ type: "null" }, { type: "string" }] }],
                },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
      },
      components: {
        schemas: {
          MaybeToken: { type: ["string", "null"] },
          BoolOrStr: { type: ["string", "boolean", "null"] },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(spec))
    expectTypecheck(file)
    const { headerSchemas } = (await import(file)) as {
      headerSchemas: { listItems: Parser; impossibleHeader: Parser }
    }
    const base = {
      "X-Type-Array": null,
      "X-Null-Only": null,
      "X-Ref-Narrowed": "tok",
      "X-AllOf-NullOnly": null,
      "X-AllOf-Enum-NonNull": "on",
      "X-AllOf-Int-NonNull": "5",
      "X-Ref-BoolStr-Narrowed": "ok",
      "X-AllOf-Order-Narrow": "4",
      "X-Enum-Overrides-NullType": "on",
      "X-Nested-Union-Coerce": "hi",
      "X-Nested-AnyOf-Int": "hi",
      "X-Nullable-Bool-Union": null,
    }
    expect(headerSchemas.listItems.safeParse(base)).toEqual({
      success: true,
      data: {
        ...base,
        "X-AllOf-Int-NonNull": 5,
        "X-AllOf-Order-Narrow": 4,
      },
    })
    expect(
      headerSchemas.listItems.safeParse({
        ...base,
        "X-Type-Array": "9",
        "X-Nullable-Bool-Union": "false",
      })
    ).toEqual({
      success: true,
      data: {
        ...base,
        "X-Type-Array": 9,
        "X-AllOf-Int-NonNull": 5,
        "X-AllOf-Order-Narrow": 4,
        "X-Nullable-Bool-Union": "false",
      },
    })
    expect(
      parses(headerSchemas.listItems, { ...base, "X-Ref-Narrowed": null })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-AllOf-NullOnly": "text" })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-AllOf-Enum-NonNull": null })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, { ...base, "X-AllOf-Int-NonNull": null })
    ).toBe(false)
    // OAS 3.1 $ref sibling type narrows out boolean and null
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Ref-BoolStr-Narrowed": true,
      })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Ref-BoolStr-Narrowed": null,
      })
    ).toBe(false)
    // Header allOf intersects types regardless of part order
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-AllOf-Order-Narrow": "abc",
      })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-AllOf-Order-Narrow": null,
      })
    ).toBe(false)
    // Enum excluding null narrows nullable type array
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Enum-Overrides-NullType": null,
      })
    ).toBe(false)
    // Nested unions keep non-null coercion guards
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Nested-Union-Coerce": null,
      })
    ).toBe(false)
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Nested-AnyOf-Int": null,
      })
    ).toBe(false)
    // Required nullable boolean union rejects undefined
    expect(
      parses(headerSchemas.listItems, {
        ...base,
        "X-Nullable-Bool-Union": undefined,
      })
    ).toBe(false)
    // Union of only impossible branches stays z.never()
    expect(
      parses(headerSchemas.impossibleHeader, { "X-Impossible": "abc" })
    ).toBe(false)
    expect(
      parses(headerSchemas.impossibleHeader, { "X-Impossible": null })
    ).toBe(false)
  })

  test("preserves unconstrained nullability, array branch unions, boolean schemas and number+boolean order on headers", async () => {
    const file = path.join(tempDir, "nullable-headers-r3.ts")
    const spec = {
      openapi: "3.1.0",
      info: { title: "Header edge cases", version: "1.0.0" },
      paths: {
        "/edge": {
          get: {
            operationId: "edgeHeaders",
            parameters: [
              {
                name: "X-Unconstrained-Null",
                in: "header",
                required: true,
                schema: { anyOf: [{}, { type: "null" }] },
              },
              {
                name: "X-Array-Union",
                in: "header",
                required: true,
                schema: {
                  anyOf: [
                    { type: "array", items: { type: "string" } },
                    { type: "array", items: { type: "null" } },
                  ],
                },
              },
              {
                name: "X-AnyOf-False",
                in: "header",
                required: true,
                schema: { anyOf: [{ type: ["string", "null"] }, false] },
              },
              {
                name: "X-Num-Bool-Null",
                in: "header",
                required: true,
                schema: { type: ["number", "boolean", "null"] },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
        "/false": {
          get: {
            operationId: "allOfFalse",
            parameters: [
              {
                name: "X-AllOf-False",
                in: "header",
                required: true,
                schema: { allOf: [{ type: ["string", "null"] }, false] },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(spec))
    expectTypecheck(file)
    const { headerSchemas } = (await import(file)) as {
      headerSchemas: { edgeHeaders: Parser; allOfFalse: Parser }
    }
    const base = {
      "X-Unconstrained-Null": null,
      "X-Array-Union": ["hi"],
      "X-AnyOf-False": null,
      "X-Num-Bool-Null": true,
    }
    expect(headerSchemas.edgeHeaders.safeParse(base)).toEqual({
      success: true,
      data: base,
    })
    expect(
      headerSchemas.edgeHeaders.safeParse({
        ...base,
        "X-Array-Union": [null],
        "X-Num-Bool-Null": "42",
      })
    ).toEqual({
      success: true,
      data: {
        ...base,
        "X-Array-Union": [null],
        "X-Num-Bool-Null": 42,
      },
    })
    // Mixed array elements that match neither array branch are rejected
    expect(
      parses(headerSchemas.edgeHeaders, {
        ...base,
        "X-Array-Union": ["hi", null],
      })
    ).toBe(false)
    // Required nullable number+boolean rejects undefined
    expect(
      parses(headerSchemas.edgeHeaders, {
        ...base,
        "X-Num-Bool-Null": undefined,
      })
    ).toBe(false)
    // allOf with `false` schema rejects everything including null
    expect(parses(headerSchemas.allOfFalse, { "X-AllOf-False": null })).toBe(
      false
    )
    expect(parses(headerSchemas.allOfFalse, { "X-AllOf-False": "ok" })).toBe(
      false
    )
  })

  test("enforces exclusive oneOf semantics on overlapping header branches", async () => {
    const file = path.join(tempDir, "nullable-headers-exclusive-oneof.ts")
    const spec = {
      openapi: "3.0.3",
      info: { title: "Exclusive oneOf headers", version: "1.0.0" },
      paths: {
        "/dup": {
          get: {
            operationId: "dupString",
            parameters: [
              {
                name: "X-Dup",
                in: "header",
                required: true,
                schema: { oneOf: [{ type: "string" }, { type: "string" }] },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
        "/null-overlap": {
          get: {
            operationId: "nullOverlap",
            parameters: [
              {
                name: "X-Null-Overlap",
                in: "header",
                required: true,
                schema: {
                  oneOf: [{ type: "string", nullable: true }, { type: "null" }],
                },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
        "/allof-anyof-oneof": {
          get: {
            operationId: "allOfAnyOfOneOf",
            parameters: [
              {
                name: "X-Composed-OneOf",
                in: "header",
                required: true,
                schema: {
                  allOf: [
                    {
                      anyOf: [
                        { oneOf: [{ type: "string" }, { type: "string" }] },
                        { type: "number" },
                      ],
                    },
                    { type: "string" },
                  ],
                },
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(spec))
    expectTypecheck(file)
    const { headerSchemas } = (await import(file)) as {
      headerSchemas: {
        dupString: Parser
        nullOverlap: Parser
        allOfAnyOfOneOf: Parser
      }
    }
    // Two identical string branches match every string twice -> must reject
    expect(parses(headerSchemas.dupString, { "X-Dup": "abc" })).toBe(false)
    expect(parses(headerSchemas.dupString, { "X-Dup": null })).toBe(false)
    // "abc" matches only branch 1; null matches both branches -> rejected
    expect(parses(headerSchemas.nullOverlap, { "X-Null-Overlap": "abc" })).toBe(
      true
    )
    expect(parses(headerSchemas.nullOverlap, { "X-Null-Overlap": null })).toBe(
      false
    )
    // allOf narrowing anyOf([oneOf([string, string]), number]) to string still rejects strings
    expect(
      parses(headerSchemas.allOfAnyOfOneOf, { "X-Composed-OneOf": "abc" })
    ).toBe(false)
  })

  for (const optionalType of ["optional", "nullable", "nullish"] as const) {
    test(`optional nullable header avoids double nullable (${optionalType})`, async () => {
      const file = path.join(tempDir, `nullable-header-${optionalType}.ts`)
      const spec = {
        openapi: "3.0.3",
        info: { title: "Optional nullable header", version: "1.0.0" },
        paths: {
          "/ping": {
            get: {
              operationId: "ping",
              parameters: [
                {
                  name: "X-Trace",
                  in: "header",
                  required: false,
                  schema: { type: "string", nullable: true },
                },
              ],
              responses: { "204": { description: "ok" } },
            },
          },
        },
      } as unknown as OpenAPISpec
      const code = generate(spec, { types: { optionalType } })
      expect(code).not.toContain(".nullable().nullable()")
      expect(code).not.toContain(".nullable().nullish()")
      fs.writeFileSync(file, code)
      expectTypecheck(file)
      const { headerSchemas } = (await import(file)) as {
        headerSchemas: { ping: Parser }
      }
      expect(parses(headerSchemas.ping, { "X-Trace": "abc" })).toBe(true)
      expect(parses(headerSchemas.ping, { "X-Trace": null })).toBe(true)
      expect(parses(headerSchemas.ping, {})).toBe(optionalType !== "nullable")
    })
  }

  test("Swagger 2 x-nullable header parameter accepts null", async () => {
    const file = path.join(tempDir, "swagger-nullable-header.ts")
    const swagger = {
      swagger: "2.0",
      info: { title: "Swagger nullable header", version: "1.0.0" },
      paths: {
        "/ping": {
          get: {
            operationId: "ping",
            parameters: [
              {
                name: "X-Tenant",
                in: "header",
                type: "string",
                required: true,
                "x-nullable": true,
              },
            ],
            responses: { "204": { description: "ok" } },
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(swagger))
    expectTypecheck(file)
    const { headerSchemas } = (await import(file)) as {
      headerSchemas: { ping: Parser }
    }
    expect(parses(headerSchemas.ping, { "X-Tenant": "acme" })).toBe(true)
    expect(parses(headerSchemas.ping, { "X-Tenant": null })).toBe(true)
    expect(parses(headerSchemas.ping, {})).toBe(false)
  })
})

describe("named type: object with oneOf", () => {
  test("preserves oneOf, discriminator, nullable and sibling properties on named object schemas", async () => {
    const file = generateInline("named-object-oneof", {
      Cat: {
        type: "object",
        required: ["kind", "meows"],
        properties: {
          kind: { type: "string", enum: ["cat"] },
          meows: { type: "boolean" },
        },
      },
      Dog: {
        type: "object",
        required: ["kind", "barks"],
        properties: {
          kind: { type: "string", enum: ["dog"] },
          barks: { type: "boolean" },
        },
      },
      Pet: {
        type: "object",
        oneOf: [
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
      },
      DiscriminatedPet: {
        type: "object",
        discriminator: { propertyName: "kind" },
        oneOf: [
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
      },
      NullablePet: {
        type: "object",
        nullable: true,
        oneOf: [
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
      },
      Event: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
        },
        oneOf: [
          {
            type: "object",
            required: ["a"],
            properties: { a: { type: "string" } },
          },
          {
            type: "object",
            required: ["b"],
            properties: { b: { type: "number" } },
          },
        ],
      },
      StrictObjectOneOf: {
        type: "object",
        oneOf: [
          { type: "string" },
          {
            type: "object",
            nullable: true,
            required: ["a"],
            properties: { a: { type: "string" } },
          },
        ],
      },
      ObjectAnyOf: {
        type: "object",
        anyOf: [
          { type: "string" },
          { type: "null" },
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
      },
      StrictArrayOneOf: {
        type: "array",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      DefaultMergeOneOf: {
        type: "object",
        additionalProperties: true,
        properties: {
          a: { type: "string", default: "base" },
        },
        oneOf: [
          {
            type: "object",
            properties: {
              a: { type: "string", default: "branch" },
            },
          },
        ],
      },
      ParentEnumOverBranch: {
        type: "object",
        properties: {
          v: { enum: ["ok"] },
        },
        oneOf: [
          {
            type: "object",
            properties: {
              v: { type: "string" },
            },
          },
        ],
      },
      ArrayItemDefaultOneOf: {
        type: "array",
        items: {
          type: "object",
          properties: { x: { type: "string", default: "base" } },
        },
        oneOf: [
          {
            type: "array",
            items: {
              type: "object",
              properties: { x: { type: "string", default: "branch" } },
            },
          },
        ],
      },
      SingleBranchPet: {
        type: "object",
        oneOf: [
          {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        ],
      },
      SinglePartAlias: {
        allOf: [{ $ref: "#/components/schemas/SingleBranchPet" }],
      },
      MergedSingleBranch: {
        allOf: [
          { $ref: "#/components/schemas/SingleBranchPet" },
          { type: "object", properties: { tag: { type: "string" } } },
        ],
      },
      BranchCatchallOneOf: {
        type: "object",
        properties: { a: { type: "number" } },
        oneOf: [
          {
            type: "object",
            properties: { b: { type: "number" } },
            additionalProperties: { type: "number" },
          },
        ],
      },
      OptionalId: {
        type: "object",
        properties: { id: { type: "string" } },
      },
      RequiredOverAllOfMerge: {
        type: "object",
        required: ["id"],
        oneOf: [
          {
            allOf: [
              { type: "object", properties: { id: { type: "string" } } },
              { $ref: "#/components/schemas/OptionalId" },
            ],
          },
        ],
      },
      RequiredAllowsNonObject: {
        required: ["id"],
        oneOf: [
          { type: "string" },
          { type: "object", properties: { id: { type: "string" } } },
        ],
      },
      RequiredOnlyBranches: {
        type: "object",
        oneOf: [{ required: ["a"] }, { required: ["b"] }],
      },
      AdditionalPropsOneOf: {
        type: "object",
        additionalProperties: { type: "string" },
        oneOf: [
          {
            type: "object",
            required: ["a"],
            properties: { a: { type: "string" } },
          },
        ],
      },
      RefBranch: {
        type: "object",
        required: ["a"],
        properties: {
          a: { type: "string" },
          id: { type: "string" },
        },
      },
      RequiredOverRefOneOf: {
        type: "object",
        required: ["id"],
        oneOf: [{ $ref: "#/components/schemas/RefBranch" }],
      },
      CombinedAllOfOneOf: {
        allOf: [
          { $ref: "#/components/schemas/Pet" },
          { type: "object", properties: { tag: { type: "string" } } },
        ],
      },
      NotOption: {
        type: "object",
        properties: {
          kind: { type: "string" },
          name: { type: "string" },
        },
        not: {
          required: ["name"],
          properties: { name: { const: "admin" } },
        },
      },
      NotChoice: {
        oneOf: [{ $ref: "#/components/schemas/NotOption" }],
        discriminator: { propertyName: "kind" },
      },
      ObjectNot: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
        not: {
          required: ["name"],
          properties: { name: { const: "admin" } },
        },
      },
      Holder: {
        type: "object",
        properties: {
          badDefault: {
            $ref: "#/components/schemas/Pet",
            default: {},
          },
          goodDefault: {
            $ref: "#/components/schemas/Pet",
            default: { kind: "cat", meows: true },
          },
          badCombinedDefault: {
            $ref: "#/components/schemas/CombinedAllOfOneOf",
            default: {},
          },
          badSingleAliasDefault: {
            $ref: "#/components/schemas/SinglePartAlias",
            default: {},
          },
          badMergedSingleDefault: {
            $ref: "#/components/schemas/MergedSingleBranch",
            default: { tag: "ok" },
          },
          badBranchCatchallDefault: {
            $ref: "#/components/schemas/BranchCatchallOneOf",
            default: { a: 1, b: 2, extra: "bad" },
          },
          badAdditionalDefault: {
            $ref: "#/components/schemas/AdditionalPropsOneOf",
            default: { a: "ok", extra: 123 },
          },
          goodAdditionalDefault: {
            $ref: "#/components/schemas/AdditionalPropsOneOf",
            default: { a: "ok", extra: "yes" },
          },
          badNotOptionDefault: {
            $ref: "#/components/schemas/NotOption",
            default: { name: "alice" },
          },
          badRequiredRefDefault: {
            $ref: "#/components/schemas/RequiredOverRefOneOf",
            default: { a: "ok" },
          },
        },
      },
    })
    expectTypecheck(file)
    // Verify inferred types narrow out non-object / non-array branches
    const typeCheckFile = path.join(tempDir, "named-object-oneof-types.ts")
    fs.writeFileSync(
      typeCheckFile,
      [
        `import type { StrictObjectOneOf, ObjectAnyOf, StrictArrayOneOf } from "./named-object-oneof";`,
        `export const okObj: StrictObjectOneOf = { a: "ok" };`,
        `// @ts-expect-error string must not satisfy StrictObjectOneOf`,
        `export const badObjStr: StrictObjectOneOf = "bad";`,
        `// @ts-expect-error null must not satisfy StrictObjectOneOf`,
        `export const badObjNull: StrictObjectOneOf = null;`,
        `// @ts-expect-error array must not satisfy StrictObjectOneOf`,
        `export const badObjArr: StrictObjectOneOf = [];`,
        `// @ts-expect-error string must not satisfy ObjectAnyOf`,
        `export const badAnyStr: ObjectAnyOf = "bad";`,
        `// @ts-expect-error null must not satisfy ObjectAnyOf`,
        `export const badAnyNull: ObjectAnyOf = null;`,
        `export const okArr: StrictArrayOneOf = ["a"];`,
        `// @ts-expect-error string must not satisfy StrictArrayOneOf`,
        `export const badArrStr: StrictArrayOneOf = "bad";`,
      ].join("\n")
    )
    expectTypecheck(typeCheckFile)

    const {
      Pet,
      DiscriminatedPet,
      NullablePet,
      Event,
      StrictObjectOneOf,
      ObjectAnyOf,
      StrictArrayOneOf,
      DefaultMergeOneOf,
      ParentEnumOverBranch,
      ArrayItemDefaultOneOf,
      RequiredOverAllOfMerge,
      RequiredAllowsNonObject,
      RequiredOnlyBranches,
      AdditionalPropsOneOf,
      RequiredOverRefOneOf,
      ObjectNot,
      Holder,
    } = await load(file)

    const cat = { kind: "cat", meows: true }
    const dog = { kind: "dog", barks: false }
    expect(parses(Pet, cat)).toBe(true)
    expect(parses(Pet, dog)).toBe(true)
    expect(parses(Pet, {})).toBe(false)
    expect(parses(Pet, null)).toBe(false)

    expect(parses(DiscriminatedPet, cat)).toBe(true)
    expect(parses(DiscriminatedPet, dog)).toBe(true)
    expect(parses(DiscriminatedPet, {})).toBe(false)
    expect(parses(DiscriminatedPet, { kind: "cat", barks: true })).toBe(false)

    expect(parses(NullablePet, cat)).toBe(true)
    expect(parses(NullablePet, null)).toBe(true)
    expect(parses(NullablePet, {})).toBe(false)

    expect(Event?.safeParse({ id: "1", a: "ok" })).toEqual({
      success: true,
      data: { id: "1", a: "ok" },
    })
    expect(Event?.safeParse({ id: "2", b: 3 })).toEqual({
      success: true,
      data: { id: "2", b: 3 },
    })
    expect(parses(Event, { a: "ok" })).toBe(false)
    expect(parses(Event, { id: "1" })).toBe(false)

    expect(parses(StrictObjectOneOf, { a: "ok" })).toBe(true)
    expect(parses(StrictObjectOneOf, "hello")).toBe(false)
    expect(parses(StrictObjectOneOf, null)).toBe(false)
    expect(parses(StrictObjectOneOf, [])).toBe(false)

    expect(parses(ObjectAnyOf, cat)).toBe(true)
    expect(parses(ObjectAnyOf, "bad")).toBe(false)
    expect(parses(ObjectAnyOf, null)).toBe(false)
    expect(parses(ObjectAnyOf, {})).toBe(false)

    expect(parses(StrictArrayOneOf, ["a"])).toBe(true)
    expect(parses(StrictArrayOneOf, "bad")).toBe(false)

    // Sibling + branch defaults never throw Unmergable intersection (even with additionalProperties: true or arrays)
    expect(DefaultMergeOneOf?.safeParse({})).toEqual({
      success: true,
      data: { a: "branch" },
    })
    expect(ArrayItemDefaultOneOf?.safeParse([{}])).toEqual({
      success: true,
      data: [{ x: "branch" }],
    })

    // Parent constraints are not overwritten by looser branch properties
    expect(parses(ParentEnumOverBranch, { v: "ok" })).toBe(true)
    expect(parses(ParentEnumOverBranch, { v: "bad" })).toBe(false)

    // Later allOf merge loosening a required key still gets guarded
    expect(parses(RequiredOverAllOfMerge, {})).toBe(false)
    expect(parses(RequiredOverAllOfMerge, { id: "1" })).toBe(true)

    // Required keyword applies only to object instances, not string branches
    expect(parses(RequiredAllowsNonObject, "abc")).toBe(true)
    expect(parses(RequiredAllowsNonObject, {})).toBe(false)
    expect(parses(RequiredAllowsNonObject, { id: "1" })).toBe(true)

    // Required-only oneOf branches enforce required keys
    expect(parses(RequiredOnlyBranches, {})).toBe(false)
    expect(parses(RequiredOnlyBranches, { a: 1 })).toBe(true)
    expect(parses(RequiredOnlyBranches, { b: 2 })).toBe(true)

    expect(parses(AdditionalPropsOneOf, { a: "ok", extra: "yes" })).toBe(true)
    expect(parses(AdditionalPropsOneOf, { a: "ok", extra: 123 })).toBe(false)

    // Parent required applies across $ref oneOf branches
    expect(parses(RequiredOverRefOneOf, { a: "ok" })).toBe(false)
    expect(parses(RequiredOverRefOneOf, { a: "ok", id: "1" })).toBe(true)

    expect(parses(ObjectNot, { name: "alice" })).toBe(true)
    expect(parses(ObjectNot, { name: "admin" })).toBe(false)

    // Invalid defaults are skipped; valid defaults are applied.
    expect(Holder?.safeParse({})).toEqual({
      success: true,
      data: {
        goodDefault: cat,
        goodAdditionalDefault: { a: "ok", extra: "yes" },
      },
    })
  })

  test("generated guards are unaffected by components named Object, Extract, Record or Array", async () => {
    const file = generateInline("shadowed-globals-oneof", {
      Object: { type: "string" },
      Extract: { type: "string" },
      Record: { type: "string" },
      Array: { type: "string" },
      GuardedObj: {
        type: "object",
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["x"],
            properties: { x: { type: "string" } },
          },
        ],
      },
      GuardedArr: {
        type: "array",
        oneOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
      GuardedReq: {
        type: "object",
        required: ["id"],
        oneOf: [
          {
            type: "object",
            properties: { a: { type: "string" } },
          },
        ],
      },
    })
    expectTypecheck(file)
    const { GuardedObj, GuardedArr, GuardedReq } = await load(file)
    expect(parses(GuardedObj, { x: "ok" })).toBe(true)
    expect(parses(GuardedObj, "bad")).toBe(false)
    expect(parses(GuardedObj, [])).toBe(false)
    expect(parses(GuardedArr, ["ok"])).toBe(true)
    expect(parses(GuardedArr, "bad")).toBe(false)
    expect(parses(GuardedReq, {})).toBe(false)
    expect(parses(GuardedReq, { id: "1", a: "ok" })).toBe(true)
  })

  test("handles referenced defaults, open enums, unrelated parent defaults, branch constraint violations, alias merges and not defaults", async () => {
    const file = path.join(tempDir, "named-object-oneof-r3.ts")
    const spec = {
      openapi: "3.0.3",
      info: { title: "Object oneOf edge cases", version: "1.0.0" },
      paths: {},
      components: {
        schemas: {
          NestedBase: {
            type: "object",
            properties: { x: { type: "string", default: "base" } },
          },
          NestedBranch: {
            type: "object",
            properties: { x: { type: "string", default: "branch" } },
          },
          RefNestedDefaults: {
            type: "object",
            properties: { nested: { $ref: "#/components/schemas/NestedBase" } },
            oneOf: [
              {
                type: "object",
                properties: {
                  nested: { $ref: "#/components/schemas/NestedBranch" },
                },
              },
            ],
          },
          NestedDisjointRequired: {
            type: "object",
            required: ["details"],
            properties: {
              details: {
                type: "object",
                required: ["enabled"],
                properties: {
                  enabled: { type: "boolean" },
                  note: { type: "string" },
                },
              },
            },
            oneOf: [
              {
                type: "object",
                required: ["details"],
                properties: {
                  details: {
                    type: "object",
                    required: ["kind"],
                    properties: { kind: { type: "string" } },
                  },
                },
              },
            ],
          },
          NestedArrayMerge: {
            type: "array",
            items: {
              type: "object",
              required: ["a"],
              properties: { a: { type: "string" } },
            },
            oneOf: [
              {
                type: "array",
                items: {
                  type: "object",
                  required: ["b"],
                  properties: { b: { type: "number" } },
                },
              },
            ],
          },
          NameEnum: {
            type: "string",
            enum: ["known"],
          },
          OpenEnumBranch: {
            type: "object",
            properties: { name: { type: "string" } },
            oneOf: [
              {
                type: "object",
                properties: {
                  name: { $ref: "#/components/schemas/NameEnum" },
                },
              },
            ],
          },
          OpenEnumParent: {
            type: "object",
            properties: { name: { $ref: "#/components/schemas/NameEnum" } },
            oneOf: [
              {
                type: "object",
                properties: { name: { type: "string" } },
              },
            ],
          },
          UnrelatedDefaults: {
            type: "object",
            properties: { base: { type: "string", default: "base" } },
            oneOf: [
              {
                type: "object",
                properties: { other: { type: "string", default: "branch" } },
              },
            ],
          },
          BranchDefaultViolatesParent: {
            type: "object",
            properties: { x: { enum: ["ok"] } },
            oneOf: [
              {
                type: "object",
                properties: { x: { type: "string", default: "bad" } },
              },
            ],
          },
          DefaultedBase: {
            type: "object",
            properties: { x: { type: "string", default: "yes" } },
          },
          DefaultedAlias: {
            type: "object",
            oneOf: [{ $ref: "#/components/schemas/DefaultedBase" }],
          },
          MergedDefaultedAlias: {
            allOf: [
              { $ref: "#/components/schemas/DefaultedAlias" },
              { type: "object", properties: { tag: { type: "string" } } },
            ],
          },
          OptionalId: {
            type: "object",
            properties: { id: { type: "string" } },
          },
          RefAllOfLoose: {
            allOf: [
              {
                type: "object",
                required: ["id"],
                properties: { id: { type: "string" } },
              },
              { $ref: "#/components/schemas/OptionalId" },
            ],
          },
          RequiredOverRefAllOfLoose: {
            type: "object",
            required: ["id"],
            oneOf: [{ $ref: "#/components/schemas/RefAllOfLoose" }],
          },
          NotAdmin: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" } },
            not: {
              required: ["name"],
              properties: { name: { const: "admin" } },
            },
          },
          DefaultHolder: {
            type: "object",
            properties: {
              mergedAlias: {
                $ref: "#/components/schemas/MergedDefaultedAlias",
                default: {},
              },
              badNotDefault: {
                $ref: "#/components/schemas/NotAdmin",
                default: { name: "admin" },
              },
              goodNotDefault: {
                $ref: "#/components/schemas/NotAdmin",
                default: { name: "alice" },
              },
            },
          },
        },
      },
    } as unknown as OpenAPISpec
    fs.writeFileSync(file, generate(spec, { openEnums: true }))
    expectTypecheck(file)
    const {
      RefNestedDefaults,
      NestedDisjointRequired,
      NestedArrayMerge,
      OpenEnumBranch,
      OpenEnumParent,
      UnrelatedDefaults,
      BranchDefaultViolatesParent,
      RequiredOverRefAllOfLoose,
      DefaultHolder,
    } = await load(file)

    expect(RefNestedDefaults?.safeParse({ nested: {} })).toEqual({
      success: true,
      data: { nested: { x: "branch" } },
    })
    expect(
      NestedDisjointRequired?.safeParse({
        details: { enabled: false, note: "hi", kind: "x" },
      })
    ).toEqual({
      success: true,
      data: { details: { enabled: false, note: "hi", kind: "x" } },
    })
    expect(parses(NestedDisjointRequired, { details: { kind: "x" } })).toBe(
      false
    )
    expect(NestedArrayMerge?.safeParse([{ a: "a", b: 2 }])).toEqual({
      success: true,
      data: [{ a: "a", b: 2 }],
    })
    expect(parses(NestedArrayMerge, [{ a: "a" }])).toBe(false)
    expect(parses(OpenEnumBranch, { name: "future" })).toBe(true)
    expect(parses(OpenEnumParent, { name: "future" })).toBe(true)
    expect(UnrelatedDefaults?.safeParse({})).toEqual({
      success: true,
      data: { base: "base", other: "branch" },
    })
    expect(parses(BranchDefaultViolatesParent, {})).toBe(false)
    expect(parses(BranchDefaultViolatesParent, { x: "ok" })).toBe(true)
    expect(parses(RequiredOverRefAllOfLoose, {})).toBe(false)
    expect(parses(RequiredOverRefAllOfLoose, { id: "1" })).toBe(true)
    expect(DefaultHolder?.safeParse({})).toEqual({
      success: true,
      data: { goodNotDefault: { name: "alice" } },
    })
  })

  test("enforces exclusive oneOf matching and allows sibling defaults alongside strict branches", async () => {
    const file = generateInline("exclusive-oneof-and-strict-sibling", {
      ExclusiveAB: {
        type: "object",
        oneOf: [
          {
            type: "object",
            required: ["a"],
            properties: { a: { type: "string" } },
          },
          {
            type: "object",
            required: ["b"],
            properties: { b: { type: "string" } },
          },
        ],
      },
      DoubleNullOneOf: {
        oneOf: [
          { type: "string", nullable: true },
          { type: "number", nullable: true },
        ],
      },
      SiblingDefaultStrictBranch: {
        type: "object",
        properties: {
          a: { type: "string", default: "base" },
        },
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["b"],
            properties: { b: { type: "number" } },
          },
        ],
      },
      SiblingDefaultTwoStrictBranches: {
        type: "object",
        properties: {
          a: { type: "string", default: "base" },
        },
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["b"],
            properties: { b: { type: "number" } },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["c"],
            properties: { c: { type: "string" } },
          },
        ],
      },
      NullableConstOverlap: {
        oneOf: [
          {
            type: "object",
            required: ["kind"],
            properties: { kind: { const: "a", nullable: true } },
          },
          {
            type: "object",
            required: ["kind"],
            properties: { kind: { const: "b", nullable: true } },
          },
        ],
      },
      DefaultCheck: {
        type: "object",
        properties: {
          bothBranches: {
            $ref: "#/components/schemas/ExclusiveAB",
            default: { a: "a", b: "b" },
          },
          singleBranch: {
            $ref: "#/components/schemas/ExclusiveAB",
            default: { a: "a" },
          },
        },
      },
    })
    expectTypecheck(file)
    const {
      ExclusiveAB,
      DoubleNullOneOf,
      SiblingDefaultStrictBranch,
      SiblingDefaultTwoStrictBranches,
      NullableConstOverlap,
      DefaultCheck,
    } = await load(file)

    expect(parses(ExclusiveAB, { a: "a" })).toBe(true)
    expect(parses(ExclusiveAB, { b: "b" })).toBe(true)
    expect(parses(ExclusiveAB, { a: "a", b: "b" })).toBe(false)
    expect(parses(ExclusiveAB, {})).toBe(false)

    expect(parses(DoubleNullOneOf, "ok")).toBe(true)
    expect(parses(DoubleNullOneOf, 1)).toBe(true)
    expect(parses(DoubleNullOneOf, null)).toBe(false)

    // Sibling default key `a` is not rejected by strict branch's additionalProperties: false
    expect(SiblingDefaultStrictBranch?.safeParse({ b: 1 })).toEqual({
      success: true,
      data: { a: "base", b: 1 },
    })
    // Original input with an extra key is still rejected by strict branch
    expect(parses(SiblingDefaultStrictBranch, { b: 1, extra: 2 })).toBe(false)

    expect(SiblingDefaultTwoStrictBranches?.safeParse({ b: 1 })).toEqual({
      success: true,
      data: { a: "base", b: 1 },
    })
    expect(SiblingDefaultTwoStrictBranches?.safeParse({ c: "hi" })).toEqual({
      success: true,
      data: { a: "base", c: "hi" },
    })
    expect(parses(SiblingDefaultTwoStrictBranches, { b: 1, c: "hi" })).toBe(
      false
    )

    // Nullable const properties overlap on null and must reject { kind: null }
    expect(parses(NullableConstOverlap, { kind: "a" })).toBe(true)
    expect(parses(NullableConstOverlap, { kind: "b" })).toBe(true)
    expect(parses(NullableConstOverlap, { kind: null })).toBe(false)

    // Multi-matching default is skipped; single-matching default is kept
    expect(DefaultCheck?.safeParse({})).toEqual({
      success: true,
      data: { singleBranch: { a: "a" } },
    })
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
