/**
 * FIFO queue with concurrency 1. Every Protect REST call goes through one of these (B8): the UDM Pro becomes
 * unresponsive under parallel API calls. A rejected task never blocks the tasks behind it.
 */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve()
  #pending = 0

  get pending(): number {
    return this.#pending
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    this.#pending++
    const result = this.#tail.then(task)
    // Keep the chain alive regardless of this task's outcome.
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result.finally(() => {
      this.#pending--
    })
  }
}
