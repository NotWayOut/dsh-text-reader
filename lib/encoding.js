// 编码探测：BOM → UTF-16 零字节分布 → UTF-8 严格解码 → GB18030 兜底。
// 只读文件头若干 KB，不做全文解码，40MB 日志也能在 1ms 内定下编码。

const BOM_TABLE = [
  { bytes: [0xef, 0xbb, 0xbf], encoding: "utf-8", size: 3 },
  { bytes: [0xff, 0xfe], encoding: "utf-16le", size: 2 },
  { bytes: [0xfe, 0xff], encoding: "utf-16be", size: 2 },
];

const ALIASES = {
  utf8: "utf-8",
  "utf-8": "utf-8",
  ascii: "utf-8",
  utf16: "utf-16le",
  "utf-16": "utf-16le",
  utf16le: "utf-16le",
  "utf-16le": "utf-16le",
  utf16be: "utf-16be",
  "utf-16be": "utf-16be",
  gbk: "gbk",
  cp936: "gbk",
  gb2312: "gbk",
  gb18030: "gb18030",
  big5: "big5",
  shiftjis: "shift_jis",
  shift_jis: "shift_jis",
  latin1: "windows-1252",
  "windows-1252": "windows-1252",
  binary: "binary",
};

export function normalizeEncoding(name) {
  if (!name) return undefined;
  const key = String(name).trim().toLowerCase();
  const resolved = ALIASES[key];
  if (!resolved) {
    throw new Error(
      `unknown encoding "${name}" — use one of: utf-8, utf-16le, utf-16be, gbk, gb18030, big5, shift_jis, windows-1252`,
    );
  }
  return resolved;
}

export function isUtf16(encoding) {
  return encoding === "utf-16le" || encoding === "utf-16be";
}

/** 该编码的换行符 0x0A 在字节流里是否安全（不会被多字节字符的内部字节混淆）。 */
export function isNewlineSafe(encoding) {
  return encoding !== "utf-16le" && encoding !== "utf-16be";
}

function matchBom(head) {
  for (const entry of BOM_TABLE) {
    if (head.length >= entry.size && entry.bytes.every((b, i) => head[i] === b)) return entry;
  }
  return null;
}

function utf8Valid(buf) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    // 采样点可能正好切在一个多字节字符中间，最多回退 3 个字节再试一次。
    for (let drop = 1; drop <= 3 && drop < buf.length; drop += 1) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - drop));
        return true;
      } catch {
        /* keep trying */
      }
    }
    return false;
  }
}

function zeroDistribution(buf) {
  let evenZeros = 0;
  let oddZeros = 0;
  let pairs = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    pairs += 1;
    if (buf[i] === 0) evenZeros += 1;
    if (buf[i + 1] === 0) oddZeros += 1;
  }
  return { even: pairs ? evenZeros / pairs : 0, odd: pairs ? oddZeros / pairs : 0 };
}

function controlRatio(buf) {
  let bad = 0;
  for (const byte of buf) {
    if (byte === 0) return 1;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20) || byte === 0x7f) bad += 1;
  }
  return bad / Math.max(1, buf.length);
}

/**
 * 探测编码。返回 { encoding, bomSize, source, binary }。
 * @param {Buffer} head 文件头（建议 64KB）
 * @param {string} [forced] 用户显式指定的编码，优先级最高
 */
export function sniffEncoding(head, forced) {
  if (forced) {
    const encoding = normalizeEncoding(forced);
    if (encoding === "binary") return { encoding: "utf-8", bomSize: 0, source: "forced", binary: true };
    const bom = matchBom(head);
    const bomSize = bom && bom.encoding === encoding ? bom.size : 0;
    return { encoding, bomSize, source: "forced", binary: false };
  }

  const bom = matchBom(head);
  if (bom) {
    return { encoding: bom.encoding, bomSize: bom.size, source: "bom", binary: false };
  }

  // 没有 BOM 的 UTF-16：ASCII 文本的高字节恒为 0，位置分布就是判别器。
  if (head.length >= 4) {
    const sample = head.subarray(0, Math.min(head.length, 8192) & ~1);
    const dist = zeroDistribution(sample);
    if (dist.odd > 0.3 && dist.even < 0.05) {
      return { encoding: "utf-16le", bomSize: 0, source: "zero-pattern", binary: false };
    }
    if (dist.even > 0.3 && dist.odd < 0.05) {
      return { encoding: "utf-16be", bomSize: 0, source: "zero-pattern", binary: false };
    }
  }

  const sample = head.subarray(0, Math.min(head.length, 65536));
  if (sample.length === 0) return { encoding: "utf-8", bomSize: 0, source: "empty", binary: false };

  if (utf8Valid(sample)) {
    const binary = controlRatio(sample.subarray(0, Math.min(sample.length, 4096))) > 0.05;
    return { encoding: "utf-8", bomSize: 0, source: binary ? "bytes" : "utf8-check", binary };
  }

  // 不是合法 UTF-8：优先按中文环境的 GBK/GB18030 解，中文日志里这一步命中率最高。
  return { encoding: "gb18030", bomSize: 0, source: "gb18030-fallback", binary: false };
}

const DECODER_CACHE = new Map();

export function decoderFor(encoding, options) {
  const key = `${encoding}|${options?.fatal ? "f" : "n"}`;
  let decoder = DECODER_CACHE.get(key);
  if (!decoder) {
    decoder = new TextDecoder(encoding, { fatal: Boolean(options?.fatal), ignoreBOM: false });
    DECODER_CACHE.set(key, decoder);
  }
  return decoder;
}

export function decodeBuffer(buf, encoding) {
  if (buf.length === 0) return "";
  try {
    return decoderFor(encoding).decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}
