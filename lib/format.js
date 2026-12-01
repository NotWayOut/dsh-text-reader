// 把 reader 的六种模式 + 输出预算/续读提示，统一渲染成模型可消费的一段文本。
// 所有模式共享同一条头部信息行，模型不必再猜文件规模和编码。

import { estimateTokens } from "./reader.js";

const MODES = new Set(["auto", "head", "tail", "range", "find", "outline", "stats"]);

export function humanBytes(bytes) {
  if (!Number.isFinite(bytes)) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${i === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[i]}`;
}

function num(n) {
  return Number(n).toLocaleString("en-US");
}

/** 行号右对齐宽度：避免 4 位/7 位行号混排时正文参差。 */
function padWidth(maxLine) {
  return String(Math.max(1, maxLine)).length;
}

function fmtLine(n, width, text, marker = "|") {
  return `${String(n).padStart(width)}${marker} ${text}`;
}

export function header(file) {
  return `# ${file.path}\n_${num(file.totalLines)} lines · ${humanBytes(file.size)} · ${file.encoding}${file.encodingSource === "forced" ? " (forced)" : ""} · ${file.eol}${file.binary ? " · BINARY-LIKE" : ""}_`;
}

export function renderRange(file, ranged, mode) {
  const width = padWidth(ranged.endLine || 1);
  const body = ranged.lines.map((line) => fmtLine(line.n, width, line.text));
  const out = [header(file), body.join("\n")];
  const notes = [];
  if (ranged.clippedChars > 0) notes.push(`${num(ranged.clippedChars)} chars clipped from over-long lines (limit ${num(2000)} per line; use mode=range with a narrower start/end to see them whole).`);
  if (ranged.truncatedLines && ranged.nextStartLine) {
    notes.push(`Stopped at the output budget. Continue with startLine=${ranged.nextStartLine} (${num(file.totalLines - ranged.nextStartLine + 1)} lines left).`);
  } else if (mode === "head" && ranged.endLine < file.totalLines) {
    notes.push(`Continued read available: startLine=${ranged.endLine + 1}.`);
  }
  if (notes.length) out.push(`\n_${notes.join(" ")}_`);
  return out.join("\n");
}

export function renderFind(file, found, options) {
  const out = [header(file)];
  const mode = `find ${options.fixed ? "" : "/"}${found.pattern}${options.fixed ? "" : "/"}${options.ignoreCase ? "i" : ""}`;
  out.push(`_${mode} — ${num(found.occurrences)} match(es) on ${num(found.matchLines)} line(s), showing ${found.hits.length}_`);
  if (!found.hits.length) {
    out.push("\nNo match. Try fixed=true for literal text, or drop ignoreCase.");
    return out.join("\n");
  }
  const width = padWidth(found.hits[found.hits.length - 1].line + (options.context || 0));
  for (const hit of found.hits) {
    if (hit.before.length) out.push(hit.before.map((b) => fmtLine(b.n, width, b.text, " ")).join("\n"));
    out.push(fmtLine(hit.line, width, hit.text, ":"));
    if (hit.after.length) out.push(hit.after.map((b) => fmtLine(b.n, width, b.text, " ")).join("\n"));
  }
  const notes = [];
  if (found.hitsTruncated) notes.push(`+${num(found.matchLines - found.hits.length)} more matching line(s); raise limit (max 500) or narrow the pattern.`);
  if (options.context === 0 && found.hits.length) notes.push("Add context=3 for ±3 lines around each hit.");
  if (notes.length) out.push(`\n_${notes.join(" ")}_`);
  return out.join("\n");
}

export function renderOutline(file, outlined) {
  const out = [header(file), `_${outlined.kind} outline — ${num(outlined.totalAnchors)} anchor(s)${outlined.truncated ? `, ${outlined.anchors.length} sampled evenly` : ""}_`];
  if (outlined.segments?.length) {
    out.push("");
    const width = padWidth(outlined.segments[outlined.segments.length - 1].to);
    out.push(
      outlined.segments
        .map((s) => `${String(s.from).padStart(width)}~${String(s.to).padStart(width)}  ${s.text}`)
        .join("\n"),
    );
    out.push(`\n_Segment map: ${num(outlined.segments.length)} equal slices. Pick a slice and read it with startLine._`);
    return out.join("\n");
  }
  if (!outlined.anchors.length) {
    out.push("\nNo structural anchors found. Pass pattern (regex) to define what counts as a section header.");
    return out.join("\n");
  }
  const width = padWidth(outlined.anchors[outlined.anchors.length - 1].line);
  out.push(outlined.anchors.map((a) => fmtLine(a.line, width, a.text)).join("\n"));
  out.push(`\n_Read a section with startLine=<anchor line>, lines=<span>._`);
  return out.join("\n");
}

export function renderStats(file, stat) {
  const out = [header(file)];
  const blankPct = stat.lines ? ((stat.blankLines / stat.lines) * 100).toFixed(1) : "0.0";
  out.push(
    [
      `bytes      ${num(stat.bytes)} (${humanBytes(stat.bytes)})`,
      `lines      ${num(stat.lines)}`,
      `blank      ${num(stat.blankLines)} (${blankPct}%)`,
      `line width avg ${stat.avgLineLength} · max ${num(stat.maxLineLength)} (line ${num(stat.maxLineAt)})`,
      `eol        ${stat.eol}`,
      `encoding   ${stat.encoding} (${stat.encodingSource})`,
    ].join("\n"),
  );
  if (stat.groups?.length) {
    const max = Math.max(...stat.groups.map((g) => g.count));
    const keyWidth = Math.min(40, Math.max(...stat.groups.map((g) => g.key.length)));
    out.push(
      `\ngroupBy — ${num(stat.groupCount)} distinct key(s), ${num(stat.groups.reduce((a, b) => a + b.count, 0))} of ${num(stat.lines)} lines matched${stat.groupUnmatched ? `, ${num(stat.groupUnmatched)} unmatched` : ""}${stat.groupOverflow ? `, ${num(stat.groupOverflow)} overflow` : ""}`,
    );
    out.push(
      stat.groups
        .map((g) => {
          const bar = "█".repeat(Math.max(1, Math.round((g.count / max) * 24)));
          return `  ${g.key.padEnd(keyWidth)}  ${String(num(g.count)).padStart(9)}  ${bar}`;
        })
        .join("\n"),
    );
    if (stat.groupCount > stat.groups.length) out.push(`  … ${num(stat.groupCount - stat.groups.length)} more key(s) (raise top, max 200)`);
  } else if (stat.groupUnmatched) {
    out.push(`\n_groupBy matched 0 of ${num(stat.groupUnmatched)} lines — check the pattern (it is a regex; use fixed=true for literal text, and remember it runs per line)._`);
  }
  return out.join("\n");
}

export function summarize(text, file) {
  return {
    chars: text.length,
    estimatedTokens: estimateTokens(text),
    lines: file.totalLines,
  };
}

export { MODES };
