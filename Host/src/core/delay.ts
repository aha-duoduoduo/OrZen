/// Something to do later, once: set again, it starts over. It does not keep the process alive.
export class Delay {
  #timer: NodeJS.Timeout | null = null;

  get pending(): boolean {
    return this.#timer !== null;
  }

  set(ms: number, run: () => void): void {
    this.clear();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      run();
    }, ms);
    this.#timer.unref();
  }

  clear(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
