import { mock } from "bun:test"

export function setupFetchMock() {
  const fetchMock = Object.assign(mock<typeof fetch>(), {
    preconnect: mock<typeof fetch.preconnect>(),
  })
  global.fetch = fetchMock
  return fetchMock
}
