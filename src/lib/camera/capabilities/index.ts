// Only what a plugin writes or reads is exported, the sensor and zone types and the constant sets a plugin states: the wire models, the codecs and the
// field layer under them stay internal, because each export is a promise to keep. A set of named constants new to the library is declared as these
// are, a constant object with a type of its name, and an enum the library has released keeps its kind.
export type { SensorDimensions } from './cameraSensors.js'
export { CameraSensorIntent } from './cameraSensors.js'
export { CameraVideoQuality } from './streamTiers.js'
export type { CameraZoneData, CameraZonePolygon, CameraZoneVertex } from './zones.js'
export { CameraZoneApplicationMethod } from './zones.js'
