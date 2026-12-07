// What a HomeKit controller sees on a doorbell camera: the Doorbell service and its ProgrammableSwitchEvent presses,
// one Switch per LCD message, and the Speaker service that advertises two-way audio. Driven only through the bridge's
// public surface (setDoorbellMessages / syncCameras / applyUpdate / setStatus) and read back with HAP get/set requests.
// Ring debounce is wall-clock based, so those tests run on node:test's mock clock.

import { after, afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Characteristic, CharacteristicEventTypes, Service } from '@homebridge/hap-nodejs'
import type { Accessory, CharacteristicValue } from '@homebridge/hap-nodejs'
import { createProtectBridge } from '../hap/bridge.ts'
import type { ProtectBridge } from '../hap/bridge.ts'
import type { CameraInfo, DoorbellMessage } from '../protect/types.ts'
import {
  cleanupTempDirs,
  doorbellMessageFixtures,
  fakeUdpFactory,
  frontDoorG4Doorbell,
  g5Pro,
  garageG3Flex,
  hapStatusOf,
  hirosRoomG3Instant,
  isServiceCommunicationFailure,
  loftG3Instant,
  makeCamera,
  makeConfig,
  mockRunner,
  mockSource,
  noSpeakerCamera,
  unreachableError,
} from './helpers.ts'
import type { MockSource } from './helpers.ts'

after(cleanupTempDirs)

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0)
const DEBOUNCE_MS = 2000
const SINGLE_PRESS = 0

const [LEAVE_PACKAGE, DO_NOT_DISTURB, CUSTOM] = doorbellMessageFixtures as [DoorbellMessage, DoorbellMessage, DoorbellMessage]

// ---------------------------------------------------------------------------------------------------------------------
// Harness

interface Rig {
  bridge: ProtectBridge
  source: MockSource
  camera: CameraInfo
  accessory: Accessory
}

function rig(
  opts: {
    cameras?: CameraInfo[]
    messages?: DoorbellMessage[]
    /** Call setDoorbellMessages AFTER syncCameras instead of before. */
    messagesLate?: boolean
    source?: MockSource
  } = {},
): Rig {
  const cameras = opts.cameras ?? [frontDoorG4Doorbell]
  const source = opts.source ?? mockSource()
  const bridge = createProtectBridge({
    config: makeConfig(),
    source,
    runner: mockRunner(),
    publish: async () => {},
    createUdpSocket: fakeUdpFactory().create,
  })
  const messages = opts.messages ?? doorbellMessageFixtures
  if (!opts.messagesLate) bridge.setDoorbellMessages(messages)
  bridge.syncCameras(cameras)
  if (opts.messagesLate) bridge.setDoorbellMessages(messages)
  return { bridge, source, camera: cameras[0]!, accessory: accessoryNamed(bridge, cameras[0]!.name) }
}

function accessoryNamed(bridge: ProtectBridge, name: string): Accessory {
  const found = bridge.cameraAccessories().find((a) => a.displayName === name)
  assert.ok(found, `expected an accessory named ${name}`)
  return found
}

const ring = (bridge: ProtectBridge, cameraId: string, at: number = Date.now()) => bridge.applyUpdate({ kind: 'ring', cameraId, at })

/** Counts ProgrammableSwitchEvent emissions on an accessory's Doorbell service, recording the value of each. */
function presses(accessory: Accessory): CharacteristicValue[] {
  const doorbell = accessory.getService(Service.Doorbell)
  assert.ok(doorbell, 'expected a Doorbell service')
  const values: CharacteristicValue[] = []
  doorbell.getCharacteristic(Characteristic.ProgrammableSwitchEvent).on(CharacteristicEventTypes.CHANGE, (change) => {
    values.push(change.newValue as CharacteristicValue)
  })
  return values
}

function messageSwitches(accessory: Accessory) {
  return accessory.services.filter((s) => s.UUID === Service.Switch.UUID && s.subtype?.startsWith('message:'))
}

function messageSwitch(accessory: Accessory, message: DoorbellMessage) {
  return accessory.getServiceById(Service.Switch, `message:${message.type}:${message.text}`)
}

const readOn = (accessory: Accessory, message: DoorbellMessage) => {
  const service = messageSwitch(accessory, message)
  assert.ok(service, `expected a switch for ${message.type}`)
  return service.getCharacteristic(Characteristic.On).handleGetRequest()
}

const writeOn = (accessory: Accessory, message: DoorbellMessage, on: boolean) => {
  const service = messageSwitch(accessory, message)
  assert.ok(service, `expected a switch for ${message.type}`)
  return service.getCharacteristic(Characteristic.On).handleSetRequest(on)
}

async function allStates(accessory: Accessory, messages: DoorbellMessage[] = doorbellMessageFixtures): Promise<boolean[]> {
  const states: boolean[] = []
  for (const message of messages) states.push((await readOn(accessory, message)) === true)
  return states
}

const showing = (camera: CameraInfo, message: DoorbellMessage | null): CameraInfo => ({ ...camera, lcdMessage: message })

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (err) {
    return err
  }
  assert.fail('expected the promise to reject')
}

// ---------------------------------------------------------------------------------------------------------------------

describe('doorbell camera', () => {
  describe('which cameras are doorbells', () => {
    it('gives a doorbell a Doorbell service', () => {
      assert.ok(rig().accessory.getService(Service.Doorbell))
    })

    it('gives cameras that are not doorbells no Doorbell service', () => {
      for (const camera of [loftG3Instant, g5Pro, garageG3Flex]) {
        assert.equal(rig({ cameras: [camera] }).accessory.getService(Service.Doorbell), undefined, camera.name)
      }
    })

    it('still gives a doorbell its live-view (camera stream) service', () => {
      assert.ok(rig().accessory.getService(Service.CameraRTPStreamManagement))
    })
  })

  describe('ring', () => {
    afterEach(() => mock.timers.reset())

    it('presses the doorbell button once (SINGLE_PRESS) for one ring', () => {
      const t = rig()
      const events = presses(t.accessory)
      ring(t.bridge, t.camera.id)
      assert.deepEqual(events, [SINGLE_PRESS])
    })

    it('rings only the doorbell the event is for', () => {
      const other = makeCamera({ id: 'cam-side', mac: 'AA:BB:CC:00:00:09', name: 'Side Door', isDoorbell: true, hasSpeaker: true })
      const t = rig({ cameras: [frontDoorG4Doorbell, other] })
      const front = presses(t.accessory)
      const side = presses(accessoryNamed(t.bridge, 'Side Door'))
      ring(t.bridge, other.id)
      assert.deepEqual(front, [])
      assert.deepEqual(side, [SINGLE_PRESS])
    })

    it('ignores a ring for a camera the bridge does not know', () => {
      const t = rig()
      const events = presses(t.accessory)
      assert.doesNotThrow(() => ring(t.bridge, 'cam-nope'))
      assert.deepEqual(events, [])
    })

    it('ignores a ring for a camera that is not a doorbell, without throwing', () => {
      const t = rig({ cameras: [frontDoorG4Doorbell, loftG3Instant] })
      const events = presses(t.accessory)
      assert.doesNotThrow(() => ring(t.bridge, loftG3Instant.id))
      assert.deepEqual(events, [])
    })

    it('ignores a ring for a doorbell that has been removed', () => {
      const t = rig()
      t.bridge.applyUpdate({ kind: 'cameraRemoved', cameraId: t.camera.id })
      assert.doesNotThrow(() => ring(t.bridge, t.camera.id))
    })

    it('still rings while Protect is down (the ring itself arrived, so the bell is not "No Response")', () => {
      const t = rig()
      const events = presses(t.accessory)
      t.bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      ring(t.bridge, t.camera.id)
      assert.deepEqual(events, [SINGLE_PRESS])
    })

    describe('debounce', () => {
      it('drops a second ring within 2 seconds of the first', () => {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
        const t = rig()
        const events = presses(t.accessory)
        ring(t.bridge, t.camera.id)
        mock.timers.tick(DEBOUNCE_MS - 1)
        ring(t.bridge, t.camera.id)
        assert.deepEqual(events, [SINGLE_PRESS])
      })

      it('accepts a ring 2 seconds after the previous accepted one', () => {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
        const t = rig()
        const events = presses(t.accessory)
        ring(t.bridge, t.camera.id)
        mock.timers.tick(DEBOUNCE_MS)
        ring(t.bridge, t.camera.id)
        assert.deepEqual(events, [SINGLE_PRESS, SINGLE_PRESS])
      })

      it('measures from the previous ACCEPTED ring: a dropped ring does not extend the quiet period', () => {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
        const t = rig()
        const events = presses(t.accessory)
        ring(t.bridge, t.camera.id) // accepted at 0
        mock.timers.tick(1500)
        ring(t.bridge, t.camera.id) // dropped at 1500
        mock.timers.tick(500)
        ring(t.bridge, t.camera.id) // 2000 after the accepted one: accepted
        assert.equal(events.length, 2)
      })

      it('turns a burst of rings into one press', () => {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
        const t = rig()
        const events = presses(t.accessory)
        for (let i = 0; i < 6; i++) {
          ring(t.bridge, t.camera.id)
          mock.timers.tick(100)
        }
        assert.equal(events.length, 1)
      })

      it('goes by when the rings arrive, not by the timestamp Protect put on them', () => {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
        const t = rig()
        const events = presses(t.accessory)
        ring(t.bridge, t.camera.id, T0)
        ring(t.bridge, t.camera.id, T0 + 60_000) // arrives together with the first: a duplicate
        assert.equal(events.length, 1)
        mock.timers.tick(DEBOUNCE_MS)
        ring(t.bridge, t.camera.id, T0) // an old timestamp arriving 2 s later is still a fresh ring
        assert.equal(events.length, 2)
      })

      it('debounces each doorbell on its own', () => {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
        const other = makeCamera({ id: 'cam-side', mac: 'AA:BB:CC:00:00:09', name: 'Side Door', isDoorbell: true, hasSpeaker: true })
        const t = rig({ cameras: [frontDoorG4Doorbell, other] })
        const front = presses(t.accessory)
        const side = presses(accessoryNamed(t.bridge, 'Side Door'))
        ring(t.bridge, frontDoorG4Doorbell.id)
        mock.timers.tick(10)
        ring(t.bridge, other.id)
        assert.equal(front.length, 1)
        assert.equal(side.length, 1)
      })
    })
  })

  describe('LCD message switches', () => {
    it('offers one switch per message Protect lists, named with the message text', () => {
      const { accessory } = rig()
      const switches = messageSwitches(accessory)
      assert.equal(switches.length, doorbellMessageFixtures.length)
      for (const message of doorbellMessageFixtures) {
        const service = messageSwitch(accessory, message)
        assert.ok(service, `a switch for ${message.type}`)
        assert.equal(service.getCharacteristic(Characteristic.Name).value, message.text)
      }
    })

    it('does not mistake them for the Motion Events switch', () => {
      const { accessory } = rig()
      assert.equal(accessory.getServiceById(Service.Switch, 'motionSwitch'), undefined)
    })

    it('offers them whether the message list arrives before or after the cameras', () => {
      const early = rig({ messagesLate: false }).accessory
      const late = rig({ messagesLate: true }).accessory
      assert.equal(messageSwitches(early).length, doorbellMessageFixtures.length)
      assert.equal(messageSwitches(late).length, doorbellMessageFixtures.length)
    })

    it('keeps messages with the same type but different text apart', () => {
      const a = { type: 'CUSTOM_MESSAGE', text: 'Back soon' }
      const b = { type: 'CUSTOM_MESSAGE', text: 'Gone fishing' }
      const { accessory } = rig({ messages: [a, b] })
      assert.equal(messageSwitches(accessory).length, 2)
      assert.ok(messageSwitch(accessory, a) && messageSwitch(accessory, b))
    })

    it('gives cameras that are not doorbells no message switches', () => {
      const t = rig({ cameras: [loftG3Instant, frontDoorG4Doorbell] })
      assert.equal(messageSwitches(accessoryNamed(t.bridge, 'Loft')).length, 0)
      assert.equal(messageSwitches(accessoryNamed(t.bridge, 'Front Door')).length, doorbellMessageFixtures.length)
    })

    it('has no message switches when Protect lists no messages', () => {
      assert.equal(messageSwitches(rig({ messages: [] }).accessory).length, 0)
    })

    it('adds and removes switches when the message list changes', () => {
      const t = rig()
      t.bridge.setDoorbellMessages([LEAVE_PACKAGE])
      assert.equal(messageSwitches(t.accessory).length, 1)
      assert.ok(messageSwitch(t.accessory, LEAVE_PACKAGE))
      assert.equal(messageSwitch(t.accessory, DO_NOT_DISTURB), undefined)

      const extra = { type: 'CUSTOM_MESSAGE', text: 'Knock loudly' }
      t.bridge.setDoorbellMessages([LEAVE_PACKAGE, DO_NOT_DISTURB, extra])
      assert.equal(messageSwitches(t.accessory).length, 3)
      assert.ok(messageSwitch(t.accessory, extra))
    })

    it('starts every switch off when the LCD shows its default screen', async () => {
      const { accessory } = rig()
      assert.deepEqual(await allStates(accessory), [false, false, false])
    })

    describe('turning one on', () => {
      it('shows exactly that message on the doorbell, once', async () => {
        const t = rig()
        await writeOn(t.accessory, DO_NOT_DISTURB, true)
        assert.deepEqual(t.source.lcdCalls, [{ cameraId: t.camera.id, message: { type: DO_NOT_DISTURB.type, text: DO_NOT_DISTURB.text } }])
      })

      it('sends the custom message text for a custom message', async () => {
        const t = rig()
        await writeOn(t.accessory, CUSTOM, true)
        assert.deepEqual(t.source.lcdCalls, [{ cameraId: t.camera.id, message: { type: 'CUSTOM_MESSAGE', text: 'Back in 5 minutes' } }])
      })

      it('does not claim success before Protect confirms: the switch reads off until the realtime packet', async () => {
        const t = rig()
        await writeOn(t.accessory, DO_NOT_DISTURB, true)
        assert.deepEqual(await allStates(t.accessory), [false, false, false])
      })

      it('turns on once the realtime packet reports that message on the LCD', async () => {
        const t = rig()
        await writeOn(t.accessory, DO_NOT_DISTURB, true)
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, { type: DO_NOT_DISTURB.type, text: DO_NOT_DISTURB.text }) })
        assert.deepEqual(await allStates(t.accessory), [false, true, false])
      })
    })

    describe('turning one off', () => {
      it('clears the LCD, once', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, DO_NOT_DISTURB) })
        await writeOn(t.accessory, DO_NOT_DISTURB, false)
        assert.deepEqual(t.source.lcdCalls, [{ cameraId: t.camera.id, message: null }])
      })

      it('keeps showing the message until the realtime packet says it is gone', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, DO_NOT_DISTURB) })
        await writeOn(t.accessory, DO_NOT_DISTURB, false)
        assert.deepEqual(await allStates(t.accessory), [false, true, false])
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, null) })
        assert.deepEqual(await allStates(t.accessory), [false, false, false])
      })
    })

    describe('following the doorbell LCD (realtime)', () => {
      it('turns on exactly the switch that matches the message on the LCD', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, LEAVE_PACKAGE) })
        assert.deepEqual(await allStates(t.accessory), [true, false, false])
      })

      it('moves from one message to another: only the new one is on', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, LEAVE_PACKAGE) })
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, DO_NOT_DISTURB) })
        assert.deepEqual(await allStates(t.accessory), [false, true, false])
      })

      it('turns every switch off when the LCD goes back to the default screen', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, DO_NOT_DISTURB) })
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, null) })
        assert.deepEqual(await allStates(t.accessory), [false, false, false])
      })

      it('matches a built-in message by type even when Protect words it differently', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, { type: DO_NOT_DISTURB.type, text: 'Bitte nicht stoeren' }) })
        assert.deepEqual(await allStates(t.accessory), [false, true, false])
      })

      it('matches a custom message by its text as well', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, { type: 'CUSTOM_MESSAGE', text: 'Back in 5 minutes' }) })
        assert.deepEqual(await allStates(t.accessory), [false, false, true])
      })

      it('lights nothing for a custom message that is not one of the listed ones', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, { type: 'CUSTOM_MESSAGE', text: 'Something else entirely' }) })
        assert.deepEqual(await allStates(t.accessory), [false, false, false])
      })

      it('reflects a message that was already showing when the bridge came up', async () => {
        const t = rig({ cameras: [showing(frontDoorG4Doorbell, DO_NOT_DISTURB)] })
        assert.deepEqual(await allStates(t.accessory), [false, true, false])
      })
    })

    describe('when Protect refuses', () => {
      it('fails the HomeKit write with a communication failure when Protect is unavailable', async () => {
        const t = rig()
        t.source.setLcdError(unreachableError())
        const err = await rejection(writeOn(t.accessory, DO_NOT_DISTURB, true))
        assert.ok(isServiceCommunicationFailure(err), `got HAP status ${String(hapStatusOf(err))}`)
      })

      it('fails the HomeKit write with a communication failure for any other error', async () => {
        const t = rig()
        t.source.setLcdError(new Error('protect returned 500'))
        const err = await rejection(writeOn(t.accessory, DO_NOT_DISTURB, true))
        assert.ok(isServiceCommunicationFailure(err), `got HAP status ${String(hapStatusOf(err))}`)
      })

      it('fails turning a message off the same way', async () => {
        const t = rig()
        t.bridge.applyUpdate({ kind: 'camera', camera: showing(t.camera, DO_NOT_DISTURB) })
        t.source.setLcdError(new Error('protect returned 500'))
        const err = await rejection(writeOn(t.accessory, DO_NOT_DISTURB, false))
        assert.ok(isServiceCommunicationFailure(err))
      })

      it('leaves the switches as they were', async () => {
        const t = rig()
        t.source.setLcdError(new Error('protect returned 500'))
        await rejection(writeOn(t.accessory, DO_NOT_DISTURB, true))
        assert.deepEqual(await allStates(t.accessory), [false, false, false])
      })

      it('works again once Protect is back', async () => {
        const t = rig()
        t.source.setLcdError(new Error('protect returned 500'))
        await rejection(writeOn(t.accessory, DO_NOT_DISTURB, true))
        t.source.setLcdError(undefined)
        await assert.doesNotReject(writeOn(t.accessory, DO_NOT_DISTURB, true))
      })
    })
  })

  describe('two-way audio', () => {
    const speakerOf = (accessory: Accessory) => accessory.getService(Service.Speaker)

    it('advertises a speaker on a doorbell with one', () => {
      assert.equal(frontDoorG4Doorbell.hasSpeaker, true)
      assert.ok(speakerOf(rig().accessory))
    })

    it('advertises a speaker on a non-doorbell camera that has one', () => {
      assert.ok(speakerOf(rig({ cameras: [hirosRoomG3Instant] }).accessory))
      assert.ok(speakerOf(rig({ cameras: [loftG3Instant] }).accessory))
    })

    it('advertises no speaker (so no two-way audio) on a camera without one', () => {
      assert.equal(noSpeakerCamera.hasSpeaker, false)
      assert.equal(speakerOf(rig({ cameras: [noSpeakerCamera] }).accessory), undefined)
    })

    it('does not advertise a speaker on a doorbell without one', () => {
      assert.equal(speakerOf(rig({ cameras: [{ ...frontDoorG4Doorbell, hasSpeaker: false }] }).accessory), undefined)
    })

    it('decides per camera', () => {
      const t = rig({ cameras: [garageG3Flex, hirosRoomG3Instant] })
      assert.equal(speakerOf(accessoryNamed(t.bridge, 'Garage')), undefined)
      assert.ok(speakerOf(accessoryNamed(t.bridge, "Hiro's Room")))
    })
  })
})
