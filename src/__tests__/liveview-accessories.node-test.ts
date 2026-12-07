// Liveview scenes (W5): "Protect-Away|Home|Night|Off" liveviews become ONE SecuritySystem accessory, any other
// "Protect-*" liveview becomes a Switch. Observed the way a HomeKit controller would: characteristic reads/writes on the
// bridge's scene accessories. Only the ProtectSource boundary is mocked.

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory } from '@homebridge/hap-nodejs'
import { createProtectBridge } from '../hap/bridge.ts'
import type { ProtectBridge } from '../hap/bridge.ts'
import type { CameraInfo, LiveviewInfo, RecordingMode } from '../protect/types.ts'
import { cleanupTempDirs, isServiceCommunicationFailure, makeCamera, makeConfig, mockRunner, mockSource, sleep } from './helpers.ts'
import type { MockSource } from './helpers.ts'

after(cleanupTempDirs)

const cam = (n: number, mode: RecordingMode = 'never'): CameraInfo =>
  makeCamera({ id: `c${n}`, mac: `AA:BB:CC:01:00:0${n}`, name: `Cam ${n}`, recordingMode: mode })

const lv = (name: string, ...cameraIds: string[]): LiveviewInfo => ({ id: `lv-${name}`, name, cameraIds })

const STATE = { HOME: 0, AWAY: 1, NIGHT: 2, OFF: 3 } as const

interface Rig {
  bridge: ProtectBridge
  source: MockSource
  cameras: CameraInfo[]
  /** Protect's realtime packet: this camera's recording mode is now `mode`. */
  setMode(cameraId: string, mode: RecordingMode): void
}

function rig(opts: { cameras: CameraInfo[]; liveviews: LiveviewInfo[]; file?: unknown }): Rig {
  const source = mockSource()
  const bridge = createProtectBridge({
    config: makeConfig(opts.file === undefined ? {} : { file: opts.file }),
    source,
    runner: mockRunner(),
    publish: async () => {},
  })
  bridge.syncCameras(opts.cameras)
  bridge.syncLiveviews(opts.liveviews)
  const state = new Map(opts.cameras.map((c) => [c.id, c]))
  return {
    bridge,
    source,
    cameras: opts.cameras,
    setMode(cameraId, mode) {
      const next = { ...state.get(cameraId)!, recordingMode: mode }
      state.set(cameraId, next)
      bridge.applyUpdate({ kind: 'camera', camera: next })
    },
  }
}

function security(bridge: ProtectBridge): Accessory {
  const found = bridge.sceneAccessories().filter((a) => a.getService(Service.SecuritySystem))
  assert.equal(found.length, 1, 'exactly one security system accessory')
  return found[0]!
}

function switchNamed(bridge: ProtectBridge, name: string): Accessory | undefined {
  return bridge.sceneAccessories().find((a) => a.getService(Service.Switch) && a.displayName === name)
}

const sec = (a: Accessory) => a.getService(Service.SecuritySystem)!
const target = (a: Accessory) => sec(a).getCharacteristic(Characteristic.SecuritySystemTargetState)
const current = (a: Accessory) => sec(a).getCharacteristic(Characteristic.SecuritySystemCurrentState)
const fault = (a: Accessory) => sec(a).getCharacteristic(Characteristic.StatusFault).value
const switchOn = (a: Accessory) => a.getService(Service.Switch)!.getCharacteristic(Characteristic.On)
const validValues = (a: Accessory) => [...(target(a).props.validValues ?? [])].sort()

const DOWN = { state: 'unreachable', cooldownSeconds: 0 } as const

describe('liveview scenes', () => {
  describe('which liveviews become accessories', () => {
    it('turns Protect-Away into a security system offering Away (and Off) but not Home or Night', () => {
      const { bridge } = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Away', 'c1')] })
      assert.equal(bridge.sceneAccessories().length, 1)
      assert.deepEqual(validValues(security(bridge)), [STATE.AWAY, STATE.OFF])
    })

    it('ignores liveviews without the prefix', () => {
      const { bridge } = rig({ cameras: [cam(1)], liveviews: [lv('Back Yard', 'c1'), lv('Default', 'c1')] })
      assert.equal(bridge.sceneAccessories().length, 0)
    })

    it('turns a Protect- liveview that is not a state name into a Switch', () => {
      const { bridge } = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Garage', 'c1')] })
      assert.equal(bridge.sceneAccessories().length, 1)
      const garage = switchNamed(bridge, 'Protect-Garage')
      assert.ok(garage, 'a switch for the liveview')
      assert.equal(garage.getService(Service.SecuritySystem), undefined)
    })

    it('combines Away, Home, Night and Off into ONE security system offering all four states', () => {
      const { bridge } = rig({
        cameras: [cam(1), cam(2), cam(3)],
        liveviews: [lv('Protect-Away', 'c1', 'c2'), lv('Protect-Home', 'c1'), lv('Protect-Night', 'c3'), lv('Protect-Off')],
      })
      assert.equal(bridge.sceneAccessories().length, 1)
      assert.deepEqual(validValues(security(bridge)), [0, 1, 2, 3])
    })

    it('can expose a security system and switches side by side', () => {
      const { bridge } = rig({ cameras: [cam(1), cam(2)], liveviews: [lv('Protect-Away', 'c1'), lv('Protect-Garage', 'c2'), lv('Default', 'c1')] })
      assert.equal(bridge.sceneAccessories().length, 2)
      assert.ok(switchNamed(bridge, 'Protect-Garage'))
    })

    it('honours a different liveviewPrefix from the config file', () => {
      const { bridge } = rig({
        cameras: [cam(1)],
        liveviews: [lv('Protect-Away', 'c1'), lv('Scene-Away', 'c1'), lv('Scene-Porch', 'c1')],
        file: { liveviewPrefix: 'Scene-' },
      })
      assert.equal(bridge.sceneAccessories().length, 2)
      assert.deepEqual(validValues(security(bridge)), [STATE.AWAY, STATE.OFF])
      assert.ok(switchNamed(bridge, 'Scene-Porch'))
    })

    it('rejects a request for a state that has no liveview, without touching Protect', async () => {
      const { bridge, source } = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Away', 'c1')] })
      await assert.rejects(target(security(bridge)).handleSetRequest(STATE.NIGHT))
      assert.deepEqual(source.modeCalls, [])
    })
  })

  describe('arming and disarming the security system', () => {
    function house(file?: unknown) {
      // Away: c1, c2. Home: c3. Night: c2, c4. c5 belongs to no state liveview.
      return rig({
        cameras: [cam(1), cam(2), cam(3), cam(4), cam(5)],
        liveviews: [lv('Protect-Away', 'c1', 'c2'), lv('Protect-Home', 'c3'), lv('Protect-Night', 'c2', 'c4'), lv('Protect-Garage', 'c5')],
        ...(file !== undefined && { file }),
      })
    }

    it('Away writes "detections" to the Away liveview cameras only, in order', async () => {
      const { bridge, source } = house()
      await target(security(bridge)).handleSetRequest(STATE.AWAY)
      assert.deepEqual(source.modeCalls, [
        { cameraId: 'c1', mode: 'detections' },
        { cameraId: 'c2', mode: 'detections' },
      ])
    })

    it('writes "always" when sceneOnMode is configured to always', async () => {
      const { bridge, source } = house({ sceneOnMode: 'always' })
      await target(security(bridge)).handleSetRequest(STATE.HOME)
      assert.deepEqual(source.modeCalls, [{ cameraId: 'c3', mode: 'always' }])
    })

    it('skips cameras that are already at the requested mode', async () => {
      const r = rig({
        cameras: [cam(1, 'detections'), cam(2)],
        liveviews: [lv('Protect-Away', 'c1', 'c2')],
      })
      await target(security(r.bridge)).handleSetRequest(STATE.AWAY)
      assert.deepEqual(r.source.modeCalls, [{ cameraId: 'c2', mode: 'detections' }])
    })

    it('Off writes "never" to the cameras of every state liveview (each once), and nothing else', async () => {
      const r = rig({
        cameras: [cam(1, 'detections'), cam(2, 'detections'), cam(3, 'detections'), cam(4, 'detections'), cam(5, 'detections')],
        liveviews: [lv('Protect-Away', 'c1', 'c2'), lv('Protect-Home', 'c3'), lv('Protect-Night', 'c2', 'c4'), lv('Protect-Garage', 'c5')],
      })
      await target(security(r.bridge)).handleSetRequest(STATE.OFF)
      const written = r.source.modeCalls.map((c) => c.cameraId).sort()
      assert.deepEqual(written, ['c1', 'c2', 'c3', 'c4'])
      assert.ok(r.source.modeCalls.every((c) => c.mode === 'never'))
    })

    it('never touches a camera outside the liveview being armed', async () => {
      const { bridge, source } = house()
      await target(security(bridge)).handleSetRequest(STATE.NIGHT)
      assert.deepEqual(source.modeCalls.map((c) => c.cameraId), ['c2', 'c4'])
    })

    it('issues the PATCHes strictly one at a time, never two in flight', async () => {
      const r = house()
      let inFlight = 0
      let maxInFlight = 0
      const original = r.source.setRecordingMode.bind(r.source)
      r.source.setRecordingMode = async (id, mode) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await sleep(5)
        try {
          await original(id, mode)
        } finally {
          inFlight--
        }
      }
      await target(security(r.bridge)).handleSetRequest(STATE.NIGHT)
      assert.equal(r.source.modeCalls.length, 2)
      assert.equal(maxInFlight, 1)
    })

    it('does not overlap PATCHes from two requests made back to back', async () => {
      const r = rig({
        cameras: [cam(1, 'detections'), cam(2, 'detections'), cam(3), cam(4)],
        liveviews: [lv('Protect-Away', 'c1', 'c2'), lv('Protect-Night', 'c3', 'c4')],
      })
      let inFlight = 0
      let maxInFlight = 0
      const original = r.source.setRecordingMode.bind(r.source)
      r.source.setRecordingMode = async (id, mode) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await sleep(3)
        try {
          await original(id, mode)
        } finally {
          inFlight--
        }
      }
      const a = target(security(r.bridge)).handleSetRequest(STATE.OFF)
      const b = target(security(r.bridge)).handleSetRequest(STATE.NIGHT)
      await a
      await b
      assert.equal(r.source.modeCalls.length, 4)
      assert.equal(maxInFlight, 1)
      // The first request's writes all land before the second's begin.
      assert.deepEqual(r.source.modeCalls.map((c) => c.mode), ['never', 'never', 'detections', 'detections'])
    })
  })

  describe('shown state is never optimistic', () => {
    function away() {
      return rig({ cameras: [cam(1), cam(2)], liveviews: [lv('Protect-Away', 'c1', 'c2')] })
    }

    it('reports Off while nothing is armed', async () => {
      const { bridge } = away()
      assert.equal(await current(security(bridge)).handleGetRequest(), STATE.OFF)
    })

    it('keeps showing the old current state after a successful write, until Protect says otherwise', async () => {
      const r = away()
      await target(security(r.bridge)).handleSetRequest(STATE.AWAY)
      await sleep(10)
      assert.equal(await current(security(r.bridge)).handleGetRequest(), STATE.OFF)
    })

    it('shows Away once every Away camera reports it is recording', async () => {
      const r = away()
      await target(security(r.bridge)).handleSetRequest(STATE.AWAY)
      r.setMode('c1', 'detections')
      r.setMode('c2', 'detections')
      assert.equal(await current(security(r.bridge)).handleGetRequest(), STATE.AWAY)
    })

    it('shows Off again once no state-liveview camera is armed', async () => {
      const r = away()
      r.setMode('c1', 'detections')
      r.setMode('c2', 'detections')
      assert.equal(await current(security(r.bridge)).handleGetRequest(), STATE.AWAY)
      await target(security(r.bridge)).handleSetRequest(STATE.OFF)
      r.setMode('c1', 'never')
      r.setMode('c2', 'never')
      assert.equal(await current(security(r.bridge)).handleGetRequest(), STATE.OFF)
    })

    it('follows a change made in the Protect app (no HomeKit request involved)', async () => {
      const r = away()
      r.setMode('c1', 'always')
      r.setMode('c2', 'always')
      assert.equal(await current(security(r.bridge)).handleGetRequest(), STATE.AWAY)
    })

    it('shows the initial state from the cameras already armed at startup', async () => {
      const r = rig({ cameras: [cam(1, 'detections'), cam(2, 'always')], liveviews: [lv('Protect-Away', 'c1', 'c2')] })
      assert.equal(await current(security(r.bridge)).handleGetRequest(), STATE.AWAY)
    })
  })

  describe('a failed write', () => {
    function three() {
      return rig({ cameras: [cam(1), cam(2), cam(3)], liveviews: [lv('Protect-Away', 'c1', 'c2', 'c3')] })
    }

    it('stops at the first failure, leaving the remaining cameras untouched', async () => {
      const r = three()
      r.source.setWriteError((id) => (id === 'c2' ? new Error('PATCH refused') : undefined))
      await assert.rejects(target(security(r.bridge)).handleSetRequest(STATE.AWAY), isServiceCommunicationFailure)
      assert.deepEqual(r.source.modeCalls.map((c) => c.cameraId), ['c1', 'c2'])
    })

    it('reports a general fault on the security system', async () => {
      const r = three()
      r.source.setWriteError(new Error('PATCH refused'))
      await assert.rejects(target(security(r.bridge)).handleSetRequest(STATE.AWAY), isServiceCommunicationFailure)
      assert.equal(fault(security(r.bridge)), Characteristic.StatusFault.GENERAL_FAULT)
      await assert.rejects(current(security(r.bridge)).handleGetRequest(), isServiceCommunicationFailure)
    })

    it('stays faulted when an unrelated realtime packet arrives', async () => {
      const r = three()
      r.source.setWriteError(new Error('PATCH refused'))
      await assert.rejects(target(security(r.bridge)).handleSetRequest(STATE.AWAY))
      r.setMode('c1', 'never')
      assert.equal(fault(security(r.bridge)), Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('clears the fault after a later write succeeds', async () => {
      const r = three()
      r.source.setWriteError(new Error('PATCH refused'))
      await assert.rejects(target(security(r.bridge)).handleSetRequest(STATE.AWAY))
      r.source.setWriteError(undefined)
      await target(security(r.bridge)).handleSetRequest(STATE.AWAY)
      assert.equal(fault(security(r.bridge)), Characteristic.StatusFault.NO_FAULT)
      await assert.doesNotReject(current(security(r.bridge)).handleGetRequest())
    })

    it('a failed switch write rejects with a communication failure and faults the switch until a write succeeds', async () => {
      const r = rig({ cameras: [cam(1), cam(2)], liveviews: [lv('Protect-Garage', 'c1', 'c2')] })
      const garage = switchNamed(r.bridge, 'Protect-Garage')!
      r.source.setWriteError((id) => (id === 'c1' ? new Error('PATCH refused') : undefined))
      await assert.rejects(switchOn(garage).handleSetRequest(true), isServiceCommunicationFailure)
      assert.deepEqual(r.source.modeCalls.map((c) => c.cameraId), ['c1'], 'c2 left untouched')
      await assert.rejects(switchOn(garage).handleGetRequest(), isServiceCommunicationFailure)

      r.source.setWriteError(undefined)
      await switchOn(garage).handleSetRequest(true)
      await assert.doesNotReject(switchOn(garage).handleGetRequest())
    })
  })

  describe('switches', () => {
    function garage(file?: unknown) {
      const r = rig({
        cameras: [cam(1), cam(2), cam(3)],
        liveviews: [lv('Protect-Garage', 'c1', 'c2'), lv('Protect-Away', 'c3')],
        ...(file !== undefined && { file }),
      })
      return { ...r, sw: switchNamed(r.bridge, 'Protect-Garage')! }
    }

    it('on writes "detections" to its cameras only', async () => {
      const r = garage()
      await switchOn(r.sw).handleSetRequest(true)
      assert.deepEqual(r.source.modeCalls, [
        { cameraId: 'c1', mode: 'detections' },
        { cameraId: 'c2', mode: 'detections' },
      ])
    })

    it('on writes "always" when sceneOnMode is always', async () => {
      const r = garage({ sceneOnMode: 'always' })
      await switchOn(r.sw).handleSetRequest(true)
      assert.ok(r.source.modeCalls.every((c) => c.mode === 'always'))
    })

    it('off writes "never" to its cameras, skipping those already never', async () => {
      const r = rig({ cameras: [cam(1, 'detections'), cam(2)], liveviews: [lv('Protect-Garage', 'c1', 'c2')] })
      await switchOn(switchNamed(r.bridge, 'Protect-Garage')!).handleSetRequest(false)
      assert.deepEqual(r.source.modeCalls, [{ cameraId: 'c1', mode: 'never' }])
    })

    it('is not optimistic: reads off until the cameras report recording, then on', async () => {
      const r = garage()
      await switchOn(r.sw).handleSetRequest(true)
      await sleep(10)
      assert.equal(await switchOn(r.sw).handleGetRequest(), false)
      r.setMode('c1', 'detections')
      assert.equal(await switchOn(r.sw).handleGetRequest(), false, 'one of two cameras is not enough')
      r.setMode('c2', 'detections')
      assert.equal(await switchOn(r.sw).handleGetRequest(), true)
    })

    it('issues its PATCHes one at a time', async () => {
      const r = garage()
      let inFlight = 0
      let maxInFlight = 0
      const original = r.source.setRecordingMode.bind(r.source)
      r.source.setRecordingMode = async (id, mode) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await sleep(5)
        try {
          await original(id, mode)
        } finally {
          inFlight--
        }
      }
      await switchOn(r.sw).handleSetRequest(true)
      assert.equal(r.source.modeCalls.length, 2)
      assert.equal(maxInFlight, 1)
    })
  })

  describe('liveviews changing while running', () => {
    it('removes a scene accessory when its liveview is deleted', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Garage', 'c1'), lv('Protect-Porch', 'c1')] })
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [lv('Protect-Porch', 'c1')] })
      assert.deepEqual(r.bridge.sceneAccessories().map((a) => a.displayName), ['Protect-Porch'])
    })

    it('removes the security system when its last state liveview is deleted', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Away', 'c1'), lv('Default', 'c1')] })
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [lv('Default', 'c1')] })
      assert.equal(r.bridge.sceneAccessories().length, 0)
    })

    it('adds a scene without a restart when a liveview appears', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [] })
      assert.equal(r.bridge.sceneAccessories().length, 0)
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [lv('Protect-Away', 'c1')] })
      assert.equal(r.bridge.sceneAccessories().length, 1)
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [lv('Protect-Away', 'c1'), lv('Protect-Garage', 'c1')] })
      assert.equal(r.bridge.sceneAccessories().length, 2)
    })

    it('swaps the switch when a liveview is renamed', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Garage', 'c1')] })
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [{ id: 'lv-Protect-Garage', name: 'Protect-Shop', cameraIds: ['c1'] }] })
      assert.deepEqual(r.bridge.sceneAccessories().map((a) => a.displayName), ['Protect-Shop'])
    })

    it('syncLiveviews also reconciles', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Garage', 'c1')] })
      r.bridge.syncLiveviews([])
      assert.equal(r.bridge.sceneAccessories().length, 0)
    })

    it('arms the new camera set after a liveview is edited to include more cameras', async () => {
      const r = rig({ cameras: [cam(1), cam(2)], liveviews: [lv('Protect-Away', 'c1')] })
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [lv('Protect-Away', 'c1', 'c2')] })
      await target(security(r.bridge)).handleSetRequest(STATE.AWAY)
      assert.deepEqual(r.source.modeCalls.map((c) => c.cameraId), ['c1', 'c2'])
    })

    it('keeps the same identity for a scene across unrelated liveview updates', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Away', 'c1'), lv('Protect-Garage', 'c1')] })
      const before = r.bridge.sceneAccessories().map((a) => a.UUID).sort()
      r.bridge.applyUpdate({ kind: 'liveviews', liveviews: [lv('Protect-Away', 'c1'), lv('Protect-Garage', 'c1'), lv('Default', 'c1')] })
      assert.deepEqual(r.bridge.sceneAccessories().map((a) => a.UUID).sort(), before)
    })
  })

  describe('when Protect is down', () => {
    it('faults the security system and rejects reads and writes without calling Protect', async () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Away', 'c1')] })
      r.bridge.setStatus(DOWN)
      assert.equal(fault(security(r.bridge)), Characteristic.StatusFault.GENERAL_FAULT)
      await assert.rejects(current(security(r.bridge)).handleGetRequest(), isServiceCommunicationFailure)
      await assert.rejects(target(security(r.bridge)).handleSetRequest(STATE.AWAY), isServiceCommunicationFailure)
      assert.deepEqual(r.source.modeCalls, [])
    })

    it('faults switches and rejects writes without calling Protect', async () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Garage', 'c1')] })
      r.bridge.setStatus(DOWN)
      const sw = switchNamed(r.bridge, 'Protect-Garage')!
      await assert.rejects(switchOn(sw).handleGetRequest(), isServiceCommunicationFailure)
      await assert.rejects(switchOn(sw).handleSetRequest(true), isServiceCommunicationFailure)
      assert.deepEqual(r.source.modeCalls, [])
    })

    it('clears the fault and accepts writes again when Protect returns', async () => {
      const r = rig({ cameras: [cam(1)], liveviews: [lv('Protect-Away', 'c1')] })
      r.bridge.setStatus(DOWN)
      r.bridge.setStatus({ state: 'ok', cooldownSeconds: 0 })
      assert.equal(fault(security(r.bridge)), Characteristic.StatusFault.NO_FAULT)
      await target(security(r.bridge)).handleSetRequest(STATE.AWAY)
      assert.equal(r.source.modeCalls.length, 1)
    })

    it('still shows scenes for liveviews synced while Protect is down', () => {
      const r = rig({ cameras: [cam(1)], liveviews: [] })
      r.bridge.setStatus(DOWN)
      r.bridge.syncLiveviews([lv('Protect-Away', 'c1')])
      assert.equal(fault(security(r.bridge)), Characteristic.StatusFault.GENERAL_FAULT)
    })
  })
})
