// Opt-in per-camera controls that write to Protect: three recording-mode switches and a status-light switch. Absent
// unless the config file enables them for that camera.

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory } from '@homebridge/hap-nodejs'
import { createProtectBridge } from '../hap/bridge.ts'
import type { ProtectBridge } from '../hap/bridge.ts'
import type { CameraInfo } from '../protect/types.ts'
import { cleanupTempDirs, isServiceCommunicationFailure, loftG3Instant, makeConfig, mockRunner, mockSource, sleep } from './helpers.ts'
import type { MockSource } from './helpers.ts'

after(cleanupTempDirs)

const BOTH = { cameras: { Loft: { recordingSwitches: true, statusLightSwitch: true } } }

function rig(file: unknown, camera: CameraInfo = loftG3Instant): { bridge: ProtectBridge; source: MockSource; accessory: Accessory } {
  const source = mockSource()
  const bridge = createProtectBridge({ config: makeConfig({ file }), source, runner: mockRunner(), publish: async () => {} })
  bridge.syncCameras([camera])
  return { bridge, source, accessory: bridge.cameraAccessories()[0]! }
}

function labelled(accessory: Accessory, label: string): Service | undefined {
  return accessory.services.find((s) => s.UUID === Service.Switch.UUID && s.getCharacteristic(Characteristic.ConfiguredName).value === label)
}

const sw = (accessory: Accessory, label: string) => labelled(accessory, label)!.getCharacteristic(Characteristic.On)

const LABELS = ['Recording: Always', 'Recording: Detections', 'Recording: Never', 'Status Light']

describe('per-camera controls', () => {
  describe('opt-in', () => {
    it('are absent by default', () => {
      const { accessory } = rig({})
      for (const label of LABELS) assert.equal(labelled(accessory, label), undefined, label)
    })

    it('are absent for a camera the config does not enable them on', () => {
      const { accessory } = rig({ cameras: { Driveway: { recordingSwitches: true, statusLightSwitch: true } } })
      for (const label of LABELS) assert.equal(labelled(accessory, label), undefined, label)
    })

    it('are absent when the flags are explicitly false', () => {
      const { accessory } = rig({ cameras: { Loft: { recordingSwitches: false, statusLightSwitch: false } } })
      for (const label of LABELS) assert.equal(labelled(accessory, label), undefined, label)
    })

    it('exposes the three recording switches and the status light when both are enabled', () => {
      const { accessory } = rig(BOTH)
      for (const label of LABELS) assert.ok(labelled(accessory, label), label)
    })

    it('recordingSwitches alone gives only the three recording switches', () => {
      const { accessory } = rig({ cameras: { Loft: { recordingSwitches: true } } })
      assert.ok(labelled(accessory, 'Recording: Never'))
      assert.equal(labelled(accessory, 'Status Light'), undefined)
    })

    it('statusLightSwitch alone gives only the status light', () => {
      const { accessory } = rig({ cameras: { Loft: { statusLightSwitch: true } } })
      assert.ok(labelled(accessory, 'Status Light'))
      assert.equal(labelled(accessory, 'Recording: Never'), undefined)
    })
  })

  describe('reflecting the camera', () => {
    it('shows exactly the camera recording mode as on', async () => {
      const { accessory } = rig(BOTH, { ...loftG3Instant, recordingMode: 'always' })
      assert.equal(await sw(accessory, 'Recording: Always').handleGetRequest(), true)
      assert.equal(await sw(accessory, 'Recording: Detections').handleGetRequest(), false)
      assert.equal(await sw(accessory, 'Recording: Never').handleGetRequest(), false)
    })

    it('shows the status light state', async () => {
      assert.equal(await sw(rig(BOTH, { ...loftG3Instant, statusLightEnabled: true }).accessory, 'Status Light').handleGetRequest(), true)
      assert.equal(await sw(rig(BOTH, { ...loftG3Instant, statusLightEnabled: false }).accessory, 'Status Light').handleGetRequest(), false)
    })

    it('follows a realtime change of recording mode and status light', async () => {
      const { bridge, accessory } = rig(BOTH, { ...loftG3Instant, recordingMode: 'detections', statusLightEnabled: true })
      bridge.applyUpdate({ kind: 'camera', camera: { ...loftG3Instant, recordingMode: 'never', statusLightEnabled: false } })
      assert.equal(await sw(accessory, 'Recording: Never').handleGetRequest(), true)
      assert.equal(await sw(accessory, 'Recording: Detections').handleGetRequest(), false)
      assert.equal(await sw(accessory, 'Status Light').handleGetRequest(), false)
    })
  })

  describe('writing', () => {
    it('turning "Recording: Never" on issues exactly one setRecordingMode(camera, "never")', async () => {
      const { source, accessory } = rig(BOTH, { ...loftG3Instant, recordingMode: 'detections' })
      await sw(accessory, 'Recording: Never').handleSetRequest(true)
      assert.deepEqual(source.modeCalls, [{ cameraId: loftG3Instant.id, mode: 'never' }])
      assert.deepEqual(source.lightCalls, [])
    })

    it('turning "Recording: Always" on writes "always"', async () => {
      const { source, accessory } = rig(BOTH)
      await sw(accessory, 'Recording: Always').handleSetRequest(true)
      assert.deepEqual(source.modeCalls, [{ cameraId: loftG3Instant.id, mode: 'always' }])
    })

    it('does not show the new mode until Protect reports it', async () => {
      const { bridge, accessory } = rig(BOTH, { ...loftG3Instant, recordingMode: 'detections' })
      await sw(accessory, 'Recording: Never').handleSetRequest(true)
      await sleep(10)
      assert.equal(await sw(accessory, 'Recording: Never').handleGetRequest(), false)
      assert.equal(await sw(accessory, 'Recording: Detections').handleGetRequest(), true)
      bridge.applyUpdate({ kind: 'camera', camera: { ...loftG3Instant, recordingMode: 'never' } })
      assert.equal(await sw(accessory, 'Recording: Never').handleGetRequest(), true)
      assert.equal(await sw(accessory, 'Recording: Detections').handleGetRequest(), false)
    })

    it('turning a mode switch off does not write anything', async () => {
      const { source, accessory } = rig(BOTH, { ...loftG3Instant, recordingMode: 'detections' })
      await sw(accessory, 'Recording: Detections').handleSetRequest(false)
      assert.deepEqual(source.modeCalls, [])
    })

    it('the status light switch calls setStatusLight with the requested state', async () => {
      const { source, accessory } = rig(BOTH, { ...loftG3Instant, statusLightEnabled: true })
      await sw(accessory, 'Status Light').handleSetRequest(false)
      assert.deepEqual(source.lightCalls, [{ cameraId: loftG3Instant.id, enabled: false }])
      assert.deepEqual(source.modeCalls, [])
    })

    it('a failed recording-mode write rejects with a communication failure', async () => {
      const { source, accessory } = rig(BOTH)
      source.setWriteError(new Error('PATCH refused'))
      await assert.rejects(sw(accessory, 'Recording: Never').handleSetRequest(true), isServiceCommunicationFailure)
    })

    it('a failed status-light write rejects with a communication failure', async () => {
      const { source, accessory } = rig(BOTH)
      source.setWriteError(new Error('PATCH refused'))
      await assert.rejects(sw(accessory, 'Status Light').handleSetRequest(false), isServiceCommunicationFailure)
    })

    it('rejects reads and writes without calling Protect while Protect is down', async () => {
      const { bridge, source, accessory } = rig(BOTH)
      bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      await assert.rejects(sw(accessory, 'Recording: Never').handleGetRequest(), isServiceCommunicationFailure)
      await assert.rejects(sw(accessory, 'Recording: Never').handleSetRequest(true), isServiceCommunicationFailure)
      await assert.rejects(sw(accessory, 'Status Light').handleSetRequest(false), isServiceCommunicationFailure)
      assert.deepEqual(source.modeCalls, [])
      assert.deepEqual(source.lightCalls, [])
    })
  })
})
