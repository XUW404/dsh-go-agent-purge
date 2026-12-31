import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

const home = mkdtempSync(join(tmpdir(), "ap-plugin-"));
process.env.AGENT_PURGE_HOME = home;
process.env.AGENT_PURGE_TITLE_FILE = join(home, "package.json");
writeFileSync(join(home, "package.json"), JSON.stringify({
	dshGo: { title: { zh: "人设·replace", en: "Persona · replace" }, contributes: { panels: [] } },
}, null, 2));
const state = await import("../lib/core/state.js");
const plugin = await import("../lib/index.js");
const { readPersonaDoc, savePersonaBody } = await import("../lib/core/personas.js");
const { savePersonaContent } = await import("../lib/core/actions.js");

test.after(() => {
	plugin.__test.setPullImplementation(null);
	try { rmSync(home, { recursive: true, force: true }); } catch {}
});

state.ensure("web");
writeFileSync(join(state.PERSONAS, "custom.md"), "---\nname: 自定义\norder: 5\n---\nCUSTOM BODY");

// 测试里每个带 toast 的调用都推进时钟：App 的提示限流窗口是 2 秒，真实用户不可能在
// 2 秒内看到两条；限流本身由单独的用例用固定时钟验证。
let toastTick = 0;
plugin.__test.setToastClock(() => 1000000 + (++toastTick) * 3000);

function makeGo() {
	const regs = { on: new Map(), overview: new Map(), badge: new Map(), panels: new Map(), canvases: new Map(), refresh: [] };
	return {
		regs,
		on(id, fn) { regs.on.set(id, fn); },
		overviewCard(id, def) { regs.overview.set(id, def); },
		sessionBadge(id, fn) { regs.badge.set(id, fn); },
		panel(id, def) { regs.panels.set(id, def); },
		canvas(id, def) { regs.canvases.set(id, def); },
		refresh(id, scope) { regs.refresh.push(id); },
		picked: new Map(),
		readPickedFile(handle) {
			const buf = this.picked.get(handle);
			if (!buf) throw new Error("no such picked file");
			return Buffer.from(buf);
		},
	};
}

function makeCtx(services = {}) {
	const handlers = new Map();
	const emitted = [];
	return {
		handlers,
		emitted,
		fiber: { id: "fiber-9" },
		on(name, fn) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
		},
		get(name) { return name === "profileContext" ? { name: "web" } : (services[name] ?? null); },
		emit(name, payload) { emitted.push([name, payload]); },
		inject(names, cb) {
			const picked = {
				get: (name) => services[name] ?? null,
			};
			for (const n of names) picked[n] = services[n] ?? null;
			cb(picked);
		},
		systemPrompt: null,
	};
}

test("apply 组装 host hooks / 命令 / 原生界面，并清桥接清单缓存", () => {
	const go = makeGo();
	const registeredCommands = [];
	const services = {
		dshGo: go,
		commands: { register: (spec) => registeredCommands.push(spec) },
		sessionQuery: { listSessions: () => [{ id: "s1" }, { header: { id: "s2" } }] },
		sessions: { list: () => [{ id: "s3" }] },
	};
	const ctx = makeCtx(services);
	plugin.apply(ctx);

	for (const hook of ["approval/request", "agent/pre-step", "agent/request", "agent/created", "agent/disposed", "system-prompt/assemble"]) {
		assert.ok(ctx.handlers.has(hook), hook);
	}
	assert.deepEqual(registeredCommands.map((c) => c.name), ["purge", "ap"]);
	assert.deepEqual(ctx.emitted, [["internal/plugin", ctx.fiber]]);
	assert.ok(go.regs.on.has("toggle-persona"));
	assert.ok(go.regs.overview.has("overview"));
	assert.ok(go.regs.badge.has("badge"));
	assert.ok(go.regs.panels.has("personas"));
	assert.ok(go.regs.panels.has("pull"));
	assert.ok(!go.regs.canvases.has("persona-detail-view"));
	assert.ok(go.regs.panels.has("persona-detail"));
	assert.equal(typeof plugin.default.apply, "function");
	assert.equal(plugin.name, "agent-purge");
	assert.deepEqual(plugin.inject, ["systemPrompt"]);
	assert.equal(typeof plugin.__test.setPullImplementation, "function");
});

test("dshGo 界面行为：胶囊防连点、概览卡、人设面板、徽标、拉取页", async () => {
	const go = makeGo();
	const registeredCommands = [];
	const services = {
		dshGo: go,
		commands: { register: (spec) => registeredCommands.push(spec) },
		sessionQuery: { listSessions: () => [{ id: "s1" }, { header: { id: "s2" } }] },
		sessions: { list: () => [{ id: "s3" }] },
	};
	const ctx = makeCtx(services);
	plugin.apply(ctx);

	// 胶囊：已有会话返回 /purge 命令；700ms 内二次点击被挡
	const toggle = go.regs.on.get("toggle-persona");
	assert.deepEqual(toggle({ sessionId: "s1" }), { type: "command", name: "purge", args: "off" });
	assert.deepEqual(toggle({ sessionId: "s1" }), { toast: "操作太快，稍等一下" });

	// 概览卡：紧凑 v1 平铺视图与数据、去重、toggle 刷新
	const card = go.regs.overview.get("overview");
	assert.equal(card.view({}, { components: [] }).v, 1);
	assert.equal(card.view({}, { components: ["actions"] }).v, 1);
	assert.equal(card.view({}, {}).v, 1);
	const view = card.view({}, { components: [] });
	assert.equal(view.type, "stack");
	assert.equal(view.title, undefined);
	assert.deepEqual(view.children.map((c) => c.type), ["keyValue", "actions"]);
	assert.deepEqual(view.children[0].items.map((i) => i.label), ["状态", "模式", "人设"]);
	const overviewEmits = [];
	const stopOverview = card.data({ sessionId: "s1" }, (d) => overviewEmits.push(d));
	assert.equal(overviewEmits[0].status, "人设开");
	assert.equal(overviewEmits[0].statusTone, "good");
	assert.equal(overviewEmits[0].mode, "replace");
	assert.ok(overviewEmits[0].persona.length > 0);
	assert.equal(overviewEmits[0].button, "关闭");
	const r1 = card.actions.toggle({ sessionId: "s1" });
	assert.deepEqual(r1, { toast: "人设关", refresh: true });
	assert.equal(overviewEmits.length, 2);
	assert.equal(overviewEmits[1].status, "人设关");
	assert.equal(state.readState().dshSessions.s1.enabled, false);
	assert.deepEqual(card.actions.open(), { open: "panel:personas" });

	// 徽标：合并 sessionQuery / sessions / 当前 scope，按会话独立显示


	// 人设面板：视图字段 + 选人设 / 改模式 / 开关 / 刷新
	const panel = go.regs.panels.get("personas");
	const pv = panel.view({ sessionId: "s1" });
	assert.equal(pv.v, 1);
	assert.equal(pv.type, "stack");
	const kv = pv.children.find((c) => c.type === "keyValue").items;
	const kvMap = Object.fromEntries(kv.map((i) => Array.isArray(i) ? i : [i.label, i.value]));
	assert.equal(kvMap["状态"], "未开启");
	assert.equal(kvMap["模式"], "replace");
	assert.equal(kvMap["说明"], undefined);
	assert.ok(Number(kvMap["字数"]) > 0);
	const options = pv.children.find((c) => c.type === "options");
	assert.deepEqual(options.options.map((o) => o.value), ["replace", "strict", "append"]);
	assert.equal(options.selected, "replace");
	const lists = pv.children.filter((c) => c.type === "list");
	// 第一个 list 是「详情与修改」跳转行（说明并入 subtitle），第二个 list 才是人设列表
	assert.equal(lists[0].items[0].title, "详情与修改");
	assert.ok(lists[0].items[0].subtitle.includes("说明"));
	const listItems = lists[1].items;
	assert.ok(listItems.some((i) => i.title === "中性模板" && i.trailing === "当前"));
	assert.ok(listItems.some((i) => i.title === "自定义" && i.trailing === "11 字"));

	assert.deepEqual(panel.actions.pick({ sessionId: "s1" }, { value: {} }), { toast: "没拿到人设名" });
	const pickRes = panel.actions.pick({ sessionId: "s1" }, { value: { persona: "custom" } });
	assert.ok(pickRes.toast.includes("已切到 自定义"));
	// 存储路径只保留「复制路径」；重复的「打开目录」入口已删除
	const copyPathRes = panel.actions.copyStoragePath({ sessionId: "s1" });
	assert.equal(copyPathRes.copy, state.PERSONAS);
	// App 的 copy 效果自带「已复制」提示；插件不再同一拍再返回 toast，避免 2 秒内限流。
	assert.equal(copyPathRes.toast, undefined);
	assert.equal(panel.actions.openFileManager, undefined);
	const labels = pv.children.filter((c) => c.type === "actions").flatMap((c) => c.items.map((i) => i.label));
	assert.ok(!labels.includes("打开目录"));
	assert.equal(state.readState().dshSessions.s1.persona, "custom");
	// 右侧栏会话徽标：每个会话显示「人设开 / 人设关」
	const badge = go.regs.badge.get("badge");
	assert.ok(badge);
	const badgeEmits = [];
	const stopBadge = badge({ sessionId: "s1" }, (d) => badgeEmits.push(d));
	assert.equal(badgeEmits[0].s1.text, "人设关");
	assert.equal(badgeEmits[0].s1.tone, "muted");
	stopBadge();
	assert.deepEqual(go.regs.refresh.slice(-3), ["personas", "pull", "persona-detail"]);

	assert.deepEqual(panel.actions.mode({ sessionId: "s1" }, { value: { value: "bogus" } }), { toast: "模式不认识" });
	const modeRes = panel.actions.mode({ sessionId: "s1" }, { value: { value: "strict" } });
	assert.deepEqual(modeRes, { toast: "模式 strict（人设关着，打开后生效）", refresh: true });
	assert.equal(state.readState().dshSessions.s1.mode, "strict");
	// 改模式不再改写 package.json 标题（改写会让桥接 stamp 变化、数据流 not-found）
	const syncedPkg = JSON.parse(readFileSync(join(home, "package.json"), "utf8"));
	assert.equal(syncedPkg.dshGo.title.zh, "人设·replace");

	const toggleRes = panel.actions.toggle({ sessionId: "s1" });
	assert.deepEqual(toggleRes, { toast: "人设开", refresh: true });
	assert.equal(state.readState().dshSessions.s1.enabled, true);

	assert.deepEqual(panel.actions.refresh({ sessionId: "s1" }), { refresh: true });

	// 拉取页：v1 平铺视图、数据、修改来源弹窗、恢复默认源、mock 拉取
	const pullPanel = go.regs.panels.get("pull");
	const pullView = pullPanel.view({});
	assert.equal(pullView.v, 1);
	assert.equal(pullView.title, "拉取人设");
	assert.equal(pullView.children.length, 4);
	assert.ok(pullView.children[3].text.includes("ZiChuanLan"));
	const pullEmits = [];
	const stopPull = pullPanel.data({}, (d) => pullEmits.push(d));
	assert.equal(pullEmits[0].status, "就绪");
	assert.equal(pullEmits[0].source, "ZiChuanLan/some-magic");
	assert.equal(pullEmits[0].mirrorLabel, "直连");
	assert.equal(pullEmits[0].overwrite, true);
	assert.equal(pullEmits[0].count, 2);

	const promptDef = pullPanel.actions.editSource();
	assert.equal(promptDef.type, "prompt");
	assert.equal(promptDef.action, "saveSource");
	assert.deepEqual(promptDef.fields.map((f) => f.name), ["source", "mirror", "overwrite"]);
	assert.equal(promptDef.fields[0].default, "ZiChuanLan/some-magic");

	// 取消弹窗是 App 补发的无手势调用：返回空结果，不能返回 toast（否则被记为手势诊断）
	assert.deepEqual(pullPanel.actions.saveSource({}, { value: { submitted: false } }), []);
	const defaultRes = pullPanel.actions.default({});
	assert.deepEqual(defaultRes, { toast: "已恢复默认源", refresh: true });
	assert.equal(state.readSettings().pullSource, "ZiChuanLan/some-magic");
	assert.equal(state.readSettings().githubMirror, undefined);
	assert.equal(state.readSettings().pullOverwrite, true);

	plugin.__test.setPullImplementation(async () => ({
		ok: true,
		source: { kind: "github", owner: "o", repo: "r" },
		imported: [{ id: "x" }],
		skipped: [],
		errors: [],
		total: 1,
	}));
	const deferred = pullPanel.actions.pull();
	assert.equal(deferred.pending.label, "正在拉取人设");
	const pullResult = await deferred.result();
	assert.match(pullResult.toast, /^拉取完成/);
	assert.equal(state.readSettings().pullSource, "ZiChuanLan/some-magic");
	plugin.__test.setPullImplementation(null);

	assert.deepEqual(pullPanel.actions.refresh({}), { refresh: true });

	// 第三页：人设详情 —— 无框离线画布，说明与正文分框显示、正文完整下发
	const detail = go.regs.panels.get("persona-detail");
	assert.ok(detail);
	const openRes = panel.actions.openDetail({ sessionId: "s1" }, { value: { persona: "custom" } });
	assert.deepEqual(openRes, { open: "panel:persona-detail" });
	// 原生详情页：纯 v1 视图（不含 v:2，因此 App 不会画「插件内容」内框）
	const dv = detail.view({ sessionId: "s1" });
	assert.notEqual(dv.v, 2);
	const textNodes = dv.children.filter((c) => c.type === "text").map((c) => c.text);
	assert.ok(textNodes.includes("【说明】"));
	assert.ok(textNodes.includes("【正文】"));
	assert.equal(textNodes[textNodes.indexOf("【说明】") + 1], readPersonaDoc("custom").description || "（暂无说明，点上方「修改说明」补充）");
	// 按钮两组各 2 个，横排
	const actionBlocks = dv.children.filter((c) => c.type === "actions");
	assert.equal(actionBlocks.length, 2);
	assert.ok(actionBlocks.every((b) => b.items.length === 2));
	// 正文完整无截断地拼回原文（v1 纯文本按空行分段渲染，原文字符完整保留）
	const bodyIdx = dv.children.findIndex((c) => c.text === "【正文】");
	const bodyParts = dv.children.slice(bodyIdx + 1).filter((c) => c.type === "text" && !c.tone).map((c) => c.text);
	const joined = bodyParts.join("\n");
	assert.ok(readPersonaDoc("custom").body.startsWith(bodyParts[0]));
	assert.ok(joined.length >= readPersonaDoc("custom").body.length - 2);
	const detailEmits = [];
	const stopDetail = detail.data({ sessionId: "s1" }, (d) => detailEmits.push(d));
	assert.equal(detailEmits[0].personaId, "custom");
	stopDetail();
	// 保存说明 / 正文后 refresh 当前面板视图，让 view 里写的正文立即更新
	const sv = detail.actions.saveDesc({ sessionId: "s1" }, { value: { values: { name: "自定义", description: "新说明" } } });
	assert.equal(sv.refresh, true);
	const fv2 = detail.view({ sessionId: "s1" });
	const descNode = fv2.children[fv2.children.findIndex((c) => c.text === "【说明】") + 1];
	assert.equal(descNode.text, "新说明");
	const promptMeta = detail.actions.editDesc({ sessionId: "s1" });
	assert.equal(promptMeta.type, "prompt");
	assert.equal(promptMeta.action, "saveDesc");
	const saveDescRes = await detail.actions.saveDesc({ sessionId: "s1" }, { value: { submitted: true, values: { name: "测试人设", description: "完整的详细说明内容" } } });
	assert.equal(saveDescRes.toast, "说明已保存");
	assert.equal(readFileSync(join(state.PERSONAS, "custom.md"), "utf8").includes("完整的详细说明内容"), true);
	// 多行编辑面板：打开后重置到第 1 段，使用 8 行多行输入框表单保存指定区段
	const openBody = detail.actions.editBody({ sessionId: "s1" });
	assert.deepEqual(openBody, { open: "panel:persona-body-edit" });
	const bodyEditor = go.regs.panels.get("persona-body-edit");
	assert.ok(bodyEditor);
	const bv = bodyEditor.view({ sessionId: "s1" });
	const form = bv.children.find((c) => c.type === "form");
	assert.ok(form);
	assert.equal(form.submit.id, "saveBodyPage");
	const field = form.children[0];
	assert.equal(field.type, "textField");
	assert.equal(field.multiline, true);
	assert.equal(field.maxLines, 8);
	const beEmits = [];
	const stopBodyEdit = bodyEditor.data({ sessionId: "s1" }, (d) => beEmits.push(d));
	assert.ok(beEmits[0].bodyText.includes("CUSTOM BODY"));
	// 多段翻页 + 只替换对应区段（后段不丢）
	const nextRes = bodyEditor.actions.nextBodyPage({ sessionId: "s1" });
	assert.ok(nextRes.patch);
	bodyEditor.actions.prevBodyPage({ sessionId: "s1" });
	const sb = bodyEditor.actions.saveBodyPage({ sessionId: "s1" }, { value: { values: { "data.bodyText": "新的多行\n正文内容" } } });
	assert.ok(sb.toast.includes("已保存"));
	assert.ok(readPersonaDoc("custom").body.includes("新的多行\n正文内容"));
	stopBodyEdit();
	// 恢复 fixture 正文供后续断言
	savePersonaContent("custom", { "data.form.body": "CUSTOM BODY" });
	assert.ok(detail.actions.copyBody({ sessionId: "s1" }).copy.includes("CUSTOM BODY"));
	assert.equal(detail.actions.copyBody({ sessionId: "s1" }).toast, undefined);
	const useRes = detail.actions.useHere({ sessionId: "s1" });
	assert.equal(useRes.toast, "已设为当前人设");
	assert.ok(detail.actions.copyBody({ sessionId: "s1" }).copy.includes("CUSTOM BODY"));
	stopDetail();

	stopOverview();
	stopPull();
});

test("新对话首页点胶囊直接切换默认开关并提示「新对话默认」", () => {
	// 不依赖上一个测试留下的状态：先自己把 web 模式设成 strict。
	const seeded = state.readState() ?? state.defaultState();
	seeded.dshRuntime = seeded.dshRuntime || {};
	seeded.dshRuntime.web = { ...(seeded.dshRuntime.web || {}), enabled: true, mode: "strict", persona: "custom" };
	state.writeState(seeded);
	const go = makeGo();
	const ctx = makeCtx({ dshGo: go, commands: { register() {} } });
	plugin.apply(ctx);
	const toggle = go.regs.on.get("toggle-persona");
	const res = toggle({});
	assert.equal(res.toast, "人设关 · 新对话默认");
	const st = state.readState();
	assert.equal(st.dshRuntime.web.enabled, false);
	assert.equal(st.dshRuntime.web.mode, "strict", "关人设不清模式");
	assert.equal(st.dshRuntime.web.persona, "custom", "关人设不清人设");
});

test("导入人设：按 files 能力显示按钮，回调写入并覆盖同名文件", () => {
	const go = makeGo();
	const ctx = makeCtx({ dshGo: go, commands: { register() {} } });
	plugin.apply(ctx);
	const panel = go.regs.panels.get("personas");
	const withCaps = panel.view({ sessionId: "s1" }, { features: ["files"] });
	const without = panel.view({ sessionId: "s1" }, {});
	const buttonLabels = (v) => v.children.filter((c) => c.type === "actions").flatMap((c) => c.items.map((i) => i.label));
	assert.ok(buttonLabels(withCaps).includes("导入人设"));
	assert.ok(!buttonLabels(without).includes("导入人设"));

	const pick = panel.actions.importPersona({ sessionId: "s1" });
	assert.deepEqual(pick, { type: "pickFile", action: "importPersonaPicked", maxFiles: 4 });

	go.picked.set("h".repeat(32), Buffer.from("---\nid: picked-demo\nname: 导入示例\n---\n\n导入的正文", "utf8"));
	const res = panel.actions.importPersonaPicked({ sessionId: "s1" }, {
		value: { status: "selected", files: [{ handle: "h".repeat(32), name: "whatever.md", bytes: 40, mediaType: "text/markdown", access: "read" }] },
	});
	assert.ok(res.toast.includes("已导入 1 个"));
	assert.equal(res.refresh, true);
	const saved = readPersonaDoc("picked-demo");
	assert.equal(saved.name, "导入示例");
	assert.ok(saved.body.includes("导入的正文"));

	const cancelled = panel.actions.importPersonaPicked({ sessionId: "s1" }, { value: { status: "cancelled", files: [] } });
	assert.deepEqual(cancelled, { toast: "已取消导入" });
});

test("修改正文：按字节分块、同页多段，草稿翻页自动写盘", () => {
	const go = makeGo();
	const ctx = makeCtx({ dshGo: go, commands: { register() {} } });
	plugin.apply(ctx);
	const longBody = Array.from({ length: 9000 }, (_, i) => String.fromCharCode(0x4e00 + (i % 200))).join("");
	writeFileSync(join(state.PERSONAS, "long-one.md"), "placeholder");
	savePersonaBody("long-one", longBody);
	const detail = go.regs.panels.get("persona-detail");
	const panel = go.regs.panels.get("personas");
	panel.actions.openDetail({ sessionId: "s1" }, { value: { persona: "long-one" } });
	detail.actions.editBody({ sessionId: "s1" });

	const editor = go.regs.panels.get("persona-body-edit");
	const dataEmits = [];
	const stop = editor.data({ sessionId: "s1" }, (d) => dataEmits.push(d));
	const first = dataEmits[0];
	assert.ok(first.bodyText.length > 900, "第一块应大于旧的 900 字分页");
	assert.ok(Buffer.byteLength(JSON.stringify(first.bodyText), "utf8") <= 4096 - 100);
	assert.ok(first.pageLabel.includes("全篇"));

	const view1 = editor.view({ sessionId: "s1" });
	const forms = view1.children.filter((c) => c.type === "form");
	assert.ok(forms.length >= 2, "同页应显示多段");
	assert.ok(forms.every((f) => f.children[0].maxLength === 1000));
	assert.ok(view1.children.some((c) => c.type === "actions" && c.items.some((i) => i.label === "下一页")));

	// 改第一段但不点保存，直接翻页应自动写盘
	const edited = first.bodyText.slice(0, 10) + "【改过】" + first.bodyText.slice(10);
	const changeRes = editor.actions.changeBody({ sessionId: "s1" }, { value: { bind: "data.bodyText", value: edited } });
	assert.deepEqual(changeRes, []);
	assert.ok(!readPersonaDoc("long-one").body.includes("【改过】"), "未保存前不应写盘");
	const nextRes = editor.actions.nextBodyPage({ sessionId: "s1" });
	assert.ok(nextRes.toast.includes("第 2 页"));
	assert.ok(readPersonaDoc("long-one").body.includes("【改过】"), "翻页后草稿应已写盘");
	stop();
});


test("提示限流：2 秒内同一插件的第二条 toast 不发，避免 App 诊断「提示太频繁」", () => {
	let now = 9000000;
	plugin.__test.setToastClock(() => now);
	const go = makeGo();
	const ctx = makeCtx({ dshGo: go, commands: { register() {} } });
	plugin.apply(ctx);
	const panel = go.regs.panels.get("personas");
	const first = panel.actions.pick({ sessionId: "s1" }, { value: { persona: "custom" } });
	assert.equal(first.toast.includes("已切到"), true);
	now += 500;
	const second = panel.actions.pick({ sessionId: "s1" }, { value: { persona: "custom" } });
	assert.equal(second.toast, undefined);
	assert.equal(second.refresh, true);
	now += 2500;
	const third = panel.actions.pick({ sessionId: "s1" }, { value: { persona: "custom" } });
	assert.equal(third.toast.includes("已切到"), true);
	// 恢复测试时钟，避免影响后续用例
	plugin.__test.setToastClock(() => 1000000 + (++toastTick) * 3000);
});


test("同一 fiber 重复 apply 跳过；卸载清理后重载可再次注册", () => {
	const go = makeGo();
	const ctx = makeCtx({ dshGo: go, commands: { register() {} } });
	const cleanups = [];
	ctx.effect = (fn) => { const stop = fn(); if (typeof stop === "function") cleanups.push(stop); };
	plugin.apply(ctx);
	const first = go.regs.on.size;
	plugin.apply({ ...ctx, handlers: new Map() });
	assert.equal(go.regs.on.size, first, "重复 apply 不能重新注册");
	for (const stop of cleanups) stop();
	const go2 = makeGo();
	const ctx2 = makeCtx({ dshGo: go2, commands: { register() {} } });
	ctx2.effect = (fn) => { const stop = fn(); if (typeof stop === "function") cleanups.push(stop); };
	plugin.apply(ctx2);
	assert.ok(go2.regs.on.has("toggle-persona"), "清理后同名 fiber 再次 apply 应注册");
});
