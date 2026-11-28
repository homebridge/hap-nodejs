// NTP counts from 1900-01-01, this many milliseconds before the Unix epoch.
const NTP_UNIX_OFFSET_MILLISECONDS = 2208988800000n

/**
 * The width of an NTP time's fraction, as NTP time is 32.32 fixed point: whole seconds above 32 bits of fraction.
 */
export const NTP_FRACTION_BITS = 32n

/**
 * Converts a wall clock time to NTP time in 32.32 fixed point: whole seconds since 1900-01-01 above 32 bits of fraction, the fraction floored. The value is
 * unreduced: it passes 2^64 on 2036-02-07 when the seconds pass 2^32, and a writer of a 64-bit NTP field reduces it modulo 2^64 for the era.
 * @param unixMilliseconds - The wall clock in whole milliseconds since the Unix epoch.
 * @returns The NTP time.
 */
export function ntpTime(unixMilliseconds: number): bigint {
  return ((BigInt(unixMilliseconds) + NTP_UNIX_OFFSET_MILLISECONDS) << NTP_FRACTION_BITS) / 1000n
}
