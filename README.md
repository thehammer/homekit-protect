# @maisie/homekit-protect

A native HomeKit bridge for UniFi Protect. One HAP bridge ("Maisie Protect"), one pairing, every Protect camera
exposed as a HomeKit camera. Runs as its own container on Tokyo. This is a service, not a `PluginAction` plugin
(HomeKit is not a REST/AI/dashboard surface), so the Three Surfaces rule does not apply to it.

Status: **W3** (doorbell ring, doorbell message switches, UP Chime, two-way audio). W5 added liveview scenes and camera operating-mode controls; W4 the UP Sense window sensors; W2 all cameras, motion / occupancy / smart-detect sensors, realtime sync and cached snapshots; W1 the skeleton, pairing and the Loft live view.

## Runtime decisions

| | |
|---|---|
| Runtime | Node >= 22.20 (B1), not Bun. `node src/index.ts` runs the TypeScript directly (type stripping): no enums, no parameter properties, no `namespace`, `import type` for types, explicit `.ts` import extensions. |
| Tests | `node --test` (`npm test` in this directory). **Bun cannot import `@homebridge/hap-nodejs`**: it asserts that `chacha20-poly1305` is available from `crypto`, which Bun does not report. Per B1 this package therefore uses `node:test`, and its test files are named `*.node-test.ts` so the repo-wide `bun test` does not discover them. |
| HAP | `@homebridge/hap-nodejs` **2.3.1** (B3). homebridge 2.5.1 (latest) pins 2.3.1, and it is the newest stable 2.x; homebridge-unifi-protect itself does not pin hap-nodejs. Bump together with a re-run of the hardware checklist. |
| undici | **8.14.0**, exact-pinned as a direct dependency. `src/protect/gated-dispatcher.ts` (the login-safety choke point) imports it, so it must not rely on npm/bun hoisting it from `unifi-protect`. It must stay on the same major as the version `unifi-protect` pins, or the dispatcher API won't match; bump both together. |
| Protect protocol | `unifi-protect` 5.7.2 (B2), used only from `src/protect/source.ts`. |
| ffmpeg | `ffmpeg-for-homebridge` 2.2.2 (B4): static build with `libfdk_aac` (AAC-ELD). No NVENC; transcoding is CPU libx264, capped (B6). |

## Layout

```
src/index.ts                  wiring only (config, source, runner, signals)
src/app.ts                    startApp(): the testable main; never throws because of Protect trouble
src/config.ts                 Zod-validated env + /config/homekit-protect.json
src/health.ts                 GET /health
src/protect/types.ts          ProtectSource interface + domain types (the test boundary)
src/protect/source.ts         real ProtectSource over unifi-protect
src/protect/login-gate.ts     login safety (persisted, see below)
src/protect/gated-dispatcher.ts  undici interceptor that puts the gate in front of POST /api/auth/login
src/protect/queue.ts          concurrency-1 FIFO for our REST calls
src/protect/snapshot-cache.ts 15 s snapshot cache
src/protect/realtime.ts       unifi-protect realtime events -> domain ProtectUpdate (malformed events logged, never thrown)
src/hap/bridge.ts             bridge + reconcile (add / rename / remove cameras without a restart), applyUpdate()
src/hap/camera-accessory.ts   one camera: streaming controller + faults
src/hap/doorbell-accessory.ts ring (debounced) + LCD message switches for a doorbell camera
src/hap/chime-accessory.ts    UP Chime: volume Lightbulb + play switches
src/hap/camera-sensors.ts     motion, occupancy, smart-detect, motion switch, tamper, ambient light
src/hap/camera-controls.ts    opt-in recording-mode and status-light switches (W5)
src/hap/liveview-accessories.ts  liveview scenes: security system + switches (W5)
src/hap/motion-switch-store.ts  persisted "Motion Events" switch state (/data/motion-switch.json)
src/media/channel-select.ts   B6 channel choice (pure)
src/media/ffmpeg-args.ts      SRTP ffmpeg arguments (pure)
src/media/ffmpeg-runner.ts    spawn boundary (live views, plus one-shot convert for snapshot downscaling)
src/media/resolutions.ts      resolutions advertised to HomeKit per camera
src/media/snapshot.ts         one snapshot fetch; ffmpeg downscale only if Protect ignored the size
src/media/stream-delegate.ts  HAP CameraStreamingDelegate
src/media/talkback.ts         two-way audio relay: UDP return port -> ffmpeg (AAC-ELD decode) -> Protect talkback channel
src/media/ports.ts            UDP return-port allocator
```

## UDM login safety

The UDM Pro allows roughly 2 logins per 10-15 minutes and a failed one resets the window. `unifi-protect` 5.7.2
logs in on `connect()` **and silently re-logs in whenever any request meets a 401** (`AuthSession.reauthenticate`,
wired as the transport's `onUnauthorized`; it cannot be disabled). Every login is a `POST /api/auth/login` on the
undici dispatcher we inject, so `LoginGate` sits in that dispatcher: it decides about the first login and every
automatic re-login alike.

* after a failed attempt (or one that never settled, i.e. a crash mid-login): nothing for 30 minutes
* at most 2 attempts in any rolling 30 minutes, whatever the outcome
* one attempt in flight at a time
* state persists in `/data/login-state.json`, so a restarting container cannot become a login loop
* an attempt that never reached the controller (`ECONNREFUSED`, `ENOTFOUND`, `EHOSTUNREACH`, `ENETUNREACH`) is
  forgotten rather than counted, so a UDM reboot does not cost 30 minutes of cooldown
* the dispatcher uses one connection, which serialises the library's own REST calls (bootstrap refresh etc.);
  our calls go through `SerialQueue` as well. There is no `Promise.all` in `src/` (enforced by a test).
* when Protect is unavailable the process stays up: accessories read as "No Response", `/health` reports
  `protect: "cooldown" | "auth_failed" | "unreachable"`, bootstrap is retried (30 s; after the cooldown; 6 h for bad
  credentials). The last known camera list is cached in `/data/cameras.json` so a restart while the UDM is down
  still publishes the bridge with faulted cameras.

Never run this service against the real UDM from a laptop; tests use a mock `ProtectSource`.

## Configuration

Environment (see `.env.example`): `PROTECT_HOST`, `HOMEKIT_PROTECT_USERNAME`, `HOMEKIT_PROTECT_PASSWORD`,
`PROTECT_VERIFY_TLS` (default false: the UDM certificate is self-signed on the LAN), `HOMEKIT_PIN` (`XXX-XX-XXX`),
`HOMEKIT_USERNAME` (bridge id, MAC style), `HOMEKIT_PORT` (51830), `HOMEKIT_BIND` (LAN IP), `HEALTH_PORT` (5057),
`DATA_DIR` (`/data`).

`config/homekit-protect.json` (mounted read-only): `enabledDevices` (camera names, MACs or Protect ids; empty/absent
exposes everything, which is the W2 default), `cameras.<name>.{hidden,maxWidth,forceTranscode,motionSwitch,recordingSwitches,statusLightSwitch}`,
`liveviewPrefix` (default `Protect-`), `sceneOnMode` (`detections` default, or `always`),
`maxTranscodes` (default 2), `motionSwitch` (default false), `motionResetSeconds` (default 30),
`occupancyTimeoutSeconds` (default 300).

## Services per camera (W2)

| Service | When | Driven by |
|---|---|---|
| MotionSensor ("<camera> Motion") | always | realtime `motionDetected` / `isMotionDetected` patches; clears when Protect says motion ended, or `motionResetSeconds` after the last event |
| OccupancySensor | always | occupied on any motion or smart detect, clears `occupancyTimeoutSeconds` after the last one |
| MotionSensor `smartDetect.<type>` | per type in `featureFlags.smartDetectTypes` that is person, vehicle, animal or package | realtime `smartDetect`; clears `motionResetSeconds` after the last event |
| Switch "Motion Events" | `motionSwitch` on (global or per camera) | off = motion, smart and occupancy events are ignored; persisted per MAC |
| `StatusTampered` on the motion sensor | `featureFlags.hasTamperDetection` | realtime `tamperDetected`; clears after 60 s |
| LightSensor | `featureFlags.hasLuxCheck` | on-demand `camera.lux()` through the REST queue, cached 60 s |

A rename in Protect changes the HomeKit names but not the accessory UUID (derived from the MAC). Cameras added to or
removed from Protect appear and disappear without a restart. An offline camera (or Protect being unavailable) makes every
sensor read fail with a communication error, which the Home app shows as "No Response".

## Services per UP Sense (W4)

One accessory per sensor in bootstrap (`src/hap/sensor-accessory.ts`), UUID from the MAC. Values come from bootstrap,
then a realtime `devicePatched` for the sensor (mapped to a full-state `sensor` update; patches that change nothing we
expose are dropped).

| Service | When | Driven by |
|---|---|---|
| ContactSensor | always | `isOpened` (open = `CONTACT_NOT_DETECTED`; no report yet = closed) |
| `StatusTampered` on the contact sensor | always | a new `tamperingDetectedAt`; clears after 60 s; an old tamper at startup is ignored |
| TemperatureSensor | always | `stats.temperature.value` (deg C, clamped -270..100) |
| HumiditySensor | always | `stats.humidity.value` (clamped 0..100) |
| LightSensor | always | `stats.light.value` (lux, clamped 0.0001..100000) |
| Battery | always | `batteryStatus.percentage` -> BatteryLevel; `batteryStatus.isLow` -> StatusLowBattery; not chargeable |
| MotionSensor | `motionSettings.isEnabled` | `isMotionDetected`; added/removed live as the setting changes |

No reading from Protect (`null`) keeps the last value. An offline sensor, or Protect being unavailable, fails every read
with a communication error ("No Response"). Sensors are in the offline cache (`cameras.json`) so a restart while Protect
is down still publishes them. `enabledDevices` / `cameras.*` config filter cameras only; sensors are always exposed.
## Liveview scenes and camera controls (W5)

**Q3 is unanswered; option (a) is implemented**: the convention lives in Protect, as in homebridge-unifi-protect.
Liveviews named `Protect-Away`, `Protect-Home`, `Protect-Night`, `Protect-Off` become ONE "Protect" security system;
any other `Protect-<Name>` becomes a switch named `Protect-<Name>` (accessory name is the full liveview name).
Liveviews without the prefix ("Default", "Back Yard") are ignored. To pick a different prefix, set `liveviewPrefix`;
option (b) (an explicit name -> scene mapping in the config file) is not built.

| You do in Home | Written to Protect (one PATCH per camera, in order) |
|---|---|
| Security system -> Away / Home / Night | `recordingSettings.mode = sceneOnMode` on the cameras of that liveview only (cameras already there are skipped) |
| Security system -> Off | `mode = never` on the cameras of every state liveview |
| Scene switch on / off | `sceneOnMode` / `never` on that liveview's cameras |

* The first failed PATCH stops the sequence (remaining cameras are left alone) and the scene reports a fault
  (`StatusFault` on the security system, "No Response" on a switch) until a later write succeeds or Protect shows the
  requested state. Scenes never write while Protect is unavailable.
* Shown state comes from the cameras' realtime config, never from the request: a scene is "on" when every camera in its
  liveview records (`mode != never`).
* Liveviews added, renamed or removed in Protect reconcile live. Writes need a Protect role that can edit cameras (Q1:
  Full Management).
* Per camera, opt in with `cameras.<name>.recordingSwitches` (three exclusive switches: Always / Detections / Never) and
  `statusLightSwitch`. Both default off because they write to Protect.

## Assumptions and open measurements (W2)

* **Q2 (G5 Pro codec)** is unanswered: B6 handles either answer automatically (H.264 medium channel by copy; HEVC
  transcodes, max 2). Confirm in `/api/protect/cameras` before the budget run.
* **Fast start (keyframe buffer)** is deliberately not built: it is conditional on a measured median time-to-first-frame
  above 3 s on 1080p cameras, which needs the real hardware run. Record the numbers from the runbook here; if they miss,
  the follow-up is `src/media/keyframe-buffer.ts` over the `unifi-protect` livestream API.
* Services are created from the camera's feature flags when its accessory is built and re-evaluated whenever Protect
  reports a change; advertised stream resolutions are fixed when the accessory is built (a restart picks up channel changes).

## Attribution

`src/media/ffmpeg-args.ts` follows the RTP/SRTP argument shape used by homebridge-unifi-protect
(ISC, hjdhjd, v8.5.1). No code is copied from homebridge-plugin-utils (B5).

## Doorbell, chime and two-way audio (W3)

* **Ring.** A camera with `featureFlags.isDoorbell` (Front Door, G4 Doorbell) is built with hap-nodejs' `DoorbellController`
  (Doorbell service as primary, plus the usual streaming service). A realtime `doorbellRing` becomes one
  `ProgrammableSwitchEvent` SINGLE_PRESS; further rings within 2 s are dropped (`RING_DEBOUNCE_MS`).
* **Doorbell messages.** One Switch per LCD message in `nvr.doorbellSettings.allMessages` ("Do not disturb", "Leave package
  at door", custom ones). On sets the message (one queued `camera.update({ lcdMessage })`), Off clears it
  (`lcdMessage: {}`). The switches show what Protect reports (the next realtime packet), not what was written.
* **Chime.** One accessory per UP Chime: a Lightbulb whose Brightness is the ring volume 0-100 (On = volume > 0; turning it
  on restores the last non-zero volume, default 50) and two momentary Switches, "Play Chime" (ringtone) and "Play Buzzer".
  Volume is written to the chime's `volume` and to every `ringSettings` entry, since Protect plays a doorbell's ring at the
  per-camera setting.
* **Two-way audio.** Advertised only for cameras with `featureFlags.hasSpeaker` (Loft, Hiro's Room, Front Door). The Home
  app's AAC-ELD arrives on the audio return port we announce. `TalkbackRelay` accepts only RTP version 2 datagrams from
  the controller address of that session (anything else on the LAN cannot open a talkback channel), drops the RTCP
  multiplexed on that port,
  and on the first RTP packet opens the Protect talkback channel (`camera.talkback({ audio: 'aac' })`) and an ffmpeg that
  reads an SDP on stdin (libfdk_aac decode), encodes ADTS AAC at the camera's talkback rate and pipes it to the channel.
  Nothing is opened until the user speaks. It never retries; when Protect is down it ends quietly (ffmpeg killed, socket and
  ports released) and the live view keeps playing. There is no echo cancellation.
