import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ap-state-"));
process.env.AGENT_PURGE_HOME = home;
const state = await import("../lib/core/state.js");

test.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch {} });

test("默认 state.json 是 v1、默认模式 replace、armed.dsh 含 install", () => {
	assert.equal(state.DEFAULT_STATE.v, 1);
	assert.equal(state.DEFAULT_STATE.default.mode, "replace");
	assert.deepEqual(state.DEFAULT_STATE.armed.dsh, ["install"]);
	const clone = state.defaultState();
	clone.default.mode = "strict";
	assert.equal(state.DEFAULT_STATE.default.mode, "replace");
});

test("ensure 建好数据目录、中性 active.md 与 state.json", () => {
	state.ensure();
	assert.equal(existsSync(state.STATE), true);
	assert.equal(existsSync(state.ACTIVE), true);
	assert.ok(readFileSync(state.ACTIVE, "utf8").includes("系统提示词"));
	const st = state.readState();
	assert.equal(st.v, 1);
	assert.equal(st.default.mode, "replace");
	assert.equal(st.persona, "active");
	assert.deepEqual(st.settings, { language: "auto", theme: "auto" });
});

test("ensure(profile) 给缺失的 profile 补 enabled=true，不覆盖已有运行态", () => {
	assert.deepEqual(state.readState().dshRuntime, {});
	state.ensure("web");
	assert.deepEqual(state.readState().dshRuntime.web, { enabled: true });

	const st = state.readState();
	st.dshRuntime.web = { enabled: true, mode: "strict" };
	state.writeState(st);
	state.ensure("web");
	assert.deepEqual(state.readState().dshRuntime.web, { enabled: true, mode: "strict" });
});

test("updateState 读取-修改-原子写，且不留下临时文件", () => {
	const r1 = state.updateState((st) => { st.persona = "xiaomajiang"; });
	assert.equal(r1.ok, true);
	assert.equal(r1.changed, true);
	assert.equal(state.readState().persona, "xiaomajiang");

	const r2 = state.updateState((st) => { st.persona = "xiaomajiang"; });
	assert.equal(r2.ok, true);
	assert.equal(r2.changed, false);

	const leftovers = readdirSync(home).filter((f) => f.startsWith("state.json.tmp-"));
	assert.deepEqual(leftovers, []);
});

test("updateState 不抛异常：mutator 抛错或返回非法值时返回 ok:false", () => {
	const r1 = state.updateState(() => { throw new Error("mutator boom"); });
	assert.equal(r1.ok, false);
	assert.match(String(r1.error), /mutator boom/);
	assert.equal(state.readState().persona, "xiaomajiang");

	const r2 = state.updateState(() => "not-an-object");
	assert.equal(r2.ok, false);
	assert.equal(r2.error, "invalid-state");

	const r3 = state.updateState((st) => { st.bad = true; return [1, 2]; });
	assert.equal(r3.ok, false);
	assert.equal(state.readState().bad, undefined);
});

test("损坏 JSON：readState 回退 null，后续写入从默认值重建", () => {
	writeFileSync(state.STATE, "{ this is not json");
	assert.equal(state.readState(), null);
	const saved = state.saveSettings({ pullSource: "owner/repo" });
	assert.ok(saved);
	const st = state.readState();
	assert.equal(st.v, 1);
	assert.equal(st.settings.pullSource, "owner/repo");
	assert.equal(st.settings.language, "auto");
});

test("saveSettings 合并、忽略 undefined、空串/null 删除键", () => {
	state.saveSettings({ githubMirror: "https://gh-proxy.com", pullOverwrite: false, go: undefined });
	let s = state.readSettings();
	assert.equal(s.githubMirror, "https://gh-proxy.com");
	assert.equal(s.pullOverwrite, false);
	assert.equal("go" in s, false);
	assert.equal(s.pullSource, "owner/repo");

	state.saveSettings({ githubMirror: "" });
	s = state.readSettings();
	assert.equal("githubMirror" in s, false);
	assert.equal(s.pullSource, "owner/repo");

	state.saveSettings({ pullOverwrite: null });
	s = state.readSettings();
	assert.equal("pullOverwrite" in s, false);
});

test("runtimeOf / sessionStateOf 的兜底形状", () => {
	assert.deepEqual(state.runtimeOf({ dshRuntime: { web: { enabled: true } } }, "web"), { enabled: true });
	assert.deepEqual(state.runtimeOf({ dshRuntime: { web: [] } }, "web"), {});
	assert.deepEqual(state.runtimeOf({}, "web"), {});
	assert.deepEqual(state.runtimeOf(null, "web"), {});
	assert.equal(state.sessionStateOf({ dshSessions: { s1: { enabled: false } } }, "s1").enabled, false);
	assert.equal(state.sessionStateOf({ dshSessions: { s1: [] } }, "s1"), null);
	assert.equal(state.sessionStateOf({}, "s1"), null);
	assert.equal(state.sessionStateOf({ dshSessions: { s1: {} } }, ""), null);
});
test("migratePersonas：只补新目录缺失的 .md，不覆盖用户已改文件，旧目录保留", () => {
	const from = join(home, "old-personas");
	const to = join(home, "new-personas");
	mkdirSync(from, { recursive: true });
	writeFileSync(join(from, "keep.md"), "OLD KEEP");
	writeFileSync(join(from, "edited.md"), "OLD EDITED");
	writeFileSync(join(from, "skip.txt"), "not persona");
	mkdirSync(to, { recursive: true });
	writeFileSync(join(to, "edited.md"), "NEW EDITED BY USER");
	const n = state.migratePersonas(from, to);
	assert.equal(n, 1);
	assert.equal(readFileSync(join(to, "keep.md"), "utf8"), "OLD KEEP");
	assert.equal(readFileSync(join(to, "edited.md"), "utf8"), "NEW EDITED BY USER");
	assert.equal(existsSync(join(to, "skip.txt")), false);
	assert.equal(existsSync(join(from, "keep.md")), true, "旧目录保留作备份");
});

test("migratePersonasOnce：只迁一次，用户删除的人设不会在重启后复活", () => {
	const from = join(home, "old-once");
	const to = join(home, "new-once");
	const marker = join(home, ".once-migrated");
	mkdirSync(from, { recursive: true });
	writeFileSync(join(from, "a.md"), "A");
	writeFileSync(join(from, "b.md"), "B");
	const first = state.migratePersonasOnce(from, to, marker);
	assert.equal(first, 2);
	assert.equal(existsSync(marker), true);
	// 用户在新目录删掉 a.md 后重启：标记已存在，不应从旧目录补回
	rmSync(join(to, "a.md"));
	assert.equal(state.migratePersonasOnce(from, to, marker), 0);
	assert.equal(existsSync(join(to, "a.md")), false);
	// 目标目录已经有人设（早就是共享目录）时也不再搬旧目录
	const to2 = join(home, "new-once2");
	const marker2 = join(home, ".once-migrated2");
	mkdirSync(to2, { recursive: true });
	writeFileSync(join(to2, "mine.md"), "MINE");
	assert.equal(state.migratePersonasOnce(from, to2, marker2), 0);
	assert.equal(existsSync(join(to2, "a.md")), false);
});
