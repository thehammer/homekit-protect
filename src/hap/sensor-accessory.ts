import type { WithUUID } from '@homebridge/hap-nodejs'
import { Accessory, Categories, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs'
import type { SensorInfo } from '../protect/types.ts'
import { idSeed } from './identity.ts'

type CharacteristicType = WithUUID<{ new (): Characteristic }>
type ServiceType = WithUUID<typeof Service>

/** HAP limits. CurrentAmbientLightLevel's minimum is 0.0001 lux; the others are the spec ranges. */
const MIN_LUX = 0.0001
const MAX_LUX = 100_000
const MIN_TEMPERATURE = -270
const MAX_TEMPERATURE = 100
const TAMPER_CLEAR_MS = 60_000
/** Used when Protect has no battery percentage: only its low flag is known. */
const BATTERY_LOW_FALLBACK = 10

/** B7: accessory identity derives from the device MAC, so renames and restarts keep Apple Home rooms and automations. */
export function sensorUuid(mac: string): string {
  return uuid.generate(idSeed('sensor', mac.toUpperCase()))
}

/**
 * One UP Sense: ContactSensor (open/closed, with StatusTampered), Temperature, Humidity, Light, Battery, and a
 * MotionSensor only while motion is enabled on the device. Values come from bootstrap, then `update()` with each
 * realtime state. A sensor Protect reports offline (or Protect being unavailable) fails every read with a
 * communication error, which the Home app shows as "No Response".
 */
export class SensorAccessory {
  readonly accessory: Accessory
  #info: SensorInfo
  #protectFault = false
  #tamperTimer: NodeJS.Timeout | undefined

  constructor(info: SensorInfo) {
    this.#info = info
    this.accessory = new Accessory(info.name, sensorUuid(info.mac))
    this.accessory.category = Categories.SENSOR

    this.#writeInformation()
    this.#build()
    this.update(info)
  }

  get info(): SensorInfo {
    return this.#info
  }

  get faulted(): boolean {
    return this.#protectFault || !this.#info.isOnline
  }

  update(info: SensorInfo): void {
    const wasFaulted = this.faulted
    const tamperedBefore = this.#info.tamperedAt
    this.#info = info
    this.#writeInformation()
    this.#reconcileMotion()

    this.#contact().updateCharacteristic(
      Characteristic.ContactSensorState,
      info.isOpened === true ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED : Characteristic.ContactSensorState.CONTACT_DETECTED,
    )
    this.#setReading(Service.TemperatureSensor, Characteristic.CurrentTemperature, info.temperature, (v) => clamp(v, MIN_TEMPERATURE, MAX_TEMPERATURE))
    this.#setReading(Service.HumiditySensor, Characteristic.CurrentRelativeHumidity, info.humidity, (v) => clamp(v, 0, 100))
    this.#setReading(Service.LightSensor, Characteristic.CurrentAmbientLightLevel, info.light, (v) => clamp(v, MIN_LUX, MAX_LUX))

    const battery = this.accessory.getService(Service.Battery)!
    battery.updateCharacteristic(Characteristic.BatteryLevel, this.#batteryLevel())
    battery.updateCharacteristic(
      Characteristic.StatusLowBattery,
      info.batteryLow ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    )

    this.accessory.getService(Service.MotionSensor)?.updateCharacteristic(Characteristic.MotionDetected, info.isMotionDetected)

    if (info.tamperedAt !== null && info.tamperedAt !== tamperedBefore) this.#tamper()
    if (wasFaulted !== this.faulted) this.#announceFault()
  }

  setProtectFault(fault: boolean): void {
    if (this.#protectFault === fault) return
    const wasFaulted = this.faulted
    this.#protectFault = fault
    if (wasFaulted !== this.faulted) this.#announceFault()
  }

  dispose(): void {
    clearTimeout(this.#tamperTimer)
    this.#tamperTimer = undefined
  }

  // --- construction -----------------------------------------------------------------------------------------

  #build(): void {
    const name = this.#info.name
    const contact = this.accessory.addService(Service.ContactSensor, `${name} Contact`)
    contact.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.NOT_TAMPERED)
    this.accessory.addService(Service.TemperatureSensor, `${name} Temperature`).getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: MIN_TEMPERATURE, maxValue: MAX_TEMPERATURE })
    this.accessory.addService(Service.HumiditySensor, `${name} Humidity`)
    this.accessory.addService(Service.LightSensor, `${name} Light`).getCharacteristic(Characteristic.CurrentAmbientLightLevel).setProps({ minValue: MIN_LUX, maxValue: MAX_LUX })
    const battery = this.accessory.addService(Service.Battery, `${name} Battery`)
    battery.updateCharacteristic(Characteristic.ChargingState, Characteristic.ChargingState.NOT_CHARGEABLE)

    this.#faultAware(contact, Characteristic.ContactSensorState)
    this.#faultAware(this.accessory.getService(Service.TemperatureSensor)!, Characteristic.CurrentTemperature)
    this.#faultAware(this.accessory.getService(Service.HumiditySensor)!, Characteristic.CurrentRelativeHumidity)
    this.#faultAware(this.accessory.getService(Service.LightSensor)!, Characteristic.CurrentAmbientLightLevel)
    this.#faultAware(battery, Characteristic.BatteryLevel)
  }

  /** Adds or removes the MotionSensor to follow `isMotionEnabled`, and keeps every service name current. */
  #reconcileMotion(): void {
    const existing = this.accessory.getService(Service.MotionSensor)
    if (this.#info.isMotionEnabled && !existing) {
      const motion = this.accessory.addService(Service.MotionSensor, `${this.#info.name} Motion`)
      this.#faultAware(motion, Characteristic.MotionDetected)
    } else if (!this.#info.isMotionEnabled && existing) {
      this.accessory.removeService(existing)
    }
    const suffix: Array<[ServiceType, string]> = [
      [Service.ContactSensor, 'Contact'],
      [Service.TemperatureSensor, 'Temperature'],
      [Service.HumiditySensor, 'Humidity'],
      [Service.LightSensor, 'Light'],
      [Service.Battery, 'Battery'],
      [Service.MotionSensor, 'Motion'],
    ]
    for (const [type, label] of suffix) this.accessory.getService(type)?.updateCharacteristic(Characteristic.Name, `${this.#info.name} ${label}`)
  }

  #writeInformation(): void {
    const info = this.#info
    this.accessory.displayName = info.name
    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Name, info.name)
      .setCharacteristic(Characteristic.Manufacturer, 'Ubiquiti')
      .setCharacteristic(Characteristic.Model, info.model)
      .setCharacteristic(Characteristic.SerialNumber, info.mac)
      .setCharacteristic(Characteristic.FirmwareRevision, info.firmware)
  }

  // --- values -----------------------------------------------------------------------------------------------

  #contact(): Service {
    return this.accessory.getService(Service.ContactSensor)!
  }

  /** `null` (no reading) leaves the previous value in place; reads then still work from the cached value. */
  #setReading(service: ServiceType, characteristic: CharacteristicType, value: number | null, clampTo: (v: number) => number): void {
    if (value === null || !Number.isFinite(value)) return
    this.accessory.getService(service)!.updateCharacteristic(characteristic, clampTo(value))
  }

  #batteryLevel(): number {
    const { batteryPercent, batteryLow } = this.#info
    if (batteryPercent === null || !Number.isFinite(batteryPercent)) return batteryLow ? BATTERY_LOW_FALLBACK : 100
    return Math.round(clamp(batteryPercent, 0, 100))
  }

  #tamper(): void {
    const contact = this.#contact()
    contact.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.TAMPERED)
    clearTimeout(this.#tamperTimer)
    this.#tamperTimer = setTimeout(() => {
      this.#tamperTimer = undefined
      contact.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.NOT_TAMPERED)
    }, TAMPER_CLEAR_MS)
    this.#tamperTimer.unref?.()
  }

  // --- faults -----------------------------------------------------------------------------------------------

  #faultAware(service: Service, type: CharacteristicType): void {
    const characteristic = service.getCharacteristic(type)
    characteristic.onGet(() => {
      if (this.faulted) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      return characteristic.value
    })
  }

  #announceFault(): void {
    for (const service of this.accessory.services) {
      if (service.UUID === Service.AccessoryInformation.UUID) continue
      for (const type of [Characteristic.ContactSensorState, Characteristic.CurrentTemperature, Characteristic.CurrentRelativeHumidity, Characteristic.CurrentAmbientLightLevel, Characteristic.BatteryLevel, Characteristic.MotionDetected]) {
        if (!service.testCharacteristic(type)) continue
        const characteristic = service.getCharacteristic(type)
        characteristic.updateValue(this.faulted ? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) : characteristic.value)
      }
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}
