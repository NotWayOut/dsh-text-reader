import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { openText, findLines, readLines, stats, outline } from "../lib/reader.js";
import { readText } from "../lib/read.js";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "treader-test-"));

function write(name, content, encoding = "utf8") {
  const file = path.join(DIR, name);
  fs.writeFileSync(file, content, encoding === "utf8" ? "utf8" : encoding);
  return file;
}

function utf16le(text) {
  const body = Buffer.from(text, "utf16le");
  return Buffer.concat([Buffer.from([0xff, 0xfe]), body]);
}

const plain = Array.from({ length: 200 }, (_, i) => `line ${i + 1} alpha`).join("\n") + "\n";
const plainPath = write("plain.txt", plain);

test("head 默认读开头并给出续读游标", async () => {
  const result = await readText({ path: plainPath, lines: 10 });
  assert.equal(result.mode, "head");
  assert.equal(result.totalLines, 200);
  assert.match(result.text, /^# /);
  assert.match(result.text, /^\s*1\| line 1 alpha/m);
  assert.match(result.text, /^\s*10\| line 10 alpha/m);
  assert.equal(result.nextStartLine, 11);
  assert.equal(result.truncated, false);
});

test("range 从任意行开始，行号仍为文件真实行号", async () => {
  const result = await readText({ path: plainPath, startLine: 50, lines: 3 });
  assert.match(result.text, /^\s*50\| line 50 alpha/m);
  assert.match(result.text, /^\s*52\| line 52 alpha/m);
  assert.equal(result.nextStartLine, 53);
});

test("tail 取末尾且不截断", async () => {
  const result = await readText({ path: plainPath, tail: 5 });
  assert.equal(result.mode, "tail");
  assert.match(result.text, /^\s*200\| line 200 alpha/m);
  assert.doesNotMatch(result.text, /line 194 alpha/);
});

test("find 统计全文命中，但只展示 limit 条", async () => {
  const file = await openText(plainPath);
  const found = await findLines(file, { pattern: "^line \\d+ alpha$", limit: 3 });
  assert.equal(found.matchLines, 200);
  assert.equal(found.occurrences, 200);
  assert.equal(found.hits.length, 3);
  assert.equal(found.hitsTruncated, true);
});

test("find 的 context 前后文对齐", async () => {
  const file = await openText(plainPath);
  const found = await findLines(file, { pattern: "line 100 alpha", context: 2, limit: 5 });
  assert.equal(found.hits.length, 1);
  assert.deepEqual(found.hits[0].before.map((b) => b.n), [98, 99]);
  assert.deepEqual(found.hits[0].after.map((b) => b.n), [101, 102]);
});

test("fixed 把特殊字符当字面量", async () => {
  const p = write("special.txt", "a.b.c\naxbxc\n");
  const literal = await readText({ path: p, pattern: "a.b.c", fixed: true });
  assert.match(literal.text, /1 match\(es\) on 1 line/);
  const regex = await readText({ path: p, pattern: "a.b.c" });
  assert.match(regex.text, /2 match\(es\) on 2 line/);
});

test("CRLF 行尾识别与行数", async () => {
  const p = write("crlf.txt", "one\r\ntwo\r\nthree\r\n");
  const result = await readText({ path: p });
  assert.equal(result.totalLines, 3);
  assert.match(result.text, /crlf/);
  assert.match(result.text, /three/);
});

test("UTF-16LE + BOM 自动探测", async () => {
  const p = path.join(DIR, "utf16.txt");
  fs.writeFileSync(p, utf16le("第一行\n第二行\n第三行\n"));
  const result = await readText({ path: p, startLine: 2, lines: 2 });
  assert.equal(result.encoding, "utf-16le");
  assert.equal(result.totalLines, 3);
  assert.match(result.text, /第二行/);
  assert.match(result.text, /第三行/);
});

test("GBK 自动兜底解码", async () => {
  const p = path.join(DIR, "gbk.txt");
  fs.writeFileSync(p, Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd0, 0xd0, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0, 0x0a]));
  const result = await readText({ path: p });
  assert.equal(result.encoding, "gb18030");
  assert.match(result.text, /第一行/);
  assert.match(result.text, /第二行/);
});

test("超长单行按 maxLineChars 裁剪并报告裁剪长度", async () => {
  const p = write("long.txt", `${"x".repeat(5000)}\nshort\n`);
  const result = await readText({ path: p, maxLineChars: 100 });
  assert.match(result.text, /\+4900 chars/);
});

test("maxChars 预算触发 truncated + nextStartLine", async () => {
  const p = write("wide.txt", Array.from({ length: 500 }, (_, i) => `${i + 1} ${"y".repeat(300)}`).join("\n"));
  const result = await readText({ path: p, lines: 500, maxChars: 2000 });
  assert.equal(result.truncated, true);
  assert.ok(result.nextStartLine > 1 && result.nextStartLine < 500);
});

test("stats 的 groupBy 直方图（含 sort=key 时间序）", async () => {
  const p = write("log.txt", ["21:07:34 a", "21:07:34 b", "21:07:35 c", "21:07:36 d"].join("\n"));
  const result = await readText({ path: p, groupBy: "^(\\d\\d:\\d\\d:\\d\\d)", sort: "key", top: 10 });
  assert.equal(result.mode, "stats");
  assert.match(result.text, /21:07:34\s+2\s+█/);
  assert.match(result.text, /21:07:35\s+1/);
});

test("stats 体量字段", async () => {
  const file = await openText(plainPath);
  const stat = await stats(file, {});
  assert.equal(stat.lines, 200);
  assert.equal(stat.blankLines, 0);
  assert.equal(stat.eol, "lf");
  assert.equal(stat.maxLineLength, "line 100 alpha".length);
});

test("outline 识别 markdown 标题", async () => {
  const p = write("doc.md", "# 标题一\ntext\n## 标题二\ntext\n");
  const result = await readText({ path: p, mode: "outline" });
  assert.match(result.text, /标题一/);
  assert.match(result.text, /2 anchor/);
});

test("二进制文件被拒绝而不是塞进上下文", async () => {
  const p = path.join(DIR, "bin.dat");
  fs.writeFileSync(p, Buffer.from([0x00, 0x01, 0x02, 0x00, 0x03, 0x00]));
  const result = await readText({ path: p });
  assert.match(result.text, /looks binary/);
});

test("目录路径给出明确错误", async () => {
  await assert.rejects(() => readText({ path: DIR }), /is a directory/);
});

test("不存在的文件给出明确错误", async () => {
  await assert.rejects(() => readText({ path: path.join(DIR, "nope.txt") }), /file not found/);
});

test("重复读取命中行索引缓存（同一 mtime/size 不再扫描）", async () => {
  const a = await openText(plainPath);
  const b = await openText(plainPath);
  assert.equal(a, b);
  const ranged = await readLines(a, 199, 2, {});
  assert.equal(ranged.lines[0].n, 199);
});
