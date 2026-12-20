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

export interface MediaRelayConfig {
  /** The return port announced to HomeKit: the controller sends its RTCP here and expects our media to come from here. */
  announcedPort: number
  /** A free local port ffmpeg is pointed at instead of the controller. */
  localPort: number
  /** The controller's media port (address and port from SetupEndpoints). */
  destination: { address: string; port: number }
}

const LOOPBACK = '127.0.0.1'

/**
 * Sends a stream's media to the controller from the port we announced, rather than from the random port ffmpeg would pick.
 *
 * HomeKit's streaming spec has the accessory send RTP from its announced port; iOS tolerates any source port, tvOS may not.
 * ffmpeg cannot own that port without leaving it unbound for the seconds before it opens its output (the controller's RTCP is
 * already arriving, and an ICMP "port unreachable" is what breaks the Apple TV), so we hold the port for the whole live view
 * and ffmpeg sends to a loopback port; every datagram it sends (SRTP and its RTCP) is forwarded unchanged. Datagrams that
 * arrive on the announced port (the controller's RTCP receiver reports) are read and dropped.
 */
export class MediaRelay {
  readonly #config: MediaRelayConfig
  readonly #deps: ReturnPortDeps
  readonly #log: Log
  #sockets: UdpSocketLike[] = []
  #stopped = false

  constructor(config: MediaRelayConfig, deps: ReturnPortDeps = {}) {
    this.#config = config
    this.#deps = deps
    this.#log = deps.log ?? silentLog
  }

  /** Returns false when a socket could not be set up, so the caller can fall back to sending directly. */
  start(): boolean {
    const { announcedPort, localPort, destination } = this.#config
    const label = this.#deps.label ?? 'HomeKit'
    try {
      const outward = (this.#deps.createSocket ?? createUdpSocket)()
      const inward = (this.#deps.createSocket ?? createUdpSocket)()
      this.#sockets.push(outward, inward)
      for (const socket of [outward, inward]) {
        socket.on('error', (err) => {
          this.#log.warn(`${label}: media relay socket failed: ${errorMessage(err)}`)
          this.stop()
        })
      }
      outward.on('message', () => {
        // the controller's RTCP receiver report: it only needs somewhere to land
      })
      inward.on('message', (packet, rinfo) => {
        if (rinfo?.address !== LOOPBACK) return // only our own ffmpeg may speak through the announced port
        try {
          outward.send(packet, destination.port, destination.address)
        } catch {
          // the socket was closed under us; the stream is ending
        }
      })
      outward.bind(announcedPort)
      inward.bind(localPort)
      return true
    } catch (err) {
      this.#log.warn(`${label}: could not set up the media relay on port ${announcedPort}: ${errorMessage(err)}`)
      this.stop()
      return false
    }
  }

  /** Closes both sockets. Idempotent. */
  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    for (const socket of this.#sockets.splice(0)) {
      try {
        socket.close()
      } catch {
        // already closed
      }
    }
  }
}
