# dsh-text-reader

[![test](https://github.com/NotWayOut/dsh-text-reader/actions/workflows/test.yml/badge.svg)](https://github.com/NotWayOut/dsh-text-reader/actions/workflows/test.yml)

给 DeepSeek Harness 的**结构化文本读取器**：注册一个 `read_text` 工具，顺带一个同内核的命令行 `treader`。

解决的问题很具体——读长日志不该变成「写无限个一次性 Python 探针」：

- 文件在磁盘上索引一次（只存每行起始字节偏移），之后任意行区间都是 O(1) 定位；
- 统计、检索、直方图在**进程内**流式算完，只把结果带回上下文；
- 输出有硬预算（默认 24000 字符），截断时告诉你 `nextStartLine`，可以接着读；
- 编码自动识别：UTF-8 / UTF-16LE·BE（含无 BOM）/ GBK·GB18030 / Big5；二进制文件直接拒读而不是塞进上下文。

## 收录声明

本项目授权 DSH Plugin（[https://dsh-plugin.org/](https://dsh-plugin.org/)）收录本仓库，并在该站展示插件信息。

> This project authorizes DSH Plugin (https://dsh-plugin.org/) to list this repository and display its plugin information.

- 收录类别：**Tools & Capabilities（工具与能力）**
- 本插件由社区维护（作者 NotWayOut），与 DeepSeek AI 无隶属关系。

## 安装

```powershell
# 源码安装：公开仓库，pnpm 走 HTTPS，不需要任何凭据
dsh plugin --profile web add github:NotWayOut/dsh-text-reader

# 发布到 npm 之后的一键安装形态（目前尚未发布到 npm，见下方 Releases）
dsh plugin --profile web add dsh-text-reader
```

上例统一用 `--profile web`；换成你自己的 profile 名即可（DSH 默认桌面 profile 是 `desktop`）。通过插件通道安装会把本包加进 profile 的 bundles 并自动挂载。

或手动挂载：把本目录链接/复制到 `<DSH_HOME>\profiles\desktop\node_modules\dsh-text-reader`，然后在同目录的 `cordis.patch.yml` 追加：

```yaml
- insert:
    - id: text-reader
      name: 'dsh-text-reader'
```

改完重启 dsh（或重载插件）后，工具列表里会出现 `read_text`。

CLI 不需要安装，直接 `node bin/treader.mjs <file> [选项]`；想全局用就 `npm link`。

### 用打好的包安装

仓库不提交 `dist/`；正式产物以 [Releases](https://github.com/NotWayOut/dsh-text-reader/releases) 附件形式发布，本地 `npm pack` 也会生成同样的两份：

| 文件 | 用途 |
| --- | --- |
| `dsh-text-reader-0.1.0.tgz` | 正式插件包，给 `dsh plugin add` / pnpm 用 |
| `dsh-text-reader-0.1.0.zip` | 同内容 + 顶层目录，手动解压到 `node_modules` 用 |
| `SHA256SUMS.txt` | 两份产物的 sha256 |

```powershell
dsh plugin --profile web add "file:<本仓库所在目录>\dsh-text-reader\dist\dsh-text-reader-0.1.0.tgz"
```

重新打包：

```powershell
npm pack --pack-destination dist
```

包里只含 `lib/` `bin/` `cordis.patch.yml` `README.md` `LICENSE` `package.json`——`test/` 和 `dist/` 不进包（由 `files` 字段控制）。

## 工具参数（`read_text`）

| 参数 | 说明 |
| --- | --- |
| `path*` | 文件路径，绝对或相对会话工作目录；目录会被拒绝 |
| `mode` | `head`(默认) / `tail` / `range` / `find` / `outline` / `stats`；省略则按参数推断 |
| `startLine` `endLine` `lines` | 1-based 行区间；`lines` 默认 150 |
| `tail` | 末尾 N 行，隐含 `mode=tail` |
| `pattern` | `find` 的正则（`fixed=true` 时按字面量） |
| `fixed` `ignoreCase` | 字面量匹配 / 忽略大小写 |
| `context` | 命中前后各 N 行（0–20） |
| `limit` | 最多展示多少条命中（默认 40，max 500）——**总命中数始终按全文统计** |
| `groupBy` | 带一个捕获组的正则，按捕获值计数（`stats`） |
| `sort` | `count`(默认) 或 `key`（时间戳用 `key` 才是时序） |
| `top` | 展示前 N 组（默认 20，max 200） |
| `encoding` | 强制编码，默认自动探测 |
| `maxChars` | 输出预算字符数（默认 24000，max 200000） |
| `maxLineChars` | 单行展示上限（默认 2000，`find` 为 400），超出部分标注 `…[+N chars]` |

返回文本固定三段：文件头（行数 / 体积 / 编码 / 行尾）→ 带真实行号的正文 → 截断与续读提示。行号可以直接回填 `startLine`。

## 六种模式

```
read_text { path: "boot.log" }                                  # 头部 150 行
read_text { path: "boot.log", tail: 80 }                        # 末尾 80 行
read_text { path: "boot.log", startLine: 100000, lines: 40 }    # 任意区间
read_text { path: "boot.log", pattern: "SystemServerTiming", context: 2 }
read_text { path: "boot.log", mode: "outline" }                 # 章节骨架 / 无标记时退化为等分胶片条
read_text { path: "boot.log", groupBy: "^(\\d\\d:\\d\\d:\\d\\d)", sort: "key" }   # 每秒日志密度
read_text { path: "boot.log", groupBy: "\\s[VDIWEF] (\\w+?):" }                   # 按 tag 计数
```

## 示例输出（本仓库自身真实运行）

```text
$ node bin/treader.mjs lib/reader.js --stats --group-by '^\s*(?:export |import )'
456 lines · 15.8 KB · utf-8 · lf
groupBy — 2 distinct key(s), 12 of 456 lines matched, 444 unmatched
  export          8  ████████████████████████
  import          4  ████████████
```

（文件头里的绝对路径已省略；正文与统计为原样输出。）

## CLI

```powershell
node bin/treader.mjs boot.log --tail 50
node bin/treader.mjs boot.log --find "SystemServerTiming" -C 2
node bin/treader.mjs boot.log --stats --group-by '^(\S+ \d\d:\d\d)' --sort key
node bin/treader.mjs kernel.log --outline
node bin/treader.mjs boot.log 100000 40        # 位置参数：起始行 + 行数
```

## 实测（本机 19.8MB / 154,407 行启动日志）

| 操作 | 耗时 |
| --- | --- |
| 首次索引（全文件扫换行） | 24 ms |
| 同文件再次打开（缓存命中） | <1 ms |
| 读第 100000 行起 20 行 | 1 ms |
| 全文正则检索（2067 处命中） | 83 ms |
| 按分钟 groupBy（全文一遍） | 110 ms |

120 行的输出约 18.6K 字符，是文件体积的 0.09%。

索引按 `mtime + size` 失效，进程内最多缓存 8 个文件；文件改动后自动重建。

## 边界

- 单行极长的文件（压缩成一行几 MB 的 JSON）能读，但每行会被 `maxLineChars` 裁剪，用 `range` 缩小行区间才能看全。
- 只有 CR（老 Mac）换行的文件按单行处理；只认 `\n` 与 `\r\n`。
- 二进制探测是启发式（NUL / 控制字符比例）：被误判时显式传 `encoding` 即可强读。
- 不做增量监听；文件在两次调用之间变大变小都会重建索引。

## 测试

```powershell
node --test test/reader.test.mjs   # 18 项：区间/尾读/检索上下文/UTF-16/GBK/CRLF/超长行/预算/二进制/缓存
node test/bench.mjs                # 真实日志基准
```
