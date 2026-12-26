import { createHash } from "crypto";
import { getOpenScadDefinitionEntries } from "./scad-definitions";

/**
 * Soundness-first dependency-closure cache key builder for OpenSCAD assemblies
 * dispatched on `agentscad_part`.
 *
 * When a multi-part assembly cleanly separates top-level declarations
 * (`var = expr;`, `module ...`, `function ...`) and dispatches parts using
 * `agentscad_part`, changing an unrelated parameter or editing an unrelated
 * module should NOT force static/unaffected parts to re-render.
 *
 * Safety invariants (any violation returns `null` so callers fall back to the
 * full-source + all-definitions hash):
 * - Files containing `include` or `use` bail out (external definitions unknown).
 * - Unbalanced delimiters or syntax anomalies bail out.
 * - All `$`-prefixed special variables (top-level declarations AND `-D`
 *   overrides) are ALWAYS included because OpenSCAD dynamically scopes them.
 * - Unknown conditions over-approximate by including both branches and all
 *   referenced identifiers.
 * - If `agentscad_part` escapes into an unspecialized variable/function/module
 *   expression, bail out.
 * - Sources that do not reference `agentscad_part` return `null`.
 */

const ASSEMBLY_PART_DEP_SCHEMA = "assembly-part-dep/v1";
const MAX_SPECIALIZE_DEPTH = 6;
const MAX_PARSED_CACHE_ENTRIES = 16;
const MAX_PARSED_SOURCE_LENGTH = 512 * 1024;
const parsedProgramCache = new Map<string, ParsedProgram | null>();

function getParsedProgram(scadSource: string): ParsedProgram | null {
  if (scadSource.length > MAX_PARSED_SOURCE_LENGTH) return parseProgram(scadSource);
  if (parsedProgramCache.has(scadSource)) {
    const cached = parsedProgramCache.get(scadSource) ?? null;
    parsedProgramCache.delete(scadSource);
    parsedProgramCache.set(scadSource, cached);
    return cached;
  }
  const parsed = parseProgram(scadSource);
  parsedProgramCache.set(scadSource, parsed);
  while (parsedProgramCache.size > MAX_PARSED_CACHE_ENTRIES) {
    const oldest = parsedProgramCache.keys().next().value;
    if (oldest === undefined) break;
    parsedProgramCache.delete(oldest);
  }
  return parsed;
}

type TokenKind = "ident" | "string" | "number" | "op" | "punct";

interface Token {
  kind: TokenKind;
  value: string;
  /** Raw literal text (for strings, includes quotes and escapes). */
  raw: string;
}

interface Range {
  start: number;
  end: number;
}

interface FormalParam {
  name: string;
  defaultRange: Range | null;
}

interface ModuleDef {
  name: string;
  params: FormalParam[];
  headerRange: Range;
  bodyRange: Range;
}

interface FunctionDef {
  name: string;
  params: FormalParam[];
  headerRange: Range;
  bodyRange: Range;
}

type BindingValue =
  | { kind: "string"; value: string; sourceGlobal?: string }
  | { kind: "boolean"; value: boolean; sourceGlobal?: string };

interface ParsedProgram {
  tokens: Token[];
  commentsHash: string;
  vars: Map<string, Range[]>;
  specialVars: Map<string, Range[]>;
  modules: Map<string, ModuleDef[]>;
  functions: Map<string, FunctionDef[]>;
  rootStatements: Range[];
}

export interface AssemblyPartKeyBuilder {
  keyFor(parameters?: Record<string, unknown>): string | null;
}

const RESERVED_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "let",
  "each",
  "module",
  "function",
  "true",
  "false",
  "undef",
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function tokenizeScad(source: string): { tokens: Token[]; commentsHash: string } | null {
  const tokens: Token[] = [];
  const comments: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    if (ch <= " ") {
      i += 1;
      continue;
    }
    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i += 1;
      comments.push(source.slice(start, i));
      continue;
    }
    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      const start = i;
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
      comments.push(source.slice(start, i));
      continue;
    }
    // String literal
    if (ch === '"') {
      const start = i;
      i += 1;
      let value = "";
      while (i < len && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < len) {
          const next = source[i + 1];
          if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else value += next;
          i += 2;
        } else {
          value += source[i];
          i += 1;
        }
      }
      if (i >= len) return null;
      i += 1;
      tokens.push({ kind: "string", value, raw: source.slice(start, i) });
      continue;
    }
    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);
      if (word === "include" || word === "use") return null;
      tokens.push({ kind: "ident", value: word, raw: word });
      continue;
    }
    // Number literal
    if (isDigit(ch) || (ch === "." && i + 1 < len && isDigit(source[i + 1]))) {
      const start = i;
      while (i < len && (isDigit(source[i]) || source[i] === ".")) i += 1;
      if (i < len && (source[i] === "e" || source[i] === "E")) {
        i += 1;
        if (i < len && (source[i] === "+" || source[i] === "-")) i += 1;
        while (i < len && isDigit(source[i])) i += 1;
      }
      const raw = source.slice(start, i);
      tokens.push({ kind: "number", value: raw, raw });
      continue;
    }
    // Two-character operators
    const two = source.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "&&" || two === "||" || two === "<=" || two === ">=") {
      tokens.push({ kind: "op", value: two, raw: two });
      i += 2;
      continue;
    }
    if ("{}()[];,=:?!+-*/%<>.".includes(ch)) {
      const kind: TokenKind = "{}()[];,:".includes(ch) ? "punct" : "op";
      tokens.push({ kind, value: ch, raw: ch });
      i += 1;
      continue;
    }
    // Unknown character (e.g., backslash outside string, `#` etc. - bail out safely)
    if (ch === "#" || ch === "%" || ch === "!" || ch === "*") {
      tokens.push({ kind: "op", value: ch, raw: ch });
      i += 1;
      continue;
    }
    return null;
  }

  const commentsHash = createHash("sha256").update(comments.join("\n")).digest("hex");
  return { tokens, commentsHash };
}

function findMatchingDelim(tokens: Token[], openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.value === open) depth += 1;
      else if (t.value === close) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function checkBalancedDelims(tokens: Token[]): boolean {
  const stack: string[] = [];
  for (const t of tokens) {
    if (t.kind !== "punct") continue;
    if (t.value === "(" || t.value === "[" || t.value === "{") {
      stack.push(t.value);
    } else if (t.value === ")" || t.value === "]" || t.value === "}") {
      const last = stack.pop();
      if (
        (t.value === ")" && last !== "(") ||
        (t.value === "]" && last !== "[") ||
        (t.value === "}" && last !== "{")
      ) {
        return false;
      }
    }
  }
  return stack.length === 0;
}

function parseFormalParams(tokens: Token[], openParen: number, closeParen: number): FormalParam[] | null {
  const params: FormalParam[] = [];
  let i = openParen + 1;
  while (i < closeParen) {
    const nameTok = tokens[i];
    if (!nameTok || nameTok.kind !== "ident") return null;
    const name = nameTok.value;
    i += 1;
    let defaultRange: Range | null = null;
    if (i < closeParen && tokens[i].kind === "op" && tokens[i].value === "=") {
      i += 1;
      const start = i;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      while (i < closeParen) {
        const t = tokens[i];
        if (t.kind === "punct") {
          if (t.value === "(") paren += 1;
          else if (t.value === ")") paren -= 1;
          else if (t.value === "[") bracket += 1;
          else if (t.value === "]") bracket -= 1;
          else if (t.value === "{") brace += 1;
          else if (t.value === "}") brace -= 1;
          else if (t.value === "," && paren === 0 && bracket === 0 && brace === 0) break;
        }
        i += 1;
      }
      defaultRange = { start, end: i };
    }
    params.push({ name, defaultRange });
    if (i < closeParen) {
      if (tokens[i].kind === "punct" && tokens[i].value === ",") i += 1;
      else return null;
    }
  }
  return params;
}

function findStatementEnd(tokens: Token[], start: number, limit: number): number {
  let i = start;
  while (i < limit) {
    const t = tokens[i];
    if (t.kind === "ident" && t.value === "if") {
      if (i + 1 >= limit || tokens[i + 1].value !== "(") return -1;
      const closeCond = findMatchingDelim(tokens, i + 1, "(", ")");
      if (closeCond < 0 || closeCond >= limit) return -1;
      const thenEnd = findStatementEnd(tokens, closeCond + 1, limit);
      if (thenEnd < 0) return -1;
      if (thenEnd < limit && tokens[thenEnd].kind === "ident" && tokens[thenEnd].value === "else") {
        return findStatementEnd(tokens, thenEnd + 1, limit);
      }
      return thenEnd;
    }
    if (t.kind === "punct" && t.value === "{") {
      const closeBrace = findMatchingDelim(tokens, i, "{", "}");
      if (closeBrace < 0 || closeBrace >= limit) return -1;
      return closeBrace + 1;
    }
    if (t.kind === "punct" && t.value === ";") {
      return i + 1;
    }
    if (t.kind === "punct" && t.value === "(") {
      const closeParen = findMatchingDelim(tokens, i, "(", ")");
      if (closeParen < 0 || closeParen >= limit) return -1;
      i = closeParen + 1;
      continue;
    }
    if (t.kind === "punct" && t.value === "[") {
      const closeBracket = findMatchingDelim(tokens, i, "[", "]");
      if (closeBracket < 0 || closeBracket >= limit) return -1;
      i = closeBracket + 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

function pushToMap<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function parseProgram(scadSource: string): ParsedProgram | null {
  const tokenized = tokenizeScad(scadSource);
  if (!tokenized || !checkBalancedDelims(tokenized.tokens)) return null;
  const { tokens, commentsHash } = tokenized;

  const vars = new Map<string, Range[]>();
  const specialVars = new Map<string, Range[]>();
  const modules = new Map<string, ModuleDef[]>();
  const functions = new Map<string, FunctionDef[]>();
  const rootStatements: Range[] = [];

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    // module name(params) stmt
    if (t.kind === "ident" && t.value === "module") {
      const nameTok = tokens[i + 1];
      const openParen = i + 2;
      if (!nameTok || nameTok.kind !== "ident" || tokens[openParen]?.value !== "(") return null;
      const closeParen = findMatchingDelim(tokens, openParen, "(", ")");
      if (closeParen < 0) return null;
      const params = parseFormalParams(tokens, openParen, closeParen);
      if (!params) return null;
      const bodyEnd = findStatementEnd(tokens, closeParen + 1, tokens.length);
      if (bodyEnd < 0) return null;
      pushToMap(modules, nameTok.value, {
        name: nameTok.value,
        params,
        headerRange: { start: i, end: closeParen + 1 },
        bodyRange: { start: closeParen + 1, end: bodyEnd },
      });
      i = bodyEnd;
      continue;
    }
    // function name(params) = expr;
    if (t.kind === "ident" && t.value === "function") {
      const nameTok = tokens[i + 1];
      const openParen = i + 2;
      if (!nameTok || nameTok.kind !== "ident" || tokens[openParen]?.value !== "(") return null;
      const closeParen = findMatchingDelim(tokens, openParen, "(", ")");
      if (closeParen < 0) return null;
      const params = parseFormalParams(tokens, openParen, closeParen);
      if (!params) return null;
      if (tokens[closeParen + 1]?.kind !== "op" || tokens[closeParen + 1]?.value !== "=") return null;
      const stmtEnd = findStatementEnd(tokens, closeParen + 2, tokens.length);
      if (stmtEnd < 0) return null;
      pushToMap(functions, nameTok.value, {
        name: nameTok.value,
        params,
        headerRange: { start: i, end: closeParen + 2 },
        bodyRange: { start: closeParen + 2, end: stmtEnd },
      });
      i = stmtEnd;
      continue;
    }
    // top-level variable assignment: name = expr;
    if (
      t.kind === "ident" &&
      !RESERVED_KEYWORDS.has(t.value) &&
      tokens[i + 1]?.kind === "op" &&
      tokens[i + 1]?.value === "="
    ) {
      const stmtEnd = findStatementEnd(tokens, i + 2, tokens.length);
      if (stmtEnd < 0) return null;
      const rhsRange: Range = { start: i + 2, end: stmtEnd - 1 };
      if (t.value === "agentscad_part") {
        // `-D agentscad_part="<selector>"` overrides top-level assignments.
      } else if (t.value.startsWith("$")) {
        pushToMap(specialVars, t.value, rhsRange);
      } else {
        pushToMap(vars, t.value, rhsRange);
      }
      i = stmtEnd;
      continue;
    }
    // top-level statement (dispatch, module call, etc.)
    const stmtEnd = findStatementEnd(tokens, i, tokens.length);
    if (stmtEnd < 0) return null;
    rootStatements.push({ start: i, end: stmtEnd });
    i = stmtEnd;
  }

  return { tokens, commentsHash, vars, specialVars, modules, functions, rootStatements };
}

function serializeRange(tokens: Token[], range: Range): string {
  const parts: string[] = [];
  for (let i = range.start; i < range.end; i += 1) {
    parts.push(tokens[i].raw);
  }
  return parts.join(" ");
}

function evalCondition(
  tokens: Token[],
  range: Range,
  env: Map<string, BindingValue>,
): { value: "true" | "false" | "unknown"; readGlobals: Set<string> } {
  const readGlobals = new Set<string>();
  let pos = range.start;

  const peek = () => (pos < range.end ? tokens[pos] : undefined);
  const consume = () => tokens[pos++];

  const resolveAtom = (tok: Token): BindingValue | null => {
    if (tok.kind === "string") return { kind: "string", value: tok.value };
    if (tok.kind === "ident") {
      if (tok.value === "true") return { kind: "boolean", value: true };
      if (tok.value === "false") return { kind: "boolean", value: false };
      const bound = env.get(tok.value);
      if (bound) {
        if (bound.sourceGlobal) readGlobals.add(bound.sourceGlobal);
        return bound;
      }
    }
    return null;
  };

  type Tri = "true" | "false" | "unknown";

  const parsePrimary = (): Tri | null => {
    const tok = peek();
    if (!tok) return null;
    if (tok.kind === "punct" && tok.value === "(") {
      consume();
      const inner = parseOr();
      if (inner === null || peek()?.kind !== "punct" || peek()?.value !== ")") return null;
      consume();
      return inner;
    }
    const left = resolveAtom(tok);
    if (!left) return null;
    consume();
    const op = peek();
    if (op && op.kind === "op" && (op.value === "==" || op.value === "!=")) {
      consume();
      const rightTok = peek();
      if (!rightTok) return null;
      const right = resolveAtom(rightTok);
      if (!right) return null;
      consume();
      if (left.kind !== right.kind) return op.value === "!=" ? "true" : "false";
      const eq = left.value === right.value;
      return (op.value === "==" ? eq : !eq) ? "true" : "false";
    }
    if (left.kind === "boolean") return left.value ? "true" : "false";
    return null;
  };

  const parseUnary = (): Tri | null => {
    const tok = peek();
    if (tok && tok.kind === "op" && tok.value === "!") {
      consume();
      const inner = parseUnary();
      if (inner === null) return null;
      if (inner === "true") return "false";
      if (inner === "false") return "true";
      return "unknown";
    }
    return parsePrimary();
  };

  const parseAnd = (): Tri | null => {
    let left = parseUnary();
    if (left === null) return null;
    while (peek()?.kind === "op" && peek()?.value === "&&") {
      consume();
      const right = parseUnary();
      if (right === null) return null;
      if (left === "false" || right === "false") left = "false";
      else if (left === "true" && right === "true") left = "true";
      else left = "unknown";
    }
    return left;
  };

  const parseOr = (): Tri | null => {
    let left = parseAnd();
    if (left === null) return null;
    while (peek()?.kind === "op" && peek()?.value === "||") {
      consume();
      const right = parseAnd();
      if (right === null) return null;
      if (left === "true" || right === "true") left = "true";
      else if (left === "false" && right === "false") left = "false";
      else left = "unknown";
    }
    return left;
  };

  const result = parseOr();
  if (result === null || pos !== range.end) {
    return { value: "unknown", readGlobals };
  }
  return { value: result, readGlobals };
}

function splitCallArgs(tokens: Token[], openParen: number, closeParen: number): Range[] {
  const args: Range[] = [];
  let start = openParen + 1;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = openParen + 1; i < closeParen; i += 1) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(") paren += 1;
      else if (t.value === ")") paren -= 1;
      else if (t.value === "[") bracket += 1;
      else if (t.value === "]") bracket -= 1;
      else if (t.value === "{") brace += 1;
      else if (t.value === "}") brace -= 1;
      else if (t.value === "," && paren === 0 && bracket === 0 && brace === 0) {
        args.push({ start, end: i });
        start = i + 1;
      }
    }
  }
  if (start < closeParen) args.push({ start, end: closeParen });
  return args;
}

/**
 * Create a reusable key builder for `scadSource`.
 * Parsing and tokenization happen once per `scadSource` rather than once per part.
 */
export function createAssemblyPartKeyBuilder(
  scadSource: string,
  renderer: string,
): AssemblyPartKeyBuilder {
  // Fast path: non-dispatch sources preserve full-source key behavior.
  if (!scadSource.includes("agentscad_part")) {
    return { keyFor: () => null };
  }
  const program = getParsedProgram(scadSource);
  if (!program) {
    return { keyFor: () => null };
  }

  return {
    keyFor(parameters?: Record<string, unknown>): string | null {
      const defEntries = getOpenScadDefinitionEntries(parameters);
      const defs = new Map<string, string>(defEntries);
      const selector = parameters?.agentscad_part;
      if (typeof selector !== "string") return null;

      const rootEnv = new Map<string, BindingValue>();
      rootEnv.set("agentscad_part", { kind: "string", value: selector });
      for (const [key, value] of Object.entries(parameters ?? {})) {
        if (key === "agentscad_part") continue;
        if (!defs.has(key)) continue;
        if (typeof value === "boolean") {
          rootEnv.set(key, { kind: "boolean", value, sourceGlobal: key });
        } else if (typeof value === "string") {
          rootEnv.set(key, { kind: "string", value, sourceGlobal: key });
        }
      }

      const usedVars = new Set<string>();
      const usedModules = new Set<string>();
      const usedFunctions = new Set<string>();
      const moduleQueue: string[] = [];
      const functionQueue: string[] = [];
      const varQueue: string[] = [];
      const branchSig: string[] = [];
      let bailOut = false;

      const addVar = (name: string) => {
        if (name === "agentscad_part") {
          bailOut = true;
          return;
        }
        if (name.startsWith("$")) return;
        if (!usedVars.has(name)) {
          usedVars.add(name);
          varQueue.push(name);
        }
      };

      const addModule = (name: string) => {
        if (!usedModules.has(name)) {
          usedModules.add(name);
          moduleQueue.push(name);
        }
      };

      const addFunction = (name: string) => {
        if (!usedFunctions.has(name)) {
          usedFunctions.add(name);
          functionQueue.push(name);
        }
      };

      const recordIdent = (name: string, locals: Set<string>) => {
        if (RESERVED_KEYWORDS.has(name) || locals.has(name) || name.startsWith("$")) return;
        if (name === "agentscad_part") {
          bailOut = true;
          return;
        }
        if (program.modules.has(name)) addModule(name);
        if (program.functions.has(name)) addFunction(name);
        if (program.vars.has(name) || defs.has(name)) addVar(name);
      };

      const scanRange = (range: Range, locals: Set<string>, env?: Map<string, BindingValue>) => {
        const tokens = program.tokens;
        let i = range.start;
        while (i < range.end) {
          if (bailOut) return;
          const t = tokens[i];
          // Optional boolean ternary pruning when a bound boolean is known
          // (e.g., `placed ? motion_angle : 0` when `agentscad_pose=false`).
          if (
            env &&
            t.kind === "ident" &&
            tokens[i + 1]?.kind === "op" &&
            tokens[i + 1]?.value === "?"
          ) {
            const bound = env.get(t.value);
            if (bound && bound.kind === "boolean") {
              if (bound.sourceGlobal) addVar(bound.sourceGlobal);
              const qIdx = i + 1;
              // Find matching `:` at the same nesting level
              let depthP = 0, depthB = 0, depthC = 0, depthT = 0;
              let colonIdx = -1;
              for (let j = qIdx + 1; j < range.end; j += 1) {
                const u = tokens[j];
                if (u.kind === "punct") {
                  if (u.value === "(") depthP += 1;
                  else if (u.value === ")") { if (depthP === 0) break; depthP -= 1; }
                  else if (u.value === "[") depthB += 1;
                  else if (u.value === "]") { if (depthB === 0) break; depthB -= 1; }
                  else if (u.value === "{") depthC += 1;
                  else if (u.value === "}") { if (depthC === 0) break; depthC -= 1; }
                  else if (u.value === "," && depthP === 0 && depthB === 0 && depthC === 0 && depthT === 0) break;
                  else if (u.value === ":" && depthP === 0 && depthB === 0 && depthC === 0) {
                    if (depthT === 0) { colonIdx = j; break; }
                    depthT -= 1;
                  }
                } else if (u.kind === "op" && u.value === "?" && depthP === 0 && depthB === 0 && depthC === 0) {
                  depthT += 1;
                }
              }
              if (colonIdx > qIdx) {
                // Find end of false branch
                let falseEnd = range.end;
                let fp = 0, fb = 0, fc = 0;
                for (let j = colonIdx + 1; j < range.end; j += 1) {
                  const u = tokens[j];
                  if (u.kind === "punct") {
                    if (u.value === "(") fp += 1;
                    else if (u.value === ")") { if (fp === 0) { falseEnd = j; break; } fp -= 1; }
                    else if (u.value === "[") fb += 1;
                    else if (u.value === "]") { if (fb === 0) { falseEnd = j; break; } fb -= 1; }
                    else if (u.value === "{") fc += 1;
                    else if (u.value === "}") { if (fc === 0) { falseEnd = j; break; } fc -= 1; }
                    else if ((u.value === "," || u.value === ";") && fp === 0 && fb === 0 && fc === 0) {
                      falseEnd = j;
                      break;
                    }
                  }
                }
                const chosen: Range = bound.value
                  ? { start: qIdx + 1, end: colonIdx }
                  : { start: colonIdx + 1, end: falseEnd };
                branchSig.push(`T:${bound.value}:${serializeRange(tokens, chosen)}`);
                scanRange(chosen, locals, env);
                i = falseEnd;
                continue;
              }
            }
          }
          if (t.kind === "ident") {
            // Skip parameter/property name inside `name = expr`? No: safer to
            // record only if not followed by `=` (unless it's `agentscad_part`).
            // Wait: OpenSCAD module call named args `foo(r = radius)` have `r` on LHS.
            // Recording all identifiers is an over-approximation and always sound.
            recordIdent(t.value, locals);
          }
          i += 1;
        }
      };

      const walkStatements = (
        range: Range,
        env: Map<string, BindingValue>,
        locals: Set<string>,
        depth: number,
      ) => {
        const tokens = program.tokens;
        let i = range.start;
        while (i < range.end) {
          if (bailOut) return;
          const t = tokens[i];
          if (t.kind === "punct" && t.value === "{") {
            const closeBrace = findMatchingDelim(tokens, i, "{", "}");
            if (closeBrace < 0 || closeBrace >= range.end) { bailOut = true; return; }
            walkStatements({ start: i + 1, end: closeBrace }, env, locals, depth);
            i = closeBrace + 1;
            continue;
          }
          if (t.kind === "ident" && t.value === "if" && tokens[i + 1]?.value === "(") {
            const closeCond = findMatchingDelim(tokens, i + 1, "(", ")");
            if (closeCond < 0 || closeCond >= range.end) { bailOut = true; return; }
            const condRange: Range = { start: i + 2, end: closeCond };
            const thenEnd = findStatementEnd(tokens, closeCond + 1, range.end);
            if (thenEnd < 0) { bailOut = true; return; }
            const hasElse =
              thenEnd < range.end &&
              tokens[thenEnd].kind === "ident" &&
              tokens[thenEnd].value === "else";
            const elseEnd = hasElse ? findStatementEnd(tokens, thenEnd + 1, range.end) : -1;
            if (hasElse && elseEnd < 0) { bailOut = true; return; }

            const condEval = evalCondition(tokens, condRange, env);
            for (const g of condEval.readGlobals) addVar(g);
            if (condEval.value === "true") {
              branchSig.push(`IF+:${serializeRange(tokens, condRange)}`);
              walkStatements({ start: closeCond + 1, end: thenEnd }, env, locals, depth);
            } else if (condEval.value === "false") {
              branchSig.push(`IF-:${serializeRange(tokens, condRange)}`);
              if (hasElse) {
                walkStatements({ start: thenEnd + 1, end: elseEnd }, env, locals, depth);
              }
            } else {
              branchSig.push(`IF?:${serializeRange(tokens, condRange)}`);
              scanRange(condRange, locals, env);
              walkStatements({ start: closeCond + 1, end: thenEnd }, env, locals, depth);
              if (hasElse) {
                walkStatements({ start: thenEnd + 1, end: elseEnd }, env, locals, depth);
              }
            }
            i = hasElse ? elseEnd : thenEnd;
            continue;
          }
          const stmtEnd = findStatementEnd(tokens, i, range.end);
          if (stmtEnd < 0) { bailOut = true; return; }

          // Specialize unique module calls: `callee(args);`
          if (
            depth < MAX_SPECIALIZE_DEPTH &&
            t.kind === "ident" &&
            tokens[i + 1]?.kind === "punct" &&
            tokens[i + 1]?.value === "("
          ) {
            const closeParen = findMatchingDelim(tokens, i + 1, "(", ")");
            if (closeParen === stmtEnd - 2 && tokens[stmtEnd - 1]?.value === ";") {
              const calleeDefs = program.modules.get(t.value);
              if (calleeDefs && calleeDefs.length === 1) {
                const def = calleeDefs[0];
                const argRanges = splitCallArgs(tokens, i + 1, closeParen);
                // Only specialize simple positional calls (no named `a=b` args).
                const isPositional = argRanges.every(
                  (r) => !(r.end - r.start >= 2 && tokens[r.start].kind === "ident" && tokens[r.start + 1].kind === "op" && tokens[r.start + 1].value === "="),
                );
                if (isPositional && argRanges.length <= def.params.length) {
                  const childEnv = new Map<string, BindingValue>();
                  const childLocals = new Set<string>(def.params.map((p) => p.name));
                  // Inherit global bindings not shadowed by this module's parameters.
                  for (const [k, v] of rootEnv) {
                    if (!childLocals.has(k)) childEnv.set(k, v);
                  }
                  for (let p = 0; p < def.params.length; p += 1) {
                    const param = def.params[p];
                    if (param.defaultRange) scanRange(param.defaultRange, locals, env);
                    if (p < argRanges.length) {
                      const ar = argRanges[p];
                      if (ar.end - ar.start === 1) {
                        const argTok = tokens[ar.start];
                        if (argTok.kind === "string") {
                          childEnv.set(param.name, { kind: "string", value: argTok.value });
                          continue;
                        }
                        if (argTok.kind === "ident") {
                          if (argTok.value === "true" || argTok.value === "false") {
                            childEnv.set(param.name, { kind: "boolean", value: argTok.value === "true" });
                            continue;
                          }
                          const bound = env.get(argTok.value);
                          if (bound) {
                            childEnv.set(param.name, bound);
                            continue;
                          }
                        }
                      }
                      // Unbound argument expression: record its dependencies.
                      scanRange(ar, locals, env);
                    }
                  }
                  branchSig.push(`CALL:${t.value}(${serializeRange(tokens, { start: i + 2, end: closeParen })})`);
                  walkStatements(def.bodyRange, childEnv, childLocals, depth + 1);
                  i = stmtEnd;
                  continue;
                }
              }
            }
          }

          // Fallback: scan statement conservatively (preserving bound-boolean ternary pruning).
          const stmtRange: Range = { start: i, end: stmtEnd };
          branchSig.push(`STMT:${serializeRange(tokens, stmtRange)}`);
          scanRange(stmtRange, locals, env);
          i = stmtEnd;
        }
      };

      // Walk all top-level statements under the concrete selector env.
      for (const stmt of program.rootStatements) {
        walkStatements(stmt, rootEnv, new Set<string>(), 0);
        if (bailOut) return null;
      }

      // Always include all `$`-prefixed special variables (dynamic scoping).
      const allSpecialNames = new Set<string>(program.specialVars.keys());
      for (const [key] of defEntries) {
        if (key.startsWith("$")) allSpecialNames.add(key);
      }
      for (const name of allSpecialNames) {
        if (!defs.has(name)) {
          for (const rhs of program.specialVars.get(name) ?? []) {
            scanRange(rhs, new Set<string>());
            if (bailOut) return null;
          }
        }
      }

      // Fixed-point transitive closure over reachable vars, modules, and functions.
      const emptyLocals = new Set<string>();
      while (varQueue.length > 0 || moduleQueue.length > 0 || functionQueue.length > 0) {
        while (varQueue.length > 0) {
          const name = varQueue.pop()!;
          if (!defs.has(name)) {
            for (const rhs of program.vars.get(name) ?? []) {
              scanRange(rhs, emptyLocals);
              if (bailOut) return null;
            }
          }
        }
        while (functionQueue.length > 0) {
          const name = functionQueue.pop()!;
          for (const fn of program.functions.get(name) ?? []) {
            const locals = new Set(fn.params.map((p) => p.name));
            for (const p of fn.params) {
              if (p.defaultRange) scanRange(p.defaultRange, emptyLocals);
            }
            scanRange(fn.bodyRange, locals);
            if (bailOut) return null;
          }
        }
        while (moduleQueue.length > 0) {
          const name = moduleQueue.pop()!;
          for (const mod of program.modules.get(name) ?? []) {
            const locals = new Set(mod.params.map((p) => p.name));
            for (const p of mod.params) {
              if (p.defaultRange) scanRange(p.defaultRange, emptyLocals);
            }
            scanRange(mod.bodyRange, locals);
            if (bailOut) return null;
          }
        }
      }

      const hash = createHash("sha256");
      hash.update(`${ASSEMBLY_PART_DEP_SCHEMA}\n${renderer}\n${selector}\n${program.commentsHash}\n`);

      for (const name of [...allSpecialNames].sort()) {
        if (defs.has(name)) {
          hash.update(`$D:${name}=${defs.get(name)}\n`);
        } else {
          const rhsList = program.specialVars.get(name) ?? [];
          hash.update(`$S:${name}=${rhsList.map((r) => serializeRange(program.tokens, r)).join(";")}\n`);
        }
      }
      for (const name of [...usedVars].sort()) {
        if (defs.has(name)) {
          hash.update(`VD:${name}=${defs.get(name)}\n`);
        } else if (program.vars.has(name)) {
          const rhsList = program.vars.get(name)!;
          hash.update(`VS:${name}=${rhsList.map((r) => serializeRange(program.tokens, r)).join(";")}\n`);
        } else {
          hash.update(`VU:${name}\n`);
        }
      }
      for (const name of [...usedFunctions].sort()) {
        const list = program.functions.get(name) ?? [];
        hash.update(
          `F:${name}=${list
            .map((fn) => `${serializeRange(program.tokens, fn.headerRange)}${serializeRange(program.tokens, fn.bodyRange)}`)
            .join("|")}\n`,
        );
      }
      for (const name of [...usedModules].sort()) {
        const list = program.modules.get(name) ?? [];
        hash.update(
          `M:${name}=${list
            .map((m) => `${serializeRange(program.tokens, m.headerRange)}${serializeRange(program.tokens, m.bodyRange)}`)
            .join("|")}\n`,
        );
      }
      hash.update(`B:${branchSig.join("\n")}\n`);

      return hash.digest("hex");
    },
  };
}
