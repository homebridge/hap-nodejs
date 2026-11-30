# Upgrading a Camera Plugin to HAP-NodeJS 2.4

HAP-NodeJS 2.4 adds the camera features Apple introduced with iOS 27, which Apple calls HKSV3 internally: live video in tiers, views from away over WebRTC, and recordings the camera uploads itself. What those are, and how a home hub behaves around them, is written up in [HomeKit Cameras in iOS 27](HKSV3Protocol.md). This guide is the other half: what changed in the library, and what a plugin author does about it.

Two terms come up throughout. A camera in the **modern form** is a camera set up for iOS 27 and later, with those features. A camera in the **legacy form** is a camera set up the way it always has been. A plugin chooses the form for each camera.

## The Short Version

Moving a camera to the modern form means writing less code, not more. The library now does most of the work a camera plugin used to carry.

**What you provide:**

- **A description of the camera**: the video sizes and bitrates it offers.
- **A video stream for each of those**: fragmented MP4, with HEVC video and Opus audio, handed to the library as it arrives. `ffmpeg` writes it with two options, and a third states when each picture was taken.
- **A snapshot function** that answers a JPEG.
- **Motion**, reported with one call.
- **Optionally, somewhere to send a visitor's voice**, if the camera has a speaker.

**What you no longer write:**

- **Stream negotiation.** No `prepareStream`, no ports, no SRTP keys, no session for each viewer. The library runs every session, at home and from away.
- **A process for each viewer.** Each of the camera's streams runs once, however many people are watching it.
- **Recording.** No recording delegate, no prebuffer of your own, no fragments to cut. The library keeps the recent video, or for a camera that can't keep its stream open starts the stream when a hub asks, hands a hub what it asks for, and encrypts and uploads each clip.
- **Mute, session limits and requests for a fresh picture.** The library handles each.
- **Shutdown code.** You register what you start, and the library releases it when it's no longer needed.

Most of a camera plugin's streaming and recording code goes away. What's left is the part only you can do: getting video out of your camera.

And nothing forces the move. A camera in the legacy form keeps working as it does today.

## Who Needs To Do What

- **Your plugin has no camera.** Check the Node.js version below. Two other items in [What Changed For Every Plugin](#what-changed-for-every-plugin) can reach you, and both are rare: a `Characteristic` subclass that declares a name the class now uses, and a `DataStreamServer` used after it's destroyed.
- **Your plugin has a camera and you want it to keep working as it does.** Read [What Changed For Every Plugin](#what-changed-for-every-plugin). It's a short list, and most plugins will find nothing in it that touches them.
- **You want the iOS 27 features.** Read the whole guide. A camera takes the modern form by stating a new block of options, and that camera then streams and records through the library.

## What Changed For Every Plugin

### Requirements

- **Node.js `^22.20.0 || ^24 || ^26`.** The floor was `^22.12.0`. Node 22.12 through 22.19 are now outside the supported range.
- **A new dependency, `werift`.** It's the WebRTC stack behind views from away. It installs with the library for everyone and is loaded only when a camera in the new form is built. A plugin without one never loads it.

### Changes You Can Meet At Compile Time

No name the library exported in 2.3.1 was removed or renamed. A few declared shapes changed, and TypeScript will tell you if one of them reaches your code.

- **`CameraControllerOptions` is now a union** of two forms, `CameraControllerLegacyOptions` and `CameraControllerCapabilitiesOptions`. Building a controller from an object literal compiles as before. What stops compiling is an interface that `extends` it, a class that `implements` it, and a read of a member through a value typed as the union, such as `options.streamingOptions.video`. Type such a value as `CameraControllerLegacyOptions` and it compiles again.
- **`RTPStreamManagement.setupEndpointsResponse` is gone.** The answer to Setup Endpoints is now served to the connection that asked and is never stored.
- **`RecordingManagement.options` is optional**, and so are five fields of `RecordingManagementState`: `recordingActive`, `recordingAudioActive`, `eventSnapshotsActive`, `homeKitCameraActive` and `periodicSnapshotsActive`. A read of one into a plain `boolean`, or of `recordingManagement.options.prebufferLength`, needs a check first.
- **`CameraRecordingDelegate.handleRecordingStreamRequest` returns `AsyncIterable<RecordingPacket>`**, where it returned `AsyncGenerator<RecordingPacket>`. A delegate you implement is unaffected. Code that calls `.next()` or `.return()` on the result is.
- **`CameraControllerEvents` has more members.** A `switch` that proves it covers every event needs the new ones.
- **`CameraController` has new members**: `recordingAllowed`, `streamingAllowed`, `latestKeyframe`, `updateMotionDetected`, `updateSourceState` and `handleAccessoryContext`. A subclass that declares one of those names, `motionSensorRequired`, or a name the class now keeps privately, such as `snapshot` or `streaming`, stops compiling.
- **`CharacteristicProps` gains `transient` and `sensitive`, and `Characteristic` gains `releaseTransientAnswers`.** A subclass that declares that name stops compiling.

### Changes To A Camera At Run Time

These apply to a camera set up exactly as it was in 2.3.1.

- **A controller with no `delegate` or no `streamingOptions` throws when it's constructed**, and so does a `recording` given without its `options`. In 2.3.1 and earlier these were assigned unchecked. TypeScript already refused them. This reaches JavaScript callers alone.
- **`microphone-change` and `speaker-change` no longer go through `emit`.** Listeners added with `on` hear them as before, each called in turn and guarded: one that throws doesn't stop the next. A subclass that overrides `emit`, or a test that spies on it, no longer sees these two events.
- **A recording delegate can hear `updateRecordingActive` at more moments**: when the camera finishes restoring its saved state with a value that differs from the stored one, before the first recording if it hasn't been told yet, and when the value changes by something other than a write. The configuration is still handed over before it.
- **Setup Endpoints keeps no value.** `characteristic.value` reads nothing for it, and a serialized accessory stores `null` there. A hub's write and read are served as before.
- **A snapshot handler whose promise rejects fails its snapshot at once.** In 2.3.1 and earlier the rejection went unhandled and the request waited out its 25 seconds. The warning at 8 seconds and the failure at 25 are unchanged.

One more applies wherever a HomeKit Data Stream is used, a remote with Siri as much as a camera:

- **A destroyed `DataStreamServer` stays destroyed.** A later `prepareSession` is answered with the error `The data stream server was destroyed.`, which is also the error now given to a session that was waiting when the server was destroyed.

## The Two Forms Of A Camera

A camera is now set up in one of two forms, and the options you hand `CameraController` decide which.

- **The legacy form** is the camera you already have: a streaming delegate that negotiates SRTP, and for HomeKit Secure Video a recording delegate that hands a hub fragments. Nothing about it is deprecated.
- **The modern form** is a camera that states a `cameraCapabilities` block. It offers its video in tiers, answers views from away over WebRTC, and uploads its own recordings. It's for a home on iOS 27 or later.

A camera is one or the other, never both. The two forms publish different services, and a controller picks its stream by what it finds. A camera that published both would be shown through whichever stream services carry the lower instance IDs, which is rarely the one you'd choose. The types refuse a mix, and so does the constructor.

Two things decide whether a camera can take the modern form:

- **It hands you HEVC video and Opus audio.** The modern form advertises nothing else. A camera that can only produce H.264 stays in the legacy form.
- **Its home is on iOS 27 or later.** The services behind the modern form are an iOS 27 feature.

## Moving A Camera To The Modern Form

### What Replaces What

| In the legacy form                                                          | In the modern form                                                                                                                                                                          |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegate.prepareStream` and `handleStreamRequest`                          | `cameraCapabilities.streaming.delegate.tierDemandStarted`. The library owns the sessions, ports, keys and SRTP.                                                                             |
| `delegate.handleSnapshotRequest(request, callback)`                         | `cameraCapabilities.snapshot(request, signal)`, which answers a promise.                                                                                                                    |
| `streamingOptions`, with its resolutions, codecs and crypto suites          | `cameraCapabilities.videoSensors`, each with its `tiers` and `audio`.                                                                                                                       |
| `cameraStreamCount`                                                         | `streaming.maxSessions`, 5 by default, and `webrtc.maxSessions`, 6 by default.                                                                                                              |
| `recording.options` and `recording.delegate`                                | `cameraCapabilities.recording`, with `sensorUUID` and `tierId` naming the tier recorded, `mode`, `prebuffer` and `shouldRecord`. The library builds every recording and uploads every clip. |
| `sensors.motion`, optional                                                  | `sensors.motion`, required unless the camera is a doorbell, since a hub starts a recording at motion.                                                                                       |
| Muting your own streams on `microphone-change` and `speaker-change`         | Nothing. The library applies mute itself.                                                                                                                                                   |
| `controller.streamManagements` and `controller.recordingManagement.options` | Empty and `undefined`. A modern camera has no legacy stream or recording options to read.                                                                                                   |

### State The Camera

A camera describes each of its video sensors once: its size, its tiers and its sound. Everything else the library fills in.

The new types, `TierStream` and `MultiTierStreamingDelegate` among them, come from `@homebridge/hap-nodejs` with `import type`. Homebridge doesn't re-export them. Values, such as `CameraSensorIntent`, are reached through `api.hap` as always.

```ts
const camera = new hap.CameraController({
  cameraCapabilities: {
    snapshot: async (request, signal): Promise<Buffer> => await device.snapshot(request, { signal }),
    streaming: { delegate },
    videoSensors: [{
      audio: { bitrate: 24 },
      dimensions: { height: 2160, width: 3840 },
      intent: hap.CameraSensorIntent.MAIN,
      tiers: [
        { bitrate: 4500, frameRate: 30, height: 2160, id: 1, quality: hap.CameraVideoQuality.HIGH, width: 3840 },
        { bitrate: 768, frameRate: 30, height: 720, id: 2, quality: hap.CameraVideoQuality.MEDIUM, width: 1280 },
        { bitrate: 180, frameRate: 15, height: 360, id: 3, quality: hap.CameraVideoQuality.LOW, width: 640 },
      ],
      uuid: hap.uuid.generate(device.mac),
    }],
  },
  sensors: { motion: true },
})
```

- **A sensor's `uuid`** must be a UUID and must stay the same across restarts. Derive it from something that identifies the device.
- **A tier** is one encoding of the sensor's picture: `id`, `width`, `height`, `frameRate`, `bitrate` in kbps and `quality`. Apple's guide asks for three, and its highest bitrates are 5000 kbps for 4K, 3000 for 2K, 1800 for 1080p, 800 for 720p and 190 for 360p and 240p. `peakBitrate` defaults to that maximum, or to the tier's `bitrate` when the tier is above it or its size isn't listed.
- **The recorded tier** is the one `recording` names by its `sensorUUID` and `tierId`. Leave them out and it's the first sensor's best tier.
- **A tier runs on demand or all the time, and the choice is yours.** By default the library asks for a tier's stream when its first viewer arrives and ends it when the last one leaves, and the stream runs only while someone is watching. Mark a tier `keepRunning: true` and the library keeps it running whenever streaming is allowed. A view of it then opens at once, from pictures the library already holds, at the cost of a stream that never stops. A camera that records with a prebuffer keeps its recorded tier running whenever recording is allowed, marked or not, and a camera that records on demand runs it from a hub's open.
- **Start with tiers on demand.** Leave `keepRunning` off at first. See how quickly views open at home and from away, and only then decide whether any tier is worth keeping on all the time. A tier that never stops puts load on the camera or its controller and on the network around the clock, and on your processor too if you encode it yourself. Most cameras don't need that for every tier.
- **The order of `videoSensors` matters.** The first is the one a controller shows and the one snapshots are asked for.
- **The library copies your sensors and tiers.** Changing them afterwards changes nothing. Your delegate and your functions are kept as they are.

A mistake in the block throws a `TypeError` from the constructor, whose sentence names the sensor and, for most mistakes, the member or tier at fault. A sensor's `intent` and a tier's `quality` must each be a member of its set: a value outside it, or one a JavaScript caller leaves out, is refused the same way. Falling below one of Apple's minimums, such as fewer than three tiers, is only a debug event unless you set `strict: true`, which turns the first one into a throw.

### The New Sets Are Constant Objects

`CameraSensorIntent`, `CameraVideoQuality` and `CameraZoneApplicationMethod` aren't enums. Each is a plain object of names and numbers, with a type of the same name. You use one as you'd use an enum, `hap.CameraVideoQuality.HIGH` as a value and `CameraVideoQuality` as a type, and four things differ:

- **No name from a number.** `hap.CameraVideoQuality[2]` is `undefined`, where an enum answers `'HIGH'`. TypeScript refuses the lookup. Plain JavaScript reads `undefined` and says nothing.
- **Walking the set gives one direction.** `Object.values` lists the numbers alone and `Object.keys` the names alone, where a numeric enum lists both in each.
- **A computed number needs a member or a cast.** `const quality: CameraVideoQuality = n` compiles against an enum and is refused here.
- **Two sets with the same numbers aren't told apart.** Another set's member with the same number is accepted where one of these is expected. Between two enums the compiler refuses that.

One rarer case: a member used as a type is written `typeof hap.CameraSensorIntent.MAIN`.

This is the form every set of named constants takes from 2.4 on. A constant object is plain JavaScript, with nothing generated for it at build time, and its type is exactly the set of its values. The enums the library has already released stay enums through 2.x, because changing their kind would break the plugins that use them. The project intends to move them to this form in the next major version.

### Feed Each Tier

`tierDemandStarted` is called when a tier gains its first consumer, and the stream's `reason` says who asked: `'view'` when a viewer did, `'recording'` when a hub's recording did on a camera that records on demand, and `'keepRunning'` when nobody did and the library keeps the stream running. You start the tier's video, from an encoder or straight from the camera, and write its bytes to the stream you're handed.

```ts
const delegate: MultiTierStreamingDelegate = {
  tierDemandStarted: (stream: TierStream): void => {
    const encoder = stream.use(spawn('ffmpeg', argsFor(stream.tier)))

    encoder.on('error', (error: Error) => stream.fail(error.message))
    encoder.on('exit', (code, signal) => stream.fail(`The encoder ended with ${signal ?? `code ${code}`}.`))
    encoder.stdout.on('data', (chunk: Buffer) => stream.write(chunk))
  },
}
```

- **The stream is fragmented MP4**: an initialization segment, then fragments in the `default_base_moof` layout. The picture is the first video track, HEVC under `hvc1` or `hev1`. The sound is the first Opus track. From ffmpeg that's `-movflags empty_moov+default_base_moof` with `-frag_duration`. Fragments without `default_base_moof` fail the tier.
- **State when your pictures were taken, if your source knows.** A `prft` box in front of a fragment states the wall clock of that fragment, and a recording is stamped from it. A stream that states its times carries one in front of every fragment. Without them the library stamps each picture with the moment it arrived, which is right for a live source. From ffmpeg that's `-write_prft wallclock`. Don't use `-write_prft pts`: it states the stream's own times as a date in 1970, and every recording is dated there. The library dates a recording by a stated time as it stands. Keeping that clock true is yours. The library reads a stated time against its own clock for one thing only: to tell an on-demand recording's lead-up from live video, as [Recording](#recording) explains. A stream stated behind the computer's clock holds its live video back from the viewers of an on-demand recording's start for up to 10 seconds, and then until its next keyframe.
- **Short fragments mean a short delay.** The library sends a fragment once its last byte arrives, which makes the fragment's length the delay a viewer sees. One frame per fragment is the shortest.
- **Register what you start.** `stream.use(value)` takes anything with `[Symbol.dispose]` or `[Symbol.asyncDispose]`, a child process among them, and `stream.defer(fn)` takes a function. The library releases every registration once, when the tier loses its last consumer, and whenever the camera goes out of service. You write no shutdown code.
- **A start may be asynchronous.** It's handed an abort `signal` as its second argument. Return a promise and hand that signal to what you await. A start that hasn't settled in 30 seconds is withdrawn. A rejection refuses the demand.
- **`stream.discontinuity()`** marks a restart of your source, at a reconnect. **`stream.fail(reason)`** ends the tier for everyone on it and raises one problem.
- **Report an encoder that dies.** Fail the tier when your encoder exits, as the example does. An exit you report ends the tier at once. The library also catches an encoder that stops writing without exiting: a stream that hands over no picture for 10 seconds, or no first picture within 30 seconds of your start settling, fails the tier as `stream.fail` does, whoever is on it. Sound alone doesn't count. The library raises one problem for that silence, and it asks again for a tier it keeps running. A view that was open on the tier can keep showing its last picture until it's closed, and the next view starts fresh. A failure reported after the library has ended the stream does nothing, which makes the exit its own shutdown causes harmless. A signal that stops your process can reach your encoder too, and its exit can then come before the library has ended the stream: once your own stop has begun, don't fail the tier for an exit, as the example does.
- **`stream.tier.sound`** says whether this tier's stream must carry sound. Read it at each start.
- **Stay within the tier's bitrates.** A heavier stream is accepted, never refused, but a view of it can start rough.

### ffmpeg Recipes

If ffmpeg produces a tier's stream, its arguments are three parts put together: what happens to the video, what happens to the sound, and an output part that never changes. Every part below was run with the ffmpeg that `ffmpeg-for-homebridge` ships, and its output read by the library's own stream reader.

**The output part** is the same for every tier:

```sh
-f mp4 -movflags empty_moov+default_base_moof -frag_duration 33333 pipe:1
```

- **`-frag_duration` is the length of one frame in microseconds**: 33333 at 30 frames per second, 66666 at 15.
- **Don't use `frag_every_frame` on a tier that carries sound.** ffmpeg then writes pairs of sound samples at one time, the first with no length, and the library fails the tier. `-frag_duration` gives the same one-frame delay without that.

**The video part** is one of two:

- **The camera gives HEVC.** Copy it: `-map 0:v:0 -c:v copy`. Nothing is encoded, and the keyframes are the camera's own. ffmpeg can't move them.
- **The camera gives anything else.** Encode it to HEVC:

```sh
-map 0:v:0 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 -x265-params keyint=30:min-keyint=30:scenecut=0:log-level=error -b:v 768k -maxrate 800k -bufsize 800k
```

- **Set `keyint` and `min-keyint` to the tier's frame rate** for a keyframe every second, and the three rates from the tier's `bitrate` and `peakBitrate`.
- **For a smaller tier, scale after the `-map`**: `-vf fps=15,scale=640:360`.

**The sound part** is one of three:

- **No sound**: `-an`.
- **The camera gives Opus.** Copy it: `-map 0:a:0 -c:a copy`.
- **The camera gives anything else.** Encode it to Opus: `-map 0:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000`. AAC copied through isn't read as sound. The library reads Opus alone.

Three whole commands, with `<your input>` standing for however you read your camera.

A camera that gives HEVC and Opus, both copied:

```sh
ffmpeg <your input> \
  -map 0:v:0 -c:v copy \
  -map 0:a:0 -c:a copy \
  -f mp4 -movflags empty_moov+default_base_moof -frag_duration 33333 pipe:1
```

A camera that gives H.264 and AAC, encoded for a 1280 by 720 tier at 30 frames per second:

```sh
ffmpeg <your input> \
  -map 0:v:0 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 \
  -x265-params keyint=30:min-keyint=30:scenecut=0:log-level=error -b:v 768k -maxrate 800k -bufsize 800k \
  -map 0:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000 \
  -f mp4 -movflags empty_moov+default_base_moof -frag_duration 33333 pipe:1
```

The same camera's 640 by 360 tier at 15 frames per second:

```sh
ffmpeg <your input> \
  -map 0:v:0 -vf fps=15,scale=640:360 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 \
  -x265-params keyint=15:min-keyint=15:scenecut=0:log-level=error -b:v 180k -maxrate 190k -bufsize 190k \
  -map 0:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000 \
  -f mp4 -movflags empty_moov+default_base_moof -frag_duration 66666 pipe:1
```

- **Keyframes come from the encoder, or from the camera.** The encoded recipes ask for one every second. With copied video, set the interval on the camera itself.
- **A fragment can hold no picture, or two.** A source that counts time in milliseconds doesn't line up with `-frag_duration` exactly, and a tier with sound has fragments that hold sound alone. The library reads all of these.

### Sound And Talkback

- **Sound is Opus**, one channel in 20 millisecond packets unless you state otherwise. With `audio.source` left at `'tier'`, every tier's stream carries its own Opus track. With `'shared'`, one tier carries the sound for the whole sensor, which saves encoding it several times.
- **The Microphone is always published.** The Speaker is published exactly when your delegate has a `talkbackStarted` method. Give a camera that method only if it has a speaker.
- **`talkbackStarted(talker)`** is called once for each talker in a view, and answers a sink with a `write(packet)` method. Each packet is a plain RTP packet carrying Opus. From away a packet can hold 40 milliseconds where one at home holds 20, and packets can arrive in clumps: read each packet's length from the packet and pace by its timestamp. Answer `undefined` to decline that talker. The call must answer at once: a promise is treated as a decline.

```ts
if (device.hasSpeaker) {
  delegate.talkbackStarted = (talker: Talker): TalkbackSink => talker.use(new TalkbackDecoder(talker.sensorUUID))
}
```

- **Mute is the library's job.** A muted Microphone sends no live sound and a muted Speaker gets no talkback, without any code of yours.

### Snapshots

`snapshot(request, signal)` answers a promise of a JPEG at the size asked. The library refuses a snapshot itself, without calling you, while the user has the camera switched off or the camera is out of service, and for a size no picture has. It tells you of each one through the `snapshot-refused` event, with its `cause` and the request's `reason`. The `signal` aborts at 25 seconds, when whoever asked has gone, and when the camera is removed.

The request carries `keyframe` when a running tier has one that isn't a recording's lead-up: an MP4 holding a single HEVC picture, with its `age`. Decoding it is often faster than asking the camera for a picture.

### Recording

In the modern form you build no recording and no clip. The library holds the recorded tier, hands a hub what it asks for, and uploads the clip when the hub says to keep it. `mode` says how the recorded tier's stream is supplied.

- **`mode: 'prebuffered'`**, the default, keeps the recorded tier running while the user allows recording and holds its recent video, and each recording reaches back before the event.
- **`prebuffer`** is how far back each prebuffered recording reaches, in milliseconds: 5000 by default, from 1 to 30000.
- **`mode: 'onDemand'`** is for a camera that can't keep its stream open, such as a battery or a cloud camera. The library asks for the recorded tier's stream when a hub opens a recording, and keeps it while a recording is open or motion is detected. Each recording opens at the stream's first decodable keyframe and carries the lead-up your stream brings, if it brings any. A tier that's already running, for a viewer or under `keepRunning`, serves the recording at once. This mode takes no `prebuffer`.
- **A camera that keeps its own recent video can hand it over as lead-up.** Write lead-up only when `stream.reason` reads `'recording'`. State when each
  fragment's pictures were taken in its `prft` box, which ffmpeg's `-write_prft wallclock` doesn't do for older video, because it states the moment each
  fragment is written. Every fragment of the lead-up states its time, and a sound in a fragment that states no time is kept from viewers until the first
  live picture if it's handed over within 10 seconds of the stream's first bytes. A recording takes no sound from a fragment before the one that brings
  the stream's first keyframe, nor any sound timed before that keyframe. Write the lead-up and the live video as one stream whose decode
  times rise from one into the other with no step past a second. Hand the whole lead-up over within 10 seconds of the stream's first bytes. A recording
  that opens on a tier that's already running takes no lead-up. Lead-up written at any other start is shown to that start's viewers.
- **A camera that records on demand has about 11 seconds from a hub's open to its first picture**, as [HomeKit Cameras in iOS 27](HKSV3Protocol.md) explains. A start that can't bring its first picture in that time should fail rather than stay pending, because the library asks for the stream again a second after a failed start, and holds a start that hasn't settled for 30 seconds without asking for anything new. The library gives up a recording still waiting for its first keyframe 30 seconds after the hub's request, and a hub gives up sooner.
- **Each recording is dated by when its video was taken**: the time your stream states, or each picture's arrival. Its clip stands there in the Home app's timeline with its lead-up, a prebuffered camera's prebuffer or the lead-up an on-demand stream brings, however long the upload takes.
- **`shouldRecord(start)`** lets you decline a recording. It's asked once, and must answer `true` or `false` on the spot. On demand it's asked before the stream starts, and a declined recording wakes no camera.
- **The recorded tier's stream is what gets uploaded.** It has to be what Apple's guide accepts: HEVC at up to 3840 by 2160 and 24 or 30 frames per second, with Opus audio. The guide asks for recorded sound captured at 16 or 24 kHz. Opus counts time at 48 kHz whatever rate the sound was captured at, and that's what the library advertises. Keep the stream within the guide's bitrates. Apple's service refuses a segment that's too large, and in testing the cap was 10 MB. The library cuts segments at keyframes to stay under that, and can only do it if the stream has keyframes often enough.
- **`recording-started` and `recording-ended`** tell you of each recording. `recording-ended` carries how it ended and, where a hub closed it, the hub's reason.
- **A hub's close with the reason TIMEOUT** also raises a `recording-timed-out` problem of its own.

### Motion

- **Report motion with `camera.updateMotionDetected(detected, sensorUUIDs)`.** The second argument says which sensors saw it, and may be left out.
- **The user's Motion Enabled setting is honored for you.** While it's off, motion you report is held back: it's never stored and never sent to a hub. Clearing motion always goes through, and the library clears any standing motion itself when the setting turns off.
- **Motion zones are opt-in.** Give a sensor a `motionZones(zones, reason, signal)` function and the library publishes that sensor's zones service. You're handed the zones a user draws, and handed them again when the camera restores its saved state and when it's reset.

### Tell The Library When The Camera Goes Away

`camera.updateSourceState(state)` tells the library what your source is doing.

- **`'away'`**: the camera is unreachable. Every view and recording ends, and requests are refused without calling you.
- **`'recovering'`**: you're reconnecting. Every running tier is held for up to 30 seconds from your call, whoever is on it, and the tiers the library holds, the recorded tier while it's held and each `keepRunning` tier, report no stall meanwhile. The tier's next picture ends the wait, and a tier that hands over none by then fails.
- **`'available'`**: the camera is back.

### Hear From The Library

- **Events** on the controller: `operating-mode-change`, `streaming-enabled-change`, `recording-started`, `recording-ended`, `live-view-started`, `live-view-ended` and `snapshot-refused`, beside the two mute events. `operating-mode-change` carries each of the user's camera settings as it changes, with the field, its value and why it changed, and it's the event to read the camera's whole state at, typed `OperatingModeState`. A listener that throws is reported and doesn't stop the next.
- **Manually Disabled.** If you add Manually Disabled to a modern camera, a hub can now switch it with a timed write. While it's set, nothing streams or records, and `operating-mode-change` reports the field `manuallyDisabled`.
- **Problems.** `hap.onCameraProblem(accessoryUUID, listener)` hands you every problem a camera raises, each with a `kind`, a `level` and a `sentence`: a failed tier, a stalled stream, a failed upload, and a failure in your own code among them. It answers a disposable. A `stream-failed`, `recording-declined` or `recording-timed-out` problem also carries a `cause` you can branch on once you've narrowed it by `kind`, while the `sentence` stays words for a person to read. While nothing is subscribed, the library prints each problem itself. Subscribe, and you decide how they're logged. Subscribe before you configure the controller, or you'll miss a problem raised while the camera restores its saved state.
- **Debug output** is under names that begin `HAP-NodeJS:Camera:`, plus `HAP-NodeJS:RecordingProvisioning` and `HAP-NodeJS:HKSV`, read from `DEBUG` when the library loads.

One caution. `HAP-NodeJS:Camera:WebRTC:werift` turns on the WebRTC stack's own output, which carries network addresses and session keys. It's off unless you name it exactly, and it shouldn't be pasted into a public issue.

The accessory's own debug lines print `<redacted>` for the camera's key material, including Setup Endpoints, and print other TLV8 values by size.

## A Plugin That Serves Both Forms

Most plugins will serve both: the modern form where a camera and the user's home can take it, and the legacy form everywhere else. That's one branch, at the point you construct the controller.

```ts
const controller = wantsModernForm(device)
  ? new hap.CameraController({ cameraCapabilities: capabilitiesFor(device), sensors: { motion: true } })
  : new hap.CameraController(legacyOptionsFor(device))
```

- **Check the library before you take the branch.** Homebridge pins HAP-NodeJS at one version, and your plugin will run on libraries with and without the modern form. Read the version from `api.hap.HAPLibraryVersion()` and take the modern form only at the first version that carries it, 2.4.0 or the beta you're testing against.
- **Fall back if the constructor throws.** Wrap the modern construction, and on a throw build the legacy camera instead. A mistake the constructor catches then never takes a user's cameras away.
- **Say so when the modern form is in use.** Users look for that line to see whether it worked.
- **To change a camera's form, construct it in the other form at the next start.** The library adds and removes the services to match and tells HomeKit the configuration changed. A camera's settings aren't read again while it runs.
- **A modern camera run on a library before 2.4 is half-working until the library moves forward again.** Nothing crashes and no setting is reset, but the older library lists the camera's new services with no code behind them: motion can read inactive, snapshots can go unanswered and a live view can fail to start. Going forward to 2.4 again restores it, and a camera that never used the modern form isn't affected.

[homebridge-unifi-protect](https://github.com/hjdhjd/homebridge-unifi-protect) serves both forms this way, and is a working example to read.

## A Checklist

- Node.js is 22.20 or a later 22, or 24, or 26.
- Your plugin compiles against 2.4.
- For each camera you move: it produces HEVC and Opus, it states its sensors and tiers, its delegate feeds fragmented MP4, it has a motion sensor unless it's a doorbell, and it answers snapshots through the new function.
- Your plugin checks the library's version, falls back to the legacy form on a throw, and logs when the modern form is in use.
