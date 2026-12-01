// 模式派发：插件工具与 CLI 共用这一层，保证两边行为完全一致。

import { findLines, openText, outline, readLines, resolvePath, stats } from "./reader.js";
import { MODES, renderFind, renderOutline, renderRange, renderStats } from "./format.js";

const DEFAULT_CHARS = 24000;
const MIN_CHARS = 500;
const MAX_CHARS = 200000;

function clampChars(value) {
  if (!Number.isFinite(value)) return DEFAULT_CHARS;
  return Math.min(MAX_CHARS, Math.max(MIN_CHARS, Math.floor(value)));
}

function pickMode(args) {
  const requested = typeof args.mode === "string" ? args.mode.toLowerCase() : "auto";
  if (requested !== "auto") {
    if (!MODES.has(requested)) throw new Error(`unknown mode "${args.mode}" — one of: ${[...MODES].join(", ")}`);
    return requested;
  }
  if (args.pattern) return "find";
  if (args.groupBy) return "stats";
  if (args.tail) return "tail";
  if (args.startLine || args.endLine) return "range";
  if (args.outline) return "outline";
  return "head";
}

/**
 * @returns {Promise<{text:string, mode:string, path:string, encoding:string, totalLines:number, bytes:number, truncated:boolean, nextStartLine:number}>}
 */
export async function readText(args = {}, context = {}) {
  const cwd = context.cwd;
  const target = resolvePath(args.path, cwd);
  const file = await openText(target, { encoding: args.encoding });
  const maxChars = clampChars(args.maxChars ?? context.maxChars);
  const mode = pickMode(args);

  if (file.binary) {
    const text = `# ${file.path}\n_${humanBytesSafe(file.size)} · looks binary (NUL/control bytes) · not indexed as text_\n\nThis does not look like text. If it is a known text encoding, pass encoding explicitly (e.g. encoding="utf-16le" or "gb18030"); for binary formats use a hexdump/strings tool instead.`;
    return finalize(text, { mode, file, truncated: false, nextStartLine: 0 });
  }

  if (mode === "head") {
    const count = args.lines ?? args.count ?? 150;
    const ranged = await readLines(file, 1, count, { maxChars, maxLineChars: args.maxLineChars });
    return finalize(renderRange(file, ranged, mode), { mode, file, truncated: ranged.truncatedLines, nextStartLine: ranged.nextStartLine ?? 0 });
  }

  if (mode === "tail") {
    const count = Math.max(1, Math.floor(args.tail ?? args.lines ?? 80));
    const from = Math.max(1, file.totalLines - count + 1);
    const ranged = await readLines(file, from, count, { maxChars, maxLineChars: args.maxLineChars });
    return finalize(renderRange(file, ranged, mode), { mode, file, truncated: false, nextStartLine: 0 });
  }

  if (mode === "range") {
    const from = Math.max(1, Math.floor(args.startLine ?? 1));
    const to = args.endLine ? Math.floor(args.endLine) : undefined;
    const count = to ? Math.max(1, to - from + 1) : Math.max(1, Math.floor(args.lines ?? 150));
    const ranged = await readLines(file, from, count, { maxChars, maxLineChars: args.maxLineChars });
    if (!ranged.lines.length) {
      return finalize(`# ${file.path}\n_${file.totalLines} lines total — startLine ${from} is past the end._`, { mode, file, truncated: false, nextStartLine: 0 });
    }
    return finalize(renderRange(file, ranged, mode), { mode, file, truncated: ranged.truncatedLines, nextStartLine: ranged.nextStartLine ?? 0 });
  }

  if (mode === "find") {
    const found = await findLines(file, {
      pattern: args.pattern,
      fixed: args.fixed === true,
      ignoreCase: args.ignoreCase === true,
      context: args.context ?? 0,
      limit: args.limit ?? 40,
      maxLineChars: args.maxLineChars,
      maxChars,
    });
    return finalize(renderFind(file, found, args), { mode, file, truncated: found.hitsTruncated, nextStartLine: 0, extra: { matches: found.occurrences, matchedLines: found.matchLines } });
  }

  if (mode === "outline") {
    const outlined = await outline(file, { pattern: args.pattern, fixed: args.fixed === true, ignoreCase: args.ignoreCase === true, limit: args.limit ?? 80 });
    return finalize(renderOutline(file, outlined), { mode, file, truncated: outlined.truncated, nextStartLine: 0, extra: { anchors: outlined.totalAnchors } });
  }

  const stat = await stats(file, {
    groupBy: args.groupBy,
    sort: args.sort === "key" ? "key" : "count",
    top: args.top ?? 20,
    ignoreCase: args.ignoreCase === true,
    fixed: args.fixed === true,
  });
  return finalize(renderStats(file, stat), { mode: "stats", file, truncated: false, nextStartLine: 0, extra: { groups: stat.groupCount } });
}

function humanBytesSafe(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function finalize(text, { mode, file, truncated, nextStartLine, extra }) {
  return {
    text,
    mode,
    path: file.path,
    encoding: file.encoding,
    totalLines: file.totalLines,
    bytes: file.size,
    truncated: Boolean(truncated),
    nextStartLine: nextStartLine || 0,
    ...(extra ? { extra } : {}),
  };
}
