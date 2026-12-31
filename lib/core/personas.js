// 人设文件层：列表、正文、元数据、ID 校验。
// 不负责网络拉取、不负责注入，也不依赖 DSH / dsh-go。

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ACTIVE, BUNDLED, PERSONAS } from "./state.js";

/** id 能不能当文件名：排除空、点开头、路径分隔符、Windows 非法字符、控制字符。
 *  不限制 ASCII —— 手机上放一份「小码酱.md」也该能选中。 */
export function validPersonaId(id) {
	if (typeof id !== "string" || !id || id.length > 64) return false;
	if (id === "active") return false;
	if (/^[.\/\\]/.test(id)) return false;
	return !/[\x00-\x1f\/\\:*?"<>|]/.test(id);
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** 解析 frontmatter 行，处理块式标量（`description: >-` 后跟缩进行）。
 *  之前只看 `key: value` 单行，块式 name/description 会变成 ">-" 这种垃圾值。 */
function parseHeadValues(headLines = []) {
	const kv = {};
	const extra = [];
	for (let i = 0; i < headLines.length; i++) {
		const line = headLines[i];
		const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
		if (!m) continue;
		const key = m[1];
		let value = m[2].trim();
		if (/^[|>][-+]?$/.test(value)) {
			const block = [];
			while (i + 1 < headLines.length && /^[ \t]+/.test(headLines[i + 1])) {
				block.push(headLines[++i].trim());
			}
			value = value.startsWith(">") ? block.join(" ") : block.join("\n");
		} else {
			value = value.replace(/^["']|["']$/g, "").trim();
		}
		if (key === "name" || key === "description" || key === "order") kv[key] = value;
		else if (value) extra.push(line.trim());
	}
	return { kv, extra };
}

/** 读人设正文：id 为 active / 空 / 不存在时退回 active.md，再退回包内的模板。 */
export function personaBody(id) {
	const pick = (file) => {
		try {
			// 去掉 Windows 编辑器写入的 UTF-8 BOM；否则 ^--- 匹配不到 frontmatter，正文会带上 YAML 头。
			return readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(FRONTMATTER, "").trim();
		} catch {
			return "";
		}
	};
	if (validPersonaId(id)) {
		const hit = pick(join(PERSONAS, id + ".md"));
		if (hit) return hit;
	}
	return pick(ACTIVE) || pick(join(BUNDLED, "neutral.md"));
}

/** 可用人设列表（按文件名，active 排第一）。只列出能真正选中/保存的合法 id：
 *  Linux 允许文件名里有冒号、问号或超长，这类文件读得到但永远选不中，别列出来误导。 */
export function listPersonas() {
	const ids = new Set();
	try {
		for (const f of readdirSync(PERSONAS)) {
			if (!f.endsWith(".md") || f.startsWith(".")) continue;
			const id = f.slice(0, -3);
			if (id === "active" || validPersonaId(id)) ids.add(id);
		}
	} catch { /* 目录还没建 */ }
	return [...ids].sort((a, b) => a === "active" ? -1 : b === "active" ? 1 : a.localeCompare(b));
}

/** 人设的展示信息：frontmatter 的 name / description / order + 正文字数。
 *  手机上光看 id（eni-gemini-36）认不出是谁，面板和状态条都用 name。
 *  只读一次文件：正文和元数据在同一次读盘里算出来。 */
export function personaMeta(id) {
	const own = validPersonaId(id) ? join(PERSONAS, id + ".md") : "";
	const hasOwn = Boolean(own) && existsSync(own);
	const missing = Boolean(own) && !hasOwn;
	const file = hasOwn ? own : (existsSync(ACTIVE) ? ACTIVE : join(BUNDLED, "neutral.md"));
	let raw = "";
	try {
		raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
	} catch { /* 读不到就当空人设 */ }
	const fm = FRONTMATTER.exec(raw);
	const body = (fm ? raw.slice(fm[0].length) : raw).trim();
	let name = id;
	let description = "";
	let order = 999;
	if (fm) {
		const { kv } = parseHeadValues(fm[1].split(/\r?\n/));
		if (kv.name) name = kv.name;
		if (kv.description) description = kv.description;
		if (kv.order !== undefined && kv.order !== "") {
			const n = Number(kv.order);
			if (Number.isFinite(n)) order = n;
		}
	}
	// active.md 通常没有 frontmatter，直接显示 "active" 认不出是什么
	if (id === "active" && name === id) name = "默认人设";
	// 具名人设文件不存在时，正文按约定回退 active 供预览；但名称/说明/order 不能借用
	// active 的 frontmatter，否则面板会显示成另一个人设的名字。
	if (missing) {
		name = id;
		description = "";
		order = 999;
	}
	return {
		id,
		name,
		description,
		order,
		missing,
		// 用码点数而不是 UTF-16 长度：emoji 等代理对在面板、编辑器、状态里算出来要一致。
		chars: Array.from(body).length,
		// 兼容旧字段（前 80 字符 + 字数）；判重使用 contentKey 全量哈希。
		fingerprint: body.slice(0, 80) + "|" + Array.from(body).length,
		contentKey: createHash("sha256").update(body).digest("hex"),
	};
}

/** 面板用：带展示信息的人设列表。order 小的在前（人设文件自己排的优先级），
 *  active 永远第一，同 order 按名字。
 *  active 和某个具名人设正文一样时，把 active 藏掉 —— 那是同一份内容的两个副本，
 *  留带名字的那个更好认。 */
export function personaList() {
	const all = listPersonas().map((id) => personaMeta(id));
	const active = all.find((m) => m.id === "active");
	const rest = all.filter((m) => m.id !== "active");
	// 缺失的具名人设只是回退显示 active 的正文，不能因此把 active 藏掉。
	const duplicate = Boolean(active && active.chars > 0)
		&& rest.some((m) => !m.missing && m.contentKey === active.contentKey);
	const shown = duplicate ? rest : (active ? [active, ...rest] : rest);
	return shown.sort((a, b) => {
		if (a.id === "active") return -1;
		if (b.id === "active") return 1;
		return a.order - b.order || a.name.localeCompare(b.name, "zh");
	});
}

// 全角/宽字符：截断要按显示宽度算，不能按字符数 —— 9 个中文字在状态条上等于 18 个半角。
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

/** 显示名：有中文名就用中文名，没有退回 id。按显示宽度截断，超了补省略号。 */
export function displayName(meta, max = 16) {
	const raw = meta && meta.name && meta.name !== meta.id ? meta.name : (meta?.id ?? "");
	let out = "";
	let width = 0;
	for (const ch of raw) {
		const w = WIDE.test(ch) ? 2 : 1;
		if (width + w > max) return out + "…";
		out += ch;
		width += w;
	}
	return out;
}
// ---------------------------------------------------------------- 读写人设正文与元数据

import { mkdirSync, renameSync, writeFileSync } from "node:fs";

/** 人设对应的文件路径：active 固定是 active.md，其余必须是合法 id 的 <id>.md。 */
export function personaFile(id) {
	if (id === "active") return ACTIVE;
	if (!validPersonaId(id)) return "";
	return join(PERSONAS, id + ".md");
}

/** 人设文件是否存在：active.md 或合法 id 的 <id>.md。 */
export function personaExists(id) {
	if (id === "active") return existsSync(ACTIVE);
	const file = personaFile(id);
	return Boolean(file) && existsSync(file);
}

/** 读取人设完整信息（含正文和原始 frontmatter 键值）。 */
export function readPersonaDoc(id) {
	const file = personaFile(id);
	if (!file) return null;
	let raw = "";
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		raw = "";
	}
	// 去掉 BOM，否则 frontmatter 匹配不到，YAML 头会被当成正文。
	raw = raw.replace(/^\uFEFF/, "");
	const fm = FRONTMATTER.exec(raw);
	const head = fm ? fm[1] : "";
	const headLines = fm ? head.split(/\r?\n/) : [];
	const body = (fm ? raw.slice(fm[0].length) : raw).trim();
	const { kv, extra: orderLines } = parseHeadValues(headLines);
	return {
		id,
		file,
		name: kv.name || (id === "active" ? "默认人设" : id),
		description: kv.description || "",
		order: kv.order || "",
		extra: orderLines,
		headLines,
		hasFrontmatter: Boolean(fm),
		body,
		chars: Array.from(body).length,
		// 空文件也是存在的文件（只是正文为空）；不能用正文非空来判断存在性。
		exists: existsSync(file),
	};
}

function atomicWrite(file, content) {
	try {
		mkdirSync(PERSONAS, { recursive: true });
		const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
		writeFileSync(tmp, content, "utf8");
		renameSync(tmp, file);
		return { ok: true };
	} catch (e) {
		try { if (tmp) unlinkSync(tmp); } catch { /* 清不掉就算了 */ }
		return { ok: false, error: String(e && e.message || e) };
	}
}

/** 构造 frontmatter：在原 frontmatter 上只替换 name / description，其余行原样保留。
 *  旧实现只保留「键: 值」单行，YAML 块列表（tags:\n  - a）会被静默删掉；这里避免丢用户字段。 */
function buildFrontmatter(doc, name, description) {
	const clean = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").replace(/["']/g, " ").trim();
	const n = clean(name);
	const d = clean(description);
	const lines = Array.isArray(doc.headLines) ? [...doc.headLines] : [];
	let nameSet = false, descSet = false;
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const m = /^([A-Za-z_][\w-]*):/.exec(line);
		if (m && (m[1] === "name" || m[1] === "description")) {
			const isName = m[1] === "name";
			const done = isName ? nameSet : descSet;
			// 值可能是块式 YAML（description: >- 后面跟缩进行）：把这些续行一起跳过，
			// 否则只删键那行会留下孤立的缩进行，把 frontmatter 写坏。
			while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) i++;
			if (!done) {
				if (isName && n) out.push("name: " + n);
				if (!isName && d) out.push("description: " + d);
			}
			if (isName) nameSet = true; else descSet = true;
			continue;
		}
		out.push(line);
	}
	const prefix = [];
	if (!nameSet && n) prefix.push("name: " + n);
	if (!descSet && d) prefix.push("description: " + d);
	const merged = [...prefix, ...out];
	return merged.length ? `---\n${merged.join("\n")}\n---\n\n` : "";
}

/** 保存人设正文：保留原 frontmatter，原子写入。 */
export function savePersonaBody(id, body) {
	const doc = readPersonaDoc(id);
	if (!doc) return { ok: false, error: "无效的人设 id" };
	// 文件已被删除/改名时拒绝写入：否则「保存」会把不存在的人设当空文件新建出来。
	if (!doc.exists) return { ok: false, error: "人设不存在" };
	const text = String(body ?? "").replace(/\r\n/g, "\n").trim();
	if (!text) return { ok: false, error: "正文不能为空" };
	const head = buildFrontmatter(doc, doc.name, doc.description);
	const r = atomicWrite(doc.file, head + text + "\n");
	return r.ok ? { ok: true, chars: Array.from(text).length } : r;
}

/** 保存人设名称与详细说明：保留正文与 order。 */
export function savePersonaMeta(id, { name, description } = {}) {
	const doc = readPersonaDoc(id);
	if (!doc) return { ok: false, error: "无效的人设 id" };
	if (!doc.exists) return { ok: false, error: "人设不存在" };
	const nextName = typeof name === "string" && name.trim() ? name.trim() : doc.name;
	const nextDesc = typeof description === "string" ? description.trim() : doc.description;
	const head = buildFrontmatter(doc, nextName, nextDesc);
	const r = atomicWrite(doc.file, (head || "") + (doc.body ? doc.body + "\n" : ""));
	return r.ok ? { ok: true, name: nextName, description: nextDesc } : r;
}
