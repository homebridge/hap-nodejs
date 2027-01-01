/**
 * The error a call throws, or undefined for a call that returns.
 * @param call - The call.
 * @returns What the call threw.
 */
export function thrownBy(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    return error
  }

  return undefined
}
