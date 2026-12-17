import { afterEach, describe, expect, it } from "bun:test"
import { setupFetchMock } from "./fetch-mock"
import { createClient } from "~/schema/train-travel.treaty.gen"

describe("TrainTravel treaty client (fetch)", () => {
  const origin = "https://api.test.com"
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
  })

  it("lists stations without query and returns a success envelope", async () => {
    const fetchMock = setupFetchMock()
    const mockPayload = {
      data: [
        {
          id: "550e8400-e29b-41d4-a716-446655440000",
          name: "Central",
          address: "1 Main St",
          country_code: "US",
          timezone: "America/New_York",
        },
      ],
      links: { self: "https://api.example.com/stations" },
    }

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(mockPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )

    const client = createClient(origin, {
      fetch: fetchMock,
    })
    const result = await client.getStations()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      `${origin}/stations`,
      expect.objectContaining({ method: "GET" })
    )
    expect(result.kind).toBe("success")
    if (result.kind !== "success") throw new Error("Expected success")
    expect(result.data).toBeDefined()
    expect(result.data).toMatchObject(mockPayload)
    expect(result.status).toBe(200)
  })

  it("appends query params for GET via treaty options", async () => {
    const fetchMock = setupFetchMock()
    const mockPayload = { data: [], links: {} }

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(mockPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )

    const client = createClient(origin, {
      fetch: fetchMock,
    })
    const result = await client.getStations({
      query: { limit: 10, page: 2, country: "DE" },
    })

    const callUrl = fetchMock.mock.calls[0]?.[0]
    if (typeof callUrl !== "string") throw new Error("Expected a URL string")
    expect(callUrl.startsWith(`${origin}/stations?`)).toBe(true)
    expect(callUrl).toContain("limit=10")
    expect(callUrl).toContain("page=2")
    expect(callUrl).toContain("country=DE")
    expect(fetchMock).toHaveBeenCalledWith(
      callUrl,
      expect.objectContaining({ method: "GET" })
    )

    expect(result.kind).toBe("success")
    if (result.kind !== "success") throw new Error("Expected success")
    expect(result.data).toEqual(mockPayload)
    expect(result.status).toBe(200)
  })

  it("returns an error envelope for non-OK responses", async () => {
    const fetchMock = setupFetchMock()
    const errorBody = { title: "Too Many Requests", status: 429 }

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(errorBody), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      })
    )

    const client = createClient(origin, {
      fetch: fetchMock,
    })
    const result = await client.getStations()

    expect(result.kind).toBe("error")
    if (result.kind !== "error" || result.specStatus !== 429) return

    expect(result.error).toEqual(errorBody)
    expect(result.error.title).toBe("Too Many Requests")
    expect(result.status).toBe(429)
  })
})
