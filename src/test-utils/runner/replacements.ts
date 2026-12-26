/* The modules the suite puts in place of others, in one table the resolve hook reads. This module names each stand-in by its path and imports none, and it takes
 * nothing but Node's own modules, because it loads before the hook stands and a stand-in's own imports are the library.
 */
import { fileURLToPath } from 'node:url'

// The folder the suite is compiled into, which every path of the table lies below.
const ROOT = new URL('../../', import.meta.url)

/**
 * A module of the suite that stands in for a package.
 */
export interface PackageReplacement {
  // The one spec that takes the package itself.
  readonly except?: string
  // The one module whose import is replaced, named with the query it was loaded under where it has one. Where none is named, every module's import is.
  readonly importer?: string
  // The module that stands in.
  readonly shim: string
  // The one spec the replacement serves. Where none is named, it serves every spec.
  readonly spec?: string
  // The import's specifier, as the importing module writes it. A deeper path into the same package is another specifier, which passes through.
  readonly specifier: string
}

/**
 * A module of the suite that stands in for another in one spec's process, for every module there that imports it and however each writes its path. A row that
 * counts the calls of a module misses none this way, whichever module makes them.
 */
export interface ModuleReplacement {
  // The module replaced. Loaded under a query it is another module, as it is to Node, which nothing stands in for.
  readonly module: string
  // The module that stands in. Its own import of the module it stands in for takes that module itself.
  readonly shim: string
  // The one spec the replacement serves.
  readonly spec: string
}

/**
 * One entry of the table. Its paths lie below the folder the suite is compiled into.
 */
export type Replacement = ModuleReplacement | PackageReplacement

/**
 * An import the hook is asked to resolve.
 */
export interface ImportRequest {
  // The importing module's URL.
  readonly importer: string | undefined
  // The real path of the test file the process runs, or undefined where it runs none.
  readonly spec: string | undefined
  readonly specifier: string
}

export const REPLACEMENTS: readonly Replacement[] = [
  // Each multicast DNS library the advertisers use, which keeps the accessories a spec publishes off the network. The advertiser suite takes the real ciao
  // library, because its rows hold what that library does.
  { shim: 'test-utils/mdns/bonjour.js', specifier: '@homebridge/bonjour' },
  { except: 'lib/Advertiser.spec.js', shim: 'test-utils/mdns/ciao.js', specifier: '@homebridge/ciao' },
  // The event server over a machine whose loopback interface a row can hide from it.
  { module: 'lib/util/net-utils.js', shim: 'test-utils/shims/netUtils.js', spec: 'lib/util/eventedhttp.spec.js' },
  // The same stand-in for the hook's own spec, whose rows show that a replacement made for one spec is served.
  { module: 'lib/util/net-utils.js', shim: 'test-utils/shims/netUtils.js', spec: 'test-utils/runner/hooks.spec.js' },
  // The WebRTC codec, whose decoder a row spies on.
  { module: 'lib/camera/capabilities/webrtc.js', shim: 'test-utils/shims/webrtcCodec.js', spec: 'lib/camera/WebRTCStreamManagement.spec.js' },
  // The MP4 box parser, whose walks a row counts across every module that asks it for one.
  { module: 'lib/camera/mp4/mp4Boxes.js', shim: 'test-utils/shims/mp4Boxes.js', spec: 'lib/camera/recording/CMAFRecordingManagement.spec.js' },
  // The WebRTC engine's loader of werift, whose connections stay on the loopback interface, and the draw of each stream's first sequence number, which a row sets.
  { module: 'lib/camera/webrtc/werift.js', shim: 'test-utils/shims/weriftLoader.js', spec: 'lib/camera/webrtc/WebRTCEngine.loopback.spec.js' },
  { module: 'lib/camera/webrtc/werift.js', shim: 'test-utils/shims/weriftLoader.js', spec: 'lib/camera/webrtc/WebRTCEngine.spec.js' },
  { module: 'lib/camera/rtp/packetRules.js', shim: 'test-utils/shims/packetRules.js', spec: 'lib/camera/webrtc/WebRTCEngine.loopback.spec.js' },
  { module: 'lib/camera/rtp/packetRules.js', shim: 'test-utils/shims/packetRules.js', spec: 'lib/camera/webrtc/WebRTCEngine.spec.js' },
  // The sealing module, whose derivation of each stream's keys a row reads.
  { module: 'lib/camera/webrtc/sframe.js', shim: 'test-utils/shims/sframe.js', spec: 'lib/camera/webrtc/WebRTCEngine.spec.js' },
  { module: 'lib/camera/webrtc/sframe.js', shim: 'test-utils/shims/sframe.js', spec: 'lib/camera/webrtc/voice/ViewerVoice.spec.js' },
  // The debug module, whose setting a row gives each copy of werift's loader, and werift itself for the copies loaded under a query named here: `broken` finds an
  // install that throws as it loads, and `recorded` takes what a row hands over in werift's place.
  { module: 'lib/util/debug.js', shim: 'test-utils/shims/debug.js', spec: 'lib/camera/webrtc/werift.spec.js' },
  {
    importer: 'lib/camera/webrtc/werift.js?werift=broken',
    shim: 'test-utils/shims/brokenWerift.js',
    spec: 'lib/camera/webrtc/werift.spec.js',
    specifier: 'werift',
  },
  {
    importer: 'lib/camera/webrtc/werift.js?werift=recorded',
    shim: 'test-utils/shims/recordedWerift.js',
    spec: 'lib/camera/webrtc/werift.spec.js',
    specifier: 'werift',
  },
]

function urlOf(file: string): string {
  return new URL(file, ROOT).href
}

function pathOf(file: string): string {
  return fileURLToPath(urlOf(file))
}

/**
 * The module that stands in for the package an import names.
 * @param request - The import.
 * @param table - The replacements, the suite's own by default.
 * @returns The URL of the module that stands in, or undefined where no entry of a package takes the import.
 */
export function replacementFor(request: ImportRequest, table: readonly Replacement[] = REPLACEMENTS): string | undefined {
  const { importer, spec, specifier } = request
  const found = table.find(row => ('specifier' in row)
    && (row.specifier === specifier)
    && ((row.importer === undefined) || (urlOf(row.importer) === importer))
    && ((row.spec === undefined) || (pathOf(row.spec) === spec))
    && ((row.except === undefined) || (pathOf(row.except) !== spec)))

  return found && urlOf(found.shim)
}

/**
 * The modules replaced for every importer in the process of one spec.
 * @param spec - The real path of the test file the process runs, or undefined where it runs none.
 * @param table - The replacements, the suite's own by default.
 * @returns The URL of each stand-in by the URL of the module it stands in for.
 */
export function standInsFor(spec: string | undefined, table: readonly Replacement[] = REPLACEMENTS): ReadonlyMap<string, string> {
  const standIns = new Map<string, string>()

  for (const row of table) {
    if (('module' in row) && (pathOf(row.spec) === spec)) {
      standIns.set(urlOf(row.module), urlOf(row.shim))
    }
  }

  return standIns
}
