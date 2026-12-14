// File tools for the sandbox: read_file / write_file / edit_file.
//
// WHY THIS MODULE EXISTS: reading a file through run_code_sandbox (`cat ...`)
// goes through compressSandboxResult(), which lets the "fast" LLM summarise
// long output - so the agent silently loses file content. These tools talk to
// Freestyle's filesystem HTTP API directly (fs/read, fs/write): no command is
// executed in the VM, nothing has to be provisioned in it, and nothing is ever
// summarised. Large files are paged deterministically (see fileOps.sliceForRead).

import { freestyleReadFile, freestyleWriteFile, freestyleExec } from "../freestyleClient.js";
import { applySafePatches, withTimeout } from "../util.js";
import { resolveVmId } from "./sandbox.js";
import {
  MAX_FILE_BYTES,
  normalizeSandboxPath,
  dirnameOf,
  shellQuote,
  decodeTextFile,
  encodeTextFile,
  splitDisplayLines,
  sliceForRead,
  numberLines,
  countLinesInBytes,
  sha256Hex,
  concatBytes,
} from "../fileOps.js";

const BODY_TIMEOUT_MS = 60_000;

const PATH_DESC =
  "مسیر فایل در سندباکس. مسیر مطلق (/home/ubuntu/x.py) یا نسبی؛ مسیر نسبی و ~/ نسبت به /home/ubuntu حساب می‌شود.";
const SANDBOX_CODE_DESC = "کد سندباکس (اختیاری - پیش‌فرض: سندباکس اصلی)";

const EDIT_OP_SCHEMA = {
  type: "object",
  description:
    "یک عملیات ویرایش: یا { old_text, new_text, replace_all? } برای جایگزینی دقیق متن، یا " +
    "{ start_line, end_line, expected_first_line, new_text } برای ویرایش بر اساس شماره خط خروجی read_file.",
  properties: {
    old_text: {
      type: "string",
      description: "متن دقیق فعلی (بدون پیشوند 'N | '). باید در فایل یکتا باشد مگر replace_all:true بدهی. برای حذف، new_text را \"\" بفرست.",
    },
    new_text: { type: "string", description: "متن جایگزین (بدون پیشوند 'N | '). برای حذف، رشته‌ی خالی بفرست." },
    replace_all: { type: "boolean", description: "اگر true باشد همه‌ی occurrenceهای old_text جایگزین می‌شوند (مثلاً تغییر نام یک متغیر)." },
    start_line: { type: "integer", description: "شماره‌ی خط شروع (۱-مبنا، از خروجی read_file)." },
    end_line: { type: "integer", description: "شماره‌ی خط پایان (اختیاری؛ پیش‌فرض برابر start_line)." },
    expected_first_line: { type: "string", description: "بخشی از متن مورد انتظار در خط start_line (الزامی در حالت خطی)." },
  },
};

export const definitions = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "یک فایل متنی (UTF-8) را مستقیم از دیسک سندباکس می‌خواند و متن کامل و دست‌نخورده‌اش را با شماره‌ی خط ('N | ') برمی‌گرداند — " +
        "بدون هیچ فشرده‌سازی یا خلاصه‌سازی. فایل‌های بزرگ صفحه‌صفحه برمی‌گردند: اگر truncated=true بود، با start_line=next_start_line ادامه بده تا کل فایل را بخوانی. " +
        "برای خواندن فایل همیشه این را به cat/head/sed داخل run_code_sandbox ترجیح بده (خروجی آن‌ها خلاصه می‌شود). " +
        "WHEN NOT TO USE: برای تصویر از look استفاده کن؛ برای فرستادن فایل به کاربر از get_sandbox_file/send_sandbox_files؛ فایل باینری را این ابزار نمی‌خواند.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: PATH_DESC },
          start_line: { type: "integer", description: "شماره‌ی خط شروع (۱-مبنا). پیش‌فرض ۱." },
          limit: {
            type: "integer",
            description: "حداکثر تعداد خط در این فراخوانی (پیش‌فرض ۲۰۰۰، سقف ۱۰۰۰۰). هر فراخوانی در هر حال حداکثر حدود ۱۲۰ هزار کاراکتر برمی‌گرداند.",
          },
          numbered: { type: "boolean", description: "پیش‌فرض true. اگر false باشد متن خام و بدون پیشوند خط برمی‌گردد." },
          sandbox_code: { type: "string", description: SANDBOX_CODE_DESC },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "یک فایل متنی (UTF-8) را در سندباکس می‌نویسد (پوشه‌های والد در صورت نبود ساخته می‌شوند) و بعد از نوشتن محتوا را با خواندن دوباره راستی‌آزمایی می‌کند. " +
        "mode: create (پیش‌فرض؛ اگر فایل از قبل هست خطا می‌دهد)، overwrite (جایگزینی کامل)، append (افزودن به انتها). " +
        "WHEN NOT TO USE: برای تغییر جزئی یک فایل موجود از edit_file استفاده کن، نه بازنویسی کامل. " +
        "هرگز پیشوند شماره‌ی خط ('N | ') را داخل content کپی نکن. فایل باینری نمی‌نویسد؛ برای آن از run_code_sandbox استفاده کن.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: PATH_DESC },
          content: { type: "string", description: "متن کامل فایل (برای append: متنی که باید به انتها اضافه شود). دقیقاً همین‌طور نوشته می‌شود." },
          mode: { type: "string", enum: ["create", "overwrite", "append"], description: "پیش‌فرض create." },
          sandbox_code: { type: "string", description: SANDBOX_CODE_DESC },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "ویرایش جزئی و اتمیک یک فایل متنیِ موجود در سندباکس (همه‌ی ویرایش‌ها با هم اعمال می‌شوند یا هیچ‌کدام). " +
        "قبل از ویرایش حتماً read_file بزن و old_text را دقیقاً از همان خروجی کپی کن (بدون پیشوند 'N | '). " +
        "برای درج متن جدید، old_text را یک خط همسایه بگیر و آن خط را داخل new_text هم تکرار کن. " +
        "WHEN NOT TO USE: برای ساخت فایل جدید یا جایگزینی کامل از write_file استفاده کن. فایل خالی/باینری/با EOL ترکیبی را ویرایش نمی‌کند.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: PATH_DESC },
          edits: { type: "array", items: EDIT_OP_SCHEMA, description: "لیست عملیات ویرایش که به ترتیب و اتمیک اعمال می‌شوند." },
          sandbox_code: { type: "string", description: SANDBOX_CODE_DESC },
        },
        required: ["path", "edits"],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Remote I/O (Freestyle filesystem HTTP API - no command execution involved,
// except a tiny `mkdir -p` fallback when a parent directory is missing)
// ---------------------------------------------------------------------------

function tooLarge(size) {
  const mb = (size / 1048576).toFixed(1);
  const err = new Error(
    `فایل ${mb} مگابایت است و از سقف ${MAX_FILE_BYTES / 1048576} مگابایتِ ابزارهای فایل بزرگ‌تر است. ` +
      "بخش موردنیاز را با run_code_sandbox (مثلاً python یا sed -n) و raw_output:true بخوان."
  );
  err.code = "TOO_LARGE";
  return err;
}

/** 404 => { exists:false }. Any other failure throws. */
async function readRemote(env, vmId, path) {
  const resp = await freestyleReadFile(env, vmId, path);
  if (resp.status === 404) return { exists: false };
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`خواندن فایل ناموفق بود (HTTP ${resp.status}): ${t.slice(0, 300)}`);
  }
  const header = resp.headers.get("content-length");
  const declared = header === null ? NaN : Number(header);
  if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) throw tooLarge(declared);
  const buf = await withTimeout(resp.arrayBuffer(), BODY_TIMEOUT_MS, "دریافت محتوای فایل بیش از حد طول کشید.");
  if (buf.byteLength > MAX_FILE_BYTES) throw tooLarge(buf.byteLength);
  return { exists: true, bytes: new Uint8Array(buf) };
}

/**
 * Existence probe used by write_file.
 * { exists:true, bytes } | { exists:true, tooLarge:true } | { exists:false } | { failed:true, message }
 */
async function probeRemote(env, vmId, path) {
  try {
    const r = await readRemote(env, vmId, path);
    return r.exists ? { exists: true, bytes: r.bytes } : { exists: false };
  } catch (err) {
    if (err && err.code === "TOO_LARGE") return { exists: true, tooLarge: true };
    return { failed: true, message: String(err.message || err) };
  }
}

/** Optimistic write; on any failure run `mkdir -p <dir>` once and retry. */
async function writeRemote(env, vmId, path, bytes) {
  try {
    await freestyleWriteFile(env, vmId, path, bytes);
    return { createdDirs: false };
  } catch (firstErr) {
    try {
      const r = await freestyleExec(env, vmId, `mkdir -p -- ${shellQuote(dirnameOf(path))}`);
      if ((r.statusCode ?? 0) !== 0) throw new Error(r.stderr || `mkdir exit code ${r.statusCode}`);
      await freestyleWriteFile(env, vmId, path, bytes);
      return { createdDirs: true };
    } catch (secondErr) {
      throw new Error(
        `نوشتن فایل ناموفق بود: ${String(firstErr.message || firstErr)} | بعد از mkdir -p: ${String(secondErr.message || secondErr)}`
      );
    }
  }
}

/** { verified:true } | { verified:false, reason } | { verified:null, reason } (couldn't re-read) */
async function verifyRemote(env, vmId, path, expectedSha) {
  try {
    const r = await readRemote(env, vmId, path);
    if (!r.exists) return { verified: false, reason: "فایل بعد از نوشتن پیدا نشد" };
    const sha = await sha256Hex(r.bytes);
    return sha === expectedSha
      ? { verified: true }
      : { verified: false, reason: `sha256 متفاوت است (${r.bytes.length} بایت روی دیسک)` };
  } catch (err) {
    return { verified: null, reason: String(err.message || err) };
  }
}

function assertVerified(v) {
  if (v.verified === false) {
    throw new Error(
      `بعد از نوشتن، محتوای فایل روی دیسک با چیزی که فرستاده شد یکی نبود (${v.reason}). فایل را دوباره با read_file بخوان و وضعیتش را بررسی کن.`
    );
  }
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function readFileTool(env, vmId, path, args) {
  const r = await readRemote(env, vmId, path);
  if (!r.exists) throw new Error(`فایلی در «${path}» پیدا نشد.`);
  const doc = decodeTextFile(r.bytes);
  const { lines, endsWithNewline } = splitDisplayLines(doc.text);
  const view = sliceForRead(lines, { startLine: args.start_line, limit: args.limit });
  const content = args.numbered === false ? view.picked.join("\n") : numberLines(view.picked, view.startLine);
  return {
    ok: true,
    path,
    total_lines: lines.length,
    total_bytes: r.bytes.length,
    eol: doc.eol,
    ends_with_newline: endsWithNewline,
    start_line: view.startLine,
    end_line: view.endLine,
    truncated: view.hasMore,
    next_start_line: view.nextStartLine,
    ...(view.longLineTruncated
      ? { long_line_truncated: true, note: "خط اول بیش از حد طولانی بود و بریده شد؛ برای محتوای کامل آن خط از run_code_sandbox با raw_output:true استفاده کن." }
      : {}),
    content,
  };
}

async function writeFileTool(env, vmId, path, args) {
  if (typeof args.content !== "string") {
    throw new Error("پارامتر content الزامی است و باید رشته باشد (می‌تواند خالی باشد).");
  }
  const mode = args.mode || "create";
  if (!["create", "overwrite", "append"].includes(mode)) {
    throw new Error(`mode نامعتبر است: «${mode}» (فقط create | overwrite | append).`);
  }
  const incoming = new TextEncoder().encode(args.content);
  if (incoming.length > MAX_FILE_BYTES) throw tooLarge(incoming.length);

  const probe = await probeRemote(env, vmId, path);
  if (probe.failed && mode !== "overwrite") {
    throw new Error(
      `نتوانستم وجود فایل را بررسی کنم (${probe.message}). دوباره تلاش کن، یا اگر مطمئنی می‌خواهی جایگزین شود mode="overwrite" بده.`
    );
  }
  if (probe.exists && mode === "create") {
    const info = probe.bytes ? ` (${probe.bytes.length} بایت، ${countLinesInBytes(probe.bytes)} خط)` : "";
    throw new Error(
      `فایل «${path}» از قبل وجود دارد${info}. برای تغییر جزئی edit_file بزن؛ برای جایگزینی کامل mode="overwrite"؛ برای افزودن به انتها mode="append".`
    );
  }

  let finalBytes = incoming;
  let insertedNewline = false;
  if (mode === "append" && probe.exists) {
    if (probe.tooLarge) throw tooLarge(MAX_FILE_BYTES + 1);
    const prev = probe.bytes;
    const startsWithEol = incoming[0] === 10 || (incoming[0] === 13 && incoming[1] === 10);
    let glue = new Uint8Array(0);
    if (prev.length > 0 && prev[prev.length - 1] !== 10 && incoming.length > 0 && !startsWithEol) {
      glue = new Uint8Array([10]);
      insertedNewline = true;
    }
    finalBytes = concatBytes(prev, glue, incoming);
  }
  if (finalBytes.length > MAX_FILE_BYTES) throw tooLarge(finalBytes.length);

  const { createdDirs } = await writeRemote(env, vmId, path, finalBytes);
  const verification = await verifyRemote(env, vmId, path, await sha256Hex(finalBytes));
  assertVerified(verification);

  const existed = probe.exists === true;
  return {
    ok: true,
    path,
    mode,
    created: !existed,
    replaced: existed && mode === "overwrite",
    previous_bytes: existed && probe.bytes ? probe.bytes.length : undefined,
    total_bytes: finalBytes.length,
    total_lines: countLinesInBytes(finalBytes),
    created_dirs: createdDirs,
    inserted_newline: insertedNewline,
    verified: verification.verified === true,
    ...(verification.verified === null
      ? { warning: `نوشتن انجام شد ولی راستی‌آزمایی (خواندن دوباره) ممکن نشد: ${verification.reason}` }
      : {}),
  };
}

function normalizeOp(op) {
  if (!op || typeof op !== "object" || Array.isArray(op)) throw new Error("هر عنصر edits باید یک شیء باشد.");
  const out = { ...op };
  // The file is edited in LF-normalised form, so the model's text must be too.
  for (const k of ["old_text", "new_text", "expected_first_line"]) {
    if (typeof out[k] === "string") out[k] = out[k].replace(/\r\n/g, "\n");
  }
  return out;
}

async function editFileTool(env, vmId, path, args) {
  if (!Array.isArray(args.edits) || args.edits.length === 0) {
    throw new Error("edits باید آرایه‌ای غیرخالی از عملیات ویرایش باشد.");
  }
  const r = await readRemote(env, vmId, path);
  if (!r.exists) throw new Error(`فایلی در «${path}» پیدا نشد. برای ساختن فایل جدید از write_file استفاده کن.`);
  const doc = decodeTextFile(r.bytes);
  if (doc.text === "") throw new Error("فایل خالی است؛ برای نوشتن محتوا از write_file با mode=\"overwrite\" استفاده کن.");
  if (doc.eol === "mixed") {
    throw new Error(
      "این فایل ترکیبی از انتهای خط CRLF و LF دارد و ویرایش جزئی روی آن امن نیست. " +
        "با read_file بخوانش و با write_file (mode=\"overwrite\") یکدست بازنویسی‌اش کن."
    );
  }

  const ops = args.edits.map(normalizeOp);
  const patched = applySafePatches(doc.text, ops); // throws before anything is written
  if (patched.text === doc.text) {
    throw new Error("ویرایش هیچ تغییری در فایل ایجاد نکرد (old_text و new_text یکسان‌اند).");
  }
  const outBytes = encodeTextFile(patched.text, doc);
  if (outBytes.length > MAX_FILE_BYTES) throw tooLarge(outBytes.length);

  await writeRemote(env, vmId, path, outBytes);
  const verification = await verifyRemote(env, vmId, path, await sha256Hex(outBytes));
  assertVerified(verification);

  return {
    ok: true,
    path,
    edits_applied: ops.length,
    replacements: patched.replacements,
    bytes_before: r.bytes.length,
    bytes_after: outBytes.length,
    lines_before: countLinesInBytes(r.bytes),
    lines_after: countLinesInBytes(outBytes),
    verified: verification.verified === true,
    ...(verification.verified === null
      ? { warning: `نوشتن انجام شد ولی راستی‌آزمایی (خواندن دوباره) ممکن نشد: ${verification.reason}` }
      : {}),
    preview: patched.preview,
  };
}

export async function execute(name, args, { env, stub }) {
  if (!env.FREESTYLE_API_KEY) throw new Error("تنظیمات Freestyle (FREESTYLE_API_KEY) در ورکر ست نشده است.");
  const vmId = await resolveVmId(stub, args.sandbox_code);
  const path = normalizeSandboxPath(args.path);
  switch (name) {
    case "read_file":
      return readFileTool(env, vmId, path, args);
    case "write_file":
      return writeFileTool(env, vmId, path, args);
    case "edit_file":
      return editFileTool(env, vmId, path, args);
    default:
      throw new Error(`unknown file tool: ${name}`);
  }
}
