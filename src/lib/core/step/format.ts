import { StepWriteError } from "./errors";

/**
 * Format a number as an ISO 10303-21 REAL.
 *
 * The grammar requires a decimal point and an uppercase exponent, so "5" and
 * "1e-7" are invalid and "5." and "1.E-7" are valid. Nine significant digits
 * round-trip the float32 coordinates a binary STL stores.
 */
export function formatReal(value: number): string {
  if (!Number.isFinite(value)) throw new StepWriteError(`Non-finite coordinate: ${String(value)}`);
  if (value === 0) return "0.";

  let mantissa = value.toPrecision(9);
  let exponent = "";
  const exponentIndex = mantissa.search(/[eE]/);
  if (exponentIndex >= 0) {
    exponent = mantissa.slice(exponentIndex).toUpperCase().replace("E+", "E");
    mantissa = mantissa.slice(0, exponentIndex);
  }

  if (mantissa.includes(".")) {
    mantissa = mantissa.replace(/0+$/, "");
  } else {
    mantissa += ".";
  }
  return mantissa + exponent;
}

/** Parse a REAL written by {@link formatReal} or by any conforming writer. */
export function parseReal(text: string): number {
  const normalized = text.trim().replace(/(\d)\.([eE])/g, "$1$2");
  const value = Number(normalized);
  return value;
}

export function stepString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Wrap long entity bodies at commas. Line breaks are whitespace in the
 * exchange structure, and no reader is forced to accept a very long line.
 */
export function wrapEntity(body: string, limit = 100): string {
  if (body.length <= limit * 1.6) return body;
  let out = "";
  let column = 0;
  let inString = false;
  for (const ch of body) {
    out += ch;
    column += 1;
    if (ch === "'") inString = !inString;
    if (!inString && ch === "," && column > limit) {
      out += "\n  ";
      column = 0;
    }
  }
  return out;
}
