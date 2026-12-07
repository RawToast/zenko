import { defineConfig } from "tsdown"

export default defineConfig({
  // Main library entry point
  entry: {
    index: "index.ts",
    cli: "src/cli.ts",
    types: "src/types.ts",
    treaty: "src/treaty.ts",
    "treaty-generator": "src/treaty-generator.ts",
  },

  // Output both CJS and ESM formats
  format: ["cjs", "esm"],

  // Generate TypeScript declaration files
  dts: {
    generator: "tsrs",
  },

  // Clean dist folder before building
  clean: true,

  // Generate sourcemaps for debugging
  sourcemap: true,

  // Split dependencies into separate chunks when needed
  splitting: true,

  // Target Node.js environment
  target: "node20",

  // Enable shims for better CJS/ESM compatibility
  shims: true,

  // External dependencies (don't bundle them)
  // CJS interop for better compatibility
  cjsDefault: true,

  // Minify output for smaller bundles
  minify: true,

  // Match package exports: .mjs/.d.mts for ESM and .cjs/.d.cts for CommonJS.
  fixedExtension: true,
  deps: {
    neverBundle: ["fs"],
  },
})
