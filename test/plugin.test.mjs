// 插件外壳冒烟：真实的 @deepseek-ai/dsh-tools 在 asar 里，这里用一个最小替身
// （defineTool 恒等返回）在临时目录里跑一遍 apply/register/execute/render，
// 确认暴露给模型的参数、输出 schema 与渲染形态都是宿主能接受的形状。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const SRC = path.resolve(import.meta.dirname, "..");

function stage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-text-reader-plugin-"));
  // 注意：这里不用 fs.cpSync —— 在非 ASCII 源路径下，node --test 的子进程会以
  // 0xC0000409 崩掉（本机 Node 22.22.2 + Windows 复现）。readFileSync/writeFileSync 稳定。
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  for (const name of fs.readdirSync(path.join(SRC, "lib"))) {
    fs.writeFileSync(path.join(dir, "lib", name), fs.readFileSync(path.join(SRC, "lib", name)));
  }
  const pkgDir = path.join(dir, "node_modules", "@deepseek-ai", "dsh-tools");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh-tools", type: "module", main: "index.js" }),
  );
  fs.writeFileSync(path.join(pkgDir, "index.js"), "export function defineTool(definition) { return definition; }\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "staged", type: "module" }));
  return dir;
}

const DIR = stage();
let pluginPromise;
function loadPlugin() {
  pluginPromise ??= import(pathToFileURL(path.join(DIR, "lib", "index.js")).href);
  return pluginPromise;
}

function fakeCtx(registered, prompts) {
  return {
    inject(services, cb) {
      if (services[0] === "tools") {
        const disposer = cb({ tools: { register: (tool) => (registered.push(tool), () => {}) } });
        assert.equal(typeof disposer, "function");
        return;
      }
      if (services[0] === "systemPrompt") {
        return cb({ systemPrompt: { section: (section) => (prompts.push(section), () => {}) } });
      }
      assert.fail(`unexpected inject: ${services.join(",")}`);
    },
  };
}

async function mount(config = {}) {
  const registered = [];
  const prompts = [];
  (await loadPlugin()).apply(fakeCtx(registered, prompts), config);
  assert.equal(registered.length, 1);
  registered[0].__prompts = prompts;
  return registered[0];
}

test("导出 name / inject / apply", async () => {
  const p = await loadPlugin();
  assert.equal(p.name, "text-reader");
  assert.deepEqual(p.inject, ["tools"]);
  assert.equal(typeof p.apply, "function");
  assert.equal(p.default.name, "text-reader");
});

test("工具形状：name、path 必填、输出 schema 全字段 required", async () => {
  const tool = await mount();
  assert.equal(tool.name, "read_text");
  assert.equal(tool.parameters.path.required, true);
  assert.equal(tool.parameters.path.type, "string");
  for (const key of ["text", "path", "mode", "encoding", "totalLines", "bytes", "truncated", "nextStartLine"]) {
    assert.equal(tool.output.schema.properties[key].required, true, `${key} 应标记 required`);
  }
  assert.equal(tool.output.schema.additionalProperties, false);
});

test("execute 返回 schema 内的字段，render 输出单条 text", async () => {
  const tool = await mount();
  const file = path.join(DIR, "sample.log");
  fs.writeFileSync(file, "alpha\nbeta\ngamma\n");
  const value = await tool.execute({ path: file });
  assert.deepEqual(Object.keys(value).sort(), ["bytes", "encoding", "mode", "nextStartLine", "path", "text", "totalLines", "truncated"].sort());
  assert.equal(value.mode, "head");
  assert.equal(value.totalLines, 3);
  assert.match(value.text, /beta/);
  const rendered = tool.output.render({ path: file }, value);
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, "text");
  assert.equal(rendered[0].text, value.text);
});

test("cwd 从 exec.agent.session.header.cwd 解析相对路径", async () => {
  const tool = await mount();
  fs.writeFileSync(path.join(DIR, "rel.log"), "one\ntwo\n");
  const exec = { signal: { throwIfAborted() {} }, agent: { session: { header: { cwd: DIR } } } };
  const value = await tool.execute({ path: "rel.log", lines: 1 }, exec);
  assert.match(value.text, /one/);
  assert.doesNotMatch(value.text, /two/);
});

test("信号取消时立即抛出", async () => {
  const tool = await mount();
  const exec = { signal: { throwIfAborted() { throw new Error("aborted"); } } };
  await assert.rejects(() => tool.execute({ path: path.join(DIR, "sample.log") }, exec), /aborted/);
});

test("config.enabled=false 时不注册工具", async () => {
  const prompts = [];
  const ctx = { inject(services, cb) { if (services[0] === "tools") cb({ tools: { register: () => assert.fail("不该注册") } }); else cb({ systemPrompt: { section: (s) => (prompts.push(s), () => {}) } }); } };
  (await loadPlugin()).apply(ctx, { enabled: false });
});

test("系统提示增量：注册一段 read_text 使用指引", async () => {
  const tool = await mount();
  assert.equal(tool.__prompts.length, 1);
  assert.equal(tool.__prompts[0].name, "text-reader:hint");
  assert.match(tool.__prompts[0].text, /read_text/);
  const quiet = await mount({ promptHint: false });
  assert.equal(quiet.__prompts.length, 0);
});

test("缺少 path 时给出可读错误", async () => {
  const tool = await mount();
  await assert.rejects(() => tool.execute({}), /path is required/);
});
