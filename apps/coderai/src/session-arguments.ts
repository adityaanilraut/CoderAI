/** Turn indices match the SDK: zero is the first user-visible turn. */
export function parseTurn(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('--turn must be a nonnegative integer (zero is the first turn).');
  return Number(value);
}

export function parseLimit(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('--limit must be a positive integer.');
  return Number(value);
}
