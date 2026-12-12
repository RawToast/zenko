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

test("keeps each inline success response and selects the 200 validator", async () => {
  const spec = specFor("createThing")
  spec.paths["/things"] = {
    post: {
      operationId: "createThing",
      responses: {
        "200": {
          description: "ok",
          content: content({
            type: "object",
            properties: { a: { type: "string" } },
          }),
        },
        "201": {
          description: "created",
          content: content({
            type: "object",
            properties: { b: { type: "string" } },
          }),
        },
      },
    },
  }
  const mod = await generateAndLoad("success-statuses", spec)
  expect(mod.createThing.response.parse({ a: "ok" })).toEqual({ a: "ok" })
  expect(mod.CreateThingResponse200).toBe(mod.createThing.response)
  expect(mod.CreateThingResponse201.parse({ b: "ok" })).toEqual({ b: "ok" })
  expect(mod.CreateThingResponse200.safeParse({ a: 42 }).success).toBe(false)
  expect(mod.CreateThingResponse201.safeParse({ b: 42 }).success).toBe(false)
  expect(mod.CreateThingResponse).toBeUndefined()
  expect(mod.operationMetadata.createThing.successResponses).toEqual({
    "200": "CreateThingResponse200",
    "201": "CreateThingResponse201",
  })
})

test("text responses validate wire strings without changing JSON components", async () => {
  const text = (name: string) => ({
    description: name,
    content: { "text/plain": { schema: ref(name) } },
  })
  const spec: OpenAPISpec = {
    openapi: "3.0.3",
    info: { title: "Text responses", version: "1" },
    paths: {
      "/count": {
        get: {
          operationId: "getCount",
          responses: {
            "200": text("Count"),
            "201": text("Label"),
            "400": { $ref: "#/components/responses/BadColumns" },
          },
        },
      },
      "/json": {
        get: {
          operationId: "getJson",
          responses: {
            "200": { description: "OK", content: content(ref("Count")) },
          },
        },
      },
    },
    components: {
      responses: { BadColumns: text("Alias") },
      schemas: {
        Count: { type: "integer", enum: [1, 2], nullable: true },
        Label: { type: "string", minLength: 2 },
        Alias: ref("Columns"),
        Columns: {
          type: "array",
          items: { type: "string" },
          enum: [["a", "b"]],
        },
      },
    },
  }
  const mod = await generateAndLoad("text-refs", spec, {
    operationIds: ["getCount", "getJson"],
    strictNumeric: true,
  })
  const { response, errors } = mod.getCount
  expect(response.parse("1")).toBe("1")
  expect(response.parse(null)).toBeNull()
  expect(response.safeParse("3").success).toBe(false)
  expect(response.safeParse(1).success).toBe(false)
  expect(errors.badRequest.parse("a,b")).toBe("a,b")
  expect(errors.badRequest.safeParse("a").success).toBe(false)
  expect(errors.badRequest.safeParse(["a", "b"]).success).toBe(false)
  expect(mod.operationMetadata.getCount.successResponses).toEqual({
    "200": "GetCountResponse200",
    "201": "Label",
  })
  expect(mod.Label.safeParse("x").success).toBe(false)
  expect(mod.operationMetadata.getCount.errorResponses).toEqual({
    "400": "GetCountBadRequest",
  })
  expect(mod.getJson.response).toBe(mod.Count)
  expect(mod.getJson.response.parse(1)).toBe(1)
  expect(mod.getJson.response.safeParse("1").success).toBe(false)
  expect(mod.Columns.parse(["a", "b"])).toEqual(["a", "b"])

  const filtered = await generateAndLoad("text-refs-open", spec, {
    operationIds: ["getCount"],
    openEnums: ["Columns"],
  })
  expect(filtered.getCount.errors.badRequest.parse("a,b")).toBe("a,b")
  expect(filtered.getCount.errors.badRequest.parse("c")).toBe("Unknown:c")
  expect(filtered.getCount.response.safeParse("3").success).toBe(false)
  expect(filtered.getJson).toBeUndefined()
})

test("text responses follow single-reference allOf aliases without adding null", async () => {
  const spec = specFor("getCode", {
    Code: { type: "integer", enum: [1, 2] },
    Alias: { allOf: [ref("Code")] },
  })
  spec.paths["/things"] = {
    get: {
      operationId: "getCode",
      responses: {
        "200": {
          description: "OK",
          content: { "text/plain": { schema: ref("Alias") } },
        },
      },
    },
  }
  const mod = await generateAndLoad("text-allof-alias", spec, {
    operationIds: ["getCode"],
  })
  const { response } = mod.getCode
  expect(response.parse("1")).toBe("1")
  for (const invalid of [1, "3", null]) {
    expect(response.safeParse(invalid).success).toBe(false)
  }
  expect(mod.Alias.parse(1)).toBe(1)
  expect(mod.Alias.safeParse("1").success).toBe(false)
})

test("text references convert numeric siblings and keep string constraints", async () => {
  const spec = specFor("getLabel", {
    Label: { type: "string", pattern: "^1" },
    Alias: { ...ref("Label"), const: 12 },
    OpenCode: { type: "string", enum: ["1"] },
  })
  const text = (schema: unknown) => ({
    description: "Label",
    content: { "text/plain": { schema } },
  })
  spec.paths["/things"] = {
    get: {
      operationId: "getLabel",
      responses: {
        "200": text({ ...ref("Label"), enum: [1, 2] }),
        "201": text({ ...ref("OpenCode"), enum: [1, 2] }),
        "400": text(ref("Alias")),
      },
    },
  }
  const mod = await generateAndLoad("text-string-siblings", spec, {
    strictNumeric: true,
    operationIds: ["getLabel"],
    openEnums: ["OpenCode"],
  })
  const { response, errors } = mod.getLabel
  expect(response.parse("1")).toBe("1")
  for (const invalid of [1, "2", "12"]) {
    expect(response.safeParse(invalid).success).toBe(false)
  }
  expect(mod.GetLabelResponse201.parse("2")).toBe("Unknown:2")
  expect(mod.GetLabelResponse201.safeParse("3").success).toBe(false)
  expect(errors.badRequest.parse("12")).toBe("12")
  expect(errors.badRequest.safeParse("1").success).toBe(false)
})

test("text enum references apply sibling restrictions only in OpenAPI 3.1", async () => {
  const spec = specFor("getCode", { Code: { enum: [1, 2] } })
  spec.paths["/things"] = {
    get: {
      operationId: "getCode",
      responses: {
        "200": {
          description: "OK",
          content: {
            "text/plain": { schema: { ...ref("Code"), enum: [2, 3] } },
          },
        },
      },
    },
  }
  const current = await generateAndLoad("text-siblings", spec)
  expect(current.getCode.response.parse("2")).toBe("2")
  expect(current.getCode.response.safeParse("1").success).toBe(false)
  expect(current.getCode.response.safeParse("3").success).toBe(false)
  const legacy = await generateAndLoad("text-no-siblings", {
    ...spec,
    openapi: "3.0.3",
  })
  expect(legacy.getCode.response.parse("1")).toBe("1")
  expect(legacy.getCode.response.safeParse("3").success).toBe(false)
})

test("uses complete named validators for arrays of referenced items", async () => {
  const spec = specFor("createThing", { Item: { type: "string" } })
  const array = { type: "array", items: ref("Item") }
  spec.paths["/things"] = {
    post: {
      operationId: "createThing",
      responses: {
        "200": {
          description: "ok",
          content: content({ ...array, minItems: 1, maxItems: 1 }),
        },
        "201": {
          description: "created",
          content: content({ ...array, minItems: 2, nullable: true }),
        },
        "400": {
          description: "bad request",
          content: content({ ...array, minItems: 1 }),
        },
      },
    },
  }
  const mod = await generateAndLoad("success-array-constraints", spec)
  expect(mod.createThing.response.safeParse([]).success).toBe(false)
  expect(mod.createThing.response.safeParse(["a", "b"]).success).toBe(false)
  expect(mod.createThing.response.parse(["a"])).toEqual(["a"])
  expect(mod.createThing.response).toBe(mod.CreateThingResponse200)
  expect(mod.CreateThingResponse201.safeParse(["a"]).success).toBe(false)
  expect(mod.CreateThingResponse201.parse(["a", "b"])).toEqual(["a", "b"])
  expect(mod.CreateThingResponse201.parse(null)).toBeNull()
  expect(mod.createThing.errors.badRequest.safeParse([]).success).toBe(false)
  expect(mod.createThing.errors.badRequest).toBe(mod.CreateThingBadRequest)
  expect(mod.operationMetadata.createThing.successResponses).toEqual({
    "200": "CreateThingResponse200",
    "201": "CreateThingResponse201",
  })
  expect(mod.operationMetadata.createThing.errorResponses).toEqual({
    "400": "CreateThingBadRequest",
  })
})

test.each(["oneOf", "allOf"])(
  "keeps a composed %s 201 response separate from the primary response",
  async (composition) => {
    const spec = specFor("createThing", { Item: object })
    spec.paths["/things"] = {
      post: {
        operationId: "createThing",
        responses: {
          "200": { description: "ok", content: content({ type: "integer" }) },
          "201": {
            description: "created",
            content: content({ [composition]: [ref("Item")] }),
          },
        },
      },
    }
    const mod = await generateAndLoad(`success-${composition}`, spec)
    expect(mod.createThing.response.parse(42)).toBe(42)
    expect(mod.createThing.response).toBe(mod.CreateThingResponse200)
    expect(mod.CreateThingResponse201.parse({ message: "ok" })).toEqual({
      message: "ok",
    })
    expect(mod.CreateThingResponse201.safeParse(42).success).toBe(false)
    expect(mod.operationMetadata.createThing.successResponses["201"]).toBe(
      "CreateThingResponse201"
    )
  }
)

test.each([
  { codes: ["201", "202", "204"], selected: "201" },
  { codes: ["202", "204"], selected: "204" },
  { codes: ["202", "206"], selected: "202" },
  { codes: ["201"], selected: "201" },
])("selects $selected from $codes", async ({ codes, selected }) => {
  const spec = specFor("createThing")
  spec.paths["/things"] = {
    post: {
      operationId: "createThing",
      responses: Object.fromEntries(
        codes.map((code) => [
          code,
          code === "204"
            ? { description: "empty" }
            : {
                description: "ok",
                content: content({ type: "string", enum: [code] }),
              },
        ])
      ),
    },
  }
  const mod = await generateAndLoad(`success-${codes.join("-")}`, spec)
  if (selected === "204") {
    expect(mod.createThing.response).toBeUndefined()
  } else {
    expect(mod.createThing.response).toBe(mod[`CreateThingResponse${selected}`])
    expect(mod.createThing.response.parse(selected)).toBe(selected)
  }
  for (const code of codes) {
    expect(mod.operationMetadata.createThing.successResponses[code]).toBe(
      code === "204" ? "undefined" : `CreateThingResponse${code}`
    )
    if (code !== "204") {
      expect(mod[`CreateThingResponse${code}`].parse(code)).toBe(code)
    }
  }
})

test("shares allocated success names across filtered operations and metadata", async () => {
  const spec = specFor("createThing", {
    CreateThingResponse200: { type: "integer" },
  })
  spec.paths["/things"] = {
    post: {
      operationId: "createThing",
      responses: {
        "200": { description: "ok", content: content(object) },
        "201": {
          description: "created",
          content: content(ref("CreateThingResponse200")),
        },
      },
    },
  }
  const mod = await generateAndLoad("success-name-collision", spec, {
    operationIds: ["createThing"],
  })
  expect(mod.CreateThingResponse200.parse(42)).toBe(42)
  expect(mod._CreateThingResponse200).toBe(mod.createThing.response)
  expect(mod.createThing.response.parse({ message: "ok" })).toEqual({
    message: "ok",
  })
  expect(mod.operationMetadata.createThing.successResponses).toEqual({
    "200": "_CreateThingResponse200",
    "201": "CreateThingResponse200",
  })
})

test("separates inline request, response, error and operation type names", async () => {
  const mod = await generateAndLoad(
    "inline",
    specFor("getX", {
      GetXRequest: { type: "integer" },
      GetXResponse200: { type: "integer" },
      GetXNotFound: { type: "integer" },
      GetXOperation: { type: "integer" },
    })
  )
  for (const name of [
    "GetXRequest",
    "GetXResponse200",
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
  expect(mod.ListItemsResponse200).toBe(mod.ListItems.response)
  expect(mod.ListItemsNotFound).toBe(mod.ListItems.errors.notFound)
  expect(mod._ListItemsResponse200).toBeUndefined()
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

test.each(["", "Request", "Response200"])(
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
        GetXResponse200Known: { type: "integer" },
      },
      { type: "string", enum: ["on"] }
    ),
    { openEnums: true }
  )
  expect(mod.getX.response.parse("on")).toBe("on")
  expect(mod.getX.response.parse("new")).toBe("Unknown:new")
  expect(mod.GetXResponse200Known.parse(42)).toBe(42)
})
