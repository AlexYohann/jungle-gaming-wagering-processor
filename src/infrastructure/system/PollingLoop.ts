import type { AppLogger } from '../../application/ports/telemetry';

/**
 * Runs `tick` repeatedly: immediately again when it did work, after `idleMs` when it found none
 * (or failed). `stop()` interrupts the idle wait and resolves once the current tick has finished.
 */
export class PollingLoop {
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly name: string,
    private readonly tick: () => Promise<number>,
    private readonly idleMs: number,
    private readonly logger: AppLogger,
  ) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
  }

  private isRunning(): boolean {
    return this.running;
  }

  private async run(): Promise<void> {
    while (this.isRunning()) {
      let worked = 0;
      try {
        worked = await this.tick();
      } catch (error: unknown) {
        this.logger.warn(`${this.name} iteration failed`, { err: error });
      }
      if (worked === 0 && this.isRunning()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.idleMs);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
    }
  }
}
