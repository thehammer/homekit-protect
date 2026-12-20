import {
  Accessory,
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  Categories,
  Characteristic,
  CameraController,
  DoorbellController,
  H264Level,
  H264Profile,
  HAPStatus,
  HapStatusError,
  SRTPCryptoSuites,
  Service,
  uuid,
} from '@homebridge/hap-nodejs'
import type { CameraStreamingOptions } from '@homebridge/hap-nodejs'
import { advertisedResolutions } from '../media/resolutions.ts'
import { ProtectStreamingDelegate } from '../media/stream-delegate.ts'
import type { StreamDelegateDeps, TranscodeBudget } from '../media/stream-delegate.ts'
import type { FfmpegRunner } from '../media/ffmpeg-runner.ts'
import type { PortAllocator } from '../media/ports.ts'
import type { SnapshotCache } from '../protect/snapshot-cache.ts'
import type { CameraInfo, DoorbellMessage, Log, ProtectSource, ProtectUpdate } from '../protect/types.ts'
import { CameraControls } from './camera-controls.ts'
import type { ControlSettings } from './camera-controls.ts'
import { CameraSensors } from './camera-sensors.ts'
import { DoorbellFeatures } from './doorbell-accessory.ts'
import type { SensorSettings } from './camera-sensors.ts'
import type { MotionSwitchStore } from './motion-switch-store.ts'
import { idSeed } from './identity.ts'

export interface CameraAccessoryDeps {
  source: ProtectSource
  runner: FfmpegRunner
  ports: PortAllocator
  transcodes: TranscodeBudget
  snapshots: SnapshotCache
  motionSwitchStore: MotionSwitchStore
  sensorSettings: SensorSettings
  controlSettings: ControlSettings
  options?: StreamDelegateDeps['options']
  createUdpSocket?: StreamDelegateDeps['createUdpSocket']
  log?: Log
}

/** B7: accessory identity derives from the device MAC, so renames and restarts keep Apple Home rooms and automations. */
export function cameraUuid(mac: string): string {
  return uuid.generate(idSeed('camera', mac.toUpperCase()))
}

/** Resolutions follow the camera's own channels (a G4 Doorbell's 1600x1200 is offered); fixed when the accessory is built. */
function streamingOptions(info: CameraInfo, maxWidth: number | undefined, mainProfileOnly = false): CameraStreamingOptions {
  return {
    supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
    video: {
      codec: {
        profiles: mainProfileOnly ? [H264Profile.MAIN] : [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
        levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
      },
      resolutions: advertisedResolutions(info, { ...(maxWidth !== undefined && { maxWidth }), ...(mainProfileOnly && { wholeMacroblocksOnly: true }) }),
    },
    audio: {
      twoWayAudio: info.hasSpeaker, // the speaker is what makes talkback possible (bootstrap featureFlags.hasSpeaker)
      codecs: [
        { type: AudioStreamingCodecType.AAC_ELD, samplerate: AudioStreamingSamplerate.KHZ_16 },
        { type: AudioStreamingCodecType.AAC_ELD, samplerate: AudioStreamingSamplerate.KHZ_24 },
      ],
    },
  }
}

export class CameraAccessory {
  readonly accessory: Accessory
  readonly delegate: ProtectStreamingDelegate
  #info: CameraInfo
  #protectFault = false
  readonly #sensors: CameraSensors
  readonly #controls: CameraControls
  readonly #doorbell: DoorbellFeatures | undefined
  #controller: CameraController | undefined

  constructor(info: CameraInfo, deps: CameraAccessoryDeps) {
    this.#info = info
    this.accessory = new Accessory(info.name, cameraUuid(info.mac))
    this.accessory.category = Categories.IP_CAMERA

    let controller: CameraController | undefined
    this.delegate = new ProtectStreamingDelegate({
      ...deps,
      camera: () => this.#info,
      onUnexpectedStop: (sessionId) => controller?.forceStopStreamingSession(sessionId),
    })
    const controllerOptions = { delegate: this.delegate, streamingOptions: streamingOptions(info, deps.options?.maxWidth, deps.options?.mainProfileOnly) }
    // A doorbell is a camera with a Doorbell service (the ring) as well; whether it is one is fixed when the accessory is built.
    const doorbellController = info.isDoorbell ? new DoorbellController(controllerOptions) : undefined
    controller = doorbellController ?? new CameraController(controllerOptions)
    this.accessory.configureController(controller)
    this.#controller = controller

    this.#writeInformation()
    this.#installFaultHandlers(controller)
    this.#sensors = new CameraSensors(this.accessory, info, {
      source: deps.source,
      store: deps.motionSwitchStore,
      settings: deps.sensorSettings,
      isFaulted: () => this.faulted,
      ...(deps.log !== undefined && { log: deps.log }),
    })
    this.#controls = new CameraControls(this.accessory, info, {
      source: deps.source,
      settings: deps.controlSettings,
      isFaulted: () => this.faulted,
      ...(deps.log !== undefined && { log: deps.log }),
    })
    if (doorbellController) {
      this.#doorbell = new DoorbellFeatures(this.accessory, doorbellController, info, {
        source: deps.source,
        isFaulted: () => this.faulted,
        ...(deps.log !== undefined && { log: deps.log }),
      })
    }
  }

  get info(): CameraInfo {
    return this.#info
  }

  get faulted(): boolean {
    return this.#protectFault || !this.#info.isOnline
  }

  update(info: CameraInfo): void {
    const wasFaulted = this.faulted
    this.#info = info
    this.#writeInformation()
    this.#sensors.reconcile(info)
    this.#controls.reconcile(info)
    this.#doorbell?.reconcile(info)
    if (wasFaulted !== this.faulted) this.#announceFault()
  }

  /** Routes a realtime ring to the doorbell and motion / smart-detect / tamper updates to the sensors. */
  applyEvent(update: ProtectUpdate): void {
    if (update.kind === 'ring') this.#doorbell?.ring() // a ring is valid even while Protect is faulted: it came from Protect
    else this.#sensors.apply(update)
  }

  /** The doorbell messages Protect offers; no-op on a camera that is not a doorbell. */
  setDoorbellMessages(messages: DoorbellMessage[]): void {
    this.#doorbell?.setMessages(messages)
  }

  /** Stops timers and live streams; call before the accessory leaves the bridge. */
  dispose(): void {
    this.#sensors.dispose()
    this.delegate.stopAll()
  }

  setProtectFault(fault: boolean): void {
    if (this.#protectFault === fault) return
    const wasFaulted = this.faulted
    this.#protectFault = fault
    if (wasFaulted !== this.faulted) this.#announceFault()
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

  /** "No Response" in the Home app is a read of the stream-management service failing with a communication error. */
  #installFaultHandlers(controller: CameraController): void {
    for (const management of controller.streamManagements) {
      const status = management.service.getCharacteristic(Characteristic.StreamingStatus)
      status.onGet(() => {
        if (this.faulted) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        return status.value
      })
    }
  }

  #announceFault(): void {
    for (const management of this.#controller?.streamManagements ?? []) {
      const status = management.service.getCharacteristic(Characteristic.StreamingStatus)
      // Pushes the error (or, on recovery, the current value) to subscribed Home app clients.
      status.updateValue(this.faulted ? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) : status.value)
    }
    for (const characteristic of [
      ...this.#sensors.faultCharacteristics(),
      ...this.#controls.faultCharacteristics(),
      ...(this.#doorbell?.faultCharacteristics() ?? []),
    ]) {
      characteristic.updateValue(this.faulted ? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) : characteristic.value)
    }
  }
}
