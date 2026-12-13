import * as fs from "node:fs"
import * as path from "node:path"

import { expect, test } from "bun:test"

import { generate, type OpenAPISpec } from "../zenko"

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const body = (schema: unknown) => ({
  content: { "application/json": { schema } },
})

const spec: OpenAPISpec = {
  openapi: "3.0.3",
  info: { title: "Pets", version: "1" },
  components: {
    schemas: {
      State: { type: "string", enum: ["ok"], nullable: true },
      Pet: {
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
      },
      PetAlias: ref("Pet"),
      Node: {
        type: "object",
        properties: { next: ref("Node"), pet: ref("Pet") },
      },
    },
  },
  paths: {
    "/pets": {
      post: {
        operationId: "addPet",
        parameters: [
          {
            in: "header",
            name: "limit",
            required: true,
            schema: { type: "integer" },
          },
        ],
        requestBody: body({
          type: "object",
          properties: { state: ref("State") },
          required: ["state"],
        }),
        responses: {
          "200": body({ type: "array", items: ref("Pet") }),
          "400": body({ type: "string" }),
          "404": body(ref("Pet")),
          "500": { content: { "application/json": {} } },
          "503": { description: "Offline" },
        },
      },
    },
  },
}

test("compilation is opt-in", () => {
  const output = generate(spec)
  expect(output).not.toContain("z.compile(")
  expect(generate(spec, { compileSchemas: false })).toBe(output)
})

test("compiles final validators and reuses named references", async () => {
  const output = generate(spec, { compileSchemas: true, openEnums: true })
  expect(output).toContain("Pet = z.compile(z.object({")
  expect(output).toContain("State = z.compile(z.enum(StateKnown).or(")
  expect(output).toContain(").nullable());")
  expect(output).toContain("addPet: z.compile(z.object({")
  expect(output).toContain("AddPetRequest = z.compile(z.object({")
  expect(output).toContain("AddPetResponse200 = z.compile(z.array(Pet));")
  expect(output).toContain("AddPetBadRequest = z.compile(z.string());")
  expect(output).toContain("internalServerError: z.compile(z.unknown()),")
  expect(output).toContain("Node = z.object({")

  const dir = fs.mkdtempSync(path.join(import.meta.dir, ".compiled-"))
  try {
    const file = path.join(dir, "pets.ts")
    fs.writeFileSync(file, output)
    const { addPet, Pet, PetAlias, Node } = await import(file)
    expect(PetAlias).toBe(Pet)
    expect(addPet.errors.notFound).toBe(Pet)
    expect(addPet.errors.serviceUnavailable).toBeUndefined()
    expect(addPet.headers({ limit: "3" })).toEqual({ limit: 3 })
    expect(addPet.request.parse({ state: "new" })).toEqual({
      state: "Unknown:new",
    })
    expect(addPet.request.parse({ state: null })).toEqual({ state: null })
    expect(addPet.response.parse([{ id: 1, extra: true }])).toEqual([{ id: 1 }])
    expect(addPet.response.safeParse([{ id: "invalid" }]).success).toBe(false)
    expect(Node.parse({ next: { pet: { id: 1 } } })).toEqual({
      next: { pet: { id: 1 } },
    })
    expect(Node.safeParse({ next: { pet: {} } }).success).toBe(false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
