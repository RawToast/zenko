import * as fs from "node:fs"
import * as path from "node:path"

import { afterAll, expect, test } from "bun:test"
import { z } from "zod"

import {
  cloudflareMonetizationJsonPath,
  openaiRealtimeJsonPath,
} from "@zenko/specs"

import { loadOpenAPISpec } from "../utils/yaml"
import { generate } from "../zenko"

const tempDir = fs.mkdtempSync(path.join(import.meta.dir, ".public-allof-"))
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }))

async function compile(fixture: string, schemaName: string) {
  const file = path.join(tempDir, path.basename(fixture, ".json") + ".ts")
  fs.writeFileSync(
    file,
    generate(loadOpenAPISpec(fixture), { strictNumeric: true })
  )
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
  const exports: unknown = await import(file)
  const schema = z.record(z.string(), z.unknown()).parse(exports)[schemaName]
  if (!(schema instanceof z.ZodType))
    throw new Error(`Missing schema ${schemaName}`)
  return schema
}

test("OpenAI Realtime allOf rejects extra keys and preserves its refinement and default", async () => {
  const schema = await compile(
    openaiRealtimeJsonPath,
    "RealtimeResponseInputMessageSystem"
  )
  const message = {
    id: "msg_1",
    type: "message",
    role: "system",
    content: [{ type: "input_text", text: "You are a helpful assistant." }],
  }
  expect(schema.safeParse(message)).toEqual({
    success: true,
    data: { ...message, status: "completed" },
  })
  expect(schema.safeParse({ ...message, extra: "unexpected" })).toMatchObject({
    success: false,
    error: {
      issues: [{ code: "unrecognized_keys", keys: ["extra"], path: [] }],
    },
  })
  for (const invalid of [
    { ...message, id: "root" },
    { ...message, role: "user" },
    { ...message, content: [] },
    { ...message, content: [...message.content, ...message.content] },
    {
      ...message,
      content: [{ type: "input_text", text: "Hello", extra: true }],
    },
  ]) {
    expect(schema.safeParse(invalid).success).toBe(false)
  }
})

test("Cloudflare allOf rejects undeclared fields and fields from an inactive oneOf branch", async () => {
  const schema = await compile(
    cloudflareMonetizationJsonPath,
    "monetization_monetizationRule"
  )
  const common = {
    id: "023e105f4ecef8ad9ca31a8372d0c353",
    enabled: true,
    address: "0x1234567890abcdef1234567890abcdef12345678",
    expression: '(http.request.uri.path eq "/premium")',
  }
  const originControlled = { ...common, scheme: "origin_controlled" }
  for (const rule of [
    { ...common, scheme: "exact", price: "250000" },
    { ...common, scheme: "upto", price: "250000" },
    originControlled,
  ]) {
    expect(schema.safeParse(rule)).toEqual({ success: true, data: rule })
    expect(schema.safeParse({ ...rule, extra: "unexpected" })).toMatchObject({
      success: false,
      error: {
        issues: [{ code: "unrecognized_keys", keys: ["extra"], path: [] }],
      },
    })
  }
  expect(
    schema.safeParse({ ...originControlled, price: "250000" })
  ).toMatchObject({
    success: false,
    error: {
      issues: [{ code: "unrecognized_keys", keys: ["price"], path: [] }],
    },
  })
  expect(schema.safeParse({ ...common, scheme: "exact" }).success).toBe(false)
  expect(schema.safeParse({ ...common, scheme: "unknown" }).success).toBe(false)
})
