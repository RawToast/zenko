import { afterAll, describe, test, expect } from "bun:test"
import * as fs from "fs"
import * as path from "path"
import { z } from "zod"
import { trainTravelYamlPath, webhookExampleYamlPath } from "@zenko/specs"
import { parseYaml } from "../utils/yaml"
import { generate, type GenerateOptions, type OpenAPISpec } from "../zenko"
import { generateTreatyModule } from "../treaty-generator"

const webhookOnlySpec: OpenAPISpec = {
  openapi: "3.1.0",
  info: { title: "Webhook API", version: "1.0.0" },
  paths: {},
  webhooks: {
    newPet: {
      post: {
        operationId: "newPet",
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Pet" },
            },
          },
        },
        responses: {
          "200": {
            description: "Success",
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        required: ["id", "name"],
        properties: {
          id: { type: "integer", format: "int64" },
          name: { type: "string" },
          tag: { type: "string" },
        },
      },
    },
  },
}

describe("Webhook Example", () => {
  test("accepts empty YAML paths and webhooks", () => {
    const spec = parseYaml("openapi: 3.1.0\ninfo: {}\npaths:\nwebhooks:\n")
    expect(spec.paths).toEqual({})
    expect(spec.webhooks).toBeUndefined()
    expect(generate(spec)).toEqual(
      generate({ openapi: "3.1.0", info: {}, paths: {} })
    )
  })

  test("should process webhook operations", () => {
    const result = generate(webhookOnlySpec)

    // Should generate Pet schema
    expect(result).toContain("export const Pet =")
    expect(result).toContain("export type Pet =")

    // Should generate Pet schema with correct properties
    expect(result).toContain("id: z.number().int(),")

    expect(result).not.toContain("export const newPet")
    expect(result).not.toContain("NewPetOperation")
  })

  test("should generate complete TypeScript output for webhook-only spec", () => {
    const webhookContent = fs.readFileSync(webhookExampleYamlPath, "utf8")
    const specYaml = parseYaml(webhookContent)
    const result = generate(specYaml)

    expect(result).toMatchSnapshot("webhook-complete-output")
  })

  test("should handle mixed paths and webhooks", () => {
    const mixedSpec: OpenAPISpec = {
      openapi: "3.1.0",
      info: { title: "Mixed API", version: "1.0.0" },
      paths: {
        "/pets": {
          get: {
            operationId: "listPets",
            responses: {
              "200": {
                description: "List of pets",
                content: {
                  "application/json": {
                    schema: {
                      type: "array",
                      items: { $ref: "#/components/schemas/Pet" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      webhooks: {
        newPet: {
          post: {
            operationId: "newPet",
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Pet" },
                },
              },
            },
            responses: {
              "200": {
                description: "Success",
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Pet: {
            required: ["id", "name"],
            properties: {
              id: { type: "integer", format: "int64" },
              name: { type: "string" },
              tag: { type: "string" },
            },
          },
        },
      },
    }

    const result = generate(mixedSpec)

    // Should generate path operations
    expect(result).toContain("export const listPets: ListPetsOperation =")
    expect(result).toContain('method: "get"')

    expect(result).not.toContain("export const newPet")
    expect(result).not.toContain("NewPetOperation")

    expect(result).toMatchSnapshot("webhook-mixed-output")
  })
})

const tempDir = fs.mkdtempSync(
  path.join(import.meta.dir, ".generated-webhooks-")
)
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

const generatedModuleSchema = z
  .object({
    paths: z.record(z.string(), z.unknown()),
    operationMetadata: z.record(z.string(), z.unknown()),
  })
  .catchall(z.unknown())

async function generateAndLoad(
  name: string,
  spec: OpenAPISpec,
  options?: GenerateOptions
) {
  const file = path.join(tempDir, `${name}.ts`)
  fs.writeFileSync(file, generate(spec, options))
  const mod: unknown = await import(file)
  return { file, mod: generatedModuleSchema.parse(mod) }
}

test("webhook-only output retains referenced schemas without client operations", async () => {
  const { mod } = await generateAndLoad("webhook-only", webhookOnlySpec)
  expect(mod.paths).toEqual({})
  expect(mod.operationMetadata).toEqual({})
  expect(mod.newPet).toBeUndefined()
  const pet = z.instanceof(z.ZodType).parse(mod.Pet)
  expect(pet.safeParse({ id: 1, name: "Mochi" }).success).toBe(true)
  expect(pet.safeParse({ id: "invalid" }).success).toBe(false)
})

const inlineWebhookSpec: OpenAPISpec = {
  ...webhookOnlySpec,
  webhooks: {
    // Webhook names are identifiers, even when they look like URL paths.
    "/pets/{petId}": {
      post: {
        operationId: "pet-arrived",
        parameters: [
          {
            name: "x-event-id",
            in: "header",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["pet"],
                properties: { pet: { $ref: "#/components/schemas/Pet" } },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Accepted",
            content: { "application/json": { schema: { type: "boolean" } } },
          },
          "400": {
            description: "Invalid pet",
            content: { "application/json": { schema: { type: "string" } } },
          },
        },
      },
    },
  },
}

test.each([undefined, "pet-arrived", "petArrived"])(
  "retains inline webhook schemas when selecting %s",
  async (operationId) => {
    const { mod } = await generateAndLoad(
      `inline-${operationId ?? "all"}`,
      inlineWebhookSpec,
      operationId ? { operationIds: [operationId] } : undefined
    )
    expect(mod.paths).toEqual({})
    expect(mod.operationMetadata).toEqual({})
    expect(mod.petArrived).toBeUndefined()
    const schemas = z
      .object({
        PetArrivedRequest: z.instanceof(z.ZodType),
        PetArrivedResponse200: z.instanceof(z.ZodType),
        PetArrivedBadRequest: z.instanceof(z.ZodType),
        headerSchemas: z.object({ petArrived: z.instanceof(z.ZodType) }),
      })
      .parse(mod)
    expect(
      schemas.PetArrivedRequest.safeParse({ pet: { id: 1, name: "Mochi" } })
        .success
    ).toBe(true)
    expect(
      schemas.PetArrivedRequest.safeParse({ pet: { id: "invalid" } }).success
    ).toBe(false)
    expect(schemas.PetArrivedResponse200.safeParse(true).success).toBe(true)
    expect(schemas.PetArrivedResponse200.safeParse("invalid").success).toBe(
      false
    )
    expect(schemas.PetArrivedBadRequest.safeParse("invalid pet").success).toBe(
      true
    )
    expect(
      schemas.headerSchemas.petArrived.safeParse({ "x-event-id": "1" }).success
    ).toBe(true)
    expect(schemas.headerSchemas.petArrived.safeParse({}).success).toBe(false)
  }
)

test.each([true, false])(
  "train-travel keeps webhook schemas out of treaty with types.emit=%s",
  async (emit) => {
    const spec = parseYaml(fs.readFileSync(trainTravelYamlPath, "utf8"))
    const { file, mod } = await generateAndLoad(`train-${emit}`, spec, {
      types: { emit },
    })
    expect(mod.NewBookingRequest).toBeInstanceOf(z.ZodType)
    expect(mod.paths).toHaveProperty("getBooking")
    expect(mod.operationMetadata).toHaveProperty("getBooking")
    expect(mod.paths).not.toHaveProperty("newBooking")
    expect(mod.operationMetadata).not.toHaveProperty("newBooking")
    expect(mod.newBooking).toBeUndefined()
    const treaty = await generateTreatyModule({
      inputFile: file,
      importPath: `./train-${emit}`,
    })
    expect(treaty).toContain("getBooking")
    expect(treaty).not.toContain("newBooking")
  }
)
