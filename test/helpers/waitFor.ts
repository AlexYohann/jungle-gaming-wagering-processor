/**
 * Polls `probe` until it returns a value other than `undefined`, or fails after `timeoutMs`.
 * Replaces blind sleeps: tests wait exactly as long as the condition needs, with a hard deadline.
 */
export async function waitFor<T>(
  description: string,
  probe: () => Promise<T | undefined>,
  { timeoutMs = 5000, intervalMs = 50 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
    }
    await Bun.sleep(intervalMs);
  }
}
