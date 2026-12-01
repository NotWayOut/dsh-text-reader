// 文本读取核心：把「读文件」拆成三件事——定位行、按字节窗口解码、按预算输出。
// 全程不把整份文件搬进内存（行索引只存每行起始字节偏移），40MB / 30 万行是常规量级。

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { decodeBuffer, isUtf16, normalizeEncoding, sniffEncoding } from "./encoding.js";

const CHUNK = 4 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const CACHE_LIMIT = 8;
const LINE_CACHE = new Map();

export class TextFile {
  constructor(info) {
    Object.assign(this, info);
  }

  /** 行号（1-based）→ [起始字节, 结束字节) */
  spanOf(line) {
    const i = line - 1;
    const start = this.starts[i];
    const end = i + 1 < this.starts.length ? this.starts[i + 1] : this.size;
    return [start, end];
  }
}

export function resolvePath(input, cwd) {
  if (typeof input !== "string" || input.trim() === "") throw new Error("path is required");
  let p = input.trim().replace(/^"(.*)"$/, "$1");
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(1));
  const base = cwd || process.cwd();
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(base, p);
}

async function readHead(filePath, bytes) {
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(bytes, 1 << 20));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readSlice(filePath, start, end) {
  const length = Math.max(0, end - start);
  if (length === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const handle = await fsp.open(filePath, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** 流式扫描换行符，只记录每行起始偏移。utf-16 走双字节对齐分支。 */
async function scanStarts(filePath, size, encoding, bomSize) {
  const starts = [bomSize];
  let lf = 0;
  let crlf = 0;
  const utf16 = isUtf16(encoding);
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = bomSize;
    let prevByte = -1;
    while (pos < size) {
      const { bytesRead } = await handle.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      const view = buf.subarray(0, bytesRead);
      if (utf16) {
        const usable = bytesRead - (bytesRead % 2);
        for (let i = 0; i + 1 < usable; i += 2) {
          const isLF = encoding === "utf-16le" ? view[i] === 0x0a && view[i + 1] === 0x00 : view[i] === 0x00 && view[i + 1] === 0x0a;
          if (isLF) {
            lf += 1;
            const hasCR = encoding === "utf-16le" ? i >= 2 && view[i - 2] === 0x0d : i >= 2 && view[i - 1] === 0x0d;
            if (hasCR) crlf += 1;
            starts.push(pos + i + 2);
          }
        }
        if (usable === 0) break;
        pos += usable;
      } else {
        let idx = view.indexOf(0x0a);
        while (idx !== -1) {
          lf += 1;
          const before = idx > 0 ? view[idx - 1] : prevByte;
          if (before === 0x0d) crlf += 1;
          starts.push(pos + idx + 1);
          idx = view.indexOf(0x0a, idx + 1);
        }
        prevByte = view[bytesRead - 1];
        pos += bytesRead;
      }
    }
  } finally {
    await handle.close();
  }

  const endsWithNewline = lf > 0 && starts[starts.length - 1] === size;
  const totalLines = size <= bomSize ? 0 : starts.length - 1 + (endsWithNewline ? 0 : 1);
  const eol = lf === 0 ? "none" : crlf === 0 ? "lf" : crlf === lf ? "crlf" : "mixed";
  return { starts, totalLines, eol };
}

/** 打开（或命中缓存）一个文本文件。行索引按 mtime+size 失效。 */
export async function openText(filePath, options = {}) {
  const abs = path.resolve(filePath);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`file not found: ${abs}`);
    if (error.code === "EACCES") throw new Error(`permission denied: ${abs}`);
    throw error;
  }
  if (stat.isDirectory()) throw new Error(`${abs} is a directory — pass a file path (ls/glob lists directories)`);

  const forced = normalizeEncoding(options.encoding);
  const cached = LINE_CACHE.get(abs);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.forced === forced) {
    LINE_CACHE.delete(abs);
    LINE_CACHE.set(abs, cached);
    return cached;
  }

  const head = await readHead(abs, HEAD_BYTES);
  const sniff = sniffEncoding(head, options.encoding);
  const scanned = await scanStarts(abs, stat.size, sniff.encoding, sniff.bomSize);
  const file = new TextFile({
    path: abs,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    encoding: sniff.encoding,
    encodingSource: sniff.source,
    bomSize: sniff.bomSize,
    binary: sniff.binary,
    totalLines: scanned.totalLines,
    starts: scanned.starts,
    eol: scanned.eol,
    forced,
  });

  LINE_CACHE.set(abs, file);
  while (LINE_CACHE.size > CACHE_LIMIT) LINE_CACHE.delete(LINE_CACHE.keys().next().value);
  return file;
}

function splitLines(text) {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function clip(text, max) {
  if (!Number.isFinite(max) || max <= 0 || text.length <= max) return { text, clipped: 0 };
  return { text: text.slice(0, max), clipped: text.length - max };
}

function countMatches(re, line) {
  re.lastIndex = 0;
  let found = 0;
  let guard = 0;
  let m = re.exec(line);
  while (m !== null) {
    found += 1;
    if (m[0] === "") re.lastIndex += 1;
    if (++guard > 5000) break;
    m = re.exec(line);
  }
  return found;
}

/** 读若干行。返回 { lines:[{n,text}], startLine, endLine, truncatedLines, nextStartLine, clippedChars } */
export async function readLines(file, fromLine, count, options = {}) {
  const maxChars = Math.max(200, options.maxChars ?? 24000);
  const maxLineChars = options.maxLineChars ?? 2000;
  const total = file.totalLines;
  if (total === 0) {
    return { lines: [], startLine: 0, endLine: 0, truncatedLines: false, nextStartLine: undefined, clippedChars: 0 };
  }

  const start = Math.min(Math.max(1, Math.floor(fromLine || 1)), total);
  const wanted = Math.max(1, Math.floor(count || 1));
  const endLine = Math.min(total, start + wanted - 1);

  const byteStart = file.spanOf(start)[0];
  const byteEnd = file.spanOf(endLine)[1];
  // 预算兜底：即便调用方要一百万行，读盘窗口也只开 预算×6 字节。
  const cappedEnd = Math.min(byteEnd, byteStart + maxChars * 6 + HEAD_BYTES);
  const buf = await readSlice(file.path, byteStart, cappedEnd);
  const raw = splitLines(decodeBuffer(buf, file.encoding));
  // 窗口被预算截断时，最后一行可能是半行——丢掉，避免把半行当正文返回。
  if (cappedEnd < byteEnd) raw.pop();

  const lines = [];
  let used = 0;
  let clippedChars = 0;
  for (const line of raw) {
    if (lines.length >= endLine - start + 1) break;
    const cut = clip(line, maxLineChars);
    clippedChars += cut.clipped;
    const rendered = cut.clipped > 0 ? `${cut.text}…[+${cut.clipped} chars]` : cut.text;
    if (lines.length > 0 && used + rendered.length > maxChars) break;
    lines.push({ n: start + lines.length, text: rendered });
    used += rendered.length + 1;
  }

  const lastRead = lines.length ? lines[lines.length - 1].n : start - 1;
  return {
    lines,
    startLine: lines.length ? start : 0,
    endLine: lastRead,
    truncatedLines: lastRead < endLine,
    nextStartLine: lastRead < total ? lastRead + 1 : undefined,
    clippedChars,
  };
}

function compile(pattern, options = {}) {
  if (typeof pattern !== "string" || pattern === "") throw new Error("pattern is required for this mode");
  const source = options.fixed ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
  const flags = `g${options.ignoreCase ? "i" : ""}`;
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error(`invalid regex "${pattern}": ${error.message}`);
  }
}

function done(n) {
  return { linesVisited: n, stopped: true };
}

async function eachLine(file, visit) {
  const handle = await fsp.open(file.path, "r");
  const decoder = new TextDecoder(file.encoding === "utf-16be" ? "utf-16be" : file.encoding);
  let scanned = 0;
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = file.bomSize;
    let carry = "";
    while (pos < file.size) {
      const { bytesRead } = await handle.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const text = carry + decoder.decode(buf.subarray(0, bytesRead), { stream: true });
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const rawLine of parts) {
        scanned += 1;
        if (visit(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, scanned) === false) return done(scanned);
      }
    }
    const tail = carry + decoder.decode();
    if (tail !== "") {
      scanned += 1;
      visit(tail.endsWith("\r") ? tail.slice(0, -1) : tail, scanned);
    }
    return done(scanned);
  } finally {
    await handle.close();
  }
}

/** 逐块解码并按行匹配；统计全量命中数，只收集前 limit 条（可带上下文）。 */
export async function findLines(file, options = {}) {
  const re = compile(options.pattern, options);
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 40)));
  const context = Math.max(0, Math.min(20, Math.floor(options.context ?? 0)));
  const maxLineChars = options.maxLineChars ?? 400;
  const maxChars = Math.max(500, options.maxChars ?? 24000);
  const hits = [];
  let matchLines = 0;
  let occurrences = 0;
  let used = 0;
  let afterPending = 0;
  const before = [];

  await eachLine(file, (line, n) => {
    const found = countMatches(re, line);
    if (found > 0) {
      matchLines += 1;
      occurrences += found;
      if (hits.length < limit && used < maxChars) {
        const cut = clip(line, maxLineChars);
        hits.push({
          line: n,
          text: cut.clipped > 0 ? `${cut.text}…[+${cut.clipped} chars]` : cut.text,
          occurrences: found,
          before: before.slice(),
          after: [],
        });
        used += cut.text.length + 40;
        afterPending = context;
      }
    } else if (hits.length > 0 && afterPending > 0) {
      hits[hits.length - 1].after.push({ n, text: clip(line, maxLineChars).text });
      afterPending -= 1;
    }
    if (context > 0) {
      before.push({ n, text: clip(line, maxLineChars).text });
      while (before.length > context) before.shift();
    }
  });

  return {
    pattern: options.pattern,
    hits,
    matchLines,
    occurrences,
    hitsTruncated: matchLines > hits.length,
    scannedLines: file.totalLines,
  };
}

const OUTLINE_RULES = {
  markdown: [/^#{1,6}\s+\S/, /^={3,}\s*$/, /^-{3,}\s*$/],
  code: [
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|def|struct|enum|impl|interface|trait|type)\s+\w+/,
    /^(?:public|private|protected|internal)?\s*(?:static\s+|final\s+)?(?:class|interface|void|fun|object)\s+\w+/,
    /^#{1,6}\s+\S/,
  ],
  log: [
    /^[-=*#]{4,}.*$/,
    /^\s*(?:begin|start|end|finish)\s+(?:of\s+)?[A-Za-z_][\w .:-]{2,60}$/i,
    /^\[[^\]]{3,60}\]\s*$/,
    /^\s*[A-Z][A-Za-z0-9 _/-]{3,50}[:：]\s*$/,
  ],
  data: [/^[A-Za-z_][\w.-]*\s*[:=]\s*$/, /^---\s*$/, /^"""/],
};

function outlineKind(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if ([".md", ".markdown", ".mdx"].includes(ext)) return "markdown";
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".java", ".kt", ".go", ".rs", ".c", ".cpp", ".h", ".cs"].includes(ext)) return "code";
  if ([".yaml", ".yml", ".json", ".toml", ".ini", ".conf", ".xml"].includes(ext)) return "data";
  return "log";
}

/** 结构骨架：找出章节/阶段标记，给模型一张可跳转的目录。 */
export async function outline(file, options = {}) {
  const limit = Math.max(1, Math.min(400, Math.floor(options.limit ?? 80)));
  const kind = options.pattern ? "pattern" : outlineKind(file.path);
  const regexes = options.pattern
    ? [new RegExp(options.fixed ? options.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : options.pattern, options.ignoreCase ? "i" : "")]
    : OUTLINE_RULES[kind].map((r) => new RegExp(r.source, r.flags));

  const anchors = [];
  await eachLine(file, (line, n) => {
    if (line.length === 0 || line.length > 400) return;
    if (regexes.some((re) => re.test(line))) anchors.push({ line: n, text: clip(line.trim(), 160).text });
  });

  let sampled = anchors;
  let truncated = false;
  if (anchors.length > limit) {
    truncated = true;
    const step = anchors.length / limit;
    sampled = Array.from({ length: limit }, (_, i) => anchors[Math.floor(i * step)]);
  }

  // 没有结构标记的文件（内核日志、纯数据 dump）：退化成"胶片条"——
  // 把文件等分成若干段，每段给出起始行 + 该段首行内容，用来定位大致位置。
  if (sampled.length < 3 && file.totalLines >= 400) {
    const buckets = Math.min(40, Math.max(8, Math.floor(limit / 2)));
    const step = Math.ceil(file.totalLines / buckets);
    const segments = [];
    for (let from = 1; from <= file.totalLines; from += step) {
      const to = Math.min(file.totalLines, from + step - 1);
      const one = await readLines(file, from, 1, { maxChars: 400, maxLineChars: 110 });
      segments.push({ from, to, text: one.lines[0]?.text ?? "" });
    }
    return { anchors: [], totalAnchors: anchors.length, truncated: false, kind: `${kind} (no markers)`, segments };
  }

  return { anchors: sampled, totalAnchors: anchors.length, truncated, kind };
}

/** 统计：体量、行尾、空行、行宽，以及可选的 groupBy 计数（日志 tag / 时间戳桶）。 */
export async function stats(file, options = {}) {
  const groupBy = options.groupBy ? compile(options.groupBy, options) : null;
  const top = Math.max(1, Math.min(200, Math.floor(options.top ?? 20)));
  const groups = new Map();
  let blank = 0;
  let maxLine = 0;
  let maxLineAt = 0;
  let totalChars = 0;
  let unmatched = 0;
  let overflow = 0;

  await eachLine(file, (line, n) => {
    totalChars += line.length;
    if (line.trim() === "") blank += 1;
    if (line.length > maxLine) {
      maxLine = line.length;
      maxLineAt = n;
    }
    if (!groupBy) return;
    groupBy.lastIndex = 0;
    const m = groupBy.exec(line);
    if (!m) {
      unmatched += 1;
      return;
    }
    const key = (m[1] ?? m[0] ?? "").trim().slice(0, 80) || "(empty)";
    if (groups.has(key)) groups.set(key, groups.get(key) + 1);
    else if (groups.size < 20000) groups.set(key, 1);
    else overflow += 1;
  });

  let ranked;
  if (groupBy) {
    const entries = [...groups.entries()].map(([key, count]) => ({ key, count }));
    entries.sort(options.sort === "count" ? (a, b) => b.count - a.count || a.key.localeCompare(b.key) : (a, b) => a.key.localeCompare(b.key, "zh"));
    ranked = entries.slice(0, top);
  }

  return {
    lines: file.totalLines,
    bytes: file.size,
    encoding: file.encoding,
    encodingSource: file.encodingSource,
    eol: file.eol,
    blankLines: blank,
    maxLineLength: maxLine,
    maxLineAt,
    avgLineLength: file.totalLines ? Math.round((totalChars / file.totalLines) * 10) / 10 : 0,
    groups: ranked,
    groupCount: groups.size,
    groupUnmatched: unmatched,
    groupOverflow: overflow,
  };
}

export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.7 + other * 0.28);
}
