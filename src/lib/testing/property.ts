/**
 * Tiny deterministic property-test harness.
 *
 * The repository does not depend on fast-check. This keeps the test suite
 * dependency-free while still generating many inputs from a seed. A failure
 * prints the seed and the generated value, so the counterexample is replayable.
 * It intentionally does not shrink; keep generators small enough to inspect.
 */

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function integer(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

export function pick<T>(rng: Rng, values: readonly T[]): T {
  if (values.length === 0) throw new Error("pick() needs at least one value");
  return values[integer(rng, 0, values.length - 1)]!;
}

export function text(rng: Rng, length: number, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789_ "): string {
  let value = "";
  for (let index = 0; index < length; index += 1) value += alphabet[integer(rng, 0, alphabet.length - 1)];
  return value;
}

export function runProperty<T>(
  name: string,
  runs: number,
  generate: (rng: Rng) => T,
  check: (value: T) => void,
  seed = 0xc0ffee,
): void {
  for (let index = 0; index < runs; index += 1) {
    const attemptSeed = (seed + index) >>> 0;
    const value = generate(mulberry32(attemptSeed));
    try {
      check(value);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${name} failed at seed ${attemptSeed}\ninput=${JSON.stringify(value)}\n${detail}`);
    }
  }
}

export function expectProperty(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
