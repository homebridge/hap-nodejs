/* A camera in the modern form, stated through the camera capabilities block, which carries the camera features Apple introduced with iOS 27: a video
 * sensor whose tiers serve live view at home and from away, recording from the camera buffer, snapshots, and a motion sensor raised by a switch on the
 * accessory. Its picture and sound are ffmpeg's test pattern and tone, encoded as each tier is asked for, which is why it needs ffmpeg on the PATH with the
 * libx265 and libopus encoders, and a home on iOS 27 or later to add it to.
 *
 * Its recording option states `prebuffer: true` so each recording carries the seconds before the motion that started it: every tier of its sensor is
 * buffered at the default prebuffer of 5 seconds, which each recording reaches back before a hub asks for it, and each clip it uploads carries each tier
 * as a video track of its own. The cost is every tier's encoder kept running while recording is allowed, whether or not anyone is watching. A camera that
 * states no prebuffer records on demand, starting each tier's encoder at a hub's recording open, and giving a tier the use `'view'` records less.
 *
 * Run `npm run build`, then `node dist/accessories/ModernCamera_example.js`, and add the camera in the Home app with the setup code it prints. An interrupt
 * unpublishes it and the process ends by itself. The pairing is kept in `persist` under the directory it runs from, and a later run from there reuses it...
 * removing `persist` lets the camera be added afresh.
 *
 * It leaves out what a camera adds only where it needs it: talkback, a doorbell, a second sensor, motion zones, shared sound, `strict`, a tier marked
 * `keepRunning`, a tier recorded on demand through `recordOnDemand` and a tier recorded alone through its `use`.
 */
import type { CameraSnapshotRequest, TierStream } from '../index.js'

import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import process from 'node:process'

import { Accessory, CameraController, CameraSensorIntent, CameraVideoQuality, Categories, Characteristic, onCameraProblem, Service, uuid } from '../index.js'

// The setup code the camera is added with, which the program prints once it is published.
const PINCODE = '031-45-154'

// The arguments of one tier's encoder: ffmpeg's test pattern at the tier's size and frame rate and its tone, encoded to HEVC with a keyframe each second
// and to Opus, and written as fragmented MP4 one frame to a fragment, which keeps the delay a viewer sees to one frame. Each fragment carries a prft box
// stating the wall clock it was written at, which a recording is stamped from: `-write_prft wallclock` writes the computer's clock, where
// `-write_prft pts` would state the stream's own times as a date in 1970.
function encoderArguments(tier: TierStream['tier']): string[] {
  const fragment = Math.round(1000000 / tier.frameRate)
  const rate = tier.frameRate

  return [
    `-hide_banner -loglevel error -re -f lavfi -i testsrc2=size=${tier.width}x${tier.height}:rate=${rate}`,
    '-re -f lavfi -i sine=frequency=440:sample_rate=48000',
    `-map 0:v:0 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 -x265-params keyint=${rate}:min-keyint=${rate}:scenecut=0:log-level=error`,
    `-b:v ${tier.bitrate}k -maxrate ${tier.peakBitrate}k -bufsize ${tier.peakBitrate}k`,
    '-map 1:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000',
    `-f mp4 -movflags empty_moov+default_base_moof -frag_duration ${fragment} -write_prft wallclock pipe:1`,
  ].join(' ').split(' ')
}

// Whether the program's own stop has begun, from which on an encoder's exit is the stop's doing and fails no tier.
let stopping = false

// A tier's encoder runs from its demand's start to its end: the library kills the registered process where the demand ends, whichever way it ends. An
// encoder that cannot start or that ends by itself fails its tier, and the exit the library's own kill brings reaches a stream already ended, which ignores it.
// An interrupt typed at a terminal reaches the encoder as well as the program, and the encoder's exit can come before the library has ended its stream,
// which is why an exit fails no tier once the program's own stop has begun.
function tierDemandStarted(stream: TierStream): void {
  const encoder = stream.use(spawn('ffmpeg', encoderArguments(stream.tier), {
    stdio: ['ignore', 'pipe', 'pipe'],
  }))

  encoder.on('error', (error: Error) => stream.fail(error.message))
  encoder.on('exit', (code, signal) => {
    if (!stopping) {
      stream.fail(`The tier's encoder ended with ${signal ?? `code ${code}`}.`)
    }
  })
  encoder.stdout.on('data', (chunk: Buffer) => stream.write(chunk))
  // The encoder's own errors are printed as they come, until the program's stop has begun: an encoder the interrupt has reached is ending as the
  // library's kill arrives, and it reports that second signal as a run of errors.
  encoder.stderr.on('data', (chunk: Buffer) => {
    if (!stopping) {
      process.stderr.write(chunk)
    }
  })
}

// A snapshot is the newest keyframe decoded to a JPEG at the asked size where the library hands one, and the test pattern at that size where it does not.
async function snapshot({ height, keyframe, width }: CameraSnapshotRequest, signal: AbortSignal): Promise<Buffer> {
  const input = keyframe
    ? `-i pipe:0 -frames:v 1 -s ${width}x${height}`
    : `-f lavfi -i testsrc2=size=${width}x${height} -frames:v 1`
  // The child is started with the signal, and an abort ends it with an error, which the wait on its close takes as its rejection.
  const ffmpeg = spawn('ffmpeg', `-hide_banner -loglevel error ${input} -f mjpeg pipe:1`.split(' '), {
    signal,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const chunks: Buffer[] = []

  ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  // An abort can fail a write still going to the child's input, and an error there ends the process unless a listener hears it.
  ffmpeg.stdin.on('error', () => undefined)
  ffmpeg.stdin.end(keyframe?.movie)

  const [code] = await once(ffmpeg, 'close')
  const picture = Buffer.concat(chunks)

  if ((code !== 0) || (picture.length === 0)) {
    throw new Error(`The snapshot's ffmpeg exited with code ${code} without a picture.`)
  }

  return picture
}

async function main(): Promise<void> {
  // ffmpeg and the encoders the tiers need are checked before anything is built, which means a missing one ends the program with nothing published and
  // nothing stored.
  const listing = spawnSync('ffmpeg', ['-hide_banner', '-encoders'])

  if ((listing.status !== 0) || !['libx265', 'libopus'].every(encoder => listing.stdout.includes(encoder))) {
    console.error('The example camera needs ffmpeg on the PATH with the libx265 and libopus encoders.')
    process.exitCode = 1

    return
  }

  const accessory = new Accessory('Modern Camera', uuid.generate('hap-nodejs:accessories:modern-camera'))

  // The subscription comes before the controller is configured, which means it hears a problem the camera's restore of its saved state raises.
  onCameraProblem(accessory.UUID, (problem) => {
    if (problem.level === 'error') {
      console.error(problem.sentence)
    } else {
      console.warn(problem.sentence)
    }
  })

  const camera = new CameraController({
    cameraCapabilities: {
      recording: { prebuffer: true },
      snapshot,
      streaming: {
        delegate: { tierDemandStarted },
      },
      videoSensors: [
        {
          audio: { bitrate: 24 },
          dimensions: { height: 1080, width: 1920 },
          intent: CameraSensorIntent.MAIN,
          tiers: [
            {
              bitrate: 1700,
              frameRate: 30,
              height: 1080,
              id: 1,
              quality: CameraVideoQuality.HIGH,
              width: 1920,
            },
            {
              bitrate: 768,
              frameRate: 30,
              height: 720,
              id: 2,
              quality: CameraVideoQuality.MEDIUM,
              width: 1280,
            },
            {
              bitrate: 180,
              frameRate: 15,
              height: 360,
              id: 3,
              quality: CameraVideoQuality.LOW,
              width: 640,
            },
          ],
          uuid: uuid.generate('hap-nodejs:accessories:modern-camera:sensor'),
        },
      ],
    },
    sensors: { motion: true },
  })

  accessory.configureController(camera)

  // The switch stands in for a camera's own motion detection: turning it on reports motion, which a home hub records while the camera's recording is on,
  // and turning it off clears it.
  accessory.addService(Service.Switch, 'Motion Trigger')
    .getCharacteristic(Characteristic.On)
    .onSet(value => camera.updateMotionDetected(value === true))

  // Unpublishing keeps the pairing, where destroying the accessory would remove it, and the process ends once the camera's servers and encoders have closed.
  // The handler is registered for one interrupt, which means a second one ends the process straight away. It marks the stop as begun before it
  // unpublishes, since the interrupt may have reached the encoders too.
  process.once('SIGINT', () => {
    stopping = true
    void accessory.unpublish()
  })

  await accessory.publish({ category: Categories.CAMERA, pincode: PINCODE, username: 'C2:5E:7A:31:94:D8' })
  console.log(`${accessory.displayName} is published. Add it in the Home app with the setup code ${PINCODE}.`)
}

// A failure of the start is left unhandled, which ends the process with its stack.
void main()
