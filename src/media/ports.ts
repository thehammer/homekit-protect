/** Hands out distinct UDP ports for the RTCP/return sockets of concurrent HomeKit streams. */
export class PortAllocator {
  readonly #min: number
  readonly #max: number
  readonly #used = new Set<number>()
  #next: number

  constructor(opts: { min?: number; max?: number } = {}) {
    this.#min = opts.min ?? 40000
    this.#max = opts.max ?? 40999
    this.#next = this.#min
  }

  get inUse(): number {
    return this.#used.size
  }

  allocate(): number {
    const size = this.#max - this.#min + 1
    for (let i = 0; i < size; i++) {
      const port = this.#min + ((this.#next - this.#min + i) % size)
      if (!this.#used.has(port)) {
        this.#used.add(port)
        this.#next = port + 1
        return port
      }
    }
    throw new Error(`no free UDP ports in ${this.#min}-${this.#max}`)
  }

  release(port: number): void {
    this.#used.delete(port)
  }
}
