import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ap-personas-"));
process.env.AGENT_PURGE_HOME = home;
const state = await import("../lib/core/state.js");
const personas = await import("../lib/core/personas.js");

test.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch {} });

function clearPersonas() {
	for (const f of readdirSync(state.PERSONAS)) {
		if (f.endsWith(".md")) unlinkSync(join(state.PERSONAS, f));
	}
}

test("validPersonaId 排除空、active、路径分隔符、Windows 非法字符与超长", () => {
	assert.equal(personas.validPersonaId("xiaomajiang"), true);
	assert.equal(personas.validPersonaId("小码酱"), true);
	assert.equal(personas.validPersonaId("a".repeat(64)), true);
	assert.equal(personas.validPersonaId("a".repeat(65)), false);
	assert.equal(personas.validPersonaId(""), false);
	assert.equal(personas.validPersonaId(undefined), false);
	assert.equal(personas.validPersonaId("active"), false);
	assert.equal(personas.validPersonaId(".hidden"), false);
	assert.equal(personas.validPersonaId("../evil"), false);
	assert.equal(personas.validPersonaId("a/b"), false);
	assert.equal(personas.validPersonaId("a\\b"), false);
	assert.equal(personas.validPersonaId("a:b"), false);
	assert.equal(personas.validPersonaId("a\u0000b"), false);
});

test("ensure 后 active.md 来自中性模板", () => {
	state.ensure();
	const meta = personas.personaMeta("active");
	assert.equal(meta.name, "中性模板");
	assert.ok(meta.chars > 0);
	assert.equal(meta.missing, false);
	assert.ok(personas.personaBody("active").includes("系统提示词"));
});

test("personaBody：读具名人设并去 frontmatter；非法/不存在 id 回退 active", () => {
	writeFileSync(join(state.PERSONAS, "alpha.md"), "---\nname: 阿尔法\n---\n\n  阿尔法正文  \n");
	assert.equal(personas.personaBody("alpha"), "阿尔法正文");
	assert.equal(personas.personaBody("ghost"), personas.personaBody("active"));
	assert.equal(personas.personaBody("../alpha"), personas.personaBody("active"));
	assert.equal(personas.personaBody(""), personas.personaBody("active"));
});

test("personaMeta 解析 frontmatter 的 name/description/order 与字数", () => {
	const meta = personas.personaMeta("alpha");
	assert.equal(meta.id, "alpha");
	assert.equal(meta.name, "阿尔法");
	assert.equal(meta.order, 999);
	assert.equal(meta.chars, 5);
	assert.equal(meta.missing, false);
	assert.equal(meta.fingerprint, "阿尔法正文|5");
});

test("无 frontmatter 的 active 显示为「默认人设」；缺失 id 标记 missing", () => {
	writeFileSync(state.ACTIVE, "默认正文内容");
	const active = personas.personaMeta("active");
	assert.equal(active.name, "默认人设");
	assert.equal(active.chars, 6);
	const ghost = personas.personaMeta("ghost");
	assert.equal(ghost.name, "ghost");
	assert.equal(ghost.missing, true);
	assert.equal(ghost.chars, 6);
});

test("personaList：active 与具名人设同内容时隐藏 active，按 order 排序", () => {
	clearPersonas();
	writeFileSync(state.ACTIVE, "SAME CONTENT");
	writeFileSync(join(state.PERSONAS, "beta.md"), "---\nname: Beta\norder: 10\n---\nBeta content");
	writeFileSync(join(state.PERSONAS, "gamma.md"), "SAME CONTENT");
	const list = personas.personaList();
	assert.deepEqual(list.map((m) => m.id), ["beta", "gamma"]);
	assert.equal(list[0].name, "Beta");
});

test("personaList：无重复时 active 排第一，其余按 order、再按名字", () => {
	clearPersonas();
	writeFileSync(state.ACTIVE, "ACTIVE ONLY");
	writeFileSync(join(state.PERSONAS, "zeta.md"), "---\nname: Zeta\norder: 5\n---\nz");
	writeFileSync(join(state.PERSONAS, "beta.md"), "---\nname: Beta\norder: 5\n---\nb");
	writeFileSync(join(state.PERSONAS, "first.md"), "---\nname: First\norder: 1\n---\nf");
	const list = personas.personaList();
	assert.deepEqual(list.slice(0, 2).map((m) => m.id), ["active", "first"]);
	assert.deepEqual(list.slice(2).map((m) => m.id), ["beta", "zeta"]);
});

test("displayName 按显示宽度截断，宽字符按 2 计", () => {
	assert.equal(personas.displayName({ id: "x", name: "小码酱小码酱" }, 6), "小码酱…");
	assert.equal(personas.displayName({ id: "abcdef", name: "abcdef" }, 4), "abcd…");
	assert.equal(personas.displayName({ id: "x", name: "中文名" }, 40), "中文名");
	assert.equal(personas.displayName({ id: "some-id" }, 40), "some-id");
	assert.equal(personas.displayName({ id: "x", name: "x" }, 40), "x");
	assert.equal(personas.displayName(null, 10), "");
});
test("personaMeta 字数按码点算：emoji 不被算成两个字符", () => {
	clearPersonas();
	writeFileSync(join(state.PERSONAS, "emoji.md"), "---\nname: E\n---\n😀好");
	const meta = personas.personaMeta("emoji");
	assert.equal(meta.chars, 2);
	assert.equal(meta.fingerprint, "😀好|2");
});


test("保存不存在的人设不会新建文件；空文件算存在但不能当正文", () => {
	assert.equal(personas.savePersonaBody("not-there", "BODY").ok, false);
	assert.equal(personas.savePersonaMeta("not-there2", { name: "X" }).ok, false);
	assert.equal(readdirSync(state.PERSONAS).some((f) => f.startsWith("not-there")), false);
	writeFileSync(join(state.PERSONAS, "empty.md"), "");
	assert.equal(personas.readPersonaDoc("empty").exists, true);
	assert.equal(personas.personaExists("empty"), true);
});

test("BOM 人设读正文/元数据时不把 frontmatter 当正文；保存保留 YAML 块列表和其他键", () => {
	clearPersonas();
	const bomFile = join(state.PERSONAS, "bom.md");
	writeFileSync(bomFile, "\uFEFF---\nname: 带BOM\ndescription: 说明\n---\n\nBODY");
	assert.equal(personas.personaBody("bom"), "BODY");
	assert.equal(personas.personaMeta("bom").name, "带BOM");
	writeFileSync(join(state.PERSONAS, "tags.md"), "---\nname: T\ntags:\n  - a\n  - b\n---\n\nBODY\n");
	personas.savePersonaMeta("tags", { name: "T2", description: "新说明" });
	const raw = readFileSync(join(state.PERSONAS, "tags.md"), "utf8");
	assert.ok(raw.includes("name: T2"));
	assert.ok(raw.includes("description: 新说明"));
	assert.ok(raw.includes("tags:\n  - a\n  - b"), "块列表字段不能丢");
	assert.equal(personas.readPersonaDoc("tags").body, "BODY");
});

test("缺失的人设不借用 active 的名称/说明；同字数但内容不同的副本不算重复", () => {
	clearPersonas();
	writeFileSync(state.ACTIVE, "---\nname: 模板\ndescription: 模板说明\norder: 1\n---\nACTIVE BODY");
	const ghost = personas.personaMeta("ghost");
	assert.equal(ghost.name, "ghost");
	assert.equal(ghost.description, "");
	assert.equal(ghost.missing, true);
	writeFileSync(join(state.PERSONAS, "same-len.md"), "OTHER BODY!");
	const list = personas.personaList();
	assert.ok(list.some((m) => m.id === "active"), "同字数不同内容不能把 active 藏掉");
});
