/**
 * Runs `task` at most once at a time. A call made while it runs schedules one more run right after
 * it, shared by every call made meanwhile; so whatever a caller awaits started after its call, and
 * two runs never overlap.
 */
export class Coalescer {
  private running: Promise<void> | null = null
  private queued: Promise<void> | null = null

  constructor(private readonly task: () => Promise<void>) {}

  /** A run is in flight. */
  get busy(): boolean {
    return this.running !== null
  }

  run(): Promise<void> {
    if (this.queued) return this.queued
    if (!this.running) return this.start()
    const next = () => {
      this.queued = null
      return this.start()
    }
    this.queued = this.running.then(next, next)
    return this.queued
  }

  private start(): Promise<void> {
    const run: Promise<void> = this.task().finally(() => {
      if (this.running === run) this.running = null
    })
    this.running = run
    return run
  }
}

/**
 * Places in line per key, taken in arrival order and used later: work done through a place waits
 * for the places taken before it. Lets slow work (a voice transcription) keep its turn without
 * holding up unrelated work that only needs to know whether anything is ahead of it.
 */
export class OrderedLanes {
  private readonly tails = new Map<string, Promise<void>>()

  /** Takes the next place in `key`'s lane. Its `run` must be called exactly once. */
  reserve(key: string): { ahead: boolean; run<T>(work: () => Promise<T>): Promise<T> } {
    const before = this.tails.get(key)
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = before ? before.then(() => done) : done
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return {
      ahead: before !== undefined,
      run: async <T>(work: () => Promise<T>): Promise<T> => {
        if (before) await before
        try {
          return await work()
        } finally {
          release()
        }
      },
    }
  }
}

/** Runs at most `size` pieces of work at once; the rest wait their turn, first come first served. */
export class Slots {
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(private readonly size: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.size) await new Promise<void>((resolve) => this.waiting.push(resolve))
    else this.active++
    try {
      return await work()
    } finally {
      // The slot passes straight to the next in line, or frees up.
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
}
