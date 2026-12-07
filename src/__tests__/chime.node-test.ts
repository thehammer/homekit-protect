// What a HomeKit controller sees of a Protect chime: a bridged accessory (identity from the MAC) with a Lightbulb whose
// Brightness is the ring volume, and two momentary "play" switches. Driven through the bridge's public surface
// (syncChimes / applyUpdate / setStatus) and read/written with HAP requests, as a controller would.

import { after, afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Characteristic, CharacteristicEventTypes, HAPStatus, Service } from '@homebridge/hap-nodejs'
import type { Accessory, CharacteristicValue } from '@homebridge/hap-nodejs'
import { chimeUuid } from '../hap/chime-accessory.ts'
import { createProtectBridge } from '../hap/bridge.ts'
import type { ProtectBridge } from '../hap/bridge.ts'
import type { ChimeInfo } from '../protect/types.ts'
import {
  chimeFixture,
  cleanupTempDirs,
  hapStatusOf,
  isServiceCommunicationFailure,
  loftG3Instant,
  makeChime,
  makeConfig,
  mockRunner,
  mockSource,
  unreachableError,
} from './helpers.ts'
import type { MockSource } from './helpers.ts'

after(cleanupTempDirs)

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0)

// ---------------------------------------------------------------------------------------------------------------------
// Harness

interface Rig {
  bridge: ProtectBridge
  source: MockSource
  chime: ChimeInfo
  accessory: Accessory
  /** A realtime chime update with these fields changed. */
  patch(fields: Partial<ChimeInfo>): void
}

function rig(opts: { chimes?: ChimeInfo[]; source?: MockSource } = {}): Rig {
  const chimes = opts.chimes ?? [chimeFixture]
  const source = opts.source ?? mockSource()
  const bridge = createProtectBridge({ config: makeConfig(), source, runner: mockRunner(), publish: async () => {} })
  bridge.syncChimes(chimes)
  const chime = chimes[0]!
  return {
    bridge,
    source,
    chime,
    accessory: bridge.chimeAccessories()[0]!,
    patch(fields) {
      bridge.applyUpdate({ kind: 'chime', chime: { ...chime, ...fields } })
    },
  }
}

const lightbulb = (a: Accessory) => {
  const service = a.getServiceById(Service.Lightbulb, 'volume')
  assert.ok(service, 'expected the volume Lightbulb')
  return service
}
const playService = (a: Accessory, which: 'play-chime' | 'play-buzzer') => {
  const service = a.getServiceById(Service.Switch, which)
  assert.ok(service, `expected the ${which} switch`)
  return service
}

const readBrightness = (a: Accessory) => lightbulb(a).getCharacteristic(Characteristic.Brightness).handleGetRequest()
const readOn = (a: Accessory) => lightbulb(a).getCharacteristic(Characteristic.On).handleGetRequest()
const writeBrightness = (a: Accessory, value: unknown) =>
  lightbulb(a).getCharacteristic(Characteristic.Brightness).handleSetRequest(value as CharacteristicValue)
const writeOn = (a: Accessory, value: boolean) => lightbulb(a).getCharacteristic(Characteristic.On).handleSetRequest(value)

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (err) {
    return err
  }
  assert.fail('expected the promise to reject')
}

const info = (a: Accessory, characteristic: typeof Characteristic.Model) =>
  a.getService(Service.AccessoryInformation)!.getCharacteristic(characteristic).value

// ---------------------------------------------------------------------------------------------------------------------

describe('chime accessory', () => {
  describe('exposure', () => {
    it('exposes each chime as a bridged accessory named after it, with its model, MAC and firmware', () => {
      const { accessory, bridge } = rig()
      assert.equal(bridge.chimeAccessories().length, 1)
      assert.equal(accessory.displayName, 'Doorbell Chime')
      assert.equal(info(accessory, Characteristic.Model), chimeFixture.model)
      assert.equal(info(accessory, Characteristic.SerialNumber), chimeFixture.mac)
      assert.equal(info(accessory, Characteristic.FirmwareRevision), chimeFixture.firmware)
    })

    it('derives the accessory identity from the MAC', () => {
      const { accessory } = rig()
      assert.equal(accessory.UUID, chimeUuid(chimeFixture.mac))
    })

    it('gives different MACs different identities', () => {
      assert.notEqual(chimeUuid('AA:BB:CC:00:01:01'), chimeUuid('AA:BB:CC:00:01:02'))
    })

    it('keeps one accessory, with the same identity, when the chime is renamed', () => {
      const t = rig()
      const before = t.accessory.UUID
      t.patch({ name: 'Hallway Chime' })
      assert.equal(t.bridge.chimeAccessories().length, 1)
      assert.equal(t.bridge.chimeAccessories()[0]!.UUID, before)
      assert.equal(t.bridge.chimeAccessories()[0]!.displayName, 'Hallway Chime')
    })

    it('keeps the chimes out of the camera accessory list', () => {
      const { bridge } = rig()
      bridge.syncCameras([loftG3Instant])
      assert.deepEqual(bridge.cameraAccessories().map((a) => a.displayName), ['Loft'])
      assert.deepEqual(bridge.chimeAccessories().map((a) => a.displayName), ['Doorbell Chime'])
    })

    it('exposes several chimes independently', () => {
      const second = makeChime({ id: 'chime-2', mac: 'AA:BB:CC:00:01:02', name: 'Upstairs Chime', volume: 80 })
      const { bridge } = rig({ chimes: [chimeFixture, second] })
      assert.deepEqual(bridge.chimeAccessories().map((a) => a.displayName).sort(), ['Doorbell Chime', 'Upstairs Chime'])
    })

    it('adds a newly adopted chime', () => {
      const { bridge } = rig()
      bridge.applyUpdate({ kind: 'chimeAdded', chime: makeChime({ id: 'chime-2', mac: 'AA:BB:CC:00:01:02', name: 'Upstairs Chime' }) })
      assert.equal(bridge.chimeAccessories().length, 2)
    })

    it('removes a chime that Protect removed', () => {
      const { bridge } = rig()
      bridge.applyUpdate({ kind: 'chimeRemoved', chimeId: chimeFixture.id })
      assert.equal(bridge.chimeAccessories().length, 0)
      assert.deepEqual(bridge.knownChimes(), [])
    })

    it('drops a chime that is missing from a fresh sync', () => {
      const { bridge } = rig()
      bridge.syncChimes([])
      assert.equal(bridge.chimeAccessories().length, 0)
    })

    it('remembers the chimes it was told about, with their latest state', () => {
      const t = rig()
      t.patch({ volume: 12 })
      assert.deepEqual(t.bridge.knownChimes(), [{ ...chimeFixture, volume: 12 }])
    })

    it('ignores an update for a chime it does not know, without throwing', () => {
      const { bridge } = rig()
      assert.doesNotThrow(() => bridge.applyUpdate({ kind: 'chime', chime: makeChime({ id: 'chime-nope', mac: 'AA:BB:CC:99:99:99' }) }))
      assert.doesNotThrow(() => bridge.applyUpdate({ kind: 'chimeRemoved', chimeId: 'chime-nope' }))
    })

    it('offers a volume light and two play switches', () => {
      const { accessory } = rig()
      assert.ok(lightbulb(accessory))
      assert.equal(playService(accessory, 'play-chime').getCharacteristic(Characteristic.Name).value, 'Play Chime')
      assert.equal(playService(accessory, 'play-buzzer').getCharacteristic(Characteristic.Name).value, 'Play Buzzer')
    })

    it('names each service with ConfiguredName, which is what Home shows', () => {
      const { accessory } = rig()
      assert.equal(playService(accessory, 'play-chime').getCharacteristic(Characteristic.ConfiguredName).value, 'Play Chime')
      assert.equal(playService(accessory, 'play-buzzer').getCharacteristic(Characteristic.ConfiguredName).value, 'Play Buzzer')
      assert.match(String(lightbulb(accessory)!.getCharacteristic(Characteristic.ConfiguredName).value), / Volume$/)
    })
  })

  describe('reading the volume', () => {
    it('shows the volume as Brightness and a non-zero volume as On', async () => {
      const { accessory } = rig({ chimes: [makeChime({ volume: 70 })] })
      assert.equal(await readBrightness(accessory), 70)
      assert.equal(await readOn(accessory), true)
    })

    it('shows a muted chime (volume 0) as Off at brightness 0', async () => {
      const { accessory } = rig({ chimes: [makeChime({ volume: 0 })] })
      assert.equal(await readBrightness(accessory), 0)
      assert.equal(await readOn(accessory), false)
    })

    it('shows full volume as 100', async () => {
      const { accessory } = rig({ chimes: [makeChime({ volume: 100 })] })
      assert.equal(await readBrightness(accessory), 100)
    })

    for (const volume of [0, 1, 25, 100]) {
      it(`follows a realtime volume change to ${volume} without calling Protect`, async () => {
        const t = rig({ chimes: [makeChime({ volume: 60 })] })
        t.patch({ volume })
        assert.equal(await readBrightness(t.accessory), volume)
        assert.equal(await readOn(t.accessory), volume > 0)
        assert.deepEqual(t.source.chimeVolumeCalls, [])
      })
    }
  })

  describe('setting the volume', () => {
    for (const value of [0, 1, 37, 99, 100]) {
      it(`maps Brightness ${value} to a Protect volume of ${value}, once`, async () => {
        const t = rig()
        await writeBrightness(t.accessory, value)
        assert.deepEqual(t.source.chimeVolumeCalls, [{ chimeId: chimeFixture.id, volume: value }])
      })
    }

    const INVALID: Array<[string, unknown]> = [
      ['above 100', 101],
      ['far above 100', 1000],
      ['below 0', -1],
      ['NaN', Number.NaN],
      ['infinite', Number.POSITIVE_INFINITY],
      ['fractional', 12.5],
      ['a numeric string', '50'],
      ['a boolean', true],
      ['null', null],
    ]
    for (const [what, value] of INVALID) {
      it(`rejects a brightness that is ${what} and never calls Protect`, async () => {
        const t = rig()
        const err = await rejection(writeBrightness(t.accessory, value))
        assert.equal(hapStatusOf(err), HAPStatus.INVALID_VALUE_IN_REQUEST)
        assert.deepEqual(t.source.chimeVolumeCalls, [])
      })
    }

    it('mutes the chime (volume 0) when the light is turned off', async () => {
      const t = rig()
      await writeOn(t.accessory, false)
      assert.deepEqual(t.source.chimeVolumeCalls, [{ chimeId: chimeFixture.id, volume: 0 }])
    })

    it('does nothing when the light is turned on while the chime is already audible', async () => {
      const t = rig({ chimes: [makeChime({ volume: 70 })] })
      await writeOn(t.accessory, true)
      assert.deepEqual(t.source.chimeVolumeCalls, [])
    })

    it('restores 50 when turned on from mute and no earlier volume is known', async () => {
      const t = rig({ chimes: [makeChime({ volume: 0 })] })
      await writeOn(t.accessory, true)
      assert.deepEqual(t.source.chimeVolumeCalls, [{ chimeId: chimeFixture.id, volume: 50 }])
    })

    it('restores the last audible volume when turned on from mute', async () => {
      const t = rig({ chimes: [makeChime({ volume: 70 })] })
      t.patch({ volume: 0 })
      await writeOn(t.accessory, true)
      assert.deepEqual(t.source.chimeVolumeCalls, [{ chimeId: chimeFixture.id, volume: 70 }])
    })

    it('remembers the latest audible volume across several changes', async () => {
      const t = rig({ chimes: [makeChime({ volume: 70 })] })
      t.patch({ volume: 20 })
      t.patch({ volume: 0 })
      await writeOn(t.accessory, true)
      assert.deepEqual(t.source.chimeVolumeCalls, [{ chimeId: chimeFixture.id, volume: 20 }])
    })

    it('sends each write for its own chime', async () => {
      const second = makeChime({ id: 'chime-2', mac: 'AA:BB:CC:00:01:02', name: 'Upstairs Chime' })
      const t = rig({ chimes: [chimeFixture, second] })
      const upstairs = t.bridge.chimeAccessories().find((a) => a.displayName === 'Upstairs Chime')!
      await writeBrightness(upstairs, 10)
      assert.deepEqual(t.source.chimeVolumeCalls, [{ chimeId: 'chime-2', volume: 10 }])
    })
  })

  describe('play switches', () => {
    afterEach(() => mock.timers.reset())

    const CASES = [
      ['play-chime', 'speaker'],
      ['play-buzzer', 'buzzer'],
    ] as const

    for (const [subtype, sound] of CASES) {
      describe(subtype, () => {
        it(`plays the ${sound} once when turned on`, async () => {
          const t = rig()
          await playService(t.accessory, subtype).getCharacteristic(Characteristic.On).handleSetRequest(true)
          assert.deepEqual(t.source.chimePlayCalls, [{ chimeId: chimeFixture.id, sound }])
        })

        it('does not play anything when turned off', async () => {
          const t = rig()
          await playService(t.accessory, subtype).getCharacteristic(Characteristic.On).handleSetRequest(false)
          assert.deepEqual(t.source.chimePlayCalls, [])
        })

        it('returns to Off one second after it was pressed', async () => {
          mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 })
          const t = rig()
          const on = playService(t.accessory, subtype).getCharacteristic(Characteristic.On)
          const seen: CharacteristicValue[] = []
          on.on(CharacteristicEventTypes.CHANGE, (change) => seen.push(change.newValue as CharacteristicValue))

          await on.handleSetRequest(true)
          mock.timers.tick(999)
          assert.ok(!seen.includes(false), 'still pressed just before the second is up')
          mock.timers.tick(1)
          assert.equal(seen[seen.length - 1], false, 'announced as off after one second')
          assert.equal(await on.handleGetRequest(), false)
        })

        it('fails the write with a communication failure when Protect refuses', async () => {
          const t = rig()
          t.source.setChimeError(unreachableError())
          const err = await rejection(playService(t.accessory, subtype).getCharacteristic(Characteristic.On).handleSetRequest(true))
          assert.ok(isServiceCommunicationFailure(err), `got HAP status ${String(hapStatusOf(err))}`)
        })
      })
    }

    it('plays the other sound independently', async () => {
      const t = rig()
      await playService(t.accessory, 'play-chime').getCharacteristic(Characteristic.On).handleSetRequest(true)
      await playService(t.accessory, 'play-buzzer').getCharacteristic(Characteristic.On).handleSetRequest(true)
      assert.deepEqual(t.source.chimePlayCalls.map((c) => c.sound), ['speaker', 'buzzer'])
    })
  })

  describe('when Protect refuses a volume write', () => {
    it('fails Brightness with a communication failure when Protect is unavailable', async () => {
      const t = rig()
      t.source.setChimeError(unreachableError())
      const err = await rejection(writeBrightness(t.accessory, 30))
      assert.ok(isServiceCommunicationFailure(err), `got HAP status ${String(hapStatusOf(err))}`)
    })

    it('fails Brightness with a communication failure for any other error', async () => {
      const t = rig()
      t.source.setChimeError(new Error('protect returned 500'))
      const err = await rejection(writeBrightness(t.accessory, 30))
      assert.ok(isServiceCommunicationFailure(err))
    })

    it('fails turning the light off the same way', async () => {
      const t = rig()
      t.source.setChimeError(new Error('protect returned 500'))
      const err = await rejection(writeOn(t.accessory, false))
      assert.ok(isServiceCommunicationFailure(err))
    })

    it('fails restoring the volume from mute the same way', async () => {
      const t = rig({ chimes: [makeChime({ volume: 0 })] })
      t.source.setChimeError(new Error('protect returned 500'))
      const err = await rejection(writeOn(t.accessory, true))
      assert.ok(isServiceCommunicationFailure(err))
    })

    it('does not change what the light reads', async () => {
      const t = rig({ chimes: [makeChime({ volume: 40 })] })
      t.source.setChimeError(new Error('protect returned 500'))
      await rejection(writeBrightness(t.accessory, 90))
      assert.equal(await readBrightness(t.accessory), 40)
    })
  })

  describe('"No Response"', () => {
    it('fails reads of On and Brightness when the chime is offline', async () => {
      const { accessory } = rig({ chimes: [makeChime({ isOnline: false })] })
      assert.ok(isServiceCommunicationFailure(await rejection(readOn(accessory))))
      assert.ok(isServiceCommunicationFailure(await rejection(readBrightness(accessory))))
    })

    it('recovers when the chime comes back online', async () => {
      const t = rig({ chimes: [makeChime({ isOnline: false, volume: 55 })] })
      t.patch({ isOnline: true })
      assert.equal(await readBrightness(t.accessory), 55)
    })

    it('goes to "No Response" when the chime drops offline', async () => {
      const t = rig()
      t.patch({ isOnline: false })
      assert.ok(isServiceCommunicationFailure(await rejection(readBrightness(t.accessory))))
    })

    it('fails reads while Protect is down and recovers when it is back', async () => {
      const t = rig()
      t.bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      assert.ok(isServiceCommunicationFailure(await rejection(readOn(t.accessory))))
      assert.ok(isServiceCommunicationFailure(await rejection(readBrightness(t.accessory))))
      t.bridge.setStatus({ state: 'ok', cooldownSeconds: 0 })
      assert.equal(await readBrightness(t.accessory), chimeFixture.volume)
    })

    it('starts faulted when the chime is first exposed while Protect is down', async () => {
      const bridge = createProtectBridge({ config: makeConfig(), source: mockSource(), runner: mockRunner(), publish: async () => {} })
      bridge.setStatus({ state: 'cooldown', cooldownSeconds: 900 })
      bridge.syncChimes([chimeFixture])
      assert.ok(isServiceCommunicationFailure(await rejection(readBrightness(bridge.chimeAccessories()[0]!))))
    })
  })
})
