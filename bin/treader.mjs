#!/usr/bin/env node
// treader —— 与 read_text 工具同源的命令行入口，用来替代「每次现写一个 py 探针」。
//
//   treader boot.log --tail 50
//   treader boot.log --find "SystemServerTiming" -C 2
//   treader boot.log --stats --group-by "^(\d\d:\d\d:\d\d)" --sort key
//   treader boot.log --outline
//   treader boot.log --start 1200 --lines 40

import { readText } from "../lib/read.js";

function parse(argv) {
  const args = { _: [] };
  const valueFlags = new Map([
    ["--mode", "mode"],
    ["--start", "startLine"],
    ["--start-line", "startLine"],
    ["--end", "endLine"],
    ["--end-line", "endLine"],
    ["--lines", "lines"],
    ["--count", "lines"],
    ["--tail", "tail"],
    ["--find", "pattern"],
    ["--pattern", "pattern"],
    ["--context", "context"],
    ["-C", "context"],
    ["--limit", "limit"],
    ["--group-by", "groupBy"],
    ["--group", "groupBy"],
    ["--sort", "sort"],
    ["--top", "top"],
    ["--encoding", "encoding"],
    ["--max-chars", "maxChars"],
    ["--max-line-chars", "maxLineChars"],
    ["--path", "path"],
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      args.help = true;
      continue;
    }
    if (token === "--json") {
      args.json = true;
      continue;
    }
    if (token === "--fixed") {
      args.fixed = true;
      continue;
    }
    if (token === "-i" || token === "--ignore-case") {
      args.ignoreCase = true;
      continue;
    }
    if (token === "--head") {
      args.mode = "head";
      continue;
    }
    if (token === "--stats") {
      args.mode = "stats";
      continue;
    }
    if (token === "--outline") {
      args.mode = "outline";
      continue;
    }
    if (token === "--tail") {
      args.mode = "tail";
      // --tail 50 / --tail=50 都接受；单独 --tail 默认 80 行
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        args.tail = Number(next);
        i += 1;
      }
      continue;
    }
    const eq = token.indexOf("=");
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    if (valueFlags.has(flag)) {
      const key = valueFlags.get(flag);
      const raw = inline ?? argv[++i];
      if (raw === undefined) throw new Error(`${flag} needs a value`);
      args[key] = ["startLine", "endLine", "lines", "tail", "context", "limit", "top", "maxChars", "maxLineChars"].includes(key) ? Number(raw) : raw;
      continue;
    }
    if (flag.startsWith("-")) throw new Error(`unknown flag ${flag}`);
    args._.push(token);
  }

  if (!args.path && args._.length) {
    const [first, ...rest] = args._;
    args.path = first;
    args._ = rest;
    // 允许 `treader file.log 1200 40` 这种位置参数直读区间
    if (!args.startLine && args._.length && /^\d+$/.test(args._[0])) args.startLine = Number(args._[0]);
    if (!args.lines && args._.length > 1 && /^\d+$/.test(args._[1])) args.lines = Number(args._[1]);
  }
  return args;
}

const HELP = `treader — 结构化文本读取器（与 dsh 的 read_text 工具同一内核）

用法
  treader <file> [选项]

读取
  --start <n> --lines <n>     从第 n 行起读 m 行（等价 --mode range）
  --end <n>                   读到第 n 行
  --tail [n]                  末尾 n 行（默认 80）
  --head                      开头（默认行为）

检索
  --find <pattern>            正则检索，统计全文命中数，只展示前 limit 条
  --fixed                     把 pattern 当字面量
  -i, --ignore-case
  -C, --context <n>           命中前后各 n 行

结构与统计
  --outline                   章节/阶段骨架
  --stats                     体量、行宽、空行、行尾
  --group-by <regex>          按捕获组计数（日志 tag / 时间戳桶）
  --sort key|count            groupBy 排序，时间戳用 key
  --top <n>                   展示前 n 组（默认 20）

其它
  --encoding <name>           强制编码（utf-8 / utf-16le / gbk / gb18030 ...）
  --max-chars <n>             输出预算（默认 24000）
  --json                      输出结构化字段而非文本
`;

async function main() {
  let args;
  try {
    args = parse(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${HELP}`);
    process.exit(2);
  }
  if (args.help || !args.path) {
    process.stdout.write(HELP);
    process.exit(args.help ? 0 : 2);
  }

  try {
    const result = await readText(args, { cwd: process.cwd() });
    if (args.json) process.stdout.write(`${JSON.stringify({ ...result, text: undefined }, null, 2)}\n`);
    else process.stdout.write(`${result.text}\n`);
  } catch (error) {
    process.stderr.write(`treader: ${error.message}\n`);
    process.exit(1);
  }
}

main();
