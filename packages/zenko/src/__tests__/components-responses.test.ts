import * as fs from "fs"
import * as path from "path"

import { afterAll, describe, expect, test } from "bun:test"

import { trainTravelYamlPath } from "@zenko/specs"

import { parseYaml } from "../utils/yaml"
import { generate, type GenerateOptions, type OpenAPISpec } from "../zenko"

type Parser = { safeParse: (value: unknown) => { success: boolean } }
type GeneratedOperation = { errors?: Record<string, Parser | undefined> }
type GeneratedModule = Record<string, unknown> & {
  operationMetadata: Record<string, { errorResponses?: Record<string, string> }>
}

const spec = parseYaml(
  fs.readFileSync(trainTravelYamlPath, "utf8")
) as OpenAPISpec

const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".generated-"))

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

async function generateAndLoad(
  name: string,
  options?: GenerateOptions,
  source: OpenAPISpec = spec
): Promise<GeneratedModule> {
  const file = path.join(tempDir, `${name}.ts`)
  fs.writeFileSync(file, generate(source, options))
  return (await import(file)) as GeneratedModule
}

const problem = {
  type: "https://example.com/errors/not-found",
  title: "Not Found",
  status: 404,
}

describe("errors declared through #/components/responses", () => {
  test("validate error bodies against the referenced schema", async () => {
    const mod = await generateAndLoad("train-travel")
    const getBooking = mod.getBooking as GeneratedOperation

    expect(getBooking.errors?.notFound?.safeParse(problem).success).toBe(true)
    expect(getBooking.errors?.notFound?.safeParse({ title: 1 }).success).toBe(
      false
    )
    expect(mod.operationMetadata.getBooking?.errorResponses?.["404"]).toBe(
      "Problem"
    )
  })

  test("keep the referenced schema when operations are filtered", async () => {
    const mod = await generateAndLoad("train-travel-filtered", {
      operationIds: ["get-booking"],
    })
    const getBooking = mod.getBooking as GeneratedOperation

    expect(mod.Problem).toBeDefined()
    expect(getBooking.errors?.notFound?.safeParse(problem).success).toBe(true)
  })

  test("leave the input spec unchanged", () => {
    const before = JSON.stringify(spec)
    generate(spec)
    expect(JSON.stringify(spec)).toBe(before)
  })
})

const objectWith = (property: string) => ({
  "application/json": {
    schema: {
      type: "object",
      required: [property],
      properties: { [property]: { type: "string" } },
    },
  },
})

const inlineErrorSpec: OpenAPISpec = {
  openapi: "3.1.0",
  info: { title: "Inline errors", version: "1.0.0" },
  paths: {
    "/things/{thingId}": {
      get: {
        operationId: "getThing",
        parameters: [
          {
            name: "thingId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "204": { description: "No content" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "Conflict", content: objectWith("reason") },
        },
      },
    },
  },
  components: {
    responses: {
      NotFound: { $ref: "#/components/responses/Missing" },
      Missing: { description: "Missing", content: objectWith("message") },
    },
  },
}

describe("error responses with inline schemas", () => {
  test("validate error bodies from a chain of shared responses", async () => {
    const mod = await generateAndLoad(
      "inline-shared",
      undefined,
      inlineErrorSpec
    )
    const getThing = mod.getThing as GeneratedOperation

    expect(getThing.errors?.notFound?.safeParse({ message: "x" }).success).toBe(
      true
    )
    expect(getThing.errors?.notFound?.safeParse({}).success).toBe(false)
  })

  test("validate error bodies declared on the operation", async () => {
    const mod = await generateAndLoad(
      "inline-local",
      undefined,
      inlineErrorSpec
    )
    const getThing = mod.getThing as GeneratedOperation

    expect(getThing.errors?.conflict?.safeParse({ reason: "x" }).success).toBe(
      true
    )
    expect(getThing.errors?.conflict?.safeParse({}).success).toBe(false)
  })
})

test("stop at a cycle of shared responses", () => {
  const cyclic: OpenAPISpec = {
    ...inlineErrorSpec,
    components: {
      responses: {
        NotFound: { $ref: "#/components/responses/Loop" },
        Loop: { $ref: "#/components/responses/NotFound" },
      },
    },
  }

  expect(generate(cyclic)).toContain("notFound: undefined")
})

test("name an inline error type around an existing schema name", async () => {
  const clashing: OpenAPISpec = {
    ...inlineErrorSpec,
    components: {
      ...inlineErrorSpec.components,
      schemas: { GetThingNotFound: { type: "string" } },
    },
  }
  const mod = await generateAndLoad("inline-clash", undefined, clashing)
  const getThing = mod.getThing as GeneratedOperation

  expect(getThing.errors?.notFound?.safeParse({ message: "x" }).success).toBe(
    true
  )
  expect((mod.GetThingNotFound as Parser).safeParse("x").success).toBe(true)
})
