/**
 * Per-key snapshot cache. The Home app polls every camera tile roughly every 10 s while open; uncached, ten cameras
 * would be ~1 REST call/s to the UDM. Concurrent callers for one key share a single in-flight fetch; failures are
 * never cached and never masked by a stale value.
 */
export class SnapshotCache {
  readonly #ttlMs: number
  readonly #now: () => number
  readonly #entries = new Map<string, { at: number; value: Buffer }>()
  readonly #inFlight = new Map<string, Promise<Buffer>>()

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.#ttlMs = opts.ttlMs ?? 15_000
    this.#now = opts.now ?? Date.now
  }

  get(key: string, fetch: () => Promise<Buffer>): Promise<Buffer> {
    const cached = this.#entries.get(key)
    if (cached && this.#now() - cached.at < this.#ttlMs) return Promise.resolve(cached.value)

    const running = this.#inFlight.get(key)
    if (running) return running

    const request = fetch()
      .then((value) => {
        this.#entries.set(key, { at: this.#now(), value })
        return value
      })
      .finally(() => {
        this.#inFlight.delete(key)
      })
    this.#inFlight.set(key, request)
    return request
  }
}
