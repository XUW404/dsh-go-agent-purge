import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ap-import-"));
process.env.AGENT_PURGE_HOME = home;

const imp = await import("../lib/persona-import.js");

test.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch {} });

test("normalizeMirror：空串直连、补 https、拒绝非法协议与坏地址", () => {
	assert.equal(imp.normalizeMirror(""), "");
	assert.equal(imp.normalizeMirror("   "), "");
	assert.equal(imp.normalizeMirror("https://gh-proxy.com/"), "https://gh-proxy.com");
	assert.equal(imp.normalizeMirror("gh-proxy.com"), "https://gh-proxy.com");
	assert.equal(imp.normalizeMirror("https://gh-proxy.com/{url}"), "https://gh-proxy.com/{url}");
	assert.equal(imp.normalizeMirror("https://p.example/?url="), "https://p.example/?url=");
	assert.throws(() => imp.normalizeMirror("ftp://x.example"), /http:\/\/ 或 https:\/\//);
	assert.throws(() => imp.normalizeMirror("https://"), /镜像地址格式无效/);
});

test("applyMirror：前缀、模板、已带前缀原样返回", () => {
	const target = "https://api.github.com/repos/o/r/contents";
	assert.equal(imp.applyMirror(target, ""), target);
	assert.equal(imp.applyMirror(target, "https://gh-proxy.com"), `https://gh-proxy.com/${target}`);
	assert.equal(imp.applyMirror(target, "https://gh-proxy.com/"), `https://gh-proxy.com/${target}`);
	assert.equal(imp.applyMirror(target, "https://gh-proxy.com/{url}"), `https://gh-proxy.com/${target}`);
	assert.equal(imp.applyMirror(target, "https://p.example/?u={encodedUrl}"), `https://p.example/?u=${encodeURIComponent(target)}`);
	assert.equal(imp.applyMirror(target, "https://p.example/?url="), `https://p.example/?url=${encodeURIComponent(target)}`);
	assert.equal(imp.applyMirror(`https://gh-proxy.com/${target}`, "https://gh-proxy.com"), `https://gh-proxy.com/${target}`);
});

test("parseSource：owner/repo 与 @ref / subpath", () => {
	assert.deepEqual(imp.parseSource("ZiChuanLan/some-magic"), {
		kind: "github", owner: "ZiChuanLan", repo: "some-magic", ref: "main", subpath: "",
	});
	assert.deepEqual(imp.parseSource("owner/repo@dev"), {
		kind: "github", owner: "owner", repo: "repo", ref: "dev", subpath: "",
	});
	assert.deepEqual(imp.parseSource("owner/repo@feature/sub"), {
		kind: "github", owner: "owner", repo: "repo", ref: "feature", subpath: "sub",
	});
	assert.deepEqual(imp.parseSource("owner/repo/personas/sub"), {
		kind: "github", owner: "owner", repo: "repo", ref: "main", subpath: "personas/sub",
	});
	assert.deepEqual(imp.parseSource("owner/repo.git"), {
		kind: "github", owner: "owner", repo: "repo", ref: "main", subpath: "",
	});
});

test("parseSource：GitHub URL（含 tree/ref/subpath）与镜像 URL", () => {
	assert.deepEqual(imp.parseSource("https://github.com/owner/repo/tree/dev/personas"), {
		kind: "github", owner: "owner", repo: "repo", ref: "dev", subpath: "personas",
	});
	assert.deepEqual(imp.parseSource("github.com/owner/repo"), {
		kind: "github", owner: "owner", repo: "repo", ref: "main", subpath: "",
	});
	assert.deepEqual(imp.parseSource("https://gh-proxy.com/https://github.com/owner/repo"), {
		kind: "github", owner: "owner", repo: "repo", ref: "main", subpath: "", mirror: "https://gh-proxy.com",
	});
});

test("parseSource：非法输入抛错", () => {
	assert.throws(() => imp.parseSource(""), /导入源不能为空/);
	assert.throws(() => imp.parseSource("justname"), /无法识别/);
	assert.throws(() => imp.parseSource("https://example.com/a/b"), /外部拉取仅支持 GitHub/);
	assert.throws(() => imp.parseSource("https://github.com/owner"), /无效的 GitHub 仓库/);
});

test("parseSource：本地目录", () => {
	const dir = join(home, "local-src");
	mkdirSync(dir, { recursive: true });
	const parsed = imp.parseSource(dir);
	assert.equal(parsed.kind, "local");
	assert.equal(parsed.path, dir);
	assert.throws(() => imp.parseSource(join(home, "missing-dir")), /本地目录不存在/);
});

test("sanitizeId：挡非法字符、active 冲突与超长", () => {
	assert.equal(imp.sanitizeId("My Persona"), "My Persona");
	assert.equal(imp.sanitizeId("..evil"), "evil");
	assert.equal(imp.sanitizeId("a/b\\c"), "a-b-c");
	assert.equal(imp.sanitizeId("a???b"), "a-b");
	assert.equal(imp.sanitizeId("active", "fallback"), "fallback");
	assert.match(imp.sanitizeId("active", "active"), /^p-/);
	assert.equal(imp.sanitizeId("x".repeat(100)).length, 64);
	assert.equal(imp.sanitizeId("", "fallback"), "fallback");
});

test("parsePersonaDoc：解析 frontmatter 与正文；无 frontmatter 用文件名做 id", () => {
	const withFm = imp.parsePersonaDoc(
		"---\nid: foo\nname: 小码\norder: 3\ntags: [a, b]\nhot: true\n---\n\n你好\n",
		"fallback",
	);
	assert.equal(withFm.id, "foo");
	assert.equal(withFm.meta.name, "小码");
	assert.equal(withFm.meta.order, 3);
	assert.deepEqual(withFm.meta.tags, ["a", "b"]);
	assert.equal(withFm.meta.hot, true);
	assert.equal(withFm.body, "你好");
	assert.equal(withFm.hasFrontmatter, true);

	const plain = imp.parsePersonaDoc("no fm body", "我的词");
	assert.equal(plain.id, "我的词");
	assert.equal(plain.meta.name, "我的词");
	assert.equal(plain.meta.order, 50);
	assert.equal(plain.body, "no fm body");
	assert.equal(plain.hasFrontmatter, false);
});

test("importFromDirectory：导入有效人设，跳过 README / 空正文 / 非 md", () => {
	const src = join(home, "src");
	const dest = join(home, "dest");
	mkdirSync(src, { recursive: true });
	writeFileSync(join(src, "good.md"), "---\nname: 好人设\norder: 2\n---\nGOOD BODY\n");
	writeFileSync(join(src, "plain.md"), "PLAIN BODY\n");
	writeFileSync(join(src, "readme.md"), "readme");
	writeFileSync(join(src, "empty.md"), "---\nname: x\n---\n   \n");
	writeFileSync(join(src, "notes.txt"), "ignored");
	mkdirSync(join(src, "subdir"), { recursive: true });

	const res = imp.importFromDirectory(src, { overwrite: true, personasDir: dest });
	assert.equal(res.ok, true);
	assert.equal(res.total, 2);
	assert.deepEqual(res.imported.map((x) => x.id).sort(), ["good", "plain"]);
	assert.equal(res.errors.length, 0);
	assert.ok(res.skipped.some((x) => x.file === "readme.md"));
	assert.ok(res.skipped.some((x) => x.file === "empty.md" && x.reason === "提示词正文为空"));
	assert.ok(res.skipped.some((x) => x.file === "notes.txt"));
	assert.ok(readFileSync(join(dest, "good.md"), "utf8").includes("GOOD BODY"));
	const plainFile = readFileSync(join(dest, "plain.md"), "utf8");
	assert.ok(plainFile.startsWith("---\nid: plain\nname: plain\n"));
	assert.ok(plainFile.includes("PLAIN BODY"));
	assert.equal(res.source.kind, "local");
});

test("importFromDirectory：--no-overwrite 只补缺，不覆盖已有文件", () => {
	const src = join(home, "src");
	const dest = join(home, "dest");
	writeFileSync(join(src, "good.md"), "---\nname: 新人设\n---\nNEW BODY\n");
	const res = imp.importFromDirectory(src, { overwrite: false, personasDir: dest });
	assert.equal(res.ok, true);
	assert.equal(res.total, 0);
	assert.ok(res.skipped.some((x) => x.file === "good.md" && x.reason.includes("--no-overwrite")));
	assert.ok(res.skipped.some((x) => x.file === "plain.md"));
	assert.ok(readFileSync(join(dest, "good.md"), "utf8").includes("GOOD BODY"), "旧文件保持原样");
	assert.equal(existsSync(join(dest, "good.md")), true);
});

test("summarizePull 生成一句话摘要", () => {
	assert.match(imp.summarizePull({ total: 2, skipped: [], errors: [] }), /拉取完成：新增\/更新 2 个。.*感谢 agent-purge/);
	const s = imp.summarizePull({ total: 2, skipped: [1], errors: [1] });
	assert.ok(s.includes("跳过 1 个") && s.includes("失败 1 个"));
	assert.equal(imp.summarizePull(null), "拉取完成");
});

test("pullFromGitHub：走镜像时不发送 GitHub Token，API 与下载地址都经镜像重写", async () => {
	const dest = join(home, "gh-dest");
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		calls.push({ url: String(url), headers: opts.headers || {} });
		if (String(url).includes("api.github.com")) {
			return { ok: true, json: async () => ([{ type: "file", name: "p.md", download_url: "https://raw.githubusercontent.com/o/r/main/p.md" }]) };
		}
		return { ok: true, text: async () => "REMOTE BODY" };
	};
	try {
		const res = await imp.pullFromGitHub(
			{ owner: "o", repo: "r", ref: "main", subpath: "" },
			{ mirror: "https://gh-proxy.com", personasDir: dest, token: "SECRET" },
		);
		assert.equal(res.ok, true);
		assert.equal(res.total, 1);
		assert.equal(res.source.mirror, "https://gh-proxy.com");
		assert.equal(calls.length, 2);
		assert.ok(calls[0].url.startsWith("https://gh-proxy.com/https://api.github.com/repos/o/r/contents"));
		assert.ok(calls[1].url.startsWith("https://gh-proxy.com/https://raw.githubusercontent.com/o/r/main/p.md"));
		for (const call of calls) assert.equal("Authorization" in call.headers, false);
		assert.ok(readFileSync(join(dest, "p.md"), "utf8").includes("REMOTE BODY"));
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("pullFromGitHub：直连时 API 请求带 Token，下载请求不带", async () => {
	const dest = join(home, "gh-dest2");
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		calls.push({ url: String(url), headers: opts.headers || {} });
		if (String(url).includes("api.github.com")) {
			return { ok: true, json: async () => ([{ type: "file", name: "q.md", download_url: "https://raw.githubusercontent.com/o/r/main/q.md" }]) };
		}
		return { ok: true, text: async () => "Q BODY" };
	};
	try {
		const res = await imp.pullFromGitHub(
			{ owner: "o", repo: "r", ref: "main", subpath: "" },
			{ personasDir: dest, token: "SECRET" },
		);
		assert.equal(res.ok, true);
		assert.equal(calls[0].headers.Authorization, "Bearer SECRET");
		assert.equal(calls[1].url, "https://raw.githubusercontent.com/o/r/main/q.md");
		assert.equal("Authorization" in calls[1].headers, false);
	} finally {
		globalThis.fetch = origFetch;
	}
});
test("importPersonaText：无 frontmatter 自动补齐，空白正文跳过，同名覆盖", () => {
	const dir = join(home, "picked");
	const a = imp.importPersonaText("只有正文的临时人设", "from-picker.md", { personasDir: dir });
	assert.equal(a.skipped, false);
	assert.equal(a.action, "created");
	assert.equal(a.id, "from-picker");
	const text = readFileSync(join(dir, "from-picker.md"), "utf8");
	assert.match(text, /^---\nid: from-picker\nname: from-picker\n/);
	assert.ok(text.includes("只有正文的临时人设"));

	const b = imp.importPersonaText("覆盖后的新正文", "from-picker.md", { personasDir: dir, overwrite: true });
	assert.equal(b.action, "updated");
	assert.ok(readFileSync(join(dir, "from-picker.md"), "utf8").includes("覆盖后的新正文"));

	const c = imp.importPersonaText("   \n", "empty.md", { personasDir: dir });
	assert.equal(c.skipped, true);
	assert.equal(existsSync(join(dir, "empty.md")), false);

	const d = imp.importPersonaText("  新正文  ", "from-picker.md", { personasDir: dir, overwrite: false });
	assert.equal(d.skipped, true);
});

test("importPersonaText：去 BOM 落盘，文件名过滤挡住 README 和非 md", () => {
	const dir = join(home, "picked-bom");
	const raw = "\uFEFF---\nid: bom-demo\nname: 带BOM\n---\n\nBOM BODY";
	const r = imp.importPersonaText(raw, "bom.md", { personasDir: dir });
	assert.equal(r.skipped, false);
	const saved = readFileSync(join(dir, "bom-demo.md"), "utf8");
	assert.equal(saved.charCodeAt(0), "-".charCodeAt(0), "落盘文件不应带 BOM");
	assert.ok(saved.startsWith("---\n"));
	assert.ok(saved.includes("BOM BODY"));
	assert.equal(imp.shouldIgnorePersonaFile("README.markdown"), true);
	assert.equal(imp.shouldIgnorePersonaFile("LICENSE.md"), true);
	assert.equal(imp.shouldIgnorePersonaFile(".hidden.md"), true);
	assert.equal(imp.shouldIgnorePersonaFile("notes.txt"), true);
	assert.equal(imp.shouldIgnorePersonaFile("人设.md"), false);
});
