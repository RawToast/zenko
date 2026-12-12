# Public schemas for issue #123

These extracts reproduce undeclared object keys being silently stripped by
generated `allOf` intersections. Tests live in
`packages/zenko/src/__tests__/public-allof-exactness.test.ts`.

Each extract contains the named component and its transitive component
references, copied without changes. The wrapper keeps the source's OpenAPI and
API versions, supplies a fixture title, and replaces `paths` with an empty object.
Tests run offline against these pinned copies.

## OpenAI Realtime

- Fixture: `openai-realtime.json`
- Root: `RealtimeResponseInputMessageSystem`, with two referenced schemas.
- Source: [openai/openai-openapi, commit 05379f5](https://github.com/openai/openai-openapi/blob/05379f5cbe83431fea1321e587f3e37b40ca9d2d/openapi.json).
- License: MIT, reproduced in `openai.LICENSE` from the
  [pinned license](https://github.com/openai/openai-openapi/blob/05379f5cbe83431fea1321e587f3e37b40ca9d2d/LICENSE).

The base message forbids additional properties and uses `not` to reserve the ID
`root`. This refinement forces an intersection when the system-message schema
narrows `role` and `content` with `allOf`. Unknown keys must remain invalid, while
the default status and the reserved-ID constraint continue to work.

## Cloudflare monetization

- Fixture: `cloudflare-monetization.json`
- Root: `monetization_monetization-rule`, with five referenced schemas.
- Source: [cloudflare/api-schemas, commit 772a043](https://github.com/cloudflare/api-schemas/blob/772a043d543cc4f22960581110222b59a3c74e92/openapi.json).
- License: BSD 3-Clause, reproduced in `cloudflare.LICENSE` from the
  [pinned license](https://github.com/cloudflare/api-schemas/blob/772a043d543cc4f22960581110222b59a3c74e92/LICENSE).

An `allOf` combines a discriminated `oneOf` with an object requiring `id` and
`enabled`. Both union branches forbid additional properties. The `price` field
belongs only to the fixed-price branch; an origin-controlled rule must reject it
even though another union branch declares it.
