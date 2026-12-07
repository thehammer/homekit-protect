import { Characteristic, HAPStatus, HapStatusError, Service } from '@homebridge/hap-nodejs'
import type { Accessory, DoorbellController } from '@homebridge/hap-nodejs'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, DoorbellMessage, Log, ProtectSource } from '../protect/types.ts'

/** Protect sends several packets for one press; HomeKit should see one ring. */
export const RING_DEBOUNCE_MS = 2000

export interface DoorbellDeps {
  source: ProtectSource
  isFaulted: () => boolean
  log?: Log
}

function messageSubtype(message: DoorbellMessage): string {
  return `message:${message.type}:${message.text}`
}

/** Custom messages are told apart by their text; the canned ones (DO_NOT_DISTURB, ...) by type alone. */
function sameMessage(a: DoorbellMessage, b: DoorbellMessage): boolean {
  return a.type === b.type && (a.type !== 'CUSTOM_MESSAGE' || a.text === b.text)
}

/**
 * What makes a camera a doorbell in HomeKit: the ring (via the controller's Doorbell service) and one Switch per LCD
 * message the G4 can show. On sets the message, Off clears it; the displayed state follows the realtime camera updates
 * (never the write), so a message set from the Protect app or by another switch shows up too.
 */
export class DoorbellFeatures {
  readonly #accessory: Accessory
  readonly #controller: DoorbellController
  readonly #deps: DoorbellDeps
  readonly #log: Log
  readonly #switches = new Map<string, { message: DoorbellMessage; service: Service }>()
  #info: CameraInfo
  #lastRing = Number.NEGATIVE_INFINITY

  constructor(accessory: Accessory, controller: DoorbellController, info: CameraInfo, deps: DoorbellDeps) {
    this.#accessory = accessory
    this.#controller = controller
    this.#info = info
    this.#deps = deps
    this.#log = deps.log ?? silentLog
  }

  /** One SINGLE_PRESS per press: a second ring within RING_DEBOUNCE_MS of the last accepted one is dropped. */
  ring(): void {
    const now = Date.now()
    if (now - this.#lastRing < RING_DEBOUNCE_MS) return
    this.#lastRing = now
    this.#controller.ringDoorbell()
  }

  /** Makes the message switches match `messages`. */
  setMessages(messages: DoorbellMessage[]): void {
    const wanted = new Map(messages.map((m) => [messageSubtype(m), m]))
    for (const [subtype, entry] of [...this.#switches]) {
      if (wanted.has(subtype)) continue
      this.#accessory.removeService(entry.service)
      this.#switches.delete(subtype)
    }
    for (const [subtype, message] of wanted) {
      if (!this.#switches.has(subtype)) this.#switches.set(subtype, { message, service: this.#addSwitch(subtype, message) })
    }
    this.#reflect()
  }

  /** The camera's LCD message changed (realtime packet): show it on exactly the matching switch. */
  reconcile(info: CameraInfo): void {
    this.#info = info
    this.#reflect()
  }

  faultCharacteristics(): Characteristic[] {
    return [...this.#switches.values()].map((entry) => entry.service.getCharacteristic(Characteristic.On))
  }

  #reflect(): void {
    for (const { message, service } of this.#switches.values()) {
      service.updateCharacteristic(Characteristic.On, this.#isShowing(message))
    }
  }

  #isShowing(message: DoorbellMessage): boolean {
    return this.#info.lcdMessage !== null && sameMessage(message, this.#info.lcdMessage)
  }

  #addSwitch(subtype: string, message: DoorbellMessage): Service {
    const service = this.#accessory.addService(Service.Switch, message.text, subtype)
    service.setCharacteristic(Characteristic.Name, message.text)
    const on = service.getCharacteristic(Characteristic.On)
    on.onGet(() => {
      if (this.#deps.isFaulted()) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      return this.#isShowing(message) // what Protect reports, not what HomeKit last wrote
    })
    on.onSet(async (value) => {
      try {
        await this.#deps.source.setLcdMessage(this.#info.id, value ? message : null)
      } catch (err) {
        this.#log.warn(`${this.#info.name}: could not ${value ? 'set' : 'clear'} doorbell message "${message.text}": ${errorMessage(err)}`)
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }
    })
    return service
  }
}
