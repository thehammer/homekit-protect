import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { Log } from '../protect/types.ts'

/**
 * Per-camera "Motion Events" switch state, persisted under DATA_DIR so a restart does not silently re-enable events
 * the user switched off. Keyed by MAC (stable across renames). Default is on. A few bytes of writes, only on change.
 */
export class MotionSwitchStore {
  readonly #path: string
  readonly #log: Log
  #state: Record<string, boolean> | undefined

  constructor(path: string, log: Log = silentLog) {
    this.#path = path
    this.#log = log
  }

  get(mac: string): boolean {
    return this.#load()[mac.toUpperCase()] !== false
  }

  set(mac: string, on: boolean): void {
    const state = this.#load()
    const key = mac.toUpperCase()
    if (on) delete state[key]
    else state[key] = false
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      writeFileSync(`${this.#path}.tmp`, JSON.stringify(state))
      renameSync(`${this.#path}.tmp`, this.#path)
    } catch (err) {
      this.#log.warn(`could not persist motion switch state to ${this.#path}: ${errorMessage(err)}`)
    }
  }

  #load(): Record<string, boolean> {
    if (this.#state) return this.#state
    this.#state = {}
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#path, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null) {
        for (const [mac, on] of Object.entries(parsed)) if (on === false) this.#state[mac.toUpperCase()] = false
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.#log.warn(`ignoring unreadable ${this.#path}: ${errorMessage(err)}`)
    }
    return this.#state
  }
}
