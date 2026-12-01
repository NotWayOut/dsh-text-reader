// 真实日志冒烟 + 性能基准：node test/bench.mjs
import { openText, stats, findLines, readLines } from "../lib/reader.js";
import { readText } from "../lib/read.js";

const BOOT = "D:/Users/NotWayOut/Desktop/开发/bootlog/boot-20261130-210734.log";
const KERNEL = "D:/Users/NotWayOut/Desktop/开发/bootlog/kernel-20261130-210734.log";

function ms(t0) {
  return `${(performance.now() - t0).toFixed(0)}ms`;
}

const t0 = performance.now();
const boot = await openText(BOOT);
console.log(`index ${boot.totalLines} lines / ${(boot.size / 1048576).toFixed(1)} MB: ${ms(t0)}`);

const t1 = performance.now();
const again = await openText(BOOT);
console.log(`cached open: ${ms(t1)} (same object: ${again === boot})`);

const t2 = performance.now();
const ranged = await readLines(boot, 100000, 20, {});
console.log(`range@100000: ${ms(t2)} → lines ${ranged.startLine}-${ranged.endLine}`);

const t3 = performance.now();
const found = await findLines(boot, { pattern: "SystemServerTiming", limit: 5 });
console.log(`find: ${ms(t3)} → ${found.occurrences} match(es) / ${found.matchLines} line(s)`);

const t4 = performance.now();
const byMinute = await stats(boot, { groupBy: "^\\S+ (\\d\\d:\\d\\d)", sort: "key", top: 5 });
console.log(`groupBy minute: ${ms(t4)} → ${byMinute.groupCount} keys, top: ${byMinute.groups.map((g) => `${g.key}=${g.count}`).join(" ")}`);

const t5 = performance.now();
const byTag = await stats(boot, { groupBy: "\\s[VDIWEF] (\\w+?):", sort: "count", top: 5 });
console.log(`groupBy tag: ${ms(t5)} → top: ${byTag.groups.map((g) => `${g.key}=${g.count}`).join(" ")}`);

const t6 = performance.now();
const result = await readText({ path: KERNEL, mode: "outline", limit: 10 });
console.log(`kernel outline: ${ms(t6)} → ${result.text.split("\n").length} lines rendered`);

// 一次调用的上下文成本：输出字符数 vs 文件体积
const head = await readText({ path: BOOT, lines: 120 });
console.log(`120 行输出: ${head.text.length} 字符，文件 ${boot.size} 字节 → ${(head.text.length / boot.size * 100).toFixed(2)}%`);
