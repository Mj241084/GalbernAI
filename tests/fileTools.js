// Tests for read_file / write_file / edit_file.
// Run: node tests/fileTools.js
// Freestyle's filesystem + exec endpoints are emulated in memory via globalThis.fetch,
// so the REAL production code in src/tools/files.js runs end-to-end (no network).

import assert from "node:assert/strict";
import { execute as filesExecute } from "../src/tools/files.js";
import {
  normalizeSandboxPath,
  decodeTextFile,
  encodeTextFile,
  splitDisplayLines,
  sliceForRead,
  MAX_FILE_BYTES,
} from "../src/fileOps.js";
import { applySafePatches } from "../src/util.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n      ${String(err.stack || err).split("\n").join("\n      ")}`);
  }
}

// ---------------------------------------------------------------------------
// In-memory Freestyle emulator
// ---------------------------------------------------------------------------

function installMockFreestyle({ requireDirs = false, corruptWrites = false } = {}) {
  const files = new Map(); // absolute path -> Uint8Array
  const dirs = new Set(["/", "/home", "/home/ubuntu", "/tmp"]);
  const calls = { reads: 0, writes: 0, exec: [] };
  const original = globalThis.fetch;

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    const m = u.pathname.match(/\/v5\/vms\/([^/]+)\/(fs\/read|fs\/write|exec-await)$/);
    if (!m) return new Response(`not mocked: ${url}`, { status: 599 });

    if (m[2] === "fs/read") {
      calls.reads++;
      const p = u.searchParams.get("path");
      if (!files.has(p)) return new Response("not found", { status: 404 });
      return new Response(files.get(p), { status: 200 });
    }
    if (m[2] === "fs/write") {
      const p = u.searchParams.get("path");
      const dir = p.slice(0, p.lastIndexOf("/")) || "/";
      if (requireDirs && !dirs.has(dir)) return new Response("no such directory", { status: 400 });
      let bytes = new Uint8Array(opts.body);
      if (corruptWrites) bytes = bytes.slice(0, Math.max(0, bytes.length - 1));
      files.set(p, bytes);
      calls.writes++;
      return new Response("{}", { status: 200 });
    }
    const { command } = JSON.parse(opts.body);
    calls.exec.push(command);
    const mk = command.match(/^mkdir -p -- '(.*)'$/);
    if (mk) {
      let cur = "";
      for (const seg of mk[1].split("/").filter(Boolean)) {
        cur += `/${seg}`;
        dirs.add(cur);
      }
    }
    return new Response(JSON.stringify({ stdout: "", stderr: "", statusCode: 0 }), { status: 200 });
  };

  return { files, dirs, calls, restore: () => (globalThis.fetch = original) };
}

const stub = {
  async getMainSandbox() {
    return { code: "main", vm_id: "vm-main" };
  },
  async getSandboxByCode(code) {
    return code === "other" ? { code: "other", vm_id: "vm-other" } : null;
  },
};
const env = { FREESTYLE_API_KEY: "test-key" };
const run = (name, args) => filesExecute(name, args, { env, stub });

async function withFs(opts, fn) {
  const fs = installMockFreestyle(opts);
  try {
    await fn(fs);
  } finally {
    fs.restore();
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

console.log("fileOps / util (pure)");

await test("normalizeSandboxPath: relative, ~, .., absolute", () => {
  assert.equal(normalizeSandboxPath("a/b.txt"), "/home/ubuntu/a/b.txt");
  assert.equal(normalizeSandboxPath("~/x.py"), "/home/ubuntu/x.py");
  assert.equal(normalizeSandboxPath("/tmp/../etc//hosts"), "/etc/hosts");
  assert.equal(normalizeSandboxPath("/home/ubuntu/./a/../b.md"), "/home/ubuntu/b.md");
});

await test("normalizeSandboxPath: rejects empty, root, directories, NUL", () => {
  assert.throws(() => normalizeSandboxPath(""), /خالی/);
  assert.throws(() => normalizeSandboxPath("/"), /ریشه/);
  assert.throws(() => normalizeSandboxPath("dir/"), /پوشه/);
  assert.throws(() => normalizeSandboxPath("~"), /پوشه/);
  assert.throws(() => normalizeSandboxPath("a\0b"), /NUL/);
});

await test("decode/encode: LF, CRLF, mixed, BOM round-trip", () => {
  assert.equal(decodeTextFile(enc("a\nb\n")).eol, "lf");
  const crlf = decodeTextFile(enc("a\r\nb\r\n"));
  assert.equal(crlf.eol, "crlf");
  assert.equal(crlf.text, "a\nb\n");
  assert.equal(dec(encodeTextFile(crlf.text, crlf)), "a\r\nb\r\n");
  assert.equal(decodeTextFile(enc("a\r\nb\nc")).eol, "mixed");
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc("hi\n")]);
  const d = decodeTextFile(withBom);
  assert.equal(d.bom, true);
  assert.equal(d.text, "hi\n");
  assert.deepEqual([...encodeTextFile(d.text, d)], [...withBom]);
});

await test("decode: binary (NUL) and invalid UTF-8 are rejected", () => {
  assert.throws(() => decodeTextFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), /باینری/);
  assert.throws(() => decodeTextFile(new Uint8Array([0xff, 0xfe, 0x41])), /باینری/);
});

await test("splitDisplayLines: no phantom last line", () => {
  assert.deepEqual(splitDisplayLines("a\nb\n").lines, ["a", "b"]);
  assert.deepEqual(splitDisplayLines("a\nb").lines, ["a", "b"]);
  assert.deepEqual(splitDisplayLines("").lines, []);
});

await test("sliceForRead: limit, char budget, start beyond end", () => {
  const lines = Array.from({ length: 10 }, (_, i) => `l${i + 1}`);
  const v = sliceForRead(lines, { startLine: 3, limit: 4 });
  assert.equal(v.startLine, 3);
  assert.equal(v.endLine, 6);
  assert.equal(v.nextStartLine, 7);
  assert.equal(v.hasMore, true);
  const wide = Array.from({ length: 10 }, () => "x".repeat(100));
  const w = sliceForRead(wide, { maxChars: 350 });
  assert.ok(w.picked.length >= 1 && w.picked.length < 10);
  assert.throws(() => sliceForRead(lines, { startLine: 11 }), /بیشتر/);
});

await test("applySafePatches: replace_all counts, default stays unique-only", () => {
  const r = applySafePatches("x y x y x", [{ old_text: "x", new_text: "z", replace_all: true }]);
  assert.equal(r.text, "z y z y z");
  assert.equal(r.replacements, 3);
  assert.throws(() => applySafePatches("x y x", [{ old_text: "x", new_text: "z" }]), /بیش از یک بار/);
  assert.equal(applySafePatches("a b", [{ old_text: "b", new_text: "c" }]).replacements, 1);
});

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

console.log("read_file");

await test("numbered output, absolute + relative path", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("alpha\nbeta\ngamma\n"));
    const r = await run("read_file", { path: "a.txt" });
    assert.equal(r.ok, true);
    assert.equal(r.content, "1 | alpha\n2 | beta\n3 | gamma");
    assert.equal(r.total_lines, 3);
    assert.equal(r.truncated, false);
    assert.equal(r.next_start_line, null);
    assert.equal(r.ends_with_newline, true);
    const r2 = await run("read_file", { path: "/home/ubuntu/a.txt", numbered: false });
    assert.equal(r2.content, "alpha\nbeta\ngamma");
  });
});

await test("start_line / limit window uses absolute line numbers", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("l1\nl2\nl3\nl4\nl5\n"));
    const r = await run("read_file", { path: "a.txt", start_line: 2, limit: 2 });
    assert.equal(r.content, "2 | l2\n3 | l3");
    assert.equal(r.truncated, true);
    assert.equal(r.next_start_line, 4);
  });
});

await test("LOSSLESS paging: 5000 lines reassemble byte-for-byte (no summarisation)", async () => {
  await withFs({}, async (fs) => {
    const original = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}: ${"x".repeat(i % 50)}`).join("\n") + "\n";
    fs.files.set("/home/ubuntu/big.txt", enc(original));
    let start = 1;
    let pages = 0;
    const got = [];
    while (start) {
      const r = await run("read_file", { path: "big.txt", start_line: start, numbered: false });
      got.push(r.content);
      pages++;
      start = r.next_start_line;
      assert.ok(pages < 100);
    }
    assert.ok(pages >= 2);
    assert.equal(got.join("\n") + "\n", original);
  });
});

await test("LOSSLESS paging by char budget: 400 wide lines (~400K chars)", async () => {
  await withFs({}, async (fs) => {
    const original = Array.from({ length: 400 }, (_, i) => `${i}:${"é".repeat(999)}`).join("\n");
    fs.files.set("/home/ubuntu/wide.txt", enc(original));
    let start = 1;
    const got = [];
    let pages = 0;
    while (start) {
      const r = await run("read_file", { path: "wide.txt", start_line: start, numbered: false });
      assert.ok(r.content.length <= 130_000);
      got.push(r.content);
      pages++;
      start = r.next_start_line;
    }
    assert.ok(pages >= 3);
    assert.equal(got.join("\n"), original);
  });
});

await test("Persian text round-trips", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/fa.md", enc("سلام دنیا\nخط دوم\n"));
    const r = await run("read_file", { path: "fa.md" });
    assert.equal(r.content, "1 | سلام دنیا\n2 | خط دوم");
  });
});

await test("empty file, missing file, binary file, bad start_line", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/empty.txt", enc(""));
    const e = await run("read_file", { path: "empty.txt" });
    assert.equal(e.total_lines, 0);
    assert.equal(e.content, "");
    await assert.rejects(run("read_file", { path: "nope.txt" }), /پیدا نشد/);
    fs.files.set("/home/ubuntu/img.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
    await assert.rejects(run("read_file", { path: "img.png" }), /باینری/);
    fs.files.set("/home/ubuntu/a.txt", enc("a\nb\n"));
    await assert.rejects(run("read_file", { path: "a.txt", start_line: 9 }), /بیشتر/);
  });
});

await test("file over the size cap is refused with guidance", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/huge.txt", new Uint8Array(MAX_FILE_BYTES + 1).fill(97));
    await assert.rejects(run("read_file", { path: "huge.txt" }), /raw_output/);
  });
});

await test("sandbox_code routing + unknown sandbox + missing API key", async () => {
  await withFs({}, async () => {
    await assert.rejects(run("read_file", { path: "a.txt", sandbox_code: "nope" }), /پیدا نشد/);
    await assert.rejects(filesExecute("read_file", { path: "a.txt" }, { env: {}, stub }), /FREESTYLE_API_KEY/);
  });
});

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

console.log("write_file");

await test("create in a MISSING directory: mkdir -p fallback, verified", async () => {
  await withFs({ requireDirs: true }, async (fs) => {
    const r = await run("write_file", { path: "/home/ubuntu/proj/src/app.py", content: "print('hi')\n" });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal(r.created_dirs, true);
    assert.equal(r.verified, true);
    assert.equal(r.total_lines, 1);
    assert.equal(dec(fs.files.get("/home/ubuntu/proj/src/app.py")), "print('hi')\n");
    assert.deepEqual(fs.calls.exec, ["mkdir -p -- '/home/ubuntu/proj/src'"]);
  });
});

await test("create when the directory exists: NO exec at all", async () => {
  await withFs({ requireDirs: true }, async (fs) => {
    const r = await run("write_file", { path: "x.txt", content: "hello" });
    assert.equal(r.created_dirs, false);
    assert.equal(fs.calls.exec.length, 0);
  });
});

await test("default mode=create refuses to clobber; overwrite replaces; reports previous_bytes", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("old\ncontent\n"));
    await assert.rejects(run("write_file", { path: "a.txt", content: "new" }), /از قبل وجود دارد/);
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "old\ncontent\n");
    const r = await run("write_file", { path: "a.txt", content: "new", mode: "overwrite" });
    assert.equal(r.replaced, true);
    assert.equal(r.previous_bytes, 12);
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "new");
  });
});

await test("append: glues with newline only when needed; creates when missing", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/log.txt", enc("line1"));
    const r = await run("write_file", { path: "log.txt", content: "line2\n", mode: "append" });
    assert.equal(r.inserted_newline, true);
    assert.equal(dec(fs.files.get("/home/ubuntu/log.txt")), "line1\nline2\n");
    const r2 = await run("write_file", { path: "log.txt", content: "line3\n", mode: "append" });
    assert.equal(r2.inserted_newline, false);
    assert.equal(dec(fs.files.get("/home/ubuntu/log.txt")), "line1\nline2\nline3\n");
    const r3 = await run("write_file", { path: "fresh.txt", content: "a", mode: "append" });
    assert.equal(r3.created, true);
  });
});

await test("content is written EXACTLY (Persian, CRLF, no trailing newline added)", async () => {
  await withFs({}, async (fs) => {
    const content = "سلام\r\nدنیا";
    await run("write_file", { path: "fa.txt", content });
    assert.equal(dec(fs.files.get("/home/ubuntu/fa.txt")), content);
  });
});

await test("empty content is allowed; non-string content and bad mode are rejected", async () => {
  await withFs({}, async (fs) => {
    const r = await run("write_file", { path: "empty.txt", content: "" });
    assert.equal(r.total_bytes, 0);
    assert.equal(r.verified, true);
    await assert.rejects(run("write_file", { path: "x.txt" }), /content/);
    await assert.rejects(run("write_file", { path: "x.txt", content: "a", mode: "weird" }), /mode/);
  });
});

await test("verification failure (disk returns different bytes) is surfaced as an error", async () => {
  await withFs({ corruptWrites: true }, async () => {
    await assert.rejects(run("write_file", { path: "x.txt", content: "important data" }), /یکی نبود/);
  });
});

await test("oversized content is rejected before any write", async () => {
  await withFs({}, async (fs) => {
    await assert.rejects(run("write_file", { path: "big.txt", content: "a".repeat(MAX_FILE_BYTES + 1) }), /raw_output|بزرگ/);
    assert.equal(fs.calls.writes, 0);
  });
});

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

console.log("edit_file");

await test("unique old_text replace; file + verification + preview", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.py", enc("import os\nx = 1\nprint(x)\n"));
    const r = await run("edit_file", { path: "a.py", edits: [{ old_text: "x = 1", new_text: "x = 2" }] });
    assert.equal(r.ok, true);
    assert.equal(r.replacements, 1);
    assert.equal(r.verified, true);
    assert.match(r.preview, /2 \| x = 2/);
    assert.equal(dec(fs.files.get("/home/ubuntu/a.py")), "import os\nx = 2\nprint(x)\n");
  });
});

await test("ambiguous / missing old_text throws and leaves the file untouched", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("x\nx\n"));
    const before = fs.calls.writes;
    await assert.rejects(run("edit_file", { path: "a.txt", edits: [{ old_text: "x", new_text: "y" }] }), /بیش از یک بار/);
    await assert.rejects(run("edit_file", { path: "a.txt", edits: [{ old_text: "zzz", new_text: "y" }] }), /پیدا نشد/);
    assert.equal(fs.calls.writes, before);
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "x\nx\n");
  });
});

await test("replace_all", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("foo bar foo\nfoo\n"));
    const r = await run("edit_file", { path: "a.txt", edits: [{ old_text: "foo", new_text: "baz", replace_all: true }] });
    assert.equal(r.replacements, 3);
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "baz bar baz\nbaz\n");
  });
});

await test("line-range edit needs a matching expected_first_line", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("one\ntwo\nthree\n"));
    await assert.rejects(
      run("edit_file", { path: "a.txt", edits: [{ start_line: 2, expected_first_line: "three", new_text: "X" }] }),
      /مطابقت ندارد/
    );
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "one\ntwo\nthree\n");
    await run("edit_file", { path: "a.txt", edits: [{ start_line: 2, expected_first_line: "two", new_text: "TWO" }] });
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "one\nTWO\nthree\n");
    await run("edit_file", { path: "a.txt", edits: [{ start_line: 1, end_line: 2, expected_first_line: "one", new_text: "" }] });
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "three\n");
  });
});

await test("multi-edit is atomic: a failing 2nd op means NOTHING is written", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("a\nb\n"));
    await assert.rejects(
      run("edit_file", { path: "a.txt", edits: [{ old_text: "a", new_text: "A" }, { old_text: "nope", new_text: "x" }] }),
      /پیدا نشد/
    );
    assert.equal(dec(fs.files.get("/home/ubuntu/a.txt")), "a\nb\n");
  });
});

await test("line-number prefix leak (\"1 | \") is rejected", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("one\ntwo\n"));
    await assert.rejects(
      run("edit_file", { path: "a.txt", edits: [{ old_text: "1 | one\n2 | two", new_text: "x\ny" }] }),
      /پیشوند شماره خط/
    );
  });
});

await test("no-op edit, missing file, empty file, empty edits", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/a.txt", enc("one\n"));
    await assert.rejects(run("edit_file", { path: "a.txt", edits: [{ old_text: "one", new_text: "one" }] }), /هیچ تغییری/);
    await assert.rejects(run("edit_file", { path: "nope.txt", edits: [{ old_text: "a", new_text: "b" }] }), /write_file/);
    fs.files.set("/home/ubuntu/e.txt", enc(""));
    await assert.rejects(run("edit_file", { path: "e.txt", edits: [{ old_text: "a", new_text: "b" }] }), /خالی/);
    await assert.rejects(run("edit_file", { path: "a.txt", edits: [] }), /edits/);
  });
});

await test("CRLF is preserved; LF old_text matches a CRLF file", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/w.txt", enc("a\r\nb\r\nc\r\n"));
    await run("edit_file", { path: "w.txt", edits: [{ old_text: "a\nb", new_text: "A\nB" }] });
    assert.equal(dec(fs.files.get("/home/ubuntu/w.txt")), "A\r\nB\r\nc\r\n");
  });
});

await test("UTF-8 BOM is preserved", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/b.txt", new Uint8Array([0xef, 0xbb, 0xbf, ...enc("hello\n")]));
    await run("edit_file", { path: "b.txt", edits: [{ old_text: "hello", new_text: "world" }] });
    assert.deepEqual([...fs.files.get("/home/ubuntu/b.txt")], [0xef, 0xbb, 0xbf, ...enc("world\n")]);
  });
});

await test("mixed EOL and binary files are refused, untouched", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/m.txt", enc("a\r\nb\nc"));
    await assert.rejects(run("edit_file", { path: "m.txt", edits: [{ old_text: "a", new_text: "A" }] }), /ترکیبی/);
    fs.files.set("/home/ubuntu/z.bin", new Uint8Array([1, 2, 0, 3]));
    await assert.rejects(run("edit_file", { path: "z.bin", edits: [{ old_text: "a", new_text: "A" }] }), /باینری/);
    assert.equal(dec(fs.files.get("/home/ubuntu/m.txt")), "a\r\nb\nc");
  });
});

await test("Persian edit round-trip", async () => {
  await withFs({}, async (fs) => {
    fs.files.set("/home/ubuntu/fa.md", enc("# عنوان\nمتن قدیمی\n"));
    await run("edit_file", { path: "fa.md", edits: [{ old_text: "متن قدیمی", new_text: "متن جدید" }] });
    assert.equal(dec(fs.files.get("/home/ubuntu/fa.md")), "# عنوان\nمتن جدید\n");
  });
});

await test("write -> read -> edit -> read round trip", async () => {
  await withFs({ requireDirs: true }, async () => {
    await run("write_file", { path: "/home/ubuntu/work/t.py", content: "a = 1\nb = 2\nc = 3\n" });
    const r1 = await run("read_file", { path: "/home/ubuntu/work/t.py" });
    assert.equal(r1.content, "1 | a = 1\n2 | b = 2\n3 | c = 3");
    await run("edit_file", { path: "/home/ubuntu/work/t.py", edits: [{ start_line: 2, expected_first_line: "b = 2", new_text: "b = 20" }] });
    const r2 = await run("read_file", { path: "/home/ubuntu/work/t.py", numbered: false });
    assert.equal(r2.content, "a = 1\nb = 20\nc = 3");
  });
});

// ---------------------------------------------------------------------------
// Integration with the rest of the app (need the full repo, not just these modules)
// ---------------------------------------------------------------------------

console.log("integration");

await test("tool registry: 3 tools registered, report_message injected as required", async () => {
  const { allToolDefinitions, isKnownTool } = await import("../src/tools/index.js");
  for (const n of ["read_file", "write_file", "edit_file"]) assert.equal(isKnownTool(n), true, n);
  const defs = allToolDefinitions().filter((d) => ["read_file", "write_file", "edit_file"].includes(d.function.name));
  assert.equal(defs.length, 3);
  for (const d of defs) {
    assert.ok(d.function.parameters.properties.report_message, d.function.name);
    assert.ok(d.function.parameters.required.includes("report_message"), d.function.name);
    assert.ok(d.function.parameters.required.includes("path"), d.function.name);
  }
});

await test("capRawSandboxResult: small passes through, huge is capped deterministically + flagged", async () => {
  const { capRawSandboxResult } = await import("../src/agentLoop.js");
  const small = { ok: true, stdout: "a\nb\n", stderr: "", exitCode: 0 };
  assert.equal(capRawSandboxResult(small).stdout, "a\nb\n");
  assert.equal(capRawSandboxResult(small).truncated_raw, undefined);
  const huge = { ok: true, stdout: "x".repeat(400_000), stderr: "", exitCode: 0 };
  const capped = capRawSandboxResult(huge, 100_000);
  assert.equal(capped.truncated_raw, true);
  assert.ok(capped.stdout.length < 101_000);
  assert.match(capped.stdout, /کاراکتر وسط خروجی حذف شد/);
  const failed = { ok: false, error: "boom" };
  assert.equal(capRawSandboxResult(failed), failed);
});

await test("tool timeouts + status texts are configured for the new tools", async () => {
  const { timeoutForTool, statusTextFor } = await import("../src/config.js");
  for (const n of ["read_file", "write_file", "edit_file"]) {
    assert.ok(timeoutForTool(n) >= 120_000, `${n} timeout`);
    assert.ok(!/در حال اجرای/.test(statusTextFor(n)), `${n} status text`);
  }
});

console.log(`\nfileTools: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
