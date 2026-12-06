const FLOAT_EPSILON = 1e-9;

/**
 * Rounds any customer-facing monetary value UP to the next whole Pakistani Rupee (PKR)
 * whenever a non-zero fractional amount exists, while guarding against binary IEEE-754
 * floating-point noise (e.g. `3 * (100 / 3) === 100.00000000000001`).
 *
 * Examples:
 * - 101.00 -> 101
 * - 101.01 -> 102
 * - 101.50 -> 102
 * - 101.99 -> 102
 * - 0.01   -> 1
 * - 0      -> 0
 */
export function roundMoneyUp(val: number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n === 0) return 0;
  if (n > 0) {
    const floored = Math.floor(n);
    return n - floored <= FLOAT_EPSILON ? floored : Math.ceil(n - FLOAT_EPSILON);
  }
  const ceiled = Math.ceil(n);
  return ceiled - n <= FLOAT_EPSILON ? ceiled : Math.floor(n + FLOAT_EPSILON);
}
