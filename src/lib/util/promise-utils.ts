/* global NodeJS */
import type { EventEmitter } from 'node:events'

import { inspect } from 'node:util'

/**
 * @group Utils
 */
export function PromiseTimeout(timeout: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, timeout)
  })
}

/**
 * @group Utils
 */
export function awaitEventOnce<Obj extends EventEmitter, Event extends string, T>(element: Obj, event: Event, timeout?: number): Promise<T>
/**
 * @group Utils
 */
export function awaitEventOnce<Obj extends EventEmitter, Event extends string>(element: Obj, event: Event, timeout?: number): Promise<void>
export function awaitEventOnce<Obj extends EventEmitter, Event extends string, T>(element: Obj, event: Event, timeout = 5000): Promise<void | T> {
  return new Promise<void | T>((resolve, reject) => {
    let timeoutId: NodeJS.Timeout

    const resolveListener = (...args: unknown[]) => {
      clearTimeout(timeoutId)

      // the caller names the type of the event's payload: one argument resolves as itself, several as an array
      resolve(args.length
        ? (args.length === 1
            ? args[0]
            : args) as T
        : undefined)
    }

    timeoutId = setTimeout(() => {
      element.removeListener(event, resolveListener)
      reject(new Error(`awaitEventOnce for event ${event} timed out!`))
    }, timeout)

    element.once(event, resolveListener)
  })
}

/**
 * Renders a thrown value for a line, a string as itself and any other value as inspect renders it, because a plugin can throw or reject with something that
 * is not an Error. Inspect renders an error as its stack, followed by any properties of its own, and any other value as its contents. Its custom-inspect
 * hook stays off because that hook is code the value carries, and a value inspect still cannot render reads as a constant text...the failure reaches the
 * log whatever the delegate threw, rather than the renderer throwing in its place.
 *
 * @group Utils
 */
export function renderThrown(error: unknown): string {
  try {
    return typeof error === 'string'
      ? error
      : inspect(error, { customInspect: false })
  } catch {
    return 'a value that could not be rendered'
  }
}

/**
 * Logs a delegate's failure under the sentence its call site names, followed by the thrown value as {@link renderThrown} renders it. A call site that guards
 * plugin code itself, such as one that logs a first failure and counts the rest, logs through here too, and its line reads as every other delegate failure's.
 *
 * @group Utils
 */
export function logDelegateFailure(failure: string, error: unknown): void {
  console.error(`${failure}: ${renderThrown(error)}`)
}

/**
 * Where a guard reports a delegate's failure: the sentence its call site names and the value the call threw or rejected with. A guard handed none logs
 * through {@link logDelegateFailure}, and a caller that reports elsewhere, such as a camera's reporter, hands its own. The guard's logic stands once for
 * every caller.
 *
 * @group Utils
 */
export type DelegateFailureReport = (failure: string, error: unknown) => void

/**
 * Whether a value a delegate call returned is a promise or any other thenable, read as the promise protocol reads one: a value whose `then` is a function.
 * A plugin may implement a delegate method as async whatever the contract types it as returning, which is why a call site reads the answer through here before it
 * treats the answer as anything else.
 *
 * @group Utils
 */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | undefined)?.then === 'function'
}

/**
 * Logs the rejection of a promise a delegate call returned, under the sentence its call site names. A plugin may implement a delegate method as async though
 * the contract types it as returning nothing, and a rejection no handler takes ends the process, which is why a call site hands over whatever its call returned. A
 * synchronous throw stays the call site's, for a site whose own handler answers HomeKit for it. A call site that hands its delegate a cancel signal hands
 * it here too, and a rejection that settles while that signal reads aborted is not logged, since it follows the library's own abort rather than the
 * delegate's failure. A rejection is reported through `report`, which logs it where the call site hands none.
 *
 * @group Utils
 */
export function logDelegateRejection(result: unknown, failure: string, signal?: AbortSignal, report: DelegateFailureReport = logDelegateFailure): void {
  if (isThenable(result)) {
    result.then(undefined, (error: unknown) => {
      if (!signal?.aborted) {
        report(failure, error)
      }
    })
  }
}

/**
 * Runs one delegate call and logs a synchronous throw and a returned promise's rejection alike, under the sentence its call site names: a delegate's
 * failure stays the delegate's where nothing above the call answers for it. Each is reported through `report`, which logs it where the call site hands
 * none.
 *
 * @returns Whether the call threw synchronously, for a call site that answers for that failure besides reporting it. A rejection, which settles later,
 * answers false.
 * @group Utils
 */
export function callDelegate(call: () => unknown, failure: string, report: DelegateFailureReport = logDelegateFailure): boolean {
  try {
    logDelegateRejection(call(), failure, undefined, report)
    return false
  } catch (error) {
    report(failure, error)
    return true
  }
}

/**
 * Runs a controller's factory reset through {@link callDelegate} under one sentence naming its accessory: a throw from the reset, a plugin's listener
 * inside it among them, is logged once and the caller's own work runs on. Every factory reset the library calls goes through here, at a controller's
 * removal, at an unpairing and at a restore that cannot read a controller's stored data. It reads the reset alone, which is why it takes no controller
 * type.
 *
 * @param controller - The controller.
 * @param controller.handleFactoryReset - Its factory reset, which a controller may leave out.
 * @param name - The name of the controller's accessory, which the sentence opens with.
 * @group Utils
 */
export function callFactoryReset(controller: { handleFactoryReset?: () => void }, name: string): void {
  callDelegate(() => controller.handleFactoryReset?.(), `[${name}] A controller failed its factory reset`)
}

/**
 * Calls each listener of an emitter's event in turn, in the order it was added, through {@link callDelegate}: nothing is awaited, a listener's throw or
 * the rejection of a promise it returns is reported under the sentence its call site names, and the next listener is still called. A listener added with
 * `once` is heard once, since its wrapper takes it off before it runs. Each failure is reported through `report`, which logs it where the call site hands
 * none.
 *
 * @returns Whether a listener threw synchronously.
 * @group Utils
 */
export function callListeners(
  emitter: EventEmitter,
  event: string,
  args: readonly unknown[],
  failure: string,
  report: DelegateFailureReport = logDelegateFailure,
): boolean {
  let threw = false

  for (const listener of emitter.rawListeners(event)) {
    threw = callDelegate(() => Reflect.apply(listener, emitter, args), failure, report) || threw
  }

  return threw
}
