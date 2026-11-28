// The opening's timestamp rule every spec that reads an opening's pictures computes its stamps by, in a module of its own with no import. The WebRTC
// engine's spec, which cannot load the shared camera fixtures over its mocks, reads the same rule the shared camera fixtures re-export.

/* The timestamp an opening hands a picture at, by the opening's rule: one millisecond past the highest timestamp its tier's picture was placed at as the
 * opening took its keyframe, at 90 kHz, plus the picture's distance from that keyframe, in milliseconds of presentation time, over the opening's speed,
 * fifty unless a row names the speed its stretch's rate gives, at that rate to the nearest tick. A row reading a packet's timestamp takes it modulo 2^32.
 */
export function openingStamp(highest: number, distance: number, speed = 50): number {
  return highest + 90 + Math.round(distance * 90 / speed)
}
