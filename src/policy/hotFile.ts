import fs from "node:fs";

export class PolicyError extends Error {}

/**
 * A validated JSON document that reloads when its file changes.
 * An invalid or missing file after startup keeps the last good value; an invalid file at startup throws.
 */
export class HotFile<T> {
  /** Current value. Exposed so tests can pin it. */
  value: T;
  lastError: string | null = null;
  private lastText: string | null = null;
  private checkedAt = 0;

  constructor(
    private readonly file: string | undefined,
    private readonly fallback: T,
    private readonly validate: (raw: unknown) => T,
    private readonly intervalMs = 1000,
    private readonly now: () => number = Date.now
  ) {
    this.value = fallback;
    if (file) this.reload(true);
  }

  get(): T {
    if (this.file && this.now() - this.checkedAt >= this.intervalMs) this.reload(false);
    return this.value;
  }

  private reload(initial: boolean): void {
    this.checkedAt = this.now();
    let text: string;
    try {
      text = fs.readFileSync(this.file!, "utf8");
    } catch (error) {
      if (initial) throw new PolicyError(`cannot read ${this.file}: ${(error as Error).message}`);
      this.lastError = `cannot read ${this.file}: ${(error as Error).message}`;
      return;
    }
    if (text === this.lastText) return;
    try {
      this.value = this.validate(JSON.parse(text));
      this.lastText = text;
      this.lastError = null;
    } catch (error) {
      const message = error instanceof PolicyError ? error.message : `invalid JSON in ${this.file}: ${(error as Error).message}`;
      if (initial) throw error instanceof PolicyError ? error : new PolicyError(message);
      this.lastText = text;
      this.lastError = message;
      console.warn(`policy: keeping last good config; ${message}`);
    }
  }
}
