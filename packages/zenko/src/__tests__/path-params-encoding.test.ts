import * as fs from "fs"
import * as path from "path"

import { afterAll, describe, expect, test } from "bun:test"

import { generate, type OpenAPISpec } from "../zenko"

type PathFns = Record<string, (input: Record<string, unknown>) => string>

const spec: OpenAPISpec = {
  openapi: "3.1.0",
  info: { title: "Encoding", version: "1.0.0" },
  paths: {
    "/items/{itemId}": {
      get: {
        operationId: "getItem",
        parameters: [
          {
            name: "itemId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: { "204": { description: "No content" } },
      },
    },
    "/items/{item-id}/parts": {
      get: {
        operationId: "listParts",
        parameters: [
          {
            name: "item-id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer" },
          },
        ],
        responses: { "204": { description: "No content" } },
      },
    },
  },
  components: {
    schemas: {
      Error: { type: "object", properties: { message: { type: "string" } } },
    },
  },
}

const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".generated-"))

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

async function loadPaths(): Promise<PathFns> {
  const file = path.join(tempDir, "encoding.ts")
  fs.writeFileSync(file, generate(spec))
  return ((await import(file)) as { paths: PathFns }).paths
}

describe("generated path functions", () => {
  test("keep a path parameter inside its own segment", async () => {
    const paths = await loadPaths()

    const generated = paths.getItem!({ itemId: "../admin?x=1#" })

    expect(generated).toBe("/items/..%2Fadmin%3Fx%3D1%23")
    expect(new URL(generated, "https://api.test").pathname).toBe(generated)
  })

  test("reject a path parameter that is a dot segment", async () => {
    const paths = await loadPaths()

    for (const value of [".", ".."]) {
      expect(() => paths.getItem!({ itemId: value })).toThrow(
        `Invalid path parameter value: "${value}"`
      )
    }
    expect(paths.getItem!({ itemId: "..a" })).toBe("/items/..a")
  })

  test("encode aliased path parameters next to query parameters", async () => {
    const paths = await loadPaths()

    expect(paths.listParts!({ "item-id": "a/b", limit: 2 })).toBe(
      "/items/a%2Fb/parts?limit=2"
    )
  })

  test("leave unreserved characters as they are", async () => {
    const paths = await loadPaths()

    expect(paths.getItem!({ itemId: "abc-123_~." })).toBe("/items/abc-123_~.")
  })
})

const reservedNamesSpec: OpenAPISpec = {
  openapi: "3.1.0",
  info: { title: "Reserved names", version: "1.0.0" },
  paths: {
    "/reserved/{encodePathParam}": {
      get: {
        operationId: "getReserved",
        parameters: [
          {
            name: "encodePathParam",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          { name: "params", in: "query", schema: { type: "string" } },
        ],
        responses: { "204": { description: "No content" } },
      },
    },
  },
}

test("parameters may use the names of generated locals", async () => {
  const file = path.join(tempDir, "reserved.ts")
  fs.writeFileSync(file, generate(reservedNamesSpec))
  const { paths } = (await import(file)) as { paths: PathFns }

  expect(paths.getReserved!({ encodePathParam: "a/b", params: "x" })).toBe(
    "/reserved/a%2Fb?params=x"
  )
})

test("parameters whose local names would clash get distinct names", async () => {
  const file = path.join(tempDir, "clash.ts")
  fs.writeFileSync(
    file,
    generate({
      openapi: "3.1.0",
      info: { title: "Clash", version: "1.0.0" },
      paths: {
        "/pair/{encodePathParam}/{_encodePathParam}": {
          get: {
            operationId: "getPair",
            parameters: [
              ...["encodePathParam", "_encodePathParam"].map((name) => ({
                name,
                in: "path",
                required: true,
                schema: { type: "string" },
              })),
              ...["item-id", "itemId"].map((name) => ({
                name,
                in: "query",
                schema: { type: "string" },
              })),
            ],
            responses: { "204": { description: "No content" } },
          },
        },
      },
    })
  )
  const { paths } = (await import(file)) as { paths: PathFns }

  expect(
    paths.getPair!({
      encodePathParam: "one",
      _encodePathParam: "two",
      "item-id": "a",
      itemId: "b",
    })
  ).toBe("/pair/one/two?item-id=a&itemId=b")
})
