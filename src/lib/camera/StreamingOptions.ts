/**
 * How a plugin registers what it makes on a handle the library gives it, for something whose life the library decides: the plugin registers each resource
 * as it makes it, and the library releases every registration once, where the handle's life ends, whichever way it ends, and the plugin releases none of
 * it itself.
 *
 * The release calls each cleanup in that one call, newest first, through the library's guard, and awaits none: a throw, or the rejection of a promise a
 * cleanup answers, is a `plugin-failure` problem on the camera's channel, printed where nothing subscribes, and every other cleanup is still called. A
 * cleanup's answer is read for a promise's rejection alone, and a cleanup that answers a promise carries on past that call. A plugin that needs one
 * cleanup finished before another begins registers one function that awaits the first and then calls the second. A registration made once the release has
 * begun is released in a turn of its own, never inside the call that registers it: the line after it always runs first. The platform's
 * `AsyncDisposableStack` differs here, since it awaits each cleanup before the next and refuses a registration once it is disposed. A value with neither
 * dispose method, or a `defer` of no function, throws a `TypeError`.
 *
 * `use` and `defer` are called on their handle, as `stream.use(...)` and `talker.defer(...)` are, and one taken off a tier's stream and called alone throws
 * a `TypeError`, as a method taken off the platform's stack does.
 *
 * Nothing registered is taken back. A plugin that replaces its source at a reconnect registers one function, once, that stops whichever source is
 * current, rather than each source it makes, which would keep every earlier source for the handle's life.
 *
 * @group Camera
 */
export interface ResourceScope {
  /**
   * Registers a disposable, which the library disposes at the release through its `[Symbol.asyncDispose]` where it has one and its `[Symbol.dispose]`
   * otherwise, as `await using` chooses, the method read as the value is registered and called on the value. A resource is made and registered in one
   * line. Null and undefined register nothing. A value with neither method throws a `TypeError` and registers nothing.
   * @param value - The disposable, or null or undefined.
   * @returns The value, unchanged.
   */
  use<T extends AsyncDisposable | Disposable | null | undefined>(value: T): T
  /**
   * Registers a function, which the library calls with no argument at the release, for what has a stop of its own and no dispose method. A value that is
   * no function throws a `TypeError` and registers nothing.
   * @param release - The function.
   */
  defer(release: () => unknown): void
}
