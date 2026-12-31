import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ap-commands-"));
process.env.AGENT_PURGE_HOME = home;
const state = await import("../lib/core/state.js");
const { createCommands } = await import("../lib/commands.js");

test.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch {} });

state.ensure("web");
writeFileSync(state.ACTIVE, "ACTIVE BODY");
writeFileSync(join(state.PERSONAS, "custom.md"), "---\nname: 自定义\n---\nCUSTOM BODY");

let notified = 0;
const commands = createCommands({ profile: "web", notify: () => { notified++; }, log: () => {} });

test("status / 空输入 / 未知子命令都返回状态行", () => {
	const r = commands.handle("status", "s1");
	assert.equal(r.kind, "success");
	assert.match(r.text, /^人设开 · 默认人设 · replace · 11 字 · 通道 install（/);
	assert.deepEqual(commands.handle("", "s1"), r);
	assert.deepEqual(commands.handle("explode", "s1"), r);
});

test("/purge off 与 /purge on 只影响当前会话并触发通知", () => {
	const before = notified;
	let r = commands.handle("off", "s1");
	assert.deepEqual(r, { kind: "success", text: "人设关" });
	assert.equal(state.readState().dshSessions.s1.enabled, false);
	assert.ok(notified > before);
	assert.match(commands.handle("status", "s1").text, /^人设关/);

	r = commands.handle("on", "s1");
	assert.deepEqual(r, { kind: "success", text: "人设开" });
	assert.equal(state.readState().dshSessions.s1.enabled, true);
});

test("mode 校验与成功文案；会话改模式同步 profile 默认", () => {
	assert.deepEqual(commands.handle("mode", "s1"), { kind: "error", text: "用法：/purge mode strict|replace|append" });
	assert.deepEqual(commands.handle("mode bogus", "s1"), { kind: "error", text: "用法：/purge mode strict|replace|append" });

	let r = commands.handle("mode strict", "s1");
	assert.equal(r.kind, "success");
	assert.equal(r.text, "模式 strict（下一轮生效）");
	let st = state.readState();
	assert.equal(st.dshSessions.s1.mode, "strict");
	assert.equal(st.dshRuntime.web.mode, "strict", "新会话继承最后一次选择");

	commands.handle("off", "s1");
	r = commands.handle("mode append", "s1");
	assert.equal(r.kind, "success");
	assert.equal(r.text, "模式 append（人设关着，打开后生效）");
	commands.handle("on", "s1");
});

test("persona：指定 id 切换、不带 id 列名字、list 列 id", () => {
	let r = commands.handle("persona custom", "s1");
	assert.equal(r.kind, "success");
	assert.ok(r.text.includes("自定义"));
	assert.ok(r.text.includes("下一轮生效"));
	const st = state.readState();
	assert.equal(st.dshSessions.s1.persona, "custom");
	assert.equal(st.dshRuntime.web.persona, "custom");

	// 不存在的人设不允许切：避免状态里留一个指向已删除文件的 id
	assert.equal(commands.handle("persona ghost", "s1").kind, "error");

	r = commands.handle("persona", "s1");
	assert.equal(r.kind, "success");
	assert.ok(r.text.includes("custom（自定义）"));
	assert.ok(r.text.includes("active（默认人设）"));

	r = commands.handle("use custom", "s1");
	assert.equal(r.kind, "success");

	r = commands.handle("list", "s1");
	assert.equal(r.kind, "success");
	const ids = r.text.split(" · ");
	assert.ok(ids.includes("custom"));
	assert.ok(ids.includes("active"));
});

test("pull 参数缺值时报用法错误", () => {
	const r = commands.handle("pull --mirror", "s1");
	assert.deepEqual(r, { kind: "error", text: "用法：/purge pull [源] --mirror URL" });
});

test("注册 /purge 与 /ap：一个撞车只跳过撞的那个", () => {
	const registered = [];
	const skippedLogs = [];
	const errors = [];
	const fakeCtx = {
		inject(services, cb) {
			assert.deepEqual(services, ["commands"]);
			cb({
				commands: {
					register(spec) {
						if (spec.name === "purge") throw new Error("name taken");
						registered.push(spec.name);
					},
				},
			});
		},
	};
	const cmds = createCommands({
		profile: "web",
		log: (ev, extra) => { if (ev === "command") skippedLogs.push(extra); if (ev === "command-error") errors.push(extra); },
		sessionIdOf: (v) => v?.sessionId || "",
	});
	cmds.register(fakeCtx);
	assert.deepEqual(registered, ["ap"]);
	assert.ok(skippedLogs.some((x) => x.includes("skip /purge")));
	assert.deepEqual(errors, []);
});