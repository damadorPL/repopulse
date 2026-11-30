/**
 * Runs `fn` over `items` with at most `concurrency` promises in flight, preserving input order.
 */
export const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency: number,
): Promise<R[]> => {
  if (items.length === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = Array.from<R>({ length: items.length });
  const entries = items.entries();

  const worker = async () => {
    for (;;) {
      const next = entries.next();
      if (next.done ?? false) {
        break;
      }
      const [index, item] = next.value;
      results[index] = await fn(item, index);
    }
  };

  await Promise.all(
    Array.from({ length: limit }, async () => {
      await worker();
    }),
  );
  return results;
};
