import { describe, expect, it } from "bun:test"

import {
  __default,
  _default,
  _string,
  async,
  ChainC,
  getCount,
  InheritedPet,
  LegacyStatus,
  listItems,
  type ListItemsResponse200,
  MergedDefaults,
  NullableIntersection,
  Pet,
  ShapePet,
  State,
  Tagged,
} from "~/schema/schema-edge-cases.gen"

describe("schema edge cases spec", () => {
  it("keeps usable names and renames the rest uniquely", () => {
    expect(async.safeParse("a").success).toBe(true)
    expect(LegacyStatus.safeParse("a").success).toBe(true)
    expect(_default.safeParse(7).success).toBe(true)
    expect(__default.safeParse({ x: "a" }).success).toBe(true)
    expect(_string.safeParse("a").success).toBe(true)
  })

  it("validates discriminated unions with nullable options", () => {
    for (const union of [Pet, InheritedPet, ShapePet]) {
      expect(union.safeParse({ kind: "cat" }).success).toBe(true)
      expect(union.safeParse({ kind: "dog" }).success).toBe(true)
      expect(union.safeParse({ kind: "bird" }).success).toBe(false)
    }
  })

  it("merges allOf parts even when one is nullable", () => {
    expect(MergedDefaults.parse({})).toEqual({ name: "second" })
    expect(Tagged.safeParse({ id: 1, tag: "a" }).success).toBe(true)
    expect(Tagged.safeParse(null).success).toBe(false)
    expect(ChainC.parse({ a: "x", b: "y", c: "z" })).toEqual({
      a: "x",
      b: "y",
      c: "z",
    })
    expect(NullableIntersection.safeParse(null).success).toBe(true)
  })

  it("keeps an open enum open when it lists null", () => {
    expect(State.parse("future")).toBe("Unknown:future")
    expect(State.parse(null)).toBeNull()
  })

  it("validates operation responses", () => {
    expect(listItems.response?.safeParse(null).success).toBe(true)
    expect(listItems.response?.safeParse([{ id: 1 }]).success).toBe(true)
    expect(getCount.response?.safeParse("1").success).toBe(true)
  })

  it("infers types a consumer can use", () => {
    const state: State = null
    const items: ListItemsResponse200 = null
    expect(state).toBeNull()
    expect(items).toBeNull()
  })
})
