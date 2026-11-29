// Utility turns of a provider (provider-unification M6): at most `max` run at once, and the turns of one key (a subscription home) run one
// after another — two processes of one home race for the rotation of the refresh token in the shared auth.json.

export class TurnLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly max: number) {}

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>(resolve => (release = resolve));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      await this.acquire();
      try {
        return await fn();
      } finally {
        this.free();
      }
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise(resolve => this.waiting.push(resolve));
  }

  private free(): void {
    const next = this.waiting.shift();
    // the slot passes on to the next turn without being released
    if (next) next();
    else this.active--;
  }
}
