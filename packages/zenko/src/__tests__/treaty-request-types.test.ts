import * as fs from "node:fs"
import * as path from "node:path"

import { expect, test } from "bun:test"

import { generate, type OpenAPISpec } from "../zenko"

test("bodyless Treaty operations accept no argument and reject bodies (#101)", () => {
  const methods = [
    "get",
    "head",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "trace",
  ]
  const responses = { "204": { description: "No content" } }
  const untypedBodies = {
    sendText: { content: { "text/plain": { schema: { type: "string" } } } },
    sendBinary: {
      content: {
        "application/octet-stream": {
          schema: { type: "string", format: "binary" },
        },
      },
    },
    sendUnspecified: { content: { "application/json": {} } },
    sendMultipart: { content: { "multipart/form-data": {} } },
    sendReferenced: { $ref: "#/components/requestBodies/Text" },
  }
  const spec: OpenAPISpec = {
    openapi: "3.0.3",
    info: { title: "Bodyless operations", version: "1" },
    paths: {
      ...Object.fromEntries(
        Object.entries(untypedBodies).map(([operationId, requestBody]) => [
          `/${operationId}`,
          { post: { operationId, requestBody, responses } },
        ])
      ),
      "/ping": Object.fromEntries(
        methods.map((method) => [
          method,
          { operationId: `${method}Ping`, responses },
        ])
      ),
      "/bookings/{bookingId}": {
        delete: {
          operationId: "deleteBooking",
          parameters: [
            {
              name: "bookingId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses,
        },
      },
      "/bookings": {
        post: {
          operationId: "createBooking",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: { name: { type: "string" } },
                },
              },
            },
          },
          responses,
        },
      },
    },
    components: { requestBodies: { Text: untypedBodies.sendText } },
  }
  const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".treaty-request-"))
  try {
    const file = path.join(tempDir, "client.ts")
    fs.writeFileSync(
      file,
      generate(spec, { types: { helpers: "inline" } }) +
        `
import { createTreatyClient } from "../../treaty"
const client = createTreatyClient({
  baseUrl: "https://api.test.com",
  operations: { ${methods.map((method) => `${method}Ping`).join(", ")}, ${Object.keys(untypedBodies).join(", ")}, deleteBooking, createBooking },
  operationMetadata,
})
${methods
  .map(
    (method) => `
client.${method}Ping()
client.${method}Ping({})
client.${method}Ping({ headers: { "X-Test": "yes" }, init: { credentials: "include" } })
// @ts-expect-error No request body is defined, including JSON bodies.
client.${method}Ping({ body: { name: "cat" } })
// @ts-expect-error No request body is defined, including multipart bodies.
client.${method}Ping({ body: new FormData() })
// @ts-expect-error No request body is defined, including binary bodies.
client.${method}Ping({ body: new Blob() })
`
  )
  .join("\n")}
${Object.keys(untypedBodies)
  .map(
    (operationId) => `
client.${operationId}({ body: "text" })
client.${operationId}({ body: { arbitrary: "json" } })
client.${operationId}({ body: new FormData() })
client.${operationId}({ body: new Blob() })
`
  )
  .join("\n")}
client.deleteBooking({ params: { bookingId: "123" } })
// @ts-expect-error Path parameters must retain their inferred types.
client.deleteBooking({ params: { bookingId: 123 } })
// @ts-expect-error A path parameter does not imply a request body.
client.deleteBooking({ params: { bookingId: "123" }, body: new Blob() })
client.createBooking({ body: { name: "cat" } })
client.createBooking({ body: new FormData() })
client.createBooking({ body: new Blob() })
// @ts-expect-error Operations with request schemas still require an argument.
client.createBooking()
// @ts-expect-error Request schema inference must be preserved.
client.createBooking({ body: { name: 123 } })
`
    )
    // Bun does not typecheck tests, so run the compiler to enforce the assertions.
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
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
