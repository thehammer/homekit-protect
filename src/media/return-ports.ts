import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { Log } from '../protect/types.ts'
import { createUdpSocket } from './talkback.ts'
import type { UdpSocketLike } from './talkback.ts'

export interface ReturnPortDeps {
  createSocket?: () => UdpSocketLike
  log?: Log
  /** For log lines, e.g. the camera name. */
  label?: string
}

/**
 * Holds the UDP "return ports" we announce to HomeKit open for the life of a live view.
 *
 * HomeKit tells the camera where to send media, and the camera answers with the ports it listens on for the controller's RTCP
 * receiver reports. If nothing is bound there, the host answers every report with an ICMP "port unreachable". iPhones and Macs
 * ignore that; an Apple TV treats it as the stream being gone and shows no video. The reference Homebridge plugins bind a socket
 * on these ports for the same reason. We have no use for the reports themselves, so they are read and dropped.
 */
export class ReturnPortListener {
  readonly #ports: number[]
  readonly #deps: ReturnPortDeps
  readonly #log: Log
  #sockets: UdpSocketLike[] = []
  #stopped = false

  constructor(ports: number[], deps: ReturnPortDeps = {}) {
    this.#ports = ports
    this.#deps = deps
    this.#log = deps.log ?? silentLog
  }

  /** Binds every port. A port that cannot be bound is logged and skipped; the stream carries on. */
  start(): void {
    for (const port of this.#ports) {
      try {
        const socket = (this.#deps.createSocket ?? createUdpSocket)()
        socket.on('error', (err) => {
          this.#log.warn(`${this.#deps.label ?? 'HomeKit'}: return port ${port} failed: ${errorMessage(err)}`)
          this.#close(socket)
        })
        socket.on('message', () => {
          // the controller's RTCP receiver report: nothing to do, it only needs somewhere to land
        })
        this.#sockets.push(socket)
        socket.bind(port)
      } catch (err) {
        this.#log.warn(`${this.#deps.label ?? 'HomeKit'}: could not listen on return port ${port}: ${errorMessage(err)}`)
      }
    }
  }

  /** Closes everything. Idempotent. */
  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    for (const socket of [...this.#sockets]) this.#close(socket)
  }

  #close(socket: UdpSocketLike): void {
    this.#sockets = this.#sockets.filter((s) => s !== socket)
    try {
      socket.close()
    } catch {
      // already closed
    }
  }
}
