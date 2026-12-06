import * as fs from "node:fs"
import * as path from "node:path"

import { afterAll, expect, test } from "bun:test"

import {
  generate,
  generateWithMetadata,
  type GenerateOptions,
  type OpenAPISpec,
} from "../zenko"

const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".generated-names-"))
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

const content = (schema: unknown) => ({ "application/json": { schema } })
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const object = {
  type: "object",
  required: ["message"],
  properties: { message: { type: "string" } },
}

function specFor(
  operationId: string,
  schemas: Record<string, unknown> = {},
  response: unknown = object
): OpenAPISpec {
  return {
    openapi: "3.1.0",
    info: { title: "Names", version: "1" },
    paths: {
      "/things": {
        post: {
          operationId,
          requestBody: { content: content(object) },
          responses: {
            "200": { description: "ok", content: content(response) },
            "404": { description: "missing", content: content(object) },
          },
        },
      },
    },
    components: { schemas },
  }
}

async function generateAndLoad(
  name: string,
  spec: OpenAPISpec,
  options: GenerateOptions = {}
) {
  const file = path.join(tempDir, `${name}.ts`)
  const { output, helperFile } = generateWithMetadata(spec, {
    types: { helpers: "inline" },
    ...options,
  })
  expect(generate(spec, { types: { helpers: "inline" }, ...options })).toBe(
    output
  )
  fs.writeFileSync(file, output)
  if (helperFile) {
    fs.writeFileSync(
      path.resolve(tempDir, `${helperFile.path}.ts`),
      helperFile.content
    )
  }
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
  return import(file)
}

test("separates schema and operation declarations", async () => {
  const mod = await generateAndLoad(
    "operation",
    specFor("_as", { as: { type: "integer" } }, ref("as"))
  )
  expect(mod._as.safeParse(42).success).toBe(true)
  expect(mod.__as.path()).toBe("/things")
  expect(mod.__as.response).toBe(mod._as)
  expect(mod.operationMetadata.__as.path).toBe("/things")
})

test("separates inline request, response, error and operation type names", async () => {
  const mod = await generateAndLoad(
    "inline",
    specFor("getX", {
      GetXRequest: { type: "integer" },
      GetXResponse: { type: "integer" },
      GetXNotFound: { type: "integer" },
      GetXOperation: { type: "integer" },
    })
  )
  for (const name of [
    "GetXRequest",
    "GetXResponse",
    "GetXNotFound",
    "GetXOperation",
  ]) {
    expect(mod[name].safeParse(42).success).toBe(true)
  }
  for (const schema of [
    mod.getX.request,
    mod.getX.response,
    mod.getX.errors.notFound,
  ]) {
    expect(schema.safeParse({ message: "ok" }).success).toBe(true)
    expect(schema.safeParse(42).success).toBe(false)
  }
})

test("separates open enum helpers from components and operations", async () => {
  const mod = await generateAndLoad(
    "enums",
    specFor(
      "StateKnown",
      {
        State: { type: "string", enum: ["on", "off"] },
        StateKnown: { type: "integer" },
      },
      ref("State")
    ),
    { openEnums: true }
  )
  expect(mod.State.parse("on")).toBe("on")
  expect(mod.State.parse("new")).toBe("Unknown:new")
  expect(mod.StateKnown.parse(42)).toBe(42)
  expect(mod._StateKnown.response).toBe(mod.State)
})

test("reserves generated infrastructure and helper type names", async () => {
  const mod = await generateAndLoad(
    "infrastructure",
    specFor(
      "paths",
      {
        paths: { type: "integer" },
        OperationDefinition: { type: "integer" },
        headers: { type: "integer" },
        operationMetadata: { type: "integer" },
      },
      ref("paths")
    )
  )
  expect(mod._paths.parse(42)).toBe(42)
  expect(mod.__paths.response).toBe(mod._paths)
  expect(mod.__paths.path()).toBe("/things")
})

test.each(["get/x", "default", "123", "/"])(
  "emits usable identifiers for operationId %s",
  async (operationId) => {
    const mod = await generateAndLoad(
      `identifier-${encodeURIComponent(operationId)}`,
      specFor(operationId)
    )
    const paths: Record<string, () => string> = mod.paths
    expect(Object.values(paths).map((fn) => fn())).toEqual(["/things"])
  }
)

test("keeps Unicode references consistent in operation type positions", async () => {
  const spec = specFor("getCafe", { Café: { type: "integer" } }, ref("Café"))
  const mod = await generateAndLoad("unicode", spec)
  expect(mod.getCafe.response.safeParse(42).success).toBe(true)
  expect(mod.getCafe.response.safeParse("42").success).toBe(false)
})

test("separates inline schemas for operations differing only by initial case", async () => {
  const spec = specFor("getX")
  spec.paths["/other"] = {
    post: {
      operationId: "GetX",
      requestBody: { content: content({ type: "integer" }) },
      responses: {
        "200": { description: "ok", content: content({ type: "integer" }) },
      },
    },
  }
  const mod = await generateAndLoad("case", spec)
  expect(mod.getX.request.safeParse({ message: "ok" }).success).toBe(true)
  expect(mod.GetX.request.safeParse(42).success).toBe(true)
  expect(mod.getX.response.safeParse(42).success).toBe(false)
  expect(mod.GetX.response.safeParse(42).success).toBe(true)
})

test("does not reserve unused fallback names for $ref responses", async () => {
  const spec: OpenAPISpec = {
    openapi: "3.1.0",
    info: { title: "Names", version: "1" },
    paths: {
      "/ref": {
        get: {
          operationId: "listItems",
          responses: {
            "200": { description: "ok", content: content(ref("Item")) },
            "404": {
              description: "missing",
              content: content(ref("Error")),
            },
          },
        },
      },
      "/inline": {
        get: {
          operationId: "ListItems",
          responses: {
            "200": { description: "ok", content: content(object) },
            "404": { description: "missing", content: content(object) },
          },
        },
      },
    },
    components: {
      schemas: {
        Item: { type: "string" },
        Error: { type: "string" },
      },
    },
  }
  const mod = await generateAndLoad("unused-fallback", spec)
  expect(mod.listItems.response).toBe(mod.Item)
  expect(mod.listItems.errors.notFound).toBe(mod.Error)
  expect(mod.ListItemsResponse).toBe(mod.ListItems.response)
  expect(mod.ListItemsNotFound).toBe(mod.ListItems.errors.notFound)
  expect(mod._ListItemsResponse).toBeUndefined()
  expect(mod.ListItemsNotFoundBody).toBeUndefined()
  expect(mod.ListItems.response.safeParse({ message: "ok" }).success).toBe(true)
  expect(
    mod.ListItems.errors.notFound.safeParse({ message: "missing" }).success
  ).toBe(true)
})

test("unselected operations and components do not claim emitted names", async () => {
  const spec = specFor("getX", { GetXRequest: { type: "boolean" } })
  spec.paths["/other"] = {
    post: {
      operationId: "GetX",
      requestBody: { content: content({ type: "integer" }) },
      responses: { "204": { description: "empty" } },
    },
  }
  const before = JSON.stringify(spec)
  const mod = await generateAndLoad("filtered", spec, {
    operationIds: ["GetX"],
  })
  expect(mod.getX).toBeUndefined()
  expect(mod.GetXRequest.safeParse(42).success).toBe(true)
  expect(mod.GetX.request).toBe(mod.GetXRequest)
  expect(Object.keys(mod.operationMetadata)).toEqual(["GetX"])
  expect(JSON.stringify(spec)).toBe(before)
})

test.each(["", "Request", "Response"])(
  "allocates operation types with suffix %s alongside schemas",
  async (operationTypeSuffix) => {
    if (operationTypeSuffix === "") {
      expect(
        generate(specFor("GetX"), { types: { operationTypeSuffix } })
      ).toContain("export type GetX = OperationDefinition<")
    }
    const mod = await generateAndLoad(
      `suffix-${operationTypeSuffix}`,
      specFor("GetX"),
      { types: { helpers: "inline", operationTypeSuffix } }
    )
    expect(mod.GetX.path()).toBe("/things")
    expect(mod.GetX.request.safeParse({ message: "ok" }).success).toBe(true)
    expect(mod.GetX.response.safeParse(42).success).toBe(false)
  }
)

test("allocates names when operation types are disabled", async () => {
  const mod = await generateAndLoad(
    "no-types",
    specFor("_as", { as: { type: "integer" } }, ref("as")),
    { types: { emit: false } }
  )
  expect(mod.__as.response).toBe(mod._as)
  expect(mod.__as.path()).toBe("/things")
})

test("renamed operations retain their header functions and error metadata", async () => {
  const spec = specFor("headers", { headers: { type: "integer" } })
  spec.paths["/things"]!.post = {
    ...spec.paths["/things"]!.post!,
    parameters: [
      {
        in: "header",
        name: "x-token",
        required: true,
        schema: { type: "string" },
      },
    ],
    responses: {
      "404": { description: "missing", content: content(ref("headers")) },
    },
  }
  const mod = await generateAndLoad("headers", spec)
  expect(mod.__headers.headers({ "x-token": "secret" })).toEqual({
    "x-token": "secret",
  })
  expect(() => mod.__headers.headers({})).toThrow()
  const errorName = mod.operationMetadata.__headers.errorResponses["404"]
  expect(mod[errorName]).toBe(mod.__headers.errors.notFound)
  expect(mod.__headers.errors.notFound.safeParse(42).success).toBe(true)
})

test("binary schemas can use the global Blob constructor", async () => {
  const mod = await generateAndLoad(
    "blob",
    specFor("upload", {
      Blob: { type: "integer" },
      File: { type: "string", format: "binary" },
    })
  )
  expect(mod.File.safeParse(new Blob(["hello"])).success).toBe(true)
  expect(mod.File.safeParse("hello").success).toBe(false)
  expect(mod._Blob.parse(42)).toBe(42)
})

test("numeric constraints can use the global Math object", async () => {
  const mod = await generateAndLoad(
    "math",
    specFor("getNumber", {
      Math: { type: "string" },
      Amount: { type: "number", multipleOf: 0.5 },
    }),
    { strictNumeric: true }
  )
  expect(mod.Amount.safeParse(1.5).success).toBe(true)
  expect(mod.Amount.safeParse(1.25).success).toBe(false)
  expect(mod._Math.parse("ok")).toBe("ok")
})

test("preserves schema names that do not shadow generated code", async () => {
  const names = ["Date", "Object", "URL", "JSON", "Boolean"]
  const mod = await generateAndLoad(
    "unused-globals",
    specFor(
      "getValue",
      Object.fromEntries(names.map((name) => [name, { type: "integer" }]))
    )
  )
  for (const name of names) expect(mod[name].parse(42)).toBe(42)
})

test("preserves Body suffixes for existing inline error collisions", async () => {
  const mod = await generateAndLoad(
    "error-body",
    specFor("getX", {
      GetXNotFound: { type: "integer" },
      GetXNotFoundBody: { type: "integer" },
    })
  )
  expect(mod.GetXNotFoundBodyBody).toBe(mod.getX.errors.notFound)
  expect(
    mod.GetXNotFoundBodyBody.safeParse({ message: "missing" }).success
  ).toBe(true)
  expect(mod.operationMetadata.getX.errorResponses["404"]).toBe(
    "GetXNotFoundBodyBody"
  )
})

test.each(["package", "file"] as const)(
  "keeps Record and Readonly schema names with %s helpers",
  async (helpers) => {
    const mod = await generateAndLoad(
      `helpers-${helpers}`,
      specFor(
        "getRecord",
        {
          Record: { type: "integer" },
          Readonly: { type: "integer" },
          OperationDefinition: { type: "integer" },
        },
        ref("Record")
      ),
      { types: { helpers, helpersOutput: "./external-helpers" } }
    )
    expect(mod.Record.parse(42)).toBe(42)
    expect(mod.Readonly.parse(42)).toBe(42)
    expect(mod.getRecord.response).toBe(mod.Record)
    expect(mod._OperationDefinition.parse(42)).toBe(42)
  }
)

test("allocates open enum helpers for inline schemas", async () => {
  const mod = await generateAndLoad(
    "inline-enum",
    specFor(
      "getX",
      {
        GetXResponseKnown: { type: "integer" },
      },
      { type: "string", enum: ["on"] }
    ),
    { openEnums: true }
  )
  expect(mod.getX.response.parse("on")).toBe("on")
  expect(mod.getX.response.parse("new")).toBe("Unknown:new")
  expect(mod.GetXResponseKnown.parse(42)).toBe(42)
})
