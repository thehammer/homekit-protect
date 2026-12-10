import { Accessory, Categories, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { ChimeInfo, Log, ProtectSource } from '../protect/types.ts'
import { idSeed } from './identity.ts'

export const PLAY_SWITCH_RESET_MS = 1000
const DEFAULT_RESTORE_VOLUME = 50

/** B7: identity derives from the device MAC. */
export function chimeUuid(mac: string): string {
  return uuid.generate(idSeed('chime', mac.toUpperCase()))
}

/** A chime volume is an integer percentage; anything else never reaches Protect. */
export function parseChimeVolume(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
  }
  return value
}

export interface ChimeAccessoryDeps {
  source: ProtectSource
  log?: Log
}

/**
 * The UP Chime: a Lightbulb whose Brightness is the ring volume (On = audible), plus momentary switches that play the
 * ringtone and the buzzer. Writes go through the source's serial REST queue.
 */
export class ChimeAccessory {
  readonly accessory: Accessory
  readonly #deps: ChimeAccessoryDeps
  readonly #log: Log
  readonly #light: Service
  readonly #timers = new Set<NodeJS.Timeout>()
  #info: ChimeInfo
  #protectFault = false
  #lastAudible = DEFAULT_RESTORE_VOLUME

  constructor(info: ChimeInfo, deps: ChimeAccessoryDeps) {
    this.#info = info
    this.#deps = deps
    this.#log = deps.log ?? silentLog
    this.accessory = new Accessory(info.name, chimeUuid(info.mac))
    this.accessory.category = Categories.SPEAKER
    if (info.volume > 0) this.#lastAudible = info.volume

    this.#writeInformation()
    this.#light = this.accessory.addService(Service.Lightbulb, `${info.name} Volume`, 'volume')
    this.#light.setCharacteristic(Characteristic.Name, `${info.name} Volume`)
    this.#light.setCharacteristic(Characteristic.ConfiguredName, `${info.name} Volume`) // iOS shows this, not Name
    this.#wireLight()
    this.#addPlaySwitch('play-chime', 'Play Chime', 'speaker')
    this.#addPlaySwitch('play-buzzer', 'Play Buzzer', 'buzzer')
    this.#reflectVolume()
  }

  get info(): ChimeInfo {
    return this.#info
  }

  get faulted(): boolean {
    return this.#protectFault || !this.#info.isOnline
  }

  update(info: ChimeInfo): void {
    const wasFaulted = this.faulted
    this.#info = info
    if (info.volume > 0) this.#lastAudible = info.volume
    this.#writeInformation()
    this.#reflectVolume()
    if (wasFaulted !== this.faulted) this.#announceFault()
  }

  setProtectFault(fault: boolean): void {
    if (this.#protectFault === fault) return
    const wasFaulted = this.faulted
    this.#protectFault = fault
    if (wasFaulted !== this.faulted) this.#announceFault()
  }

  dispose(): void {
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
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

  #failure(): HapStatusError {
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  async #run(what: string, action: () => Promise<void>): Promise<void> {
    if (this.faulted) throw this.#failure()
    try {
      await action()
    } catch (err) {
      this.#log.warn(`${this.#info.name}: could not ${what}: ${errorMessage(err)}`)
      throw this.#failure()
    }
  }

  #wireLight(): void {
    const on = this.#light.getCharacteristic(Characteristic.On)
    const brightness = this.#light.getCharacteristic(Characteristic.Brightness)

    on.onGet(() => this.#read(on.value))
    brightness.onGet(() => this.#read(brightness.value))

    on.onSet(async (value) => {
      if (value) {
        if (this.#info.volume > 0) return // already audible: a Brightness write follows if the slider moved
        await this.#run('restore the volume', () => this.#deps.source.setChimeVolume(this.#info.id, this.#lastAudible))
      } else {
        await this.#run('mute', () => this.#deps.source.setChimeVolume(this.#info.id, 0))
      }
    })
    brightness.onSet(async (value) => {
      const volume = parseChimeVolume(value)
      await this.#run('set the volume', () => this.#deps.source.setChimeVolume(this.#info.id, volume))
    })
  }

  #read<T>(value: T): T {
    if (this.faulted) throw this.#failure()
    return value
  }

  #addPlaySwitch(subtype: string, name: string, sound: 'speaker' | 'buzzer'): void {
    const service = this.accessory.addService(Service.Switch, name, subtype)
    service.setCharacteristic(Characteristic.Name, name)
    service.setCharacteristic(Characteristic.ConfiguredName, name)
    const on = service.getCharacteristic(Characteristic.On)
    on.onGet(() => this.#read(false))
    on.onSet(async (value) => {
      if (!value) return
      await this.#run(`play the ${sound}`, () => this.#deps.source.playChime(this.#info.id, sound))
      // Momentary: HomeKit shows it fire and fall back.
      const timer = setTimeout(() => {
        this.#timers.delete(timer)
        on.updateValue(false)
      }, PLAY_SWITCH_RESET_MS)
      timer.unref()
      this.#timers.add(timer)
    })
  }

  #reflectVolume(): void {
    this.#light.updateCharacteristic(Characteristic.On, this.#info.volume > 0)
    this.#light.updateCharacteristic(Characteristic.Brightness, this.#info.volume)
  }

  #announceFault(): void {
    const chars = [
      this.#light.getCharacteristic(Characteristic.On),
      this.#light.getCharacteristic(Characteristic.Brightness),
    ]
    for (const characteristic of chars) {
      characteristic.updateValue(this.faulted ? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) : characteristic.value)
    }
  }
}
