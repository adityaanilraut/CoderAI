export const DEFAULT_COMPACTION_RATIO = 0.85;
const MAX_DEFAULT_RESERVED_CONTEXT = 50_000;

export function compactionThreshold(
  contextWindow: number,
  ratio = DEFAULT_COMPACTION_RATIO,
  reservedContextSize?: number,
): number {
  // Keep the default reserve within the headroom left by the default ratio.
  const defaultReserve = Math.min(
    MAX_DEFAULT_RESERVED_CONTEXT,
    contextWindow - Math.ceil(contextWindow * DEFAULT_COMPACTION_RATIO),
  );
  const reserve = reservedContextSize ?? defaultReserve;
  const reserveThreshold = reserve > 0 && reserve < contextWindow ? contextWindow - reserve : contextWindow;
  return Math.min(contextWindow * ratio, reserveThreshold);
}
