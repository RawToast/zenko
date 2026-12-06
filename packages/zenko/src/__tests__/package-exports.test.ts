import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import packageJson from "../../package.json"

describe("built package exports", () => {
  const packageRoot = resolve(import.meta.dir, "../..")
  // Keep dependency resolution available without sharing the normal dist folder.
  const fixture = mkdtempSync(join(packageRoot, ".package-exports-"))

  beforeAll(() => {
    copyFileSync(
      join(packageRoot, "package.json"),
      join(fixture, "package.json")
    )
    execFileSync("bun", ["run", "build", "--out-dir", join(fixture, "dist")], {
      cwd: packageRoot,
      encoding: "utf8",
      stdio: "pipe",
    })
  }, 30_000)

  afterAll(() => {
    rmSync(fixture, { recursive: true, force: true })
  })

  for (const [subpath, conditions] of Object.entries(packageJson.exports)) {
    const specifier = subpath === "." ? "zenko" : `zenko${subpath.slice(1)}`

    test(`${specifier} has every declared runtime and type entry point`, () => {
      for (const target of [
        conditions.import,
        conditions.require,
        conditions.bun,
        conditions.types.import,
        conditions.types.require,
      ]) {
        expect(existsSync(join(fixture, target)), target).toBe(true)
      }
    })
  }

  for (const format of ["module", "commonjs"]) {
    test(`Node loads the public exports as ${format}`, () => {
      const load = format === "module" ? "await import" : "require"
      execFileSync(
        "node",
        [
          `--input-type=${format}`,
          "--eval",
          `
            const assert = ${load}("node:assert/strict")
            const main = ${load}("zenko")
            const treaty = ${load}("zenko/treaty")
            ${load}("zenko/types")
            assert.equal(typeof main.generate, "function")
            for (const name of [
              "createTreatyClient", "generateTreatyModule",
              "generateTreatyModuleFromMetadata", "unwrap", "orThrow",
            ]) {
              assert.equal(Object.hasOwn(main, name), false)
              assert.equal(typeof treaty[name], "function")
            }
            assert.equal(treaty.orThrow, treaty.unwrap)
            const response = new Response("ok")
            assert.equal(treaty.unwrap({
              kind: "success", data: "ok", status: response.status,
              response, headers: response.headers,
            }), "ok")
          `,
        ],
        { cwd: fixture, encoding: "utf8", stdio: "pipe" }
      )
    })
  }

  test("Node runs the published CLI entry point", () => {
    const output = execFileSync("node", [packageJson.bin.zenko, "--help"], {
      cwd: fixture,
      encoding: "utf8",
    })
    expect(output).toContain("Usage:")
  })
})
