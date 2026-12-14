// Pure helpers for the sandbox file tools (read_file / write_file / edit_file).
// No network, no Workers-only APIs: this module is importable from Node tests as-is.

export const SANDBOX_HOME = "/home/ubuntu";
export const MAX_FILE_BYTES = 5 * 1024 * 1024; // hard cap for read/write/edit (Worker memory safety)
export const DEFAULT_READ_LINES = 2000;
export const HARD_MAX_READ_LINES = 10000;
export const MAX_READ_CHARS = 120_000; // per read_file call; the rest is paged via next_start_line

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Absolute path stays absolute; "~/x" and relative paths resolve against
 * SANDBOX_HOME. "." / ".." segments and duplicate slashes are collapsed.
 */
export function normalizeSandboxPath(raw, home = SANDBOX_HOME) {
  let p = String(raw ?? "").trim();
  if (!p) throw new Error("مسیر فایل خالی است.");
  if (p.includes("\0")) throw new Error("مسیر نامعتبر است (کاراکتر NUL).");
  if (p === "/") throw new Error("مسیر باید یک فایل باشد، نه ریشه‌ی سیستم‌فایل.");
  if (p.endsWith("/") || p === "~") throw new Error("این مسیر یک پوشه است؛ مسیر یک فایل لازم است.");
  if (p.startsWith("~/")) p = `${home}/${p.slice(2)}`;
  if (!p.startsWith("/")) p = `${home}/${p}`;
  const out = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  if (out.length === 0) throw new Error("مسیر باید یک فایل باشد، نه ریشه‌ی سیستم‌فایل.");
  return `/${out.join("/")}`;
}

export function dirnameOf(absPath) {
  const i = absPath.lastIndexOf("/");
  return i <= 0 ? "/" : absPath.slice(0, i);
}

export function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

// ---------------------------------------------------------------------------
// Bytes <-> text (strict UTF-8, BOM + EOL aware)
// ---------------------------------------------------------------------------

function binaryError() {
  return new Error(
    "این فایل باینری یا غیر UTF-8 است؛ ابزارهای فایل فقط متن UTF-8 را می‌پذیرند. " +
      "برای تصویر از look، و برای ارسال فایل به کاربر از get_sandbox_file / send_sandbox_files استفاده کن."
  );
}

/**
 * Returns { text, bom, eol } where `text` is always LF-normalised.
 * eol: "lf" | "crlf" | "mixed". Throws on binary / invalid UTF-8.
 */
export function decodeTextFile(bytes) {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = bom ? bytes.subarray(3) : bytes;
  const probeLen = Math.min(body.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (body[i] === 0) throw binaryError();
  }
  let raw;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw binaryError();
  }
  const crlf = (raw.match(/\r\n/g) || []).length;
  const loneLf = (raw.replace(/\r\n/g, "").match(/\n/g) || []).length;
  const eol = crlf === 0 ? "lf" : loneLf === 0 ? "crlf" : "mixed";
  const text = crlf > 0 ? raw.replace(/\r\n/g, "\n") : raw;
  return { text, bom, eol };
}

export function encodeTextFile(text, { bom = false, eol = "lf" } = {}) {
  const out = eol === "crlf" ? text.replace(/\n/g, "\r\n") : text;
  const body = new TextEncoder().encode(out);
  if (!bom) return body;
  const merged = new Uint8Array(body.length + 3);
  merged.set([0xef, 0xbb, 0xbf], 0);
  merged.set(body, 3);
  return merged;
}

export function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function countLinesInBytes(bytes) {
  if (bytes.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) n++;
  return bytes[bytes.length - 1] === 10 ? n : n + 1;
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Line view for read_file
// ---------------------------------------------------------------------------

/** "a\nb\n" -> ["a","b"] (no phantom last line); "" -> []. */
export function splitDisplayLines(text) {
  if (text === "") return { lines: [], endsWithNewline: false };
  const endsWithNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (endsWithNewline) lines.pop();
  return { lines, endsWithNewline };
}

/**
 * Deterministic windowing (never lossy, never LLM-filtered): takes whole lines
 * from startLine until either `limit` lines or `maxChars` is reached.
 * The caller continues with nextStartLine. Only a single line longer than
 * maxChars is cut (flagged by longLineTruncated).
 */
export function sliceForRead(lines, { startLine, limit, maxChars = MAX_READ_CHARS } = {}) {
  const total = lines.length;
  if (total === 0) {
    return { startLine: 1, endLine: 0, picked: [], hasMore: false, nextStartLine: null, longLineTruncated: false };
  }
  const start = Number.isInteger(startLine) && startLine >= 1 ? startLine : 1;
  if (start > total) throw new Error(`start_line=${start} از تعداد خطوط فایل (${total}) بیشتر است.`);
  const cap = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, HARD_MAX_READ_LINES) : DEFAULT_READ_LINES;

  const picked = [];
  let used = 0;
  let longLineTruncated = false;
  for (let i = start - 1; i < total && picked.length < cap; i++) {
    let line = lines[i];
    if (picked.length === 0 && line.length > maxChars) {
      line = line.slice(0, maxChars);
      longLineTruncated = true;
    }
    const cost = line.length + String(i + 1).length + 4; // "N | " + newline
    if (picked.length > 0 && used + cost > maxChars) break;
    picked.push(line);
    used += cost;
  }
  const endLine = start + picked.length - 1;
  const hasMore = endLine < total;
  return { startLine: start, endLine, picked, hasMore, nextStartLine: hasMore ? endLine + 1 : null, longLineTruncated };
}

export function numberLines(lines, startAt = 1) {
  return lines.map((l, i) => `${startAt + i} | ${l}`).join("\n");
}
