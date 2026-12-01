// dsh-text-reader —— 把「读长文本」变成一次工具调用，而不是一串临时脚本。
// 注册一个 read_text 工具：定位行 → 按字节窗口解码 → 按预算输出 + 续读游标。

import { defineTool } from "@deepseek-ai/dsh-tools";
import { readText } from "./read.js";

export const name = "text-reader";
export const inject = ["tools"];

const DESCRIPTION = `Read a text file by lines, with the file indexed once on disk instead of loaded into context.

Modes (pick one, or leave mode unset and it is inferred from the arguments):
- head (default): first lines. Use startLine+lines for anywhere in the file.
- tail: last N lines (tail=N). Best for "what happened at the end".
- range: startLine (1-based) + lines, or startLine+endLine.
- find: regex/literal search with total match count and optional ±context lines. Statistics are computed over the WHOLE file even when only a few hits are shown.
- outline: structural anchors (markdown headings, code definitions, log section banners) — use it to get a table of contents before reading.
- stats: size/lines/encoding/line-width plus optional groupBy histogram, e.g. groupBy="^(\\\\d\\\\d:\\\\d\\\\d:\\\\d\\\\d)" for per-second log density, or groupBy="I (\\\\w+)" for per-tag counts.

Use this instead of writing throwaway scripts or shelling out to grep/awk/python when a file is large (multi-MB, 100k+ lines), when you need counts/aggregates rather than matching lines, when the encoding is unknown (UTF-8 / UTF-16LE / GBK are auto-detected), or when you need the total match count but only a few samples.

Output is capped by maxChars (default 24000) and the result reports nextStartLine, so you can continue reading instead of guessing offsets. Line numbers in the output are 1-based and reusable as startLine/endLine.`;

function cwdOf(exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd;
    if (typeof cwd === "string" && cwd) return cwd;
  } catch {
    /* fall through */
  }
  return undefined;
}

const PROMPT_HINT = `### Text files
For text files larger than ~2,000 lines (logs, traces, dumps, big CSVs), use the \`read_text\` tool instead of \`read\`, \`grep\`, or one-off scripts: it indexes the file once on disk, returns 1-based line-numbered ranges, counts matches over the whole file while showing only a few, auto-detects UTF-8/UTF-16/GBK, and reports \`nextStartLine\` when output is capped. For an unfamiliar large file, call it with mode="outline" first; when you need counts per tag or per time bucket rather than matching lines, use mode="stats" with groupBy. Do not write throwaway analysis scripts for what read_text can answer in one call.`;

export function apply(ctx, config = {}) {
  const defaultChars = Number.isFinite(config.maxChars) ? config.maxChars : undefined;

  ctx.inject(["tools"], (sctx) => {
    if (config.enabled === false) return () => {};

    const dispose = sctx.tools.register(
      defineTool({
        name: "read_text",
        description: DESCRIPTION,
        parameters: {
          path: { type: "string", required: true, description: "File to read. Absolute, or relative to the session working directory. Directories are rejected." },
          mode: { type: "string", description: 'auto | head | tail | range | find | outline | stats. Omit for auto: pattern→find, groupBy→stats, startLine→range, tail→tail, else head.' },
          startLine: { type: "number", description: "1-based first line to return (range/head)." },
          endLine: { type: "number", description: "1-based last line to return (range)." },
          lines: { type: "number", description: "How many lines to return from startLine (default 150; head/range)." },
          tail: { type: "number", description: "Return the last N lines (implies mode=tail)." },
          pattern: { type: "string", description: "Regex (or literal when fixed=true) for mode=find." },
          fixed: { type: "boolean", description: "Treat pattern as a literal string, not a regex." },
          ignoreCase: { type: "boolean", description: "Case-insensitive matching." },
          context: { type: "number", description: "Lines of context before/after each hit (find, 40: 0-20)." },
          limit: { type: "number", description: "Max hits to show (find, default 40) or anchors (outline, default 80). Total counts are unaffected." },
          groupBy: { type: "string", description: "Regex with one capture group; counts lines per captured key (stats). Implies mode=stats." },
          sort: { type: "string", description: 'stats groupBy ordering: "count" (default) or "key" (chronological — use for timestamps).' },
          top: { type: "number", description: "How many groupBy keys to show (stats, default 20, max 200)." },
          encoding: { type: "string", description: "Force an encoding: utf-8, utf-16le, utf-16be, gbk, gb18030, big5, shift_jis, windows-1252. Auto-detected by default." },
          maxChars: { type: "number", description: "Output budget in characters (default 24000, max 200000). Truncation reports nextStartLine." },
          maxLineChars: { type: "number", description: "Per-line display cap (default 2000 for range/head, 400 for find). Over-long lines are clipped with a char count." },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              text: { type: "string", required: true, description: "Rendered result: header line, numbered content, truncation notes." },
              path: { type: "string", required: true },
              mode: { type: "string", required: true },
              encoding: { type: "string", required: true },
              totalLines: { type: "number", required: true },
              bytes: { type: "number", required: true },
              truncated: { type: "boolean", required: true },
              nextStartLine: { type: "number", required: true, description: "Pass as startLine to continue; 0 when nothing is left." },
            },
          },
          render(_args, value) {
            return [{ type: "text", text: value.text }];
          },
        },
        async execute(args, exec) {
          exec?.signal?.throwIfAborted?.();
          const result = await readText(args, { cwd: cwdOf(exec), maxChars: defaultChars });
          return {
            text: result.text,
            path: result.path,
            mode: result.mode,
            encoding: result.encoding,
            totalLines: result.totalLines,
            bytes: result.bytes,
            truncated: result.truncated,
            nextStartLine: result.nextStartLine,
          };
        },
      }),
    );

    return () => {
      if (typeof dispose === "function") dispose();
    };
  });

  // 系统提示里加一段使用指引：否则模型仍然会拿 read/grep 硬啃大文件。
  // systemPrompt 不属于必需依赖，用动态 inject，宿主没提供时静默跳过。
  if (config.promptHint !== false) {
    ctx.inject(["systemPrompt"], (sctx) => {
      try {
        const disposeHint = sctx.systemPrompt.section({ name: "text-reader:hint", order: 520, text: PROMPT_HINT });
        return () => {
          if (typeof disposeHint === "function") disposeHint();
        };
      } catch {
        return () => {};
      }
    });
  }
}

export default { name, inject, apply };
