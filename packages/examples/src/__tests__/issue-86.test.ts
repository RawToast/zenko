import { describe, expect, it } from "bun:test"

import { _default, Item } from "~/schema/issue-86.gen"

describe("issue #86 spec", () => {
  it("accepts the values the issue reported as rejected", () => {
    expect(Item.safeParse({ name: "a", level: 1 }).success).toBe(true)
    expect(Item.safeParse({ name: null }).success).toBe(true)
  })

  it("keeps quotes and backslashes in enum values", () => {
    expect(Item.safeParse({ name: "a", status: 'say "hi"' }).success).toBe(true)
    expect(Item.safeParse({ name: "a", status: "back\\slash" }).success).toBe(
      true
    )
    expect(Item.safeParse({ name: "a", status: "backslash" }).success).toBe(
      false
    )
  })

  it("rejects stringified numeric enum values", () => {
    expect(Item.safeParse({ name: "a", level: "1" }).success).toBe(false)
  })

  it("exports the reserved-word schema under a valid name", () => {
    expect(_default.safeParse({ x: "a" }).success).toBe(true)
  })

  it("infers types a consumer can use", () => {
    const item: Item = { name: null, level: -3, status: 'say "hi"' }
    // @ts-expect-error level is a numeric enum, not a string
    const wrongLevel: Item = { name: "a", level: "1" }
    expect(Item.parse(item)).toEqual(item)
    expect(Item.safeParse(wrongLevel).success).toBe(false)
  })
})
