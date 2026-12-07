import { Characteristic, HAPStatus, HapStatusError, Service } from '@homebridge/hap-nodejs'
import type { Accessory, CharacteristicValue } from '@homebridge/hap-nodejs'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, Log, ProtectSource, ProtectUpdate } from '../protect/types.ts'
import type { MotionSwitchStore } from './motion-switch-store.ts'

type SensorService = typeof Service.MotionSensor | typeof Service.OccupancySensor | typeof Service.Switch | typeof Service.LightSensor

/** Smart-detect object types we expose as sensors, mirroring homebridge-unifi-protect's choice. */
const SMART_TYPES = ['person', 'vehicle', 'animal', 'package'] as const

const TAMPER_CLEAR_MS = 60_000
const LUX_TTL_MS = 60_000
const MIN_LUX = 0.0001 // HAP minimum for CurrentAmbientLightLevel

const SWITCH_SUBTYPE = 'motionSwitch'
const smartSubtype = (type: string): string => `smartDetect.${type}`

export interface SensorSettings {
  /** Expose the "Motion Events" switch. */
  motionSwitch: boolean
  motionResetMs: number
  occupancyTimeoutMs: number
}

export interface CameraSensorsDeps {
  source: ProtectSource
  store: MotionSwitchStore
  settings: SensorSettings
  isFaulted: () => boolean
  log?: Log
}

/**
 * The sensor services on one camera accessory: motion, occupancy, per-object smart-detect motion sensors, the optional
 * "Motion Events" switch, tamper (a flag on the motion sensor) and ambient light. Which services exist follows the
 * camera's bootstrap feature flags; `reconcile()` re-evaluates that when the camera's info changes.
 */
export class CameraSensors {
  readonly #accessory: Accessory
  readonly #deps: CameraSensorsDeps
  readonly #log: Log
  #info: CameraInfo
  readonly #timers = new Map<string, NodeJS.Timeout>()
  #lux: { at: number; value: number } | undefined
  #luxInFlight: Promise<number> | undefined

  constructor(accessory: Accessory, info: CameraInfo, deps: CameraSensorsDeps) {
    this.#accessory = accessory
    this.#info = info
    this.#deps = deps
    this.#log = deps.log ?? silentLog
    this.reconcile(info)
  }

  /** Adds, removes and renames services to match `info`. Idempotent. */
  reconcile(info: CameraInfo): void {
    this.#info = info
    const name = (suffix: string): string => `${info.name} ${suffix}`

    this.#ensure(Service.MotionSensor, undefined, name('Motion'), (service) => this.#faultAware(service.getCharacteristic(Characteristic.MotionDetected)))
    this.#ensure(Service.OccupancySensor, undefined, name('Occupancy'), (service) => this.#faultAware(service.getCharacteristic(Characteristic.OccupancyDetected)))
    this.#reconcileSmartSensors(name)
    this.#reconcileSwitch(name('Motion Events'))
    this.#reconcileTamper()
    this.#reconcileLight(name('Ambient Light'))
  }

  #reconcileSmartSensors(name: (suffix: string) => string): void {
    for (const type of SMART_TYPES) {
      const subtype = smartSubtype(type)
      if (this.#info.smartDetectTypes.includes(type)) {
        this.#ensure(Service.MotionSensor, subtype, name(capitalise(type)), (service) => this.#faultAware(service.getCharacteristic(Characteristic.MotionDetected)))
      } else {
        this.#drop(Service.MotionSensor, subtype)
      }
    }
  }

  #reconcileSwitch(name: string): void {
    if (!this.#deps.settings.motionSwitch) return this.#drop(Service.Switch, SWITCH_SUBTYPE)
    this.#ensure(Service.Switch, SWITCH_SUBTYPE, name, (service) => {
      const on = service.getCharacteristic(Characteristic.On)
      on.updateValue(this.#eventsEnabled())
      on.onGet(() => {
        this.#throwIfFaulted()
        return this.#eventsEnabled()
      })
      on.onSet((value: CharacteristicValue) => this.#setEvents(value === true))
    })
  }

  /** Tamper is not a service of its own: it is the StatusTampered characteristic on the main motion sensor. */
  #reconcileTamper(): void {
    const motion = this.#accessory.getService(Service.MotionSensor)!
    if (this.#info.hasTamperDetection) {
      motion.getCharacteristic(Characteristic.StatusTampered)
    } else if (motion.testCharacteristic(Characteristic.StatusTampered)) {
      motion.removeCharacteristic(motion.getCharacteristic(Characteristic.StatusTampered))
    }
  }

  #reconcileLight(name: string): void {
    if (!this.#info.hasLuxCheck) return this.#drop(Service.LightSensor, undefined)
    this.#ensure(Service.LightSensor, undefined, name, (service) => {
      const level = service.getCharacteristic(Characteristic.CurrentAmbientLightLevel)
      level.setProps({ minValue: MIN_LUX })
      level.onGet(() => this.#readLux())
    })
  }

  /** Routes a realtime motion/smart/tamper update. Anything else is not ours. */
  apply(update: ProtectUpdate): void {
    switch (update.kind) {
      case 'motion':
        return this.#motion(update.detected)
      case 'smartDetect':
        return this.#smart(update.objectTypes)
      case 'tamper':
        return this.#tamper()
      default:
        return
    }
  }

  /** Every characteristic whose read must fail while the camera is faulted ("No Response" in the Home app). */
  faultCharacteristics(): Characteristic[] {
    const out: Characteristic[] = []
    for (const service of this.#accessory.services) {
      if (service.UUID === Service.AccessoryInformation.UUID) continue
      for (const characteristic of [Characteristic.MotionDetected, Characteristic.OccupancyDetected, Characteristic.On, Characteristic.CurrentAmbientLightLevel]) {
        if (service.testCharacteristic(characteristic)) out.push(service.getCharacteristic(characteristic))
      }
    }
    return out
  }

  /** Cancels every pending clear timer (accessory removed or bridge stopping). */
  dispose(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
  }

  // --- events -----------------------------------------------------------------------------------------------

  #motion(detected: boolean): void {
    if (!this.#eventsEnabled()) return
    if (detected) {
      this.#setMotion(true)
      this.#occupy()
      this.#after('motion', this.#deps.settings.motionResetMs, () => this.#setMotion(false))
    } else {
      this.#cancel('motion')
      this.#setMotion(false)
    }
  }

  #smart(objectTypes: string[]): void {
    if (!this.#eventsEnabled()) return
    let any = false
    for (const type of SMART_TYPES) {
      if (!objectTypes.includes(type)) continue
      const service = this.#accessory.getServiceById(Service.MotionSensor, smartSubtype(type))
      if (!service) continue
      any = true
      service.getCharacteristic(Characteristic.MotionDetected).updateValue(true)
      this.#after(smartSubtype(type), this.#deps.settings.motionResetMs, () =>
        service.getCharacteristic(Characteristic.MotionDetected).updateValue(false),
      )
    }
    if (any) this.#occupy()
  }

  #tamper(): void {
    const motion = this.#accessory.getService(Service.MotionSensor)!
    if (!motion.testCharacteristic(Characteristic.StatusTampered)) return
    const tampered = motion.getCharacteristic(Characteristic.StatusTampered)
    tampered.updateValue(Characteristic.StatusTampered.TAMPERED)
    this.#after('tamper', TAMPER_CLEAR_MS, () => tampered.updateValue(Characteristic.StatusTampered.NOT_TAMPERED))
  }

  #setMotion(on: boolean): void {
    this.#accessory.getService(Service.MotionSensor)!.getCharacteristic(Characteristic.MotionDetected).updateValue(on)
  }

  #occupy(): void {
    const occupancy = this.#accessory.getService(Service.OccupancySensor)!.getCharacteristic(Characteristic.OccupancyDetected)
    occupancy.updateValue(Characteristic.OccupancyDetected.OCCUPANCY_DETECTED)
    this.#after('occupancy', this.#deps.settings.occupancyTimeoutMs, () =>
      occupancy.updateValue(Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED),
    )
  }

  // --- motion events switch ---------------------------------------------------------------------------------

  #eventsEnabled(): boolean {
    return !this.#deps.settings.motionSwitch || this.#deps.store.get(this.#info.mac)
  }

  #setEvents(on: boolean): void {
    this.#deps.store.set(this.#info.mac, on)
    if (on) return
    for (const key of [...this.#timers.keys()]) if (key !== 'tamper') this.#cancel(key)
    this.#setMotion(false)
    this.#accessory
      .getService(Service.OccupancySensor)!
      .getCharacteristic(Characteristic.OccupancyDetected)
      .updateValue(Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED)
    for (const type of SMART_TYPES) {
      this.#accessory.getServiceById(Service.MotionSensor, smartSubtype(type))?.getCharacteristic(Characteristic.MotionDetected).updateValue(false)
    }
  }

  // --- ambient light ----------------------------------------------------------------------------------------

  async #readLux(): Promise<number> {
    this.#throwIfFaulted()
    if (this.#lux && Date.now() - this.#lux.at < LUX_TTL_MS) return this.#lux.value
    this.#luxInFlight ??= this.#deps.source
      .lux(this.#info.id)
      .then((lux) => {
        this.#lux = { at: Date.now(), value: Math.max(MIN_LUX, lux) }
        return this.#lux.value
      })
      .finally(() => {
        this.#luxInFlight = undefined
      })
    try {
      return await this.#luxInFlight
    } catch (err) {
      this.#log.warn(`${this.#info.name}: ambient light read failed: ${errorMessage(err)}`)
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
  }

  // --- plumbing ---------------------------------------------------------------------------------------------

  /** Finds or creates the service, keeps its name current, and runs `setup` once when it is new. */
  #ensure(type: SensorService, subtype: string | undefined, name: string, setup: (service: Service) => void): void {
    let service = this.#find(type, subtype)
    if (!service) {
      service = subtype === undefined ? new type(name) : new type(name, subtype)
      this.#accessory.addService(service)
      setup(service)
    }
    service.updateCharacteristic(Characteristic.Name, name)
  }

  #find(type: SensorService, subtype: string | undefined): Service | undefined {
    return subtype === undefined ? this.#accessory.getService(type) : this.#accessory.getServiceById(type, subtype)
  }

  #drop(type: SensorService, subtype: string | undefined): void {
    const service = this.#find(type, subtype)
    if (!service) return
    this.#accessory.removeService(service)
    this.#cancel(subtype ?? 'unscoped')
  }

  #faultAware(characteristic: Characteristic): void {
    characteristic.onGet(() => {
      this.#throwIfFaulted()
      return characteristic.value
    })
  }

  #throwIfFaulted(): void {
    if (this.#deps.isFaulted()) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  #after(key: string, ms: number, fn: () => void): void {
    this.#cancel(key)
    const timer = setTimeout(() => {
      this.#timers.delete(key)
      fn()
    }, ms)
    timer.unref?.()
    this.#timers.set(key, timer)
  }

  #cancel(key: string): void {
    const timer = this.#timers.get(key)
    if (timer) clearTimeout(timer)
    this.#timers.delete(key)
  }
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
