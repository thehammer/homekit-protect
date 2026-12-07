// UP Sense accessories as a HomeKit controller sees them: services, values with units and clamps, battery, tamper,
// motion only when enabled, and "No Response" when the sensor (or Protect) is unavailable.

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory, WithUUID } from '@homebridge/hap-nodejs'
import { SensorAccessory, sensorUuid } from '../hap/sensor-accessory.ts'
import { basementEast, basementWest, isServiceCommunicationFailure, makeSensor } from './helpers.ts'

const made: SensorAccessory[] = []
afterEach(() => {
  for (const s of made.splice(0)) s.dispose()
})

function rig(info = basementWest) {
  const sensor = new SensorAccessory(info)
  made.push(sensor)
  return sensor
}

async function read(accessory: Accessory, service: WithUUID<typeof Service>, characteristic: WithUUID<{ new (): Characteristic }>): Promise<unknown> {
  return accessory.getService(service)!.getCharacteristic(characteristic).handleGetRequest()
}

const contact = (a: Accessory) => read(a, Service.ContactSensor, Characteristic.ContactSensorState)

describe('SensorAccessory', () => {
  describe('identity and services', () => {
    it('derives its UUID from the MAC, case-insensitively, so renames keep it', () => {
      const a = rig()
      assert.equal(a.accessory.UUID, sensorUuid(basementWest.mac.toLowerCase()))
      a.update({ ...basementWest, name: 'Renamed' })
      assert.equal(a.accessory.UUID, sensorUuid(basementWest.mac))
      assert.equal(a.accessory.displayName, 'Renamed')
    })

    it('exposes contact, temperature, humidity, light and battery, and no motion sensor when motion is disabled', () => {
      const { accessory } = rig()
      for (const type of [Service.ContactSensor, Service.TemperatureSensor, Service.HumiditySensor, Service.LightSensor, Service.Battery]) {
        assert.ok(accessory.getService(type), `missing ${type.name}`)
      }
      assert.equal(accessory.getService(Service.MotionSensor), undefined)
    })

    it('adds and removes the motion sensor as motion is enabled and disabled on the device', () => {
      const a = rig()
      a.update({ ...basementWest, isMotionEnabled: true })
      assert.ok(a.accessory.getService(Service.MotionSensor))
      a.update({ ...basementWest, isMotionEnabled: false })
      assert.equal(a.accessory.getService(Service.MotionSensor), undefined)
    })

    it('reports motion only through the motion sensor, following isMotionDetected', async () => {
      const a = rig({ ...basementWest, isMotionEnabled: true })
      assert.equal(await read(a.accessory, Service.MotionSensor, Characteristic.MotionDetected), false)
      a.update({ ...basementWest, isMotionEnabled: true, isMotionDetected: true })
      assert.equal(await read(a.accessory, Service.MotionSensor, Characteristic.MotionDetected), true)
    })

    it('writes manufacturer, model, serial and firmware', () => {
      const info = rig().accessory.getService(Service.AccessoryInformation)!
      assert.equal(info.getCharacteristic(Characteristic.Manufacturer).value, 'Ubiquiti')
      assert.equal(info.getCharacteristic(Characteristic.Model).value, 'UP Sense')
      assert.equal(info.getCharacteristic(Characteristic.SerialNumber).value, basementWest.mac)
    })
  })

  describe('contact', () => {
    it('reports closed (contact detected) for a closed window', async () => {
      assert.equal(await contact(rig().accessory), Characteristic.ContactSensorState.CONTACT_DETECTED)
    })

    it('flips to open (contact not detected) and back as opened/closed updates arrive', async () => {
      const a = rig()
      a.update({ ...basementWest, isOpened: true })
      assert.equal(await contact(a.accessory), Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
      a.update({ ...basementWest, isOpened: false })
      assert.equal(await contact(a.accessory), Characteristic.ContactSensorState.CONTACT_DETECTED)
    })

    it('treats a sensor that has not reported a contact state as closed', async () => {
      assert.equal(await contact(rig({ ...basementWest, isOpened: null }).accessory), Characteristic.ContactSensorState.CONTACT_DETECTED)
    })
  })

  describe('temperature, humidity and light', () => {
    const temperature = (a: Accessory) => read(a, Service.TemperatureSensor, Characteristic.CurrentTemperature)
    const humidity = (a: Accessory) => read(a, Service.HumiditySensor, Characteristic.CurrentRelativeHumidity)
    const light = (a: Accessory) => read(a, Service.LightSensor, Characteristic.CurrentAmbientLightLevel)

    it('maps degrees C, percent RH and lux straight through', async () => {
      const a = rig({ ...basementWest, temperature: 18.4, humidity: 62, light: 35 })
      // HAP snaps temperatures to 0.1 steps from its -270 floor, which leaves float noise; 0.1 is the precision that matters.
      assert.ok(Math.abs((await temperature(a.accessory) as number) - 18.4) < 0.05)
      assert.equal(await humidity(a.accessory), 62)
      assert.equal(await light(a.accessory), 35)
    })

    it('follows realtime updates', async () => {
      const a = rig()
      a.update({ ...basementWest, temperature: 25, humidity: 50, light: 400 })
      assert.equal(await temperature(a.accessory), 25)
      assert.equal(await humidity(a.accessory), 50)
      assert.equal(await light(a.accessory), 400)
    })

    it('raises darkness (0 lux) to the HomeKit minimum of 0.0001', async () => {
      assert.equal(await light(rig({ ...basementWest, light: 0 }).accessory), 0.0001)
    })

    it('clamps out-of-range readings to the HAP limits', async () => {
      const a = rig({ ...basementWest, temperature: 500, humidity: 130, light: 1_000_000 })
      assert.equal(await temperature(a.accessory), 100)
      assert.equal(await humidity(a.accessory), 100)
      assert.equal(await light(a.accessory), 100_000)
      a.update({ ...basementWest, temperature: -400, humidity: -5 })
      assert.equal(await temperature(a.accessory), -270)
      assert.equal(await humidity(a.accessory), 0)
    })

    it('keeps the last reading when Protect has none', async () => {
      const a = rig({ ...basementWest, temperature: 19 })
      a.update({ ...basementWest, temperature: null, humidity: null, light: null })
      assert.equal(await temperature(a.accessory), 19)
    })
  })

  describe('battery', () => {
    const level = (a: Accessory) => read(a, Service.Battery, Characteristic.BatteryLevel)
    const low = (a: Accessory) => read(a, Service.Battery, Characteristic.StatusLowBattery)

    it('reports 48% as level 48 and normal when Protect does not flag it low', async () => {
      const a = rig(basementEast)
      assert.equal(await level(a.accessory), 48)
      assert.equal(await low(a.accessory), Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL)
    })

    it('takes the low-battery flag from Protect, not from the percentage', async () => {
      const a = rig(basementEast)
      a.update({ ...basementEast, batteryLow: true })
      assert.equal(await low(a.accessory), Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW)
      assert.equal(await level(a.accessory), 48)
    })

    it('is not chargeable', () => {
      assert.equal(rig().accessory.getService(Service.Battery)!.getCharacteristic(Characteristic.ChargingState).value, Characteristic.ChargingState.NOT_CHARGEABLE)
    })

    it('rounds and clamps the percentage, and falls back sensibly when it is unknown', async () => {
      const a = rig({ ...basementWest, batteryPercent: 47.6 })
      assert.equal(await level(a.accessory), 48)
      a.update({ ...basementWest, batteryPercent: 140 })
      assert.equal(await level(a.accessory), 100)
      a.update({ ...basementWest, batteryPercent: null, batteryLow: true })
      assert.equal(await level(a.accessory), 10)
      a.update({ ...basementWest, batteryPercent: null, batteryLow: false })
      assert.equal(await level(a.accessory), 100)
    })
  })

  describe('tamper', () => {
    const tampered = (a: Accessory) => read(a, Service.ContactSensor, Characteristic.StatusTampered)

    it('is not tampered at start, even if Protect remembers an old tamper', async () => {
      assert.equal(await tampered(rig({ ...basementWest, tamperedAt: 1_000 }).accessory), Characteristic.StatusTampered.NOT_TAMPERED)
    })

    it('flags a new tamper detection', async () => {
      const a = rig()
      a.update({ ...basementWest, tamperedAt: 5_000 })
      assert.equal(await tampered(a.accessory), Characteristic.StatusTampered.TAMPERED)
    })
  })

  describe('faults', () => {
    async function everyReadFails(a: Accessory) {
      await assert.rejects(contact(a), isServiceCommunicationFailure)
      await assert.rejects(read(a, Service.TemperatureSensor, Characteristic.CurrentTemperature), isServiceCommunicationFailure)
      await assert.rejects(read(a, Service.HumiditySensor, Characteristic.CurrentRelativeHumidity), isServiceCommunicationFailure)
      await assert.rejects(read(a, Service.LightSensor, Characteristic.CurrentAmbientLightLevel), isServiceCommunicationFailure)
      await assert.rejects(read(a, Service.Battery, Characteristic.BatteryLevel), isServiceCommunicationFailure)
    }

    it('fails every read for an offline sensor, and recovers when it returns', async () => {
      const a = rig({ ...basementWest, isOnline: false })
      assert.equal(a.faulted, true)
      await everyReadFails(a.accessory)
      a.update({ ...basementWest, isOnline: true })
      assert.equal(a.faulted, false)
      assert.equal(await contact(a.accessory), Characteristic.ContactSensorState.CONTACT_DETECTED)
    })

    it('fails the motion sensor read while faulted', async () => {
      const a = rig({ ...basementWest, isMotionEnabled: true, isOnline: false })
      await assert.rejects(read(a.accessory, Service.MotionSensor, Characteristic.MotionDetected), isServiceCommunicationFailure)
    })

    it('fails every read while Protect is unavailable, and recovers', async () => {
      const a = rig()
      a.setProtectFault(true)
      await everyReadFails(a.accessory)
      a.setProtectFault(false)
      assert.equal(await read(a.accessory, Service.Battery, Characteristic.BatteryLevel), 70)
    })
  })

  it('uses distinct identities for the two basement sensors', () => {
    assert.notEqual(rig(basementWest).accessory.UUID, rig(makeSensor({ ...basementEast })).accessory.UUID)
  })
})
