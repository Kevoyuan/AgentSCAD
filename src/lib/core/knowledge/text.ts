/**
 * Shared helpers for the read-only knowledge operations.
 *
 * Everything here is bounded on purpose: knowledge results travel through a CLI,
 * an SDK and an MCP server, so a single skill or case must never be able to
 * inflate a response envelope without limit.
 */

/** Hard cap for any document body returned by a knowledge operation. */
export const MAX_TEXT_BYTES = 64 * 1024;

/** Cap for the one-line description of a skill. */
export const MAX_DESCRIPTION_LENGTH = 240;

/** Cap for an index alias list copied into a case record. */
export const MAX_ALIASES = 8;

/** Case search returns this many rows when the caller does not ask for a size. */
export const DEFAULT_CASE_LIMIT = 10;

export interface CappedText {
  text: string;
  /** Size of the whole document in bytes, before the cap. */
  bytes: number;
  truncated: boolean;
}

/**
 * Cut UTF-8 text at a byte budget without splitting a character.
 *
 * `Buffer.byteLength` and a byte slice are used instead of `String.length`
 * because the corpus contains CJK text, where one character is three bytes.
 */
export function capTextBytes(text: string, maxBytes: number = MAX_TEXT_BYTES): CappedText {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) {
    return { text, bytes: buffer.length, truncated: false };
  }

  // Back up over continuation bytes so the slice ends on a character boundary.
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;

  return { text: buffer.subarray(0, end).toString("utf8"), bytes: buffer.length, truncated: true };
}

/**
 * A safe identifier is a file stem or manifest name, never a path.
 *
 * Case ids and skill names reach this layer from an untrusted caller, so they
 * are rejected unless they are a plain identifier: no separators, no parent
 * segment, no absolute path, no hidden file.
 */
export function isSafeIdentifier(value: string): boolean {
  if (value.length === 0 || value.length > 128) return false;
  if (value.includes("\0")) return false;
  if (value.includes("..") || value.includes("/") || value.includes("\\")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

/** Shorten a human-readable string to a bounded single line. */
export function boundLine(value: string, max: number = MAX_DESCRIPTION_LENGTH): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length > max ? single.slice(0, max - 1) + "\u2026" : single;
}

/** Deterministic, locale-independent ordering, so results never depend on ICU. */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
