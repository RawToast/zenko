# Zenko

[![CI](https://github.com/RawToast/zenko/actions/workflows/ci.yml/badge.svg)](https://github.com/RawToast/zenko/actions/workflows/ci.yml)

A work in progress TypeScript generator for OpenAPI specifications that creates **Zod schemas**, **type-safe path functions**, and **operation objects**.

Unlike most OpenAPI generators, Zenko does not create a client. Instead you are free to use your own fetch wrapper or library of choice.

## Features

- 🔧 **Zod Schema Generation** - Generates runtime-validated Zod schemas from OpenAPI schemas
- 🛣️ **Type-safe Path Functions** - Creates functions to build API paths with proper TypeScript types
- 📋 **Operation Objects** - Generates objects containing path functions, request validation, and response types
- 🧰 **Operation Type Helpers** - Import `PathFn`, `HeaderFn`, `OperationDefinition`, and `OperationErrors` to power reusable clients
- 🔄 **Dependency Resolution** - Automatically resolves schema dependencies with topological sorting
- ⚡ **CLI & Programmatic API** - Use via command line or import as a library

## Installation

Note: Zenko requires Bun 1.2.22 or higher.

An npm package may be available in the future if there is demand.

### One-time Usage

```bash
# Use directly with bunx (no installation required)
bunx zenko input.yaml output.ts
```

### Install for Repeated Use

```bash
# Install globally
bun install -g zenko

# Or install locally
bun add zenko
```

## Usage

### Command Line

```bash
# Generate TypeScript types from OpenAPI spec
zenko input.yaml output.ts
zenko petstore.json api-types.ts

# Enable strict guards (date + numeric metadata only; validation coming soon)
zenko input.yaml output.ts --strict-dates --strict-numeric

# Drive multiple specs from a config file
zenko --config zenko.config.json

# Show help
zenko --help
zenko -h

# One-time usage (no installation)
bunx zenko input.yaml output.ts
```

### Config File

The config file controls generation for multiple specs and can also configure type helper emission.

```json
{
  "$schema": "https://raw.githubusercontent.com/RawToast/zenko/refs/heads/master/packages/zenko/zenko-config.schema.json",
  "types": {
    "emit": true,
    "helpers": "package",
    "treeShake": true,
    "optionalType": "optional"
  },
  "schemas": [
    {
      "input": "my-api.yaml",
      "output": "my-api.gen.ts"
    },
    {
      "input": "my-strict-api.yaml",
      "output": "my-strict-api.gen.ts",
      "compileSchemas": true,
      "strictDates": true,
      "strictNumeric": true,
      "types": {
        "helpers": "inline"
      }
    },
    {
      "input": "my-custom-api.yaml",
      "output": "my-custom-api.gen.ts",
      "operationIds": ["getUser", "createUser", "updateUser"],
      "types": {
        "helpers": "file",
        "helpersOutput": "./shared/api-helpers.ts",
        "treeShake": false
      }
    }
  ]
}
```

#### Compiled Schemas

Set `"compileSchemas": true` on a schema entry, run
`zenko input.yaml output.ts --compile-schemas`, or call
`generate(spec, { compileSchemas: true })`. Compilation is off by default.
An explicit `false` on an entry overrides the CLI flag.

Zenko emits `z.compile(...)` around complete validators, including request,
response, error, and header schemas. [Zod](https://zod.dev/compile) compiles
them when the generated module loads. This can speed up repeated parsing at
the cost of extra startup work and bundle size. Recursive definitions and
schemas Zod cannot compile use the standard parser.

#### Type Helper Modes

- `helpers: "package"` (default) imports helpers from `zenko`
- `helpers: "inline"` writes the helper definitions into each generated file
- `helpers: "file"` imports from a custom module (`helpersOutput` path)
- `emit: false` disables per-operation type aliases entirely

#### Additional Type Configuration

- `treeShake: true` (default) - Only generates types used in operations
- `treeShake: false` - Generates all types from the schema
- `optionalType: "optional"` (default) - Fields can be undefined (`z.optional()`)
- `optionalType: "nullable"` - Fields can be null (`z.nullable()`)
- `optionalType: "nullish"` - Fields can be undefined or null (`z.nullish()`)

#### Selective Operations

Generate only specific operations using `operationIds`:

```json
{
  "$schema": "https://raw.githubusercontent.com/RawToast/zenko/refs/heads/master/packages/zenko/zenko-config.schema.json",
  "schemas": [
    {
      "input": "api.yaml",
      "output": "api.gen.ts",
      "operationIds": ["getUser", "createUser", "updateUser"]
    }
  ]
}
```

#### Open Enums

By default, enums are "closed" - they only accept the values defined in your OpenAPI spec. Open enums allow unknown string values to pass through, which is useful when APIs may add new enum values without breaking existing clients.

Unknown values are transformed to a prefixed string (default: `` `Unknown:${value}` ``), making them easy to identify and handle.

**Basic usage:**

```json
{
  "schemas": [
    {
      "input": "api.yaml",
      "output": "api.gen.ts",
      "openEnums": true
    }
  ]
}
```

**Selective enums:**

```json
{
  "schemas": [
    {
      "input": "api.yaml",
      "output": "api.gen.ts",
      "openEnums": ["Status", "Category"]
    }
  ]
}
```

**Custom prefix:**

If `"Unknown:"` conflicts with your schema values or you prefer a different convention, use the object form:

```json
{
  "schemas": [
    {
      "input": "api.yaml",
      "output": "api.gen.ts",
      "openEnums": {
        "open": true,
        "unknownPrefix": "unrecognized_"
      }
    }
  ]
}
```

Or combine selective enums with a custom prefix:

```json
{
  "openEnums": { "open": ["Status"], "unknownPrefix": "x-" }
}
```

**Generated output:**

```typescript
// Closed enum (default)
export const Category = z.enum(["electronics", "clothing", "books"])

// Open enum
const StatusKnown = ["active", "inactive", "pending"] as const
export const Status = z
  .enum(StatusKnown)
  .or(z.string().transform((v): `Unknown:${string}` => `Unknown:${v}`))

// TypeScript type includes both known and unknown values
type Status = "active" | "inactive" | "pending" | `Unknown:${string}`
```

**Note:** When specifying enum names in `openEnums`, use the sanitized TypeScript name (e.g., `"LinksSelf"` not `"Links-Self"`). Schema names with hyphens are converted to camelCase.

### Programmatic Usage

```typescript
import { generate, type OpenAPISpec } from "zenko"
import * as fs from "fs"
import { load } from "js-yaml"

// Load your OpenAPI spec
const spec = load(fs.readFileSync("api.yaml", "utf8")) as OpenAPISpec

// Generate TypeScript code
const output = generate(spec)

// Write to file
fs.writeFileSync("types.ts", output)
```

#### ES Modules

```typescript
import { generate } from "zenko"
```

#### CommonJS

```javascript
const { generate } = require("zenko")
```

## Generated Output

Generated declarations share one name registry. Component schemas take
priority over operation exports and derived types. Collisions receive an
underscore prefix; inline error schemas keep the existing `Body` suffix
convention, such as `GetXNotFoundBody`. References use the allocated names,
including operation keys in `paths`, `headers`, and `operationMetadata`.

Names are deterministic for the same spec and options. When operations
compete for a derived name, the first operation in spec order takes it.
Reordering or filtering operations can therefore change which conflicting
declaration is renamed. Unselected schemas and operations do not reserve names.

Zenko generates three main types of code:

### 1. Zod Schemas

```typescript
import { z } from "zod"

// Enum schemas
export const OtpDispatchMethod = z.enum(["SMS", "VOICE"])
export type OtpDispatchMethod = z.infer<typeof OtpDispatchMethod>

// Object schemas with dependencies resolved
export const Recaptcha = z.object({
  recaptcha_token: z.string(),
  recaptcha_platform: z.enum(["Web", "IOS", "ANDROID", "CHECKOUT"]),
})
export type Recaptcha = z.infer<typeof Recaptcha>

// Complex request/response schemas
export const AuthenticateRequest = z.object({
  recaptcha: Recaptcha,
  otp_dispatch_method: OtpDispatchMethod,
})
export type AuthenticateRequest = z.infer<typeof AuthenticateRequest>
```

### 2. Path Functions

```typescript
// Path Functions
export const paths = {
  // Simple paths
  getUser: () => "/user",

  // Parameterized paths with TypeScript types
  getUserById: ({ userId }: { userId: string }) => `/users/${userId}`,
  updatePost: ({ userId, postId }: { userId: string; postId: string }) =>
    `/users/${userId}/posts/${postId}`,
} as const
```

### 3. Operation Objects & Types

In 0.3.0, inline success response schemas and their inferred types include the
HTTP status in their names, such as `CreateThingResponse200` and
`CreateThingResponse201`. This also applies when only one success response is
declared. Update imports of generated names such as `CreateThingResponse` to
the status-specific name; the old name is no longer emitted. Schemas referenced
through `$ref` keep their component names.

An operation's `response` uses the preferred entry from
`operationMetadata.successResponses`: `200`, then `201`, then `204`, then the
first remaining recorded status. `operationMetadata.successResponses` records
the schema name or inferred type for each `2xx` response with content, plus
`"undefined"` for empty `204` and `3xx` responses (empty `2xx` responses other
than `204`, such as an empty `200` or `201`, are omitted). Treaty currently
validates all success bodies with the operation's single `response` validator;
it does not select a validator by status.

```typescript
// Operation Objects
export const authenticateUser = {
  path: paths.authenticateUser,
  request: AuthenticateRequest.safeParse,
  response: AuthenticateResponse,
} as const

export const getUserById = {
  path: paths.getUserById,
  response: UserResponse,
} as const

// Operation Types
import type { OperationDefinition, OperationErrors } from "zenko"

export type AuthenticateUserOperation = OperationDefinition<
  typeof paths.authenticateUser,
  typeof AuthenticateRequest,
  typeof AuthenticateResponse,
  undefined,
  OperationErrors
>
```

## Example Usage in Your App

```typescript
import {
  paths,
  authenticateUser,
  type AuthenticateUserOperation,
  AuthenticateRequest,
} from "./generated-types"

// Type-safe path building
const userPath = paths.getUserById({ userId: "123" })
// → "/users/123"

// Request validation with Zod
const requestData = {
  recaptcha: {
    recaptcha_token: "token123",
    recaptcha_platform: "Web" as const,
  },
  otp_dispatch_method: "SMS" as const,
}

const validation = authenticateUser.request(requestData)
if (validation.success) {
  // Make API call with validated data
  const response = await fetch("/api" + authenticateUser.path(), {
    method: "POST",
    body: JSON.stringify(validation.data),
  })
}
```

### Building a Generic Client

Below is an example of a generic client that can be used to run operations.
See [examples package](../examples/README.md) for a more complete examples with tests, using undici, fetch, ts-effect.

```typescript
import type { OperationDefinition } from "zenko"

async function runOperation<
  T extends OperationDefinition<PathFn<any[]>, any, any>,
>(
  operation: T,
  config: { baseUrl: string; init?: RequestInit }
): Promise<
  T["response"] extends undefined
    ? void
    : T["response"] extends (...args: any[]) => infer U
      ? U
      : T["response"]
> {
  const url = `${config.baseUrl}${operation.path()}`
  const res = await fetch(url, config.init)
  if (!res.ok) throw new Error(`Request failed: ${res.status}`)
  return (await res.json()) as any
}
```

## Key Improvements

### Dependency Resolution

Zenko automatically resolves schema dependencies using topological sorting, ensuring that referenced types are defined before they're used. This eliminates "used before declaration" errors. Alongside excessive duplicate schema generation, as found in other generators.

### Zod Integration

Runtime validation with Zod schemas provides:

- Type safety at compile time
- Runtime validation for API requests/responses
- Automatic type inference with `z.infer<>`
- Integration with form libraries and validation flows

## Development

```bash
# Install dependencies
bun install

# Run tests
bun test

# Build the package
bun run build

# Test with example spec
zenko node_modules/@zenko/specs/resources/petstore.yaml output.ts

# Format code
bun run format
```
