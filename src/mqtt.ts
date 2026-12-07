import mqtt from 'mqtt'
import { errorMessage } from './errors.ts'
import type { HealthReport } from './health.ts'
import { silentLog } from './protect/types.ts'
import type { Log } from './protect/types.ts'

export const STATUS_TOPIC = 'home/homekit/protect/status'

/** The slice of an MQTT client the publisher uses (the test boundary). */
export interface MqttClientLike {
  readonly connected: boolean
  publish(topic: string, payload: string, opts: { retain: boolean; qos: 0 | 1 }, cb?: (err?: Error | null) => void): unknown
  on(event: 'connect', listener: () => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  end(force?: boolean, cb?: () => void): unknown
}

export type MqttConnect = (url: string) => MqttClientLike

export interface StatusPublisherOptions {
  url: string
  getReport: () => HealthReport
  connect?: MqttConnect
  log?: Log
  /** How often the report is compared with the last published one. */
  checkMs?: number
  /** Re-publish this often even without a change, so a restarted broker or a late subscriber catches up. */
  heartbeatMs?: number
}

export interface StatusPublisher {
  close(): Promise<void>
}

const defaultConnect: MqttConnect = (url) => mqtt.connect(url, { reconnectPeriod: 15_000, connectTimeout: 10_000 }) as unknown as MqttClientLike

/**
 * Publishes the health report, retained, to `home/homekit/protect/status` on change and every 60 s.
 * HomeKit never depends on it: a missing broker only means the client keeps retrying quietly.
 */
export function startStatusPublisher(opts: StatusPublisherOptions): StatusPublisher {
  const log = opts.log ?? silentLog
  const checkMs = opts.checkMs ?? 5_000
  const heartbeatMs = opts.heartbeatMs ?? 60_000
  let client: MqttClientLike | undefined
  let lastPayload = ''
  let lastSentAt = 0
  let warnedOffline = false

  try {
    client = (opts.connect ?? defaultConnect)(opts.url)
    client.on('error', (err) => {
      if (!warnedOffline) log.warn(`MQTT status publishing unavailable: ${errorMessage(err)}`)
      warnedOffline = true
    })
    client.on('connect', () => {
      warnedOffline = false
      publish(true)
    })
  } catch (err) {
    log.warn(`MQTT status publishing disabled: ${errorMessage(err)}`)
  }

  function publish(force: boolean): void {
    if (!client?.connected) return
    let payload: string
    try {
      payload = JSON.stringify(opts.getReport())
    } catch (err) {
      log.warn(`could not build MQTT status: ${errorMessage(err)}`)
      return
    }
    const now = Date.now()
    if (!force && payload === lastPayload && now - lastSentAt < heartbeatMs) return
    try {
      client.publish(STATUS_TOPIC, payload, { retain: true, qos: 1 }, (err) => {
        if (err) log.warn(`MQTT status publish failed: ${errorMessage(err)}`)
      })
      lastPayload = payload
      lastSentAt = now
    } catch (err) {
      log.warn(`MQTT status publish failed: ${errorMessage(err)}`)
    }
  }

  const timer = setInterval(() => publish(false), checkMs)
  timer.unref()

  return {
    close() {
      clearInterval(timer)
      return new Promise<void>((resolve) => {
        if (!client) return resolve()
        try {
          client.end(true, () => resolve())
        } catch {
          resolve()
        }
      })
    },
  }
}
