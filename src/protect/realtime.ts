import type { CameraInfo, LiveviewInfo, Log, ProtectUpdate, SensorInfo } from './types.ts'

/*
 * Maps unifi-protect realtime events (its `TypedEvent`: motionDetected, smartDetect, devicePatched, ...) to our
 * domain `ProtectUpdate`s. Pure apart from a per-camera memory used to drop patches that change nothing we expose.
 * Input is `unknown` on purpose: a packet the firmware shaped differently than the library expects must be logged
 * and skipped, never thrown into the websocket loop.
 */

export interface RealtimeContext {
  /** Current (post-event) info for a camera; the library applies an event to its store before delivering it. */
  camera(id: string): CameraInfo | undefined
  /** Current (post-event) info for a sensor. */
  sensor(id: string): SensorInfo | undefined
  /** Current (post-event) liveview list. */
  liveviews(): LiveviewInfo[]
  log: Log
}

export type RealtimeMapper = (event: unknown) => ProtectUpdate | null

type Fields = Record<string, unknown>

export function createRealtimeMapper(ctx: RealtimeContext): RealtimeMapper {
  const lastEmitted = new Map<string, string>() // camera id -> JSON of the CameraInfo we last passed on
  let lastLiveviews: string | undefined // JSON of the liveview list we last passed on

  const malformed = (why: string, event: unknown): null => {
    ctx.log.warn(`ignoring malformed realtime event (${why}): ${preview(event)}`)
    return null
  }

  return (event) => {
    if (!isObject(event)) return malformed('not an object', event)
    const kind = event.kind
    if (typeof kind !== 'string') return malformed('no kind', event)

    switch (kind) {
      case 'motionDetected': {
        const { cameraId, at } = event
        if (typeof cameraId !== 'string' || typeof at !== 'number') return malformed('motionDetected needs cameraId and at', event)
        return { kind: 'motion', cameraId, detected: true, at }
      }

      case 'smartDetect': {
        const { cameraId, at, objectTypes } = event
        if (typeof cameraId !== 'string' || typeof at !== 'number' || !isStringArray(objectTypes)) {
          return malformed('smartDetect needs cameraId, at and objectTypes', event)
        }
        return { kind: 'smartDetect', cameraId, objectTypes: [...objectTypes], at }
      }

      case 'tamperDetected': {
        const { cameraId, at } = event
        if (typeof cameraId !== 'string' || typeof at !== 'number') return malformed('tamperDetected needs cameraId and at', event)
        return { kind: 'tamper', cameraId, at }
      }

      case 'deviceAdded':
      case 'devicePatched':
      case 'deviceRemoved': {
        if (event.modelKey === 'liveview') return mapLiveviews()
        if (event.modelKey !== 'camera' && event.modelKey !== 'sensor') return null // chimes, the NVR: later wedges
        const id = event.id
        if (typeof id !== 'string') return malformed(`${kind} needs an id`, event)
        return event.modelKey === 'sensor' ? mapSensorDevice(kind, id) : mapCameraDevice(kind, id, event)
      }

      default:
        return null // doorbellRing, buttonPressed, bootstrapLoaded, ...: valid, just not ours yet
    }
  }

  function mapSensorDevice(kind: 'deviceAdded' | 'devicePatched' | 'deviceRemoved', id: string): ProtectUpdate | null {
    if (kind === 'deviceRemoved') {
      lastEmitted.delete(id)
      return { kind: 'sensorRemoved', sensorId: id }
    }
    const sensor = ctx.sensor(id)
    if (!sensor) return null
    const serialised = JSON.stringify(sensor)
    if (lastEmitted.get(id) === serialised) return null // a patch that changed nothing we expose
    lastEmitted.set(id, serialised)
    return { kind: 'sensor', sensor }
  }

  function mapLiveviews(): ProtectUpdate | null {
    const liveviews = ctx.liveviews()
    const serialised = JSON.stringify(liveviews)
    if (serialised === lastLiveviews) return null
    lastLiveviews = serialised
    return { kind: 'liveviews', liveviews }
  }

  function mapCameraDevice(kind: 'deviceAdded' | 'devicePatched' | 'deviceRemoved', id: string, event: Fields): ProtectUpdate | null {
    if (kind === 'deviceRemoved') {
      lastEmitted.delete(id)
      return { kind: 'cameraRemoved', cameraId: id }
    }

    if (kind === 'devicePatched' && isObject(event.patch) && typeof event.patch.isMotionDetected === 'boolean') {
      return { kind: 'motion', cameraId: id, detected: event.patch.isMotionDetected, at: Date.now() }
    }

    const camera = ctx.camera(id)
    if (!camera) return null
    const serialised = JSON.stringify(camera)
    if (lastEmitted.get(id) === serialised && kind === 'devicePatched') return null
    lastEmitted.set(id, serialised)
    return kind === 'deviceAdded' ? { kind: 'cameraAdded', camera } : { kind: 'camera', camera }
  }
}

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function preview(event: unknown): string {
  try {
    return JSON.stringify(event)?.slice(0, 200) ?? String(event)
  } catch {
    return String(event)
  }
}
