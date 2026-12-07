// The realtime mapper turns unifi-protect TypedEvents into domain ProtectUpdates. It is pure apart from the camera
// lookup it is given and its per-camera memory of what it last reported, so everything here is input -> output.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRealtimeMapper } from '../protect/realtime.ts'
import type { CameraInfo, LiveviewInfo, ProtectUpdate } from '../protect/types.ts'
import { g5Pro, loftG3Instant, recordingLog } from './helpers.ts'
import type { RecordingLog } from './helpers.ts'

const AT = 1_780_000_000_000

function setup(cameras: CameraInfo[] = [loftG3Instant, g5Pro]) {
  const store = new Map(cameras.map((c) => [c.id, c]))
  const log: RecordingLog = recordingLog()
  const map = createRealtimeMapper({ camera: (id) => store.get(id), sensor: () => undefined, liveviews: () => [], log })
  return {
    map,
    log,
    /** Change what the (library) store will answer for a camera, as the library does when it applies an event. */
    set(camera: CameraInfo) {
      store.set(camera.id, camera)
    },
    remove(id: string) {
      store.delete(id)
    },
  }
}

const patched = (id: string, patch: Record<string, unknown>) => ({ kind: 'devicePatched', modelKey: 'camera', id, patch })

describe('createRealtimeMapper', () => {
  describe('detection events', () => {
    it('maps motionDetected to a positive motion update', () => {
      const { map } = setup()
      const update = map({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      assert.deepEqual(update, { kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: AT })
    })

    it('maps smartDetect to a smartDetect update carrying the object types', () => {
      const { map } = setup()
      const update = map({
        kind: 'smartDetect',
        cameraId: g5Pro.id,
        eventId: 'e2',
        at: AT,
        objectTypes: ['person', 'vehicle'],
      })
      assert.deepEqual(update, { kind: 'smartDetect', cameraId: g5Pro.id, objectTypes: ['person', 'vehicle'], at: AT })
    })

    it('maps tamperDetected to a tamper update', () => {
      const { map } = setup()
      const update = map({ kind: 'tamperDetected', cameraId: g5Pro.id, eventId: 'e3', at: AT })
      assert.deepEqual(update, { kind: 'tamper', cameraId: g5Pro.id, at: AT })
    })

    it('passes detections through even for a camera the lookup does not know', () => {
      const { map } = setup([])
      const update = map({ kind: 'motionDetected', cameraId: 'cam-unknown', eventId: 'e4', at: AT })
      assert.deepEqual(update, { kind: 'motion', cameraId: 'cam-unknown', detected: true, at: AT })
    })
  })

  describe('devicePatched for a camera', () => {
    it('maps isMotionDetected=true to motion started, stamped with the current time', () => {
      const { map } = setup()
      const before = Date.now()
      const update = map(patched(loftG3Instant.id, { isMotionDetected: true })) as Extract<ProtectUpdate, { kind: 'motion' }>
      const after = Date.now()
      assert.equal(update.kind, 'motion')
      assert.equal(update.cameraId, loftG3Instant.id)
      assert.equal(update.detected, true)
      assert.ok(update.at >= before && update.at <= after, 'at is Date.now() when the patch was seen')
    })

    it('maps isMotionDetected=false to motion ended', () => {
      const { map } = setup()
      const update = map(patched(loftG3Instant.id, { isMotionDetected: false }))
      assert.ok(update && update.kind === 'motion')
      assert.equal(update.detected, false)
      assert.equal(update.cameraId, loftG3Instant.id)
    })

    it('reports a camera update when the camera as HomeKit sees it has changed (rename)', () => {
      const t = setup()
      t.set({ ...loftG3Instant, name: 'Den' })
      const update = t.map(patched(loftG3Instant.id, { name: 'Den' }))
      assert.deepEqual(update, { kind: 'camera', camera: { ...loftG3Instant, name: 'Den' } })
    })

    it('reports a camera going offline', () => {
      const t = setup()
      t.set({ ...loftG3Instant, isOnline: false })
      const update = t.map(patched(loftG3Instant.id, { state: 'DISCONNECTED' }))
      assert.ok(update && update.kind === 'camera')
      assert.equal(update.camera.isOnline, false)
    })

    it('says nothing about a patch that leaves the camera as HomeKit sees it unchanged', () => {
      const t = setup()
      t.set({ ...loftG3Instant, name: 'Den' })
      assert.ok(t.map(patched(loftG3Instant.id, { name: 'Den' })), 'the rename itself is reported')

      // Volatile-only patches (timestamps, stats): the store still answers with the identical camera.
      assert.equal(t.map(patched(loftG3Instant.id, { lastSeen: AT })), null)
      assert.equal(t.map(patched(loftG3Instant.id, { stats: { rxBytes: 12 } })), null)
    })

    it('keeps its memory per camera', () => {
      const t = setup()
      t.set({ ...loftG3Instant, name: 'Den' })
      t.set({ ...g5Pro, name: 'Drive' })
      assert.ok(t.map(patched(loftG3Instant.id, { name: 'Den' })))
      assert.ok(t.map(patched(g5Pro.id, { name: 'Drive' })), 'another camera is not suppressed by the first one')
      assert.equal(t.map(patched(loftG3Instant.id, { lastSeen: AT })), null)
    })

    it('reports again once the camera changes after an unchanged patch', () => {
      const t = setup()
      t.set({ ...loftG3Instant, name: 'Den' })
      t.map(patched(loftG3Instant.id, { name: 'Den' }))
      assert.equal(t.map(patched(loftG3Instant.id, { lastSeen: AT })), null)

      t.set({ ...loftG3Instant, name: 'Den', firmware: '9.9.9' })
      const update = t.map(patched(loftG3Instant.id, { firmwareVersion: '9.9.9' }))
      assert.ok(update && update.kind === 'camera')
      assert.equal(update.camera.firmware, '9.9.9')
    })

    it('says nothing when the camera is not in the store', () => {
      const t = setup([])
      assert.equal(t.map(patched('cam-unknown', { name: 'Ghost' })), null)
    })
  })

  describe('camera lifecycle', () => {
    it('maps deviceAdded for a camera to cameraAdded', () => {
      const t = setup([])
      t.set(g5Pro)
      const update = t.map({ kind: 'deviceAdded', modelKey: 'camera', id: g5Pro.id })
      assert.deepEqual(update, { kind: 'cameraAdded', camera: g5Pro })
    })

    it('says nothing about an added camera it cannot resolve yet', () => {
      const t = setup([])
      assert.equal(t.map({ kind: 'deviceAdded', modelKey: 'camera', id: 'cam-not-in-store' }), null)
    })

    it('maps deviceRemoved for a camera to cameraRemoved', () => {
      const t = setup()
      t.remove(loftG3Instant.id)
      const update = t.map({ kind: 'deviceRemoved', modelKey: 'camera', id: loftG3Instant.id })
      assert.deepEqual(update, { kind: 'cameraRemoved', cameraId: loftG3Instant.id })
    })
  })

  describe('events that are not about cameras', () => {
    const IGNORED: Array<[string, unknown]> = [
      ['a sensor patch', { kind: 'devicePatched', modelKey: 'sensor', id: 's1', patch: { isMotionDetected: true } }],
      ['a chime patch', { kind: 'devicePatched', modelKey: 'chime', id: 'ch1', patch: { name: 'x' } }],
      ['an NVR patch', { kind: 'devicePatched', modelKey: 'nvr', id: 'nvr1', patch: { name: 'x' } }],
      ['a sensor being added', { kind: 'deviceAdded', modelKey: 'sensor', id: 's1' }],
      ['a chime being removed', { kind: 'deviceRemoved', modelKey: 'chime', id: 'ch1' }],
      ['a doorbell ring', { kind: 'doorbellRing', cameraId: loftG3Instant.id, eventId: 'e', at: AT }],
      ['a button press', { kind: 'buttonPressed', deviceId: 'fob1', eventId: 'e', at: AT }],
      ['an auth detection', { kind: 'authDetected', cameraId: loftG3Instant.id, eventId: 'e', at: AT }],
      ['a bootstrap reload', { kind: 'bootstrapLoaded' }],
    ]
    for (const [what, event] of IGNORED) {
      it(`quietly ignores ${what}`, () => {
        const t = setup()
        assert.equal(t.map(event), null)
        assert.deepEqual(t.log.messages.warn, [], 'valid events we do not care about are not worth a warning')
      })
    }
  })

  describe('malformed input', () => {
    const MALFORMED: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['a number', 42],
      ['a string', 'motionDetected'],
      ['an array', []],
      ['an empty object', {}],
      ['a non-string kind', { kind: 7 }],
      ['motionDetected without a cameraId', { kind: 'motionDetected', eventId: 'e', at: AT }],
      ['motionDetected with a numeric cameraId', { kind: 'motionDetected', cameraId: 5, eventId: 'e', at: AT }],
      ['smartDetect with non-array objectTypes', { kind: 'smartDetect', cameraId: 'c', eventId: 'e', at: AT, objectTypes: 'person' }],
      ['smartDetect without objectTypes', { kind: 'smartDetect', cameraId: 'c', eventId: 'e', at: AT }],
      ['tamperDetected without a cameraId', { kind: 'tamperDetected', eventId: 'e', at: AT }],
    ]
    for (const [what, event] of MALFORMED) {
      it(`returns null and warns once for ${what}, without throwing`, () => {
        const t = setup()
        let result: ProtectUpdate | null | undefined
        assert.doesNotThrow(() => {
          result = t.map(event)
        })
        assert.equal(result, null)
        assert.equal(t.log.messages.warn.length, 1)
      })
    }

    it('keeps working after a malformed event', () => {
      const t = setup()
      assert.equal(t.map({ kind: 'motionDetected' }), null)
      const update = t.map({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e', at: AT })
      assert.deepEqual(update, { kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: AT })
    })
  })

  describe('liveview events', () => {
    const away: LiveviewInfo = { id: 'lv1', name: 'Protect-Away', cameraIds: [loftG3Instant.id] }
    const garage: LiveviewInfo = { id: 'lv2', name: 'Protect-Garage', cameraIds: [g5Pro.id] }

    function withLiveviews(initial: LiveviewInfo[]) {
      let current = initial
      const map = createRealtimeMapper({ camera: () => undefined, sensor: () => undefined, liveviews: () => current, log: recordingLog() })
      return {
        map,
        set(next: LiveviewInfo[]) {
          current = next
        },
      }
    }

    for (const kind of ['deviceAdded', 'devicePatched', 'deviceRemoved']) {
      it(`${kind} yields the complete current liveview list`, () => {
        const t = withLiveviews([away, garage])
        assert.deepEqual(t.map({ kind, modelKey: 'liveview', id: 'lv1' }), { kind: 'liveviews', liveviews: [away, garage] })
      })
    }

    it('reflects a removal by reporting the list without the liveview', () => {
      const t = withLiveviews([away, garage])
      t.map({ kind: 'deviceAdded', modelKey: 'liveview', id: 'lv2' })
      t.set([away])
      assert.deepEqual(t.map({ kind: 'deviceRemoved', modelKey: 'liveview', id: 'lv2' }), { kind: 'liveviews', liveviews: [away] })
    })

    it('stays quiet when the list is unchanged since the last report', () => {
      const t = withLiveviews([away])
      assert.ok(t.map({ kind: 'devicePatched', modelKey: 'liveview', id: 'lv1' }))
      assert.equal(t.map({ kind: 'devicePatched', modelKey: 'liveview', id: 'lv1' }), null)
    })

    it('reports again once the list changes', () => {
      const t = withLiveviews([away])
      t.map({ kind: 'devicePatched', modelKey: 'liveview', id: 'lv1' })
      t.set([away, garage])
      assert.deepEqual(t.map({ kind: 'devicePatched', modelKey: 'liveview', id: 'lv2' }), { kind: 'liveviews', liveviews: [away, garage] })
    })

    it('does not warn about a liveview event', () => {
      const log = recordingLog()
      const map = createRealtimeMapper({ camera: () => undefined, sensor: () => undefined, liveviews: () => [away], log })
      map({ kind: 'deviceAdded', modelKey: 'liveview', id: 'lv1' })
      assert.equal(log.messages.warn.length, 0)
    })
  })
})
