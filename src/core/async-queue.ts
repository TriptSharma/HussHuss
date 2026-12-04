/** A one-consumer async stream: `push` values, `end` it, read it with `for await`. Pushes after `end` are dropped. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private buffer: T[] = []
  private wake?: () => void
  private ended = false

  push(value: T): void {
    if (this.ended) return
    this.buffer.push(value)
    this.notify()
  }

  end(): void {
    this.ended = true
    this.notify()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.buffer.length > 0) {
        yield this.buffer.shift() as T
      } else if (this.ended) {
        return
      } else {
        await new Promise<void>((resolve) => (this.wake = resolve))
      }
    }
  }

  private notify(): void {
    this.wake?.()
    this.wake = undefined
  }
}
