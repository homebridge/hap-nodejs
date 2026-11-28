/**
 * Runs a service's control-point commands one at a time, in the order they arrive. A command that awaits a delegate holds the queue until it settles.
 * The capacity check, the change to the session table and the response it makes are atomic across those awaits, which `handleSetRequest` alone does not
 * guarantee. A command's rejection reaches only its own caller, and the next command runs as if it had resolved. The queue sets no timer and no capacity:
 * a command that must be bounded bounds its own awaits.
 */
export class CommandQueue {
  // The settlement of the most recent command, never a rejection: each command starts once every earlier one has resolved or rejected.
  private tail: Promise<void> = Promise.resolve()

  /**
   * Runs a command once every command queued before it has settled.
   * @param command - The command, started only when its turn comes.
   * @returns The command's own result, or its rejection.
   */
  run<T>(command: () => Promise<T>): Promise<T> {
    const result = this.tail.then(command)
    this.tail = result.then(() => undefined, () => undefined)

    return result
  }
}
