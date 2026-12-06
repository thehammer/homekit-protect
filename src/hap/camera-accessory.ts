import {
  Accessory,
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  Categories,
  Characteristic,
  CameraController,
  H264Level,
  H264Profile,
  HAPStatus,
  HapStatusError,
  SRTPCryptoSuites,
  Service,
  uuid,
} from '@homebridge/hap-nodejs'
import type { CameraStreamingOptions } from '@homebridge/hap-nodejs'
import { ProtectStreamingDelegate } from '../media/stream-delegate.ts'
import type { StreamDelegateDeps, TranscodeBudget } from '../media/stream-delegate.ts'
import type { FfmpegRunner } from '../media/ffmpeg-runner.ts'
import type { PortAllocator } from '../media/ports.ts'
import type { SnapshotCache } from '../protect/snapshot-cache.ts'
import type { CameraInfo, Log, ProtectSource } from '../protect/types.ts'

export interface CameraAccessoryDeps {
  source: ProtectSource
  runner: FfmpegRunner
  ports: PortAllocator
  transcodes: TranscodeBudget
  snapshots: SnapshotCache
  options?: StreamDelegateDeps['options']
  log?: Log
}

/** B7: accessory identity derives from the device MAC, so renames and restarts keep Apple Home rooms and automations. */
export function cameraUuid(mac: string): string {
  return uuid.generate(`maisie-protect:camera:${mac.toUpperCase()}`)
}

const STREAMING_OPTIONS: CameraStreamingOptions = {
  supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
  video: {
    codec: {
      profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
      levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
    },
    resolutions: [
      [320, 180, 30],
      [320, 240, 15],
      [320, 240, 30],
      [480, 270, 30],
      [480, 360, 30],
      [640, 360, 30],
      [640, 480, 30],
      [1280, 720, 30],
      [1280, 960, 30],
      [1920, 1080, 30],
    ],
  },
  audio: {
    twoWayAudio: false,
    codecs: [
      { type: AudioStreamingCodecType.AAC_ELD, samplerate: AudioStreamingSamplerate.KHZ_16 },
      { type: AudioStreamingCodecType.AAC_ELD, samplerate: AudioStreamingSamplerate.KHZ_24 },
    ],
  },
}

export class CameraAccessory {
  readonly accessory: Accessory
  readonly delegate: ProtectStreamingDelegate
  #info: CameraInfo
  #protectFault = false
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
    controller = new CameraController({ delegate: this.delegate, streamingOptions: STREAMING_OPTIONS })
    this.accessory.configureController(controller)
    this.#controller = controller

    this.#writeInformation()
    this.#installFaultHandlers(controller)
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
    if (wasFaulted !== this.faulted) this.#announceFault()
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
  }
}
