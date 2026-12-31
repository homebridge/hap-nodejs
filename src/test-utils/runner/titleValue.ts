// The most characters of a value a row's title holds, which keeps the title short whatever length the value has.
const LONGEST = 40

/**
 * A value of a table's entry as its row's title states it: its text, cut to forty characters and closed with an ellipsis where it is longer.
 * @param value - The value.
 * @returns The text the title holds.
 */
export function titleValue(value: unknown): string {
  const text = String(value)

  return text.length > LONGEST
    ? `${text.slice(0, LONGEST - 1)}…`
    : text
}
