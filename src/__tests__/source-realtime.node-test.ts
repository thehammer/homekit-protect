// UnifiProtectSource against a fake `unifi-protect` client (the only mock: the library boundary, via the `connect`
// seam). Realtime events go in as the library would deliver them (store already updated); domain updates come out of
// onUpdate; lux() is the one extra REST call.

import { after, afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { ProtectClient } from 'unifi-protect'
import { LoginGate } from '../protect/login-gate.ts'
import { UnifiProtectSource } from '../protect/source.ts'
import { ProtectUnavailableError } from '../protect/types.ts'
import type { CameraInfo, ProtectUpdate } from '../protect/types.ts'
import {
  cleanupTempDirs,
  fakeClock,
  fakeProtectClient,
  g5Pro,
  loftG3Instant,
  makeTempDir,
  recordingLog,
  sleep,
  waitFor,
} from './helpers.ts'
import type { FakeProtectClient } from './helpers.ts'

after(cleanupTempDirs)

const AT = 1_780_000_000_000

const sources: UnifiProtectSource[] = []
afterEach(async () => {
  for (const source of sources.splice(0)) await source.close().catch(() => {})
})

function setup(cameras: CameraInfo[] = [loftG3Instant, g5Pro]) {
  const client: FakeProtectClient = fakeProtectClient(cameras)
  const log = recordingLog()
  const gate = new LoginGate({ dataDir: makeTempDir(), now: fakeClock().now })
  const source = new UnifiProtectSource({
    protect: { host: '192.168.1.1', username: 'svc', password: 'not-a-real-password', verifyTls: false },
    gate,
    log,
    connect: async () => client as unknown as ProtectClient,
  })
  sources.push(source)
  const updates: ProtectUpdate[] = []
  source.onUpdate((u) => updates.push(u))
  return { client, source, log, updates }
}

/** Bootstrap, then let the realtime consumer start. */
async function connected(cameras?: CameraInfo[]) {
  const t = setup(cameras)
  await t.source.bootstrap()
  return t
}

describe('UnifiProtectSource realtime updates', () => {
  describe('bootstrap', () => {
    it('describes smart-detect, tamper and lux support from the camera feature flags', async () => {
      const { source } = setup()
      const { cameras } = await source.bootstrap()
      const driveway = cameras.find((c) => c.id === g5Pro.id)!
      assert.deepEqual(driveway.smartDetectTypes, g5Pro.smartDetectTypes)
      assert.equal(driveway.hasTamperDetection, true)
      assert.equal(driveway.hasLuxCheck, true)

      const loft = cameras.find((c) => c.id === loftG3Instant.id)!
      assert.deepEqual(loft.smartDetectTypes, loftG3Instant.smartDetectTypes)
      assert.equal(loft.hasTamperDetection, false)
      assert.equal(loft.hasLuxCheck, false)
    })
  })

  describe('detections', () => {
    it('delivers a motion event to onUpdate', async () => {
      const { client, updates } = await connected()
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      await waitFor(() => updates.length === 1, { what: 'the motion update' })
      assert.deepEqual(updates[0], { kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: AT })
    })

    it('delivers smart detections and tampering', async () => {
      const { client, updates } = await connected()
      client.push({ kind: 'smartDetect', cameraId: g5Pro.id, eventId: 'e2', at: AT, objectTypes: ['person'] })
      client.push({ kind: 'tamperDetected', cameraId: g5Pro.id, eventId: 'e3', at: AT + 1 })
      await waitFor(() => updates.length === 2, { what: 'both updates' })
      assert.deepEqual(updates, [
        { kind: 'smartDetect', cameraId: g5Pro.id, objectTypes: ['person'], at: AT },
        { kind: 'tamper', cameraId: g5Pro.id, at: AT + 1 },
      ])
    })

    it('delivers every update to every subscriber, and stops for one that unsubscribes', async () => {
      const { client, source, updates } = await connected()
      const second: ProtectUpdate[] = []
      const unsubscribe = source.onUpdate((u) => second.push(u))

      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      await waitFor(() => updates.length === 1 && second.length === 1)

      unsubscribe()
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e2', at: AT + 1 })
      await waitFor(() => updates.length === 2)
      assert.equal(second.length, 1)
    })

    it('ignores events that are not about cameras without complaint', async () => {
      const { client, updates, log } = await connected()
      client.push({ kind: 'doorbellRing', cameraId: loftG3Instant.id, eventId: 'e', at: AT })
      client.push({ kind: 'devicePatched', modelKey: 'sensor', id: 's1', patch: { isMotionDetected: true } })
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      await waitFor(() => updates.length === 1)
      assert.equal(updates[0]!.kind, 'motion')
      assert.deepEqual(log.messages.warn, [])
    })
  })

  describe('malformed events', () => {
    it('skips a malformed event and keeps delivering the ones after it', async () => {
      const { client, updates, log } = await connected()
      client.push({ kind: 'motionDetected' }) // no cameraId
      client.push(null)
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      await waitFor(() => updates.length === 1, { what: 'the valid event after the garbage' })

      assert.deepEqual(updates, [{ kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: AT }])
      assert.ok(log.messages.warn.length >= 1, 'the bad events are reported')
    })

    it('survives a subscriber that throws', async () => {
      const { client, source, updates } = await connected()
      source.onUpdate(() => {
        throw new Error('listener bug')
      })
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e2', at: AT + 1 })
      await waitFor(() => updates.length === 2, { what: 'delivery to continue past the throwing listener' })
    })
  })

  describe('camera changes', () => {
    it('reports a rename as a camera update with the new name and the same MAC', async () => {
      const { client, updates } = await connected()
      client.rename(loftG3Instant.id, 'Den')
      client.push({ kind: 'devicePatched', modelKey: 'camera', id: loftG3Instant.id, patch: { name: 'Den' } })
      await waitFor(() => updates.length === 1, { what: 'the rename update' })

      const update = updates[0]!
      assert.ok(update.kind === 'camera')
      assert.equal(update.camera.name, 'Den')
      assert.equal(update.camera.mac, loftG3Instant.mac)
      assert.equal(update.camera.id, loftG3Instant.id)
    })

    it('reports a camera going offline', async () => {
      const { client, updates } = await connected()
      client.setOnline(loftG3Instant.id, false)
      client.push({ kind: 'devicePatched', modelKey: 'camera', id: loftG3Instant.id, patch: { state: 'DISCONNECTED' } })
      await waitFor(() => updates.length === 1)
      assert.ok(updates[0]!.kind === 'camera')
      assert.equal(updates[0].camera.isOnline, false)
    })

    it('stays quiet for a patch that changes nothing HomeKit shows', async () => {
      const { client, updates } = await connected()
      client.rename(loftG3Instant.id, 'Den')
      client.push({ kind: 'devicePatched', modelKey: 'camera', id: loftG3Instant.id, patch: { name: 'Den' } })
      await waitFor(() => updates.length === 1)

      client.push({ kind: 'devicePatched', modelKey: 'camera', id: loftG3Instant.id, patch: { lastSeen: AT } })
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'marker', at: AT })
      await waitFor(() => updates.length === 2)
      assert.equal(updates[1]!.kind, 'motion', 'the volatile patch produced no update before the marker event')
    })

    it('reports a newly adopted camera as cameraAdded', async () => {
      const { client, updates } = await connected([loftG3Instant])
      client.addCamera(g5Pro)
      client.push({ kind: 'deviceAdded', modelKey: 'camera', id: g5Pro.id })
      await waitFor(() => updates.length === 1, { what: 'cameraAdded' })

      const update = updates[0]!
      assert.ok(update.kind === 'cameraAdded')
      assert.equal(update.camera.id, g5Pro.id)
      assert.equal(update.camera.mac, g5Pro.mac)
      assert.deepEqual(update.camera.smartDetectTypes, g5Pro.smartDetectTypes)
      assert.equal(update.camera.hasTamperDetection, true)
      assert.equal(update.camera.hasLuxCheck, true)
    })

    it('reports a removed camera as cameraRemoved', async () => {
      const { client, updates } = await connected()
      client.removeCamera(g5Pro.id)
      client.push({ kind: 'deviceRemoved', modelKey: 'camera', id: g5Pro.id })
      await waitFor(() => updates.length === 1)
      assert.deepEqual(updates[0], { kind: 'cameraRemoved', cameraId: g5Pro.id })
    })
  })

  describe('close', () => {
    it('delivers no updates after close()', async () => {
      const { client, source, updates } = await connected()
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e1', at: AT })
      await waitFor(() => updates.length === 1)

      await source.close()
      client.push({ kind: 'motionDetected', cameraId: loftG3Instant.id, eventId: 'e2', at: AT + 1 })
      await sleep(50)
      assert.equal(updates.length, 1)
    })

    it('disposes the library client', async () => {
      const { client, source } = await connected()
      await source.close()
      assert.equal(client.disposeCalls, 1)
    })
  })

  describe('lux', () => {
    it('reads the camera ambient light, one library call per lux() call', async () => {
      const { client, source } = await connected()
      client.setLux(87.5)
      assert.equal(await source.lux(g5Pro.id), 87.5)
      assert.equal(client.camera(g5Pro.id)!.luxCalls, 1)

      assert.equal(await source.lux(g5Pro.id), 87.5)
      assert.equal(client.camera(g5Pro.id)!.luxCalls, 2, 'caching is the caller\'s job, not the source\'s')
      assert.equal(client.camera(loftG3Instant.id)!.luxCalls, 0)
    })

    it('throws ProtectUnavailableError for a camera it does not know', async () => {
      const { source } = await connected()
      await assert.rejects(source.lux('cam-nope'), (err) => err instanceof ProtectUnavailableError)
    })

    it('throws ProtectUnavailableError before it has ever connected', async () => {
      const { source } = setup()
      await assert.rejects(source.lux(g5Pro.id), (err) => err instanceof ProtectUnavailableError)
    })

    it('lets a library failure reach the caller', async () => {
      const { client, source } = await connected()
      client.setLux(new Error('lux endpoint exploded'))
      await assert.rejects(source.lux(g5Pro.id), /lux endpoint exploded/)
    })
  })

  describe('liveviews and W5 camera fields', () => {
    const view = (id: string, name: string, ...slots: string[][]) => ({ id, name, slots: slots.map((cameras) => ({ cameras })) })

    it('bootstrap includes the liveviews with their cameras flattened and de-duplicated', async () => {
      const { client, source } = setup()
      client.liveviews.push(view('lv1', 'Protect-Away', [loftG3Instant.id, g5Pro.id], [loftG3Instant.id]), view('lv2', 'Default', []))
      const { liveviews } = await source.bootstrap()
      assert.deepEqual(liveviews, [
        { id: 'lv1', name: 'Protect-Away', cameraIds: [loftG3Instant.id, g5Pro.id] },
        { id: 'lv2', name: 'Default', cameraIds: [] },
      ])
    })

    it('bootstrap carries each camera recording mode and status light', async () => {
      const { source } = setup([
        { ...loftG3Instant, recordingMode: 'always', statusLightEnabled: true },
        { ...g5Pro, recordingMode: 'never', statusLightEnabled: false },
      ])
      const { cameras } = await source.bootstrap()
      const loft = cameras.find((c) => c.id === loftG3Instant.id)!
      const driveway = cameras.find((c) => c.id === g5Pro.id)!
      assert.equal(loft.recordingMode, 'always')
      assert.equal(loft.statusLightEnabled, true)
      assert.equal(driveway.recordingMode, 'never')
      assert.equal(driveway.statusLightEnabled, false)
    })

    it('maps a recording mode it does not know to "never"', async () => {
      const { client, source } = setup()
      client.camera(loftG3Instant.id)!.config.recordingSettings.mode = 'schedule'
      const { cameras } = await source.bootstrap()
      assert.equal(cameras.find((c) => c.id === loftG3Instant.id)!.recordingMode, 'never')
    })

    it('setRecordingMode patches the camera recordingSettings.mode', async () => {
      const { client, source } = await connected()
      await source.setRecordingMode(loftG3Instant.id, 'always')
      assert.deepEqual(client.camera(loftG3Instant.id)!.updates, [{ recordingSettings: { mode: 'always' } }])
      assert.deepEqual(client.camera(g5Pro.id)!.updates, [])
    })

    it('setStatusLight patches the camera ledSettings.isEnabled', async () => {
      const { client, source } = await connected()
      await source.setStatusLight(loftG3Instant.id, false)
      assert.deepEqual(client.camera(loftG3Instant.id)!.updates, [{ ledSettings: { isEnabled: false } }])
    })

    it('a write to a camera Protect does not know rejects', async () => {
      const { source } = await connected()
      await assert.rejects(source.setRecordingMode('no-such-camera', 'never'))
    })

    it('a liveview change event produces a liveviews update with the complete list', async () => {
      const { client, updates } = await connected()
      client.liveviews.push(view('lv1', 'Protect-Away', [loftG3Instant.id]))
      client.push({ kind: 'deviceAdded', modelKey: 'liveview', id: 'lv1' })
      await waitFor(() => updates.length === 1, { what: 'the liveviews update' })
      assert.deepEqual(updates[0], { kind: 'liveviews', liveviews: [{ id: 'lv1', name: 'Protect-Away', cameraIds: [loftG3Instant.id] }] })
    })
  })
})
