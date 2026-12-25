// 在线拉取 / 本地导入人设。
//
// 行为对齐 agent-purge 的 persona import：
//   · 默认源 ZiChuanLan/some-magic（和桌面版一致）
//   · 支持 GitHub 仓库 / URL / owner/repo@ref/subpath / 本地目录
//   · 支持 --mirror 镜像（GitHub 下载加速），也支持 state.settings.githubMirror
//   · 默认覆盖已有人设，--no-overwrite 只补缺
//   · 人设写到 $AGENT_PURGE_HOME/personas/<id>.md（和插件包分离）

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { PERSONAS } from "./store.js";

export const DEFAULT_SOURCE = "ZiChuanLan/some-magic";

const IGNORED_NAMES = new Set([
	"readme.md", "readme_zh.md", "readme.zh.md", "readme.zh-cn.md",
	"license.md", "licence.md", "changelog.md", "contributing.md",
	"security.md", "active.md",
]);

/** 规范化 GitHub 镜像地址；空串表示直连。 */
export function normalizeMirror(mirror) {
	const raw = String(mirror ?? "").trim();
	if (!raw) return "";
	const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
	let parsed;
	try {
		parsed = new URL(candidate.replace(/\{(?:url|encodedUrl)\}/g, "https://github.com/"));
	} catch {
		throw new Error("镜像地址格式无效");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("镜像地址必须以 http:// 或 https:// 开头");
	}
	if (candidate.includes("{url}") || candidate.includes("{encodedUrl}") || /[?&][^=]+=$/.test(candidate)) {
		return candidate;
	}
	return candidate.replace(/\/+$/, "");
}

/** 将 GitHub / raw 地址经镜像地址重写。 */
export function applyMirror(targetUrl, mirror) {
	const base = normalizeMirror(mirror);
	if (!base) return targetUrl;
	if (base.includes("{encodedUrl}")) return base.replaceAll("{encodedUrl}", encodeURIComponent(targetUrl));
	if (base.includes("{url}")) return base.replaceAll("{url}", targetUrl);
	if (targetUrl === base || targetUrl.startsWith(`${base}/`)) return targetUrl;
	if (/[?&][^=]+=$/.test(base)) return `${base}${encodeURIComponent(targetUrl)}`;
	return `${base}/${targetUrl}`;
}

/** 解析导入源：本地目录还是 GitHub 仓库。 */
export function parseSource(source) {
	const raw = String(source ?? "").trim();
	if (!raw) throw new Error("导入源不能为空");

	if (
		raw.startsWith("file://") ||
		raw.startsWith(".") ||
		raw.startsWith("/") ||
		/^[A-Za-z]:[\\/]/.test(raw) ||
		existsSync(raw)
	) {
		let cleanPath = raw;
		if (raw.startsWith("file://")) {
			try { cleanPath = decodeURIComponent(new URL(raw).pathname); } catch { cleanPath = raw.slice(7); }
		}
		const localDir = resolve(process.cwd(), cleanPath);
		if (!existsSync(localDir) || !statSync(localDir).isDirectory()) {
			throw new Error(`本地目录不存在: ${localDir}`);
		}
		return { kind: "local", path: localDir };
	}

	let owner = "";
	let repo = "";
	let ref = "main";
	let subpath = "";
	let mirror = "";

	const rawWithScheme = /^(?:www\.)?github\.com\//i.test(raw) ? `https://${raw}` : raw;
	const mirroredMatch = rawWithScheme.match(/^(https?:\/\/[^/]+)\/(https?:\/\/github\.com\/.+)$/i);
	const targetUrl = mirroredMatch ? mirroredMatch[2] : rawWithScheme;
	if (mirroredMatch) mirror = normalizeMirror(mirroredMatch[1]);

	if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")) {
		let u;
		try { u = new URL(targetUrl); } catch { throw new Error("无效的 URL"); }
		const host = u.hostname.toLowerCase();
		if (host !== "github.com" && host !== "www.github.com") {
			throw new Error("外部拉取仅支持 GitHub 仓库或本地目录");
		}
		const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/");
		if (parts.length < 2) throw new Error("无效的 GitHub 仓库 URL");
		owner = parts[0];
		repo = parts[1].replace(/\.git$/i, "");
		if (parts[2] === "tree" && parts[3]) {
			ref = decodeURIComponent(parts[3]);
			subpath = parts.slice(4).map(decodeURIComponent).join("/");
		}
	} else {
		const clean = rawWithScheme.replace(/\.git$/i, "");
		const at = clean.lastIndexOf("@");
		const repoPart = at > 0 ? clean.slice(0, at) : clean;
		const afterAt = at > 0 ? clean.slice(at + 1) : "";
		const parts = repoPart.split("/");
		if (parts.length >= 2) {
			owner = parts[0];
			repo = parts[1];
			if (parts.length > 2) subpath = parts.slice(2).join("/");
		} else {
			throw new Error(`无法识别导入源: ${raw}（请指定 owner/repo 或本地目录路径）`);
		}
		if (at > 0) {
			// owner/repo@ref/subpath：@ 后第一段是 ref，其余是子目录；
			// 也兼容 owner/repo/subpath@ref（repoPart 已经带子目录的情况）。
			if (parts.length > 2 && afterAt) {
				ref = afterAt;
			} else {
				const slash = afterAt.indexOf("/");
				ref = slash >= 0 ? afterAt.slice(0, slash) : afterAt;
				if (slash >= 0) subpath = [subpath, afterAt.slice(slash + 1)].filter(Boolean).join("/");
			}
		}
	}

	if (!owner || !repo) throw new Error(`无法识别导入源: ${raw}`);
	return { kind: "github", owner, repo, ref: ref || "main", subpath, ...(mirror ? { mirror } : {}) };
}

// 人设 id 会当文件名用：挡掉路径分隔符、控制字符和保留名。
export function sanitizeId(rawId, fallbackName = "persona") {
	const clean = (value) => String(value ?? "")
		.trim()
		.replace(/[\x00-\x1f\/\\:*?"<>|]+/g, "-")
		.replace(/^\.+/, "")
		.replace(/-+/g, "-")
		.trim();
	let id = clean(rawId);
	if (!id || id === "active") id = clean(fallbackName);
	if (!id || id === "active") id = `p-${Date.now().toString(36)}`;
	return id.slice(0, 64);
}

function parseFrontmatter(head) {
	const meta = {};
	let key = null;
	const unquote = (s) => s.replace(/^["']|["']$/g, "");
	const coerce = (v) => {
		if (v === "true") return true;
		if (v === "false") return false;
		const n = Number(v);
		return Number.isFinite(n) && String(n) === v ? n : unquote(v);
	};
	for (const line of head.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const arr = line.match(/^\s*-\s+(.*)$/);
		if (arr && key) {
			if (!Array.isArray(meta[key])) meta[key] = [];
			meta[key].push(unquote(arr[1]));
			continue;
		}
		const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!kv) continue;
		key = kv[1];
		const v = kv[2].trim();
		if (!v) { meta[key] = []; continue; }
		if (v.startsWith("[")) {
			meta[key] = v.replace(/^\[|\]$/g, "").split(",").map((s) => unquote(s.trim())).filter(Boolean);
		} else {
			meta[key] = coerce(v);
		}
	}
	return meta;
}

/** 解析 markdown 中的 frontmatter 与提示词正文。 */
export function parsePersonaDoc(raw, fallbackId = "") {
	const text = String(raw ?? "").replace(/^\uFEFF/, "");
	let meta = {};
	let body = text;
	const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (fm) {
		meta = parseFrontmatter(fm[1].trim());
		body = text.slice(fm[0].length).replace(/^\r?\n/, "");
	}
	const id = sanitizeId(meta.id || fallbackId, fallbackId);
	const asText = (value, fallback = "") => {
		if (typeof value === "string") return value.trim() || fallback;
		if (typeof value === "number" || typeof value === "boolean") return String(value);
		return fallback;
	};
	const name = asText(meta.name || meta.title, fallbackId || id);
	const description = asText(meta.description || meta.desc, "");
	const order = typeof meta.order === "number" && Number.isFinite(meta.order) ? meta.order : 50;
	return {
		id,
		meta: { ...meta, id, name, description, order },
		body: body.trim(),
		hasFrontmatter: Boolean(fm),
	};
}

function writePersonaFile(personasDir, parsed, raw, overwrite) {
	mkdirSync(personasDir, { recursive: true });
	const file = join(personasDir, parsed.id + ".md");
	const existing = existsSync(file);
	if (existing && !overwrite) {
		return { skipped: true, existing: true };
	}
	let content = raw;
	if (!parsed.hasFrontmatter) {
		content = `---\nid: ${parsed.id}\nname: ${parsed.meta.name || parsed.id}\ndescription: ${parsed.meta.description || ""}\norder: ${parsed.meta.order ?? 50}\n---\n\n${raw.trim()}\n`;
	}
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(tmp, content);
		renameSync(tmp, file);
	} catch (e) {
		try { unlinkSync(tmp); } catch { /* 清不掉就算了 */ }
		throw e;
	}
	return { skipped: false, existing };
}

function shouldIgnore(name) {
	const lower = name.toLowerCase();
	if (lower.startsWith(".") || IGNORED_NAMES.has(lower)) return true;
	return !(lower.endsWith(".md") || lower.endsWith(".markdown"));
}

function acceptPersona(raw, fileName, personasDir, overwrite, imported, skipped) {
	const fallbackId = basename(fileName, extname(fileName));
	const parsed = parsePersonaDoc(raw, fallbackId);
	if (!parsed.body) {
		skipped.push({ file: fileName, reason: "提示词正文为空" });
		return;
	}
	const saved = writePersonaFile(personasDir, parsed, raw, overwrite);
	if (saved.skipped) {
		skipped.push({ file: fileName, id: parsed.id, reason: "已存在，--no-overwrite 跳过" });
		return;
	}
	imported.push({
		id: parsed.id,
		name: parsed.meta.name,
		chars: parsed.body.length,
		action: saved.existing ? "updated" : "created",
	});
}

/** 从本地目录导入人设。 */
export function importFromDirectory(dirPath, { overwrite = true, personasDir = PERSONAS } = {}) {
	const resolvedDir = resolve(dirPath);
	if (!existsSync(resolvedDir)) throw new Error(`目录不存在: ${resolvedDir}`);
	const imported = [];
	const skipped = [];
	const errors = [];
	for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const name = entry.name;
		if (shouldIgnore(name)) {
			skipped.push({ file: name, reason: "忽略的文件名" });
			continue;
		}
		try {
			acceptPersona(readFileSync(join(resolvedDir, name), "utf8"), name, personasDir, overwrite, imported, skipped);
		} catch (e) {
			errors.push({ file: name, error: String(e && e.message || e) });
		}
	}
	return {
		ok: errors.length === 0,
		source: { kind: "local", path: resolvedDir },
		imported, skipped, errors, total: imported.length,
	};
}

/** 从 GitHub 仓库拉取人设。 */
export async function pullFromGitHub({ owner, repo, ref = "main", subpath = "", mirror: sourceMirror = "" }, { overwrite = true, token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN, mirror = "", personasDir = PERSONAS } = {}) {
	const activeMirror = normalizeMirror(mirror || sourceMirror);
	const headers = {
		"User-Agent": "dsh-go-agent-purge",
		Accept: "application/vnd.github.v3+json",
	};
	// 不向第三方镜像发送 GitHub Token。
	if (token && !activeMirror) headers.Authorization = `Bearer ${token}`;

	const apiPath = subpath ? `contents/${encodeURIComponent(subpath).replace(/%2F/g, "/")}` : "contents";
	const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${apiPath}?ref=${encodeURIComponent(ref)}`;
	const url = applyMirror(apiUrl, activeMirror);

	let res;
	try {
		res = await fetch(url, { headers });
	} catch (e) {
		throw new Error(`连接 GitHub 失败${activeMirror ? `（镜像 ${activeMirror}）` : ""}: ${e.message}`);
	}
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`GitHub API 响应 ${res.status}: ${text.slice(0, 200)}`);
	}
	let list = await res.json();
	if (list && !Array.isArray(list) && list.type === "file") list = [list];
	if (!Array.isArray(list)) throw new Error("GitHub 仓库指定路径不是文件列表");

	const imported = [];
	const skipped = [];
	const errors = [];
	for (const item of list) {
		if (item.type !== "file") continue;
		const name = item.name || "";
		if (shouldIgnore(name)) {
			skipped.push({ file: name, reason: "忽略的文件名" });
			continue;
		}
		try {
			let content = "";
			if (item.download_url) {
				try {
					const r = await fetch(applyMirror(item.download_url, activeMirror), { headers: { "User-Agent": "dsh-go-agent-purge" } });
					if (r.ok) content = await r.text();
				} catch { /* 走 blob 降级 */ }
			}
			if (!content && item.git_url) {
				const blobRes = await fetch(applyMirror(item.git_url, activeMirror), { headers });
				if (blobRes.ok) {
					const blobData = await blobRes.json();
					if (blobData.content && blobData.encoding === "base64") {
						content = Buffer.from(blobData.content, "base64").toString("utf8");
					}
				}
			}
			if (!content) throw new Error("无法读取文件内容");
			acceptPersona(content, name, personasDir, overwrite, imported, skipped);
		} catch (e) {
			errors.push({ file: name, error: String(e && e.message || e) });
		}
	}
	return {
		ok: errors.length === 0,
		source: { kind: "github", owner, repo, ref, subpath, ...(activeMirror ? { mirror: activeMirror } : {}) },
		imported, skipped, errors, total: imported.length,
	};
}

/** 统一入口：按来源自动分流，返回导入结果。 */
export async function pullPersonas(source = DEFAULT_SOURCE, { overwrite = true, mirror = "", personasDir = PERSONAS } = {}) {
	const parsed = parseSource(source || DEFAULT_SOURCE);
	if (parsed.kind === "local") return importFromDirectory(parsed.path, { overwrite, personasDir });
	return pullFromGitHub(parsed, { overwrite, mirror: mirror || parsed.mirror || "", personasDir });
}

/** 给命令和面板用的一句话摘要。 */
export function summarizePull(result) {
	if (!result) return "拉取完成";
	const n = result.total ?? result.imported?.length ?? 0;
	const err = result.errors?.length ?? 0;
	const skip = result.skipped?.length ?? 0;
	return `拉取完成：新增/更新 ${n} 个${skip ? `，跳过 ${skip} 个` : ""}${err ? `，失败 ${err} 个` : ""}。`
		+ "感谢 agent-purge 作者 ZiChuanLan 与 some-magic 人设仓库的分享。";
}
