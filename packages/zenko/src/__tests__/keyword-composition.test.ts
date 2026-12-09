import * as fs from "node:fs"
import * as path from "node:path"

import { afterAll, describe, expect, test } from "bun:test"
import { z } from "zod"

import { generate, type GenerateOptions } from "../zenko"

const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".keywords-"))
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))
let sequence = 0

async function compile(
  schemas: Record<string, unknown>,
  options: GenerateOptions = {},
  openapi = "3.1.0",
  paths: Parameters<typeof generate>[0]["paths"] = {}
) {
  const code = generate(
    { openapi, info: {}, paths, components: { schemas } },
    { strictNumeric: true, ...options }
  )
  const file = path.join(tempDir, `${sequence++}.ts`)
  fs.writeFileSync(file, code)
  const exports: unknown = await import(file)
  const validators = z.record(z.string(), z.unknown()).parse(exports)
  const parser = (name: string): z.ZodType => {
    const value = validators[name]
    if (!(value instanceof z.ZodType)) throw new Error(`Missing schema ${name}`)
    return value
  }
  return { code, file, parser }
}

function expectTypecheck(file: string): void {
  const result = Bun.spawnSync([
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
  expect(
    result.exitCode,
    result.stdout.toString() + result.stderr.toString()
  ).toBe(0)
}

const constrained = [
  {
    name: "UnionWithBounds",
    schema: {
      type: "string",
      maxLength: 1,
      anyOf: [{ type: "string" }],
      enum: ["a", "abc"],
    },
    good: "a",
    bad: "abc",
  },
  {
    name: "Short",
    schema: { type: "string", maxLength: 1, enum: ["a", "abc"] },
    good: "a",
    bad: "abc",
  },
  {
    name: "Small",
    schema: { type: "integer", maximum: 5, enum: [1, 9] },
    good: 1,
    bad: 9,
  },
  {
    name: "Unique",
    schema: {
      type: "array",
      items: { type: "integer" },
      uniqueItems: true,
      enum: [
        [1, 2],
        [1, 1],
      ],
    },
    good: [1, 2],
    bad: [1, 1],
  },
  {
    name: "Object",
    schema: {
      type: "object",
      properties: { x: { type: "string" } },
      enum: [{ x: "a" }, { x: 1 }],
    },
    good: { x: "a" },
    bad: { x: 1 },
  },
  {
    name: "Untyped",
    schema: { maxLength: 1, enum: ["a", "abc", 1] },
    good: 1,
    bad: "abc",
  },
]

const conflicts = [
  { type: "integer", const: "a" },
  { const: "a", not: { type: "string" } },
  { const: "a", oneOf: [{ type: "number" }, { type: "boolean" }] },
  { const: "a", anyOf: [{ type: "number" }, { type: "boolean" }] },
  { type: "string", maxLength: 1, const: "abc" },
  { type: "object", const: { x: 1 }, properties: { x: { type: "string" } } },
  { type: "array", const: [1], items: { type: "string" } },
  { const: "a", enum: ["b"] },
]

describe("issue #124 keyword composition", () => {
  for (const { name, schema, good, bad } of constrained) {
    test(`${name} enum applies siblings in named and inline schemas`, async () => {
      const { parser } = await compile(
        {
          Value: schema,
          Holder: {
            type: "object",
            required: ["x"],
            properties: { x: schema },
          },
        },
        { strictNumeric: true }
      )
      expect(parser("Value").safeParse(good).success).toBe(true)
      expect(parser("Value").safeParse(bad).success).toBe(false)
      expect(parser("Holder").safeParse({ x: good }).success).toBe(true)
      expect(parser("Holder").safeParse({ x: bad }).success).toBe(false)
    })
  }

  for (const [index, schema] of conflicts.entries()) {
    test(`conflicting const ${index} rejects its value in named and inline schemas`, async () => {
      const { parser } = await compile({
        Value: schema,
        Holder: { type: "object", required: ["x"], properties: { x: schema } },
      })
      expect(parser("Value").safeParse(schema.const).success).toBe(false)
      expect(parser("Holder").safeParse({ x: schema.const }).success).toBe(
        false
      )
    })
  }

  test("open enum const narrows known values but keeps unknown string tagging", async () => {
    const { parser } = await compile(
      { OpenConst: { const: "a", enum: ["a", "b"] } },
      { openEnums: ["OpenConst"] }
    )
    expect(parser("OpenConst").parse("a")).toBe("a")
    expect(parser("OpenConst").parse("b")).toBe("Unknown:b")
    expect(parser("OpenConst").parse("future")).toBe("Unknown:future")
  })

  for (const openapi of ["3.0.3", "3.1.0"]) {
    test(`${openapi} reference siblings follow the document version`, async () => {
      const { parser } = await compile(
        {
          Letter: { type: "string" },
          Alias: { $ref: "#/components/schemas/Letter", const: "y" },
          Short: { $ref: "#/components/schemas/Letter", maxLength: 1 },
          Holder: {
            type: "object",
            properties: {
              x: { $ref: "#/components/schemas/Letter", const: "y" },
            },
          },
        },
        {},
        openapi
      )
      expect(parser("Alias").safeParse("y").success).toBe(true)
      expect(parser("Alias").safeParse("z").success).toBe(openapi === "3.0.3")
      expect(parser("Short").safeParse("zz").success).toBe(openapi === "3.0.3")
      expect(parser("Holder").safeParse({ x: "z" }).success).toBe(
        openapi === "3.0.3"
      )
    })
  }

  test("compatible const discriminators remain literals and generated code typechecks", async () => {
    const { code, file, parser } = await compile(
      {
        Cat: {
          type: "object",
          required: ["kind"],
          properties: { kind: { type: "string", const: "cat" } },
        },
        Dog: {
          type: "object",
          required: ["kind"],
          properties: { kind: { type: "string", const: "dog" } },
        },
        Pet: {
          oneOf: [
            { $ref: "#/components/schemas/Cat" },
            { $ref: "#/components/schemas/Dog" },
          ],
          discriminator: { propertyName: "kind" },
        },
        ...Object.fromEntries(
          constrained.map(({ name, schema }) => [name, schema])
        ),
      },
      { strictNumeric: true }
    )
    expect(code).toContain('kind: z.literal("cat")')
    expect(parser("Pet").safeParse({ kind: "cat" }).success).toBe(true)
    expectTypecheck(file)
  })

  test("3.0 nullable enums retain established compatibility behavior", async () => {
    const { parser } = await compile(
      { Status: { type: "string", nullable: true, enum: ["a"] } },
      {},
      "3.0.3"
    )
    expect(parser("Status").safeParse(null).success).toBe(true)
  })

  test("defaults cannot bypass enum or reference sibling constraints", async () => {
    const { parser } = await compile(
      {
        Letter: { type: "string" },
        Open: { enum: ["a", "b"], const: "a" },
        Holder: {
          type: "object",
          properties: {
            short: {
              type: "string",
              maxLength: 1,
              enum: ["a", "abc"],
              default: "abc",
            },
            pinned: {
              $ref: "#/components/schemas/Letter",
              const: "a",
              default: "b",
            },
            open: { $ref: "#/components/schemas/Open", default: "b" },
          },
        },
      },
      { openEnums: ["Open"] }
    )
    expect(parser("Holder").parse({})).toEqual({})
  })

  test("reference siblings check raw object keys and recursive children", async () => {
    const { parser } = await compile({
      Base: { type: "object", properties: { name: { type: "string" } } },
      Guarded: {
        $ref: "#/components/schemas/Base",
        not: { required: ["secret"] },
      },
      Node: {
        type: "object",
        properties: {
          name: { type: "string" },
          child: { $ref: "#/components/schemas/Node", required: ["name"] },
        },
      },
    })
    expect(
      parser("Guarded").safeParse({ name: "a", secret: true }).success
    ).toBe(false)
    expect(parser("Guarded").safeParse({ name: "a" }).success).toBe(true)
    expect(parser("Node").safeParse({ child: {} }).success).toBe(false)
    expect(parser("Node").safeParse({ child: { name: "a" } }).success).toBe(
      true
    )
  })
  test("3.1 enum types exclude members that conflict with type", async () => {
    const { file, parser } = await compile({
      Letter: { type: "string", enum: ["a", null, 1] },
      Impossible: { type: "integer", const: "a" },
      Holder: {
        type: "object",
        properties: { k: { type: "string", enum: ["a", null] } },
      },
    })
    fs.appendFileSync(
      file,
      `
// @ts-expect-error null conflicts with string
const invalid: Holder = { k: null };
// @ts-expect-error numeric member conflicts with string
const number: Letter = 1;
// @ts-expect-error no value satisfies this schema
const impossible: Impossible = "a";
`
    )
    expectTypecheck(file)
    expect(parser("Letter").safeParse(null).success).toBe(false)
    expect(parser("Letter").safeParse("a").success).toBe(true)
  })

  test("mixed types and properties agree for named and inline schemas", async () => {
    const nullable = {
      type: ["object", "null"],
      properties: { note: { type: "string" } },
    }
    const string = { type: "string", properties: { note: { type: "string" } } }
    const { parser } = await compile({
      Nullable: nullable,
      Text: string,
      Holder: {
        type: "object",
        properties: {
          inline: { ...nullable, default: null },
          named: { $ref: "#/components/schemas/Nullable", default: null },
          text: string,
        },
      },
    })
    expect(parser("Nullable").safeParse(null).success).toBe(true)
    expect(parser("Text").safeParse("hello").success).toBe(true)
    expect(parser("Holder").parse({ text: "hello" })).toEqual({
      inline: null,
      named: null,
      text: "hello",
    })
  })

  test("const narrowing an open enum to null closes it", async () => {
    const { parser } = await compile(
      { OnlyNull: { enum: [null, "a"], const: null } },
      { openEnums: ["OnlyNull"] }
    )
    expect(parser("OnlyNull").safeParse(null).success).toBe(true)
    expect(parser("OnlyNull").safeParse("a").success).toBe(false)
  })
  for (const filtered of [false, true]) {
    test(`reference sibling dependencies survive sorting and selection (${filtered})`, async () => {
      const { parser, file } = await compile(
        {
          Wrapper: {
            $ref: "#/components/schemas/Base",
            properties: { child: { $ref: "#/components/schemas/Child" } },
          },
          Base: { type: "object", properties: { id: { type: "string" } } },
          Child: { type: "object", properties: { label: { type: "string" } } },
        },
        filtered ? { operationIds: ["getWrapper"] } : {},
        "3.1.0",
        {
          "/wrapper": {
            get: {
              operationId: "getWrapper",
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Wrapper" },
                    },
                  },
                },
              },
            },
          },
        }
      )
      expectTypecheck(file)
      expect(parser("Wrapper").safeParse({ child: { label: 1 } }).success).toBe(
        false
      )
    })
  }

  test("mutually recursive reference siblings load and validate", async () => {
    const { parser, file } = await compile({
      A: {
        $ref: "#/components/schemas/Base",
        properties: { b: { $ref: "#/components/schemas/B" } },
      },
      B: {
        $ref: "#/components/schemas/Base",
        properties: { a: { $ref: "#/components/schemas/A" } },
      },
      Base: { type: "object", properties: { name: { type: "string" } } },
    })
    expectTypecheck(file)
    expect(parser("A").safeParse({ b: { a: { name: "ok" } } }).success).toBe(
      true
    )
    expect(parser("A").safeParse({ b: { a: { name: 1 } } }).success).toBe(false)
  })

  test("reference sibling validation preserves transforms and handles defaults without throwing", async () => {
    const { parser, file } = await compile(
      {
        OpenStatus: { type: "string", enum: ["active", "inactive"] },
        ShortStatus: { $ref: "#/components/schemas/OpenStatus", maxLength: 10 },
        Base: {
          type: "object",
          properties: { name: { type: "string", default: "anon" } },
        },
        Override: {
          $ref: "#/components/schemas/Base",
          properties: { name: { type: "string", default: "override" } },
        },
        Guarded: {
          $ref: "#/components/schemas/Base",
          not: { required: ["secret"] },
        },
      },
      { openEnums: ["OpenStatus"] }
    )
    expectTypecheck(file)
    expect(parser("ShortStatus").safeParse("future")).toEqual({
      success: true,
      data: "Unknown:future",
    })
    expect(parser("ShortStatus").safeParse("very-long-status").success).toBe(
      false
    )
    expect(parser("Override").safeParse({})).toEqual({
      success: true,
      data: { name: "override" },
    })
    expect(parser("Guarded").safeParse({ name: undefined })).toEqual({
      success: true,
      data: { name: "anon" },
    })
  })

  test("allOf defaults respect reference siblings", async () => {
    const { parser, file } = await compile({
      Base: { type: "object", properties: { a: { type: "string" } } },
      Box: {
        type: "object",
        properties: {
          x: {
            allOf: [
              {
                $ref: "#/components/schemas/Base",
                properties: { b: { type: "number" } },
                required: ["b"],
              },
              { type: "object", properties: { c: { type: "string" } } },
            ],
            default: { a: "hi", c: "yo" },
          },
        },
      },
    })
    expectTypecheck(file)
    expect(parser("Box").parse({})).toEqual({})
  })

  test("discriminators require and preserve constraints declared next to references", async () => {
    const { parser, file } = await compile({
      Animal: { type: "object", properties: { name: { type: "string" } } },
      Cat: {
        $ref: "#/components/schemas/Animal",
        properties: { kind: { const: "cat", maxLength: 1 } },
      },
      Dog: {
        $ref: "#/components/schemas/Animal",
        properties: { kind: { const: "dog" } },
      },
      Pet: {
        oneOf: [
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
        discriminator: { propertyName: "kind" },
      },
    })
    expectTypecheck(file)
    expect(parser("Pet").safeParse({ name: "m" }).success).toBe(false)
    expect(parser("Pet").safeParse({ kind: "cat" }).success).toBe(false)
    expect(parser("Pet").safeParse({ kind: "dog" }).success).toBe(true)
  })

  test("discriminator mapping does not erase constraints on existing literals", async () => {
    const { parser } = await compile({
      Cat: {
        type: "object",
        required: ["kind"],
        properties: { kind: { type: "string", const: "cat", maxLength: 1 } },
      },
      Dog: {
        type: "object",
        required: ["kind"],
        properties: { kind: { const: "dog" } },
      },
      Pet: {
        oneOf: [
          { $ref: "#/components/schemas/Cat" },
          { $ref: "#/components/schemas/Dog" },
        ],
        discriminator: { propertyName: "kind" },
      },
    })
    expect(parser("Cat").safeParse({ kind: "cat" }).success).toBe(false)
    expect(parser("Pet").safeParse({ kind: "cat" }).success).toBe(false)
    expect(parser("Pet").safeParse({ kind: "dog" }).success).toBe(true)
  })

  test("untyped keywords and applicators compose on references and enums", async () => {
    const { parser } = await compile({
      Base: { type: "object" },
      Strict: {
        $ref: "#/components/schemas/Base",
        additionalProperties: false,
      },
      Numbers: {
        $ref: "#/components/schemas/Base",
        additionalProperties: { type: "number" },
      },
      Closed: { additionalProperties: false, enum: [{ x: "a" }, {}] },
      Letter: { type: "string" },
      Restricted: {
        $ref: "#/components/schemas/Letter",
        maxLength: 1,
        anyOf: [{ pattern: "^[a-z]+$" }],
      },
      Combo: { required: ["x"], maxLength: 1, enum: [{ x: 1 }, "abc"] },
    })
    expect(parser("Strict").safeParse({ extra: "bad" }).success).toBe(false)
    expect(parser("Numbers").safeParse({ extra: "bad" }).success).toBe(false)
    expect(parser("Numbers").safeParse({ extra: 1 }).success).toBe(true)
    expect(parser("Closed").safeParse({ x: "a" }).success).toBe(false)
    expect(parser("Closed").safeParse({}).success).toBe(true)
    expect(parser("Restricted").safeParse("abc").success).toBe(false)
    expect(parser("Restricted").safeParse("a").success).toBe(true)
    expect(parser("Combo").safeParse("abc").success).toBe(false)
    expect(parser("Combo").safeParse({ x: 1 }).success).toBe(true)
  })

  for (const openapi of ["3.0.3", "3.1.0"]) {
    test(`operation request and response reference siblings (${openapi})`, async () => {
      const { code, parser, file } = await compile(
        { Letter: { type: "string" } },
        {},
        openapi,
        {
          "/letter": {
            post: {
              operationId: "sendLetter",
              requestBody: {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Letter", const: "y" },
                  },
                },
              },
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      schema: {
                        $ref: "#/components/schemas/Letter",
                        maxLength: 1,
                      },
                    },
                  },
                },
              },
            },
          },
        }
      )
      expectTypecheck(file)
      if (openapi === "3.1.0") {
        expect(parser("SendLetterRequest").safeParse("z").success).toBe(false)
        expect(parser("SendLetterResponse200").safeParse("zz").success).toBe(
          false
        )
        expect(code).toContain("request: SendLetterRequest")
        expect(code).toContain("response: SendLetterResponse200")
      } else {
        expect(code).toContain("request: Letter")
        expect(code).toContain("response: Letter")
      }
    })
  }

  test("not reference siblings keep valid defaults", async () => {
    const { parser } = await compile({
      Letter: { type: "string" },
      Box: {
        type: "object",
        properties: {
          x: {
            type: "string",
            not: { $ref: "#/components/schemas/Letter", const: "forbidden" },
            default: "allowed",
          },
        },
      },
    })
    expect(parser("Box").parse({})).toEqual({ x: "allowed" })
  })

  test("3.0 explicit null enum members still obey not", async () => {
    const { parser } = await compile(
      { NotNull: { type: "string", enum: ["a", null], not: { const: null } } },
      {},
      "3.0.3"
    )
    expect(parser("NotNull").safeParse(null).success).toBe(false)
    expect(parser("NotNull").safeParse("a").success).toBe(true)
  })
  test("open enums validate known and unknown strings before tagging", async () => {
    const { parser, file } = await compile(
      {
        Short: { type: "string", maxLength: 1, enum: ["a", "too-long"] },
        Composed: {
          type: "string",
          maxLength: 1,
          enum: ["a"],
          not: { const: "x" },
        },
        Holder: {
          type: "object",
          properties: {
            bad: { $ref: "#/components/schemas/Short", default: "too-long" },
            good: { $ref: "#/components/schemas/Short", default: "Unknown:b" },
          },
        },
      },
      { openEnums: ["Short", "Composed"] }
    )
    expectTypecheck(file)
    expect(parser("Short").safeParse("too-long").success).toBe(false)
    expect(parser("Short").safeParse("future").success).toBe(false)
    expect(parser("Short").parse("a")).toBe("a")
    expect(parser("Short").parse("b")).toBe("Unknown:b")
    expect(parser("Composed").safeParse("x").success).toBe(false)
    expect(parser("Composed").safeParse("yy").success).toBe(false)
    expect(parser("Composed").parse("b")).toBe("Unknown:b")
    expect(parser("Holder").parse({})).toEqual({ good: "Unknown:b" })
  })

  test("open enums apply constraints to real numeric and structured members", async () => {
    const { parser, file } = await compile(
      {
        Small: { type: "integer", maximum: 5, enum: [1, 9] },
        Object: {
          type: "object",
          properties: { count: { type: "integer", maximum: 5 } },
          enum: [{ count: 1 }, { count: 9 }],
        },
        UniqueList: {
          type: "array",
          items: { type: "integer" },
          uniqueItems: true,
          enum: [
            [1, 2],
            [1, 1],
          ],
        },
      },
      { openEnums: true }
    )
    expectTypecheck(file)
    expect(parser("Small").safeParse(9).success).toBe(false)
    expect(parser("Small").parse(1)).toBe(1)
    expect(parser("Small").parse("1")).toBe("1")
    expect(parser("Small").parse("future")).toBe("Unknown:future")
    expect(parser("Object").safeParse({ count: 9 }).success).toBe(false)
    expect(parser("Object").parse({ count: 1 })).toEqual({ count: 1 })
    expect(parser("Object").parse("future")).toBe("Unknown:future")
    expect(parser("UniqueList").safeParse([1, 1]).success).toBe(false)
    expect(parser("UniqueList").parse([1, 2])).toEqual([1, 2])
  })

  test("finite sibling errors retain property paths and original Zod messages", async () => {
    const value = { count: 9 }
    const schema = {
      type: "object",
      properties: { count: { type: "integer", maximum: 5 } },
      enum: [value],
    }
    const { parser, file } = await compile({
      Value: schema,
      Holder: { type: "object", properties: { value: schema } },
    })
    expectTypecheck(file)
    const expected = z
      .object({ count: z.number().max(5).int() })
      .safeParse(value)
    const actual = parser("Value").safeParse(value)
    const nested = parser("Holder").safeParse({ value })
    if (expected.success || actual.success || nested.success)
      throw new Error("Expected rejection")
    expect(actual.error.issues).toEqual(expected.error.issues)
    expect(nested.error.issues).toEqual(
      expected.error.issues.map((issue) => ({
        ...issue,
        path: ["value", ...issue.path],
      }))
    )
  })
})
