/* Stands in for the MP4 box parser in the spec the table of replacements names it for. A row counts the walks of a packet's boxes the library's modules ask the
 * parser for, whichever module asks. The walks the parser makes itself, over the boxes inside a box, stay in the module and are not counted. Every other export
 * is the module's own.
 */
import type { Buffer } from 'node:buffer'

import type { Mp4BoxWalk } from '../../lib/camera/mp4/mp4Boxes.js'

import { walkBoxes as walk } from '../../lib/camera/mp4/mp4Boxes.js'

export * from '../../lib/camera/mp4/mp4Boxes.js'

let counter: (() => void) | undefined

/**
 * Sets what is called at each walk, which is nothing until a row says otherwise.
 * @param count - What counts a walk, or undefined for nothing.
 */
export function countWalks(count: (() => void) | undefined): void {
  counter = count
}

export function walkBoxes(data: Buffer, start?: number, end?: number): Mp4BoxWalk {
  counter?.()

  return walk(data, start, end)
}
