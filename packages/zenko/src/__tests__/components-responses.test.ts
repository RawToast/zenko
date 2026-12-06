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
  options?: GenerateOptions
): Promise<GeneratedModule> {
  const file = path.join(tempDir, `${name}.ts`)
  fs.writeFileSync(file, generate(spec, options))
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
