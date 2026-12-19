// 由 scripts/build.ts 生成，请勿手改。源文件：src/（10 个模块）。
// 宿主只重写扩展入口里的裸包名，所以全部 @oh-my-pi/* 与 node:* import 都集中在这里。
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as slashMod from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as defsMod from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import * as registryMod from "@oh-my-pi/pi-coding-agent/config/registry";
import * as root from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";

// ── i18n/engine.ts ──
/**
 * 翻译引擎。
 *
 * 词表分四类，按“越来越宽松”的顺序匹配，任何一类命中即返回：
 *  1. exact   —— 整条文案精确命中；
 *  2. regex   —— 带占位符的模板（模板里用 `$1..$9` 引用捕获组）；
 *  3. prefix  —— 固定前缀 + 动态后缀，后缀继续走 span 替换；
 *  4. span    —— 片段级替换，按整词边界匹配。
 *
 * 所有替换都在“可见文本”上做，ANSI 转义序列保持原位不动，因此颜色/粗体不会丢。
 * 匹配结果按文本做 LRU 缓存（默认 2048 条）。
 */

interface Catalog {
	/** 整条文案。 */
	exact: Record<string, string>;
	/** [英文前缀, 中文前缀]，按长度降序匹配。 */
	prefix: Array<[string, string]>;
	/** [正则源码, 中文模板]。 */
	regex: Array<[string, string]>;
	/** [英文片段, 中文片段]，只做整词替换。 */
	span: Array<[string, string]>;
	/** 设置项：id -> { label, description }。 */
	settings: Record<string, { label?: string; description?: string }>;
	/** 选项 / 枚举标签：英文 -> 中文。 */
	options: Record<string, string>;
	/** 设置分组标题：英文分组 -> 中文分组。 */
	groups: Record<string, string>;
	/** 斜杠命令："name" 或 "name:sub" -> 中文说明。 */
	commands: Record<string, string>;
	/** 问题词表（`catalog/issues.json`）：词表自身的问题声明，一行一条，由 doctor 上报。 */
	knownIssues: KnownIssue[];
}

/**
 * 词表主动申报的问题：上游改了英文、译文待更，但上游条目本身在（不是新功能）。
 *
 * `source` 必须与上游当前英文逐字一致；上游再改就自动失效并作为「译文过期」报出，强迫复查。
 */
interface KnownIssue {
	area: "settings" | "commands" | "options" | "groups";
	key: string;
	kind: "stale" | "keep";
	reason: string;
	/** kind = stale 时的上游英文原文。 */
	source?: string;
}

const KNOWN_ISSUE_AREAS = new Set(["settings", "commands", "options", "groups"]);
const KNOWN_ISSUE_KINDS = new Set(["stale", "keep"]);

/** 解析并校验 `catalog/issues.json`；非法条目带上 "issue N:" 前缀交给诊断。 */
function parseKnownIssues(raw: unknown): { issues: KnownIssue[]; problems: string[] } {
	const issues: KnownIssue[] = [];
	const problems: string[] = [];
	if (raw === undefined || raw === null) return { issues, problems };
	if (typeof raw !== "object") return { issues, problems: ["issues 必须是数组"] };
	const list = (raw as Record<string, unknown>).issues;
	if (!Array.isArray(list)) return { issues, problems: ["issues 文件缺 `issues` 数组"] };
	list.forEach((item, index) => {
		const at = `issue N=${index}`;
		if (!item || typeof item !== "object") {
			problems.push(`${at}：不是对象`);
			return;
		}
		const entry = item as Record<string, unknown>;
		if (typeof entry.area !== "string" || !KNOWN_ISSUE_AREAS.has(entry.area)) {
			problems.push(`${at}：area 必须是 settings / commands / options / groups`);
			return;
		}
		if (typeof entry.key !== "string" || entry.key.length === 0) {
			problems.push(`${at}：缺 key`);
			return;
		}
		if (typeof entry.kind !== "string" || !KNOWN_ISSUE_KINDS.has(entry.kind)) {
			problems.push(`${at}（${entry.key}）：kind 必须是 stale / keep`);
			return;
		}
		if (typeof entry.reason !== "string" || entry.reason.length === 0) {
			problems.push(`${at}（${entry.key}）：缺 reason`);
			return;
		}
		if (entry.kind === "stale" && (typeof entry.source !== "string" || entry.source.length === 0)) {
			problems.push(`${at}（${entry.key}）：kind=stale 必须带 source（上游英文原文）`);
			return;
		}
		issues.push({
			area: entry.area as KnownIssue["area"],
			key: entry.key,
			kind: entry.kind as KnownIssue["kind"],
			reason: entry.reason,
			...(typeof entry.source === "string" ? { source: entry.source } : {}),
		});
	});
	return { issues, problems };
}

/** ANSI / OSC 转义序列（含光标控制、超链接）。 */
const ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const WORD = /[A-Za-z0-9]/;

function emptyCatalog(): Catalog {
	return { exact: {}, prefix: [], regex: [], span: [], settings: {}, options: {}, groups: {}, commands: {}, knownIssues: [] };
}

function stripAnsi(text: string): string {
	return text.replace(ESCAPE, "");
}

/** 是否含可翻译的拉丁字母（纯符号、纯数字、纯中文都直接跳过）。 */
const LATIN = /[A-Za-z]/;

interface Compiled {
	exact: Map<string, string>;
	/** 选项标签（`options`）也按整条精确命中：渲染层拿到的就是标签本身，不是整句文案。 */
	options: Map<string, string>;
	prefix: Array<[string, string]>;
	regex: Array<[RegExp, string]>;
	span: Array<[string, string]>;
}

function compile(catalog: Catalog): Compiled {
	const regex: Array<[RegExp, string]> = [];
	for (const [source, zh] of catalog.regex) {
		try {
			regex.push([new RegExp(source), zh]);
		} catch {
			// 坏正则只跳过这一条，不让整张词表失效。
		}
	}
	return {
		exact: new Map(Object.entries(catalog.exact)),
		options: new Map(Object.entries(catalog.options)),
		prefix: [...catalog.prefix].sort((a, b) => b[0].length - a[0].length),
		regex,
		span: [...catalog.span].sort((a, b) => b[0].length - a[0].length),
	};
}

const DEFAULT_CACHE_SIZE = 2048;

class Translator {
	#catalog: Catalog;
	#compiled: Compiled;
	#cache = new Map<string, string>();
	#limit: number;
	#spanCache = new Map<string, string>();
	/**
	 * 注入面按 key 算出的当前译文（命令名 / `name:sub` / 设置项 id）。
	 *
	 * 命令说明的内容常常就是另一条命令的译文（`/add-dir` 的 TUI 候选描述正好就是它的词表译文），
	 * 按内容查表会绕回同一个中文；补全候选与带 key 的注入按 key 取才稳。
	 * 同时记住该译文的英文原文：19.8.2 起命令候选可能带动态描述（如 `Plan: off`），
	 * 这类文本与静态原文不同，必须回落走普通文案模板，不能被静态译文覆盖。
	 */
	#overrides = new Map<string, { zh: string | undefined; source: string }>();

	constructor(catalog: Catalog = emptyCatalog(), cacheSize = DEFAULT_CACHE_SIZE) {
		this.#catalog = catalog;
		this.#compiled = compile(catalog);
		this.#limit = Math.max(0, cacheSize);
	}

	get catalog(): Catalog {
		return this.#catalog;
	}

	/** 换词表（热重载用），清空全部缓存；`#overrides` 由下一次注入刷新。 */
	replace(catalog: Catalog): void {
		this.#catalog = catalog;
		this.#compiled = compile(catalog);
		this.#cache.clear();
		this.#spanCache.clear();
	}

	/** 记录一条按 key 的当前译文与对应的英文原文。 */
	setTranslation(key: string, zh: string | undefined, source: string): void {
		this.#overrides.set(key, { zh, source });
	}

	/**
	 * 按 key 取当前译文：文本仍等于静态原文时用按 key 的译文，否则按普通文案翻译。
	 * 没记录也走普通文案翻译（动态描述可能只命中 ui.json 的模板）。
	 */
	translation(key: string, original: string): string {
		const entry = this.#overrides.get(key);
		if (entry && original === entry.source) return entry.zh ?? original;
		return this.text(original);
	}

	/**
	 * 设置项译文：`id` 就是词表键，`en` 是首次注入时抓到的英文原文。
	 *
	 * 不按内容查 `settings`，因为宿主的英文描述与既有译文会重复（`Act (judge-picked clicks)`
	 * 既是 label 又是 description），按内容查会把另一条译文套回来。
	 */
	#setting(key: string, en: string): { label?: string; description?: string } | undefined {
		// 注入面传的是 `id.label` / `id.description`；词表按设置项 id 存整条。
		return this.#catalog.settings[key] ?? this.#catalog.settings[key.replace(/\.(label|description|warning)$/, "")] ?? this.#catalog.settings[en];
	}

	/** 按 id 取设置项译文；传 `key` 时优先按 id。 */
	setting(key: string, en: string): { label?: string; description?: string } | undefined {
		return this.#setting(key, en);
	}

	/** 按分组名取译文：`key` 是注入时用的唯一键，`en` 是英文原文。 */
	group(key: string, en: string): string | undefined {
		return this.#catalog.groups[key] ?? this.#catalog.groups[en];
	}

	/** 按选项标签取译文：`key` 是注入时用的唯一键，`en` 是英文原文。 */
	option(key: string, en: string): string | undefined {
		return this.#catalog.options[key] ?? this.#catalog.options[en];
	}

	/**
	 * 热更新用的“当前译文”：当前词表命中就用当前译文，否则回落到首次应用时抓到的英文原文。
	 *
	 * 供不改写宿主对象的注入面（动态 getter、补全包装）使用：它们每次读都要看到最新词表，
	 * 又不能拿被改写过的值当输入，所以原文在 `apply()` 时抓一次存进 `sources`。
	 * `sources` 里没有这个原文（例如说明文案的整句翻译仍在 `exact` 里）就用传入的原文。
	 */
	current(source: string, sources?: Map<string, string>): string {
		const zh = this.text(source);
		if (zh !== source) return zh;
		const original = sources?.get(source);
		return original !== undefined ? this.text(original) : source;
	}

	/** 可见文本层面的翻译：命中返回译文，否则原样返回（同一引用）。 */
	text(text: string): string {
		if (!text || !LATIN.test(text)) return text;
		const cached = this.#cache.get(text);
		if (cached !== undefined) return cached;
		const result = this.#resolve(text);
		this.#remember(text, result);
		return result;
	}

	#remember(key: string, value: string): void {
		if (this.#limit === 0) return;
		if (this.#cache.size >= this.#limit) {
			// Map 迭代序即插入序：删掉最旧的一半，避免每帧都 O(1) 淘汰带来的碎片。
			let drop = this.#limit >> 1;
			for (const oldest of this.#cache.keys()) {
				this.#cache.delete(oldest);
				if (--drop <= 0) break;
			}
		}
		this.#cache.set(key, value);
	}

	/** 只做可见文本替换，不做首尾 trim（供已有固定词表命中的整条文案）。 */
	#resolve(text: string): string {
		const { exact, options, prefix, regex } = this.#compiled;

		const direct = exact.get(text) ?? options.get(text);
		if (direct !== undefined) return direct;

		const trimmed = text.trim();
		if (trimmed !== text) {
			const inner = exact.get(trimmed) ?? options.get(trimmed);
			if (inner !== undefined) return text.replace(trimmed, inner);
		}

		for (const [pattern, zh] of regex) {
			const m = pattern.exec(text);
			if (m) return text.replace(pattern, zh);
		}

		for (const [en, zh] of prefix) {
			if (text.startsWith(en)) return zh + this.#spanReplace(text.slice(en.length));
		}

		return this.#spanReplace(text);
	}

	#spanReplace(text: string): string {
		if (this.#compiled.span.length === 0) return text;
		const cached = this.#spanCache.get(text);
		if (cached !== undefined) return cached;
		let out = text;
		for (const [en, zh] of this.#compiled.span) {
			let index = out.indexOf(en);
			while (index !== -1) {
				if (!boundaryOk(out, index, en)) {
					index = out.indexOf(en, index + 1);
					continue;
				}
				out = out.slice(0, index) + zh + out.slice(index + en.length);
				index = out.indexOf(en, index + zh.length);
			}
		}
		if (this.#spanCache.size >= this.#limit) this.#spanCache.clear();
		this.#spanCache.set(text, out);
		return out;
	}

	/**
	 * 翻译一行已渲染的终端文本：只替换 ANSI 之外最外层可见字符区间，
	 * 左侧样式序列、缩进与右侧复位序列、补位空格全部原样保留（单色行不掉色）。
	 */
	line(line: string): string {
		if (!line || !LATIN.test(line)) return line;
		const plain = stripAnsi(line);
		const trimmed = plain.trim();
		if (!trimmed) return line;
		const translated = this.text(trimmed);
		if (translated === trimmed) return line;
		const [start, end] = visibleSpan(line);
		if (start === -1) return line;
		return line.slice(0, start) + translated + line.slice(end);
	}

	command(name: string, sub?: string): string | undefined {
		return this.#catalog.commands[sub ? `${name}:${sub}` : name];
	}

	get stats(): {
		exact: number;
		prefix: number;
		regex: number;
		span: number;
		settings: number;
		options: number;
		groups: number;
		commands: number;
		total: number;
	} {
		const c = this.#catalog;
		const settings = Object.keys(c.settings).length;
		const options = Object.keys(c.options).length;
		const groups = Object.keys(c.groups).length;
		const commands = Object.keys(c.commands).length;
		return {
			exact: Object.keys(c.exact).length,
			prefix: c.prefix.length,
			regex: c.regex.length,
			span: c.span.length,
			settings,
			options,
			groups,
			commands,
			total: Object.keys(c.exact).length + c.prefix.length + c.regex.length + c.span.length + settings + options + groups + commands,
		};
	}
}

/** 片段替换的整词边界判定：两端是字母数字时，外侧不能紧邻字母数字。 */
function boundaryOk(text: string, index: number, en: string): boolean {
	const first = en[0] ?? "";
	const last = en.at(-1) ?? "";
	const checkFirst = WORD.test(first);
	const checkLast = WORD.test(last);
	if (!checkFirst && !checkLast) return true;
	if (checkFirst && index > 0 && WORD.test(text[index - 1])) return false;
	if (checkLast && index + en.length < text.length && WORD.test(text[index + en.length])) return false;
	return true;
}

/** ANSI 之外最外层可见字符的 [起, 止) 索引；整行空白返回 [-1, -1]。 */
function visibleSpan(line: string): [number, number] {
	const escapes: Array<[number, number]> = [];
	for (const m of line.matchAll(ESCAPE)) escapes.push([m.index!, m.index! + m[0].length]);
	let start = -1;
	let end = -1;
	let cursor = 0;
	for (let i = 0; i < line.length; i++) {
		if (cursor < escapes.length && i === escapes[cursor][0]) {
			i = escapes[cursor][1] - 1;
			cursor++;
			continue;
		}
		if (/\s/.test(line[i])) continue;
		if (start === -1) start = i;
		end = i + 1;
	}
	return start === -1 ? [-1, -1] : [start, end];
}

/**
 * 属性描述符快照。宿主的设置元数据与命令 spec 大多是可写属性，但 getter 仍可能出现，
 * 因此统一走 defineProperty 并保存原始描述符，还原时逐字放回。
 */
interface PropertySnapshot {
	target: object;
	key: string;
	descriptor: PropertyDescriptor | undefined;
}

type PatchOutcome = { ok: true; snapshot: PropertySnapshot } | { ok: false; reason: string };

function snapshotProperty(target: object, key: string): PropertySnapshot {
	return { target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) };
}

/**
 * 把一个属性换成给定的值或 getter，返回描述符快照供 `restoreProperty` 逐字还原。
 * 失败时返回具体原因（不可写 / 不可配置 / 对象不可扩展 / defineProperty 抛错），
 * 调用方必须把原因记进诊断，不得静默跳过。
 */
function patchProperty(target: object, key: string, get: () => unknown): PatchOutcome {
	if (!target || typeof target !== "object") return { ok: false, reason: "目标不是对象" };
	const snapshot = snapshotProperty(target, key);
	const descriptor = snapshot.descriptor;
	if (descriptor) {
		if (!descriptor.configurable && !("value" in descriptor)) {
			return { ok: false, reason: "属性是不可配置的 getter（configurable: false）" };
		}
		if (!descriptor.configurable && "value" in descriptor && !descriptor.writable) {
			return { ok: false, reason: "属性不可写且不可配置（writable: false, configurable: false）" };
		}
	} else if (!Object.isExtensible(target)) {
		return { ok: false, reason: "对象不可扩展（Object.isExtensible = false）" };
	}
	try {
		Object.defineProperty(target, key, {
			get,
			set: undefined,
			configurable: descriptor?.configurable ?? true,
			enumerable: descriptor?.enumerable ?? true,
		});
		return { ok: true, snapshot };
	} catch (error) {
		return { ok: false, reason: `defineProperty 抛错：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 按快照原样还原（访问器、值、可写性、可配置性、可枚举性）；原本不存在的属性删掉。失败返回原因。 */
function restoreProperty(snapshot: PropertySnapshot): string | undefined {
	try {
		if (snapshot.descriptor) Object.defineProperty(snapshot.target, snapshot.key, snapshot.descriptor);
		else delete (snapshot.target as Record<string, unknown>)[snapshot.key];
		return undefined;
	} catch (error) {
		return `还原失败：${error instanceof Error ? error.message : String(error)}`;
	}
}

// ── i18n/catalog.ts ──
/**
 * 词表加载：直接读磁盘（不经 import 缓存），支持 `/zh-cn reload` 热更新。
 *
 * `catalog/` 下所有 `*.json` 合并，两种写法都支持：
 *  1. 直挂：顶层键就是条目键，按文件名决定归入哪一类
 *     —— `settings.json` 的 `{ "<id>": { label, description } }`、
 *        `options.json` / `groups.json` / `commands.json` 的 `{ "英文": "中文" }`；
 *  2. 分字段：`{ "settings": {...}, "options": {...}, "exact": {...}, "prefix": [...] }`，
 *     适合把多类词表塞进一个文件（`ui.json` 就是这种）。
 *
 * 新增分片无需改代码；同名条目后加载者覆盖（按文件名排序），设置项按字段合并。
 */




/** 随包发的快照只作校准基线；运行时按宿主版本另有 `snapshot-<版本>.json`。 */
const SNAPSHOT_FILE_NAME = "snapshot-19.8.2.json";

/**
 * 仓库根。
 *
 * 入口 `dist/omp-zh.extension.ts` 在仓根下一级，`import.meta.url` 就是它。
 * 推导结果由 `assertLayout()` 校验；找不到词表/快照时显式报错，不静默降级。
 */
interface LayoutCheck {
	ok: boolean;
	/** 当前加载文件（import.meta.url 原值，含宿主附加的查询串）。 */
	loadUrl: string;
	/** 去掉查询串后的文件路径。 */
	path: string;
	/** 入口文件名（`omp-zh.extension.ts` / `index.ts`）。 */
	entry: string;
	dirname: string;
	/** 依次尝试的目录（入口所在目录、上一级、上两级）。 */
	candidates: string[];
	packageRoot: string;
	catalogDir: string;
	/** 快照目录（按宿主版本取文件，见 doctor.loadSnapshot）。 */
	snapshotDir: string;
	/** 上次校准过的快照（仅用于诊断展示与打包检查）。 */
	snapshotFile: string;
	missing: string[];
	/** 失败时的完整说明；成功为空。 */
	error?: string;
}

const PACKAGE_ROOT = resolveLayout(import.meta.url).packageRoot;
const CATALOG_DIR = join(PACKAGE_ROOT, "catalog");
/** 快照目录：文件名带宿主版本（`snapshot-<ompVersion>.json`）。 */
const SNAPSHOT_DIR = join(PACKAGE_ROOT, "scripts");
const SNAPSHOT_FILE = join(SNAPSHOT_DIR, SNAPSHOT_FILE_NAME);

/**
 * 路径推导：入口既可能是 `dist/omp-zh.extension.ts`（仓根下一级），也可能是 `src/index.ts`（仓根下两级）。
 * 两种都从 `import.meta.url` 推导候选目录，取第一个含 `catalog/` 的；推导失败时结果里带完整说明。
 */
function resolveLayout(loadUrl: string = import.meta.url, options: { needSnapshot?: boolean } = {}): LayoutCheck {
	// 宿主以 `file:///path.ts?mtime=…` 形式提供 import.meta.url，查询串必须剥掉。
	const url = new URL(loadUrl);
	url.search = "";
	url.hash = "";
	const sourcePath = fileURLToPath(url);
	const here = dirname(sourcePath);
	const base = basename(sourcePath);
	const candidates = [here, resolve(here, ".."), resolve(here, "../..")];
	const catalogDir = candidates.map(dir => join(dir, "catalog")).find(dir => existsSync(dir));
	const packageRoot = catalogDir ? dirname(catalogDir) : resolve(here, "..");
	const snapshotDir = join(packageRoot, "scripts");
	const snapshotFile = join(snapshotDir, SNAPSHOT_FILE_NAME);
	const missing: string[] = [];
	if (!catalogDir) missing.push(...[...new Set(candidates.map(dir => join(dir, "catalog")))]);
	// 运行时按宿主版本另取 `snapshot-<版本>.json`（见 doctor.loadSnapshot）：目录里有任意一份快照就算布局完整，
	// 新装的宿主版本会在会话结束时自己落一份待校准快照。
	let hasAnySnapshot = false;
	if (existsSync(snapshotDir)) {
		try {
			hasAnySnapshot = readdirSync(snapshotDir).some(name => /^snapshot-\d+\.\d+\.\d+\.json$/.test(name));
		} catch {
			hasAnySnapshot = false;
		}
	}
	if (options.needSnapshot !== false && !hasAnySnapshot) missing.push(`${snapshotDir}/snapshot-*.json`);
	return {
		ok: missing.length === 0,
		loadUrl,
		path: sourcePath,
		entry: base,
		dirname: here,
		candidates,
		packageRoot,
		catalogDir: catalogDir ?? join(packageRoot, "catalog"),
		snapshotDir,
		snapshotFile,
		missing,
		error:
			missing.length === 0
				? undefined
				: `omp-zh 路径解析失败：import.meta.url=${loadUrl}（文件 ${sourcePath}），dirname=${here}，PACKAGE_ROOT=${packageRoot}；` +
					`期望存在但找不到：${missing.join("、")}。入口应为 dist/omp-zh.extension.ts（bun scripts/build.ts）或 src/index.ts`,
	};
}

/** 启动期路径自检：推导失败时抛错（带 import.meta.url 原值、推导路径、期望文件），不静默降级。 */
function assertLayout(loadUrl: string = import.meta.url, options: { needSnapshot?: boolean } = {}): LayoutCheck {
	const check = resolveLayout(loadUrl, options);
	if (!check.ok) throw new Error(check.error);
	return check;
}

type Json = Record<string, unknown>;

/** 分字段写法的字段名；顶层出现这些键时按 section 解析。 */
const SECTIONS: Record<string, true> = {
	settings: true,
	options: true,
	groups: true,
	commands: true,
	exact: true,
	prefix: true,
	regex: true,
	span: true,
};

/** 直挂写法下，文件名决定条目归入哪一类。 */
const BY_FILE: Record<string, "settings" | "options" | "groups" | "commands"> = {
	settings: "settings",
	options: "options",
	groups: "groups",
	commands: "commands",
};

interface ReadResult {
	data?: Json;
	error?: string;
	/** 出错时的 1-based 行号（能从 JSON 报错里定位时）。 */
	line?: number;
}

/** JSON.parse 的报错形如 `... at position 123 (line 4 column 5)`；取出 line。 */
function lineFromMessage(message: string): number | undefined {
	const match = /line (\d+)/.exec(message);
	return match ? Number(match[1]) : undefined;
}

function readJson(path: string): ReadResult {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return { error: `读取失败：${error instanceof Error ? error.message : String(error)}` };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { error: `顶层必须是 JSON 对象，实际是 ${Array.isArray(parsed) ? "数组" : typeof parsed}` };
		}
		return { data: parsed as Json };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { error: `JSON 解析失败：${message}`, line: lineFromMessage(message) };
	}
}

function isPlainObject(value: unknown): value is Json {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function pairs(input: unknown, file: string, field: string, report: (issue: CatalogIssue) => void): Array<[string, string]> {
	if (!Array.isArray(input)) {
		report({ file, reason: `${field} 必须是数组，实际是 ${typeof input}` });
		return [];
	}
	const out: Array<[string, string]> = [];
	for (const pair of input) {
		if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
			report({ file, reason: `${field} 条目必须是 [英文, 中文] 两个字符串，已跳过：${JSON.stringify(pair)}` });
			continue;
		}
		out.push([pair[0], pair[1]]);
	}
	return out;
}

function addSetting(catalog: Catalog, id: string, entry: unknown, file: string, report: (issue: CatalogIssue) => void): void {
	if (!isPlainObject(entry)) {
		report({ file, reason: `设置项 ${id} 的值必须是对象，实际是 ${Array.isArray(entry) ? "数组" : typeof entry}` });
		return;
	}
	const target = catalog.settings[id] ?? {};
	if (typeof entry.label === "string" && entry.label.length > 0) target.label = entry.label;
	if (typeof entry.description === "string" && entry.description.length > 0) target.description = entry.description;
	catalog.settings[id] = target;
}

function addStrings(
	catalog: Catalog,
	section: "exact" | "options" | "groups" | "commands",
	entries: Json,
	file: string,
	report: (issue: CatalogIssue) => void,
): void {
	for (const [en, zh] of Object.entries(entries)) {
		if (typeof zh !== "string" || zh.length === 0) {
			report({ file, reason: `${section} 的 ${JSON.stringify(en)} 必须是中文字符串，实际是 ${typeof zh}` });
			continue;
		}
		catalog[section][en] = zh;
	}
}

function absorb(catalog: Catalog, file: string, data: Json, shard: string, report: (issue: CatalogIssue) => void): void {
	const direct = BY_FILE[shard];
	// 有同名分片时一律按直挂解析：命令名可能恰好叫 `settings`/`groups`，不能被当成 section 键。
	for (const [key, value] of Object.entries(data)) {
		if (!direct && SECTIONS[key]) {
			if (key === "prefix" || key === "regex" || key === "span") {
				catalog[key].push(...pairs(value, file, key, report));
				continue;
			}
			if (!isPlainObject(value)) continue;
			if (key === "settings") {
				for (const [id, entry] of Object.entries(value)) addSetting(catalog, id, entry, file, report);
			} else if (key === "exact" || key === "options" || key === "groups" || key === "commands") {
				addStrings(catalog, key, value, file, report);
			}
			continue;
		}
		// 直挂写法：按分片类型解释。
		if (!direct) continue;
		if (direct === "settings") addSetting(catalog, key, value, file, report);
		else if (typeof value === "string" && value.length > 0) catalog[direct][key] = value;
	}
}

interface CatalogIssue {
	file: string;
	line?: number;
	reason: string;
}

interface LoadedCatalog {
	catalog: Catalog;
	files: string[];
	/** 加载失败或降级的文件/条目；调用方必须作为 error 上报，不得忽略。 */
	issues: CatalogIssue[];
}

function loadCatalog(dir = CATALOG_DIR): LoadedCatalog {
	const catalog = emptyCatalog();
	const issues: CatalogIssue[] = [];
	const files: string[] = [];
	const report = (issue: CatalogIssue) => issues.push(issue);

	if (!existsSync(dir)) {
		report({ file: dir, reason: `词表目录不存在（import.meta.url=${import.meta.url}，CATALOG_DIR=${CATALOG_DIR}）` });
		return { catalog, files, issues };
	}
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name: string) => name.endsWith(".json")).sort();
	} catch (error) {
		report({ file: dir, reason: `目录读取失败：${error instanceof Error ? error.message : String(error)}` });
		return { catalog, files, issues };
	}
	if (names.length === 0) report({ file: dir, reason: "词表目录里没有任何 *.json" });

	for (const name of names) {
		const path = join(dir, name);
		const result = readJson(path);
		if (!result.data) {
			report({ file: path, line: result.line, reason: result.error ?? "未知解析错误" });
			continue;
		}
		const shard = name.slice(0, -".json".length);
		if (shard === "issues") {
			// 问题词表不是翻译条目：结构校验交给 parseKnownIssues，逐条报错后照常收下合法条目。
			const parsed = parseKnownIssues(result.data);
			for (const problem of parsed.problems) report({ file: path, reason: problem });
			catalog.knownIssues.push(...parsed.issues);
			files.push(path);
			continue;
		}
		absorb(catalog, path, result.data, shard, report);
		files.push(path);
	}
	return { catalog, files, issues };
}

// ── diagnostics.ts ──
/**
 * 诊断收集。
 *
 * 所有失败都必须可见：写 `pi.logger.error`、进内存列表、`/zh-cn status` 显示摘要、
 * `/zh-cn doctor` 显示全量。禁止空 `catch` 静默。
 */
type DiagLevel = "error" | "warning";

interface Diagnostic {
	level: DiagLevel;
	/** 注入面或子系统：settings / commands / chrome / completion / catalog / host。 */
	area: string;
	/** 上游符号：子路径、导出名或函数名。 */
	symbol?: string;
	/** 上游 key（设置项 id、命令名、分组名等）。 */
	key?: string;
	/** 上游字段（label / description / group / warning / options[].label…）。 */
	field?: string;
	reason: string;
}

interface LoggerLike {
	error?: (message: string, ...args: unknown[]) => unknown;
	warn?: (message: string, ...args: unknown[]) => unknown;
	info?: (message: string, ...args: unknown[]) => unknown;
}

const MAX_ITEMS = 500;

class Diagnostics {
	#items: Diagnostic[] = [];
	#logger: LoggerLike | undefined;

	setLogger(logger: LoggerLike | undefined): void {
		this.#logger = logger;
	}

	get items(): readonly Diagnostic[] {
		return this.#items;
	}

	get errors(): number {
		return this.#items.filter(item => item.level === "error").length;
	}

	clear(area?: string): void {
		this.#items = area ? this.#items.filter(item => item.area !== area) : [];
	}

	/** 记一条并立刻打到日志；返回该条便于调用方复用文案。 */
	add(diag: Diagnostic): Diagnostic {
		const entry = { ...diag };
		this.#items.push(entry);
		if (this.#items.length > MAX_ITEMS) this.#items.shift();
		const where = [entry.area, entry.symbol, entry.key, entry.field].filter(Boolean).join(" ");
		const line = `[omp-zh] ${where}: ${entry.reason}`;
		const logger = this.#logger;
		try {
			if (entry.level === "error") logger?.error?.(line);
			else logger?.warn?.(line);
		} catch {
			// 日志后端自己抛错时不能连累调用方；条目已进内存列表。
		}
		return entry;
	}

	error(diag: Omit<Diagnostic, "level">): Diagnostic {
		return this.add({ ...diag, level: "error" });
	}

	warning(diag: Omit<Diagnostic, "level">): Diagnostic {
		return this.add({ ...diag, level: "warning" });
	}

	/** 单行摘要，给 status 用。 */
	summary(): string {
		if (this.#items.length === 0) return "诊断：无异常";
		const errors = this.errors;
		const warnings = this.#items.length - errors;
		const sample = this.#items[0];
		const head = sample ? `，例：${sample.area}${sample.key ? ` ${sample.key}` : ""} ${sample.reason}` : "";
		return `诊断：${errors} 个错误 / ${warnings} 个警告${head}`;
	}
}

const diagnostics = new Diagnostics();

/** 只保留一条诊断的前 N 个字符，避免把整段堆栈塞进通知。 */
function shortReason(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

/** 把一组诊断压成通知文本，最多列出 limit 条。 */
function formatDiagnostics(items: readonly Diagnostic[], limit = 10): string {
	return items
		.slice(0, limit)
		.map(item => {
			const where = [item.area, item.key, item.field].filter(Boolean).join(" ");
			return `  [${item.level}] ${where}：${item.reason}`;
		})
		.join("\n");
}

// ── doctor.ts ──
/**
 * 启动自检（doctor）。
 *
 * 快照按**宿主版本**取：`scripts/snapshot-<ompVersion>.json`（本仓库名即 `omp-zh`）。升级 omp 后：
 *  - 手上没有该版本快照 → 用当前上游清单现场生成一份，写进 `<agentDir>/omp-zh-pending/snapshot-<版本>.json`
 *    （会话结束再写；加载期写文件会撞上 Bun 的模块加载），并按“无基线”判：新 key 一律视为缺词；
 *  - 有快照但条数对不上 → 同样现场生成待写盘文件，并逐条报差异。
 * 落盘的快照就是下一次的基线：把文件拷进 `scripts/` 即可。
 *  - 跑 `bun scripts/extract.ts` 输出探针，`omp -p "ok" -e <探针>` 生成正式快照（含界面文案）——这是推荐路线。
 *
 * 检查内容：
 *  1. 静态 import 的宿主子路径可用性（由 index.ts 另外收集）；
 *  2. 上游清单条数与快照是否一致（设置项、命令、子命令、TAB_GROUPS 分组、标签页）；
 *  3. 新增的词条 key（error）、未译的词条（warning）、词表主动申报的问题（`catalog/issues.json`）。
 * 孤儿词条只列不报警：上游删掉的中文译文留着无害，可随维护清理。
 */



interface CountCheck {
	label: string;
	expected: number;
	actual: number;
	ok: boolean;
	/** 差集示例（最多 10 条）。 */
	sample: string[];
}

interface OrphanReport {
	area: string;
	keys: string[];
}

/** 词表申报的问题在报告里的呈现。 */
interface IssueReport extends KnownIssue {
	/** 主动申报的原文与上游当前英文不同：上游又改了，声明过期。 */
	expired: boolean;
	/** 词表里已经没有对应条目（`keep` 的 key 可能随上游删除一起清掉）。 */
	resolved: boolean;
}

interface DoctorReport {
	/** 每项检查一行；false 即报警。 */
	checks: CountCheck[];
	orphans: OrphanReport[];
	missing: OrphanReport[];
	issues: IssueReport[];
	/** 上游英文文案变了、但条数没变（快照的键集合看不出差异）：逐条列出，需重译。 */
	metadata: Array<{ area: string; key: string }>;
	/** 上报的未译/过期条数（缺失 + 过期 + 未译）。 */
	warnings: number;
	/** 快照版本与判定口径的说明（无基线、条数不符等）。 */
	notes: string[];
	upstream: { settings: number; commands: number; subcommands: number; groups: number; tabs: number };
}

/** 探针抓下来的上游清单：待写盘快照与新鲜度比对都用它。 */
interface SnapshotSource {
	settings: Array<{
		id?: unknown;
		tab?: unknown;
		group?: unknown;
		label?: unknown;
		description?: unknown;
		warning?: unknown;
		options?: Array<{ value?: unknown; label?: unknown; description?: unknown }> | null;
	}>;
	commands: Array<{ name?: unknown; description?: unknown; subcommands?: Array<{ name?: unknown; description?: unknown }> }>;
	/** 与 `scripts/snapshot-<版本>.json` 同形（`tabs.pages` 等字段原样保留）。 */
	tabs?: { settingTabs?: unknown; pages?: unknown; groups?: Record<string, unknown[]> };
}

interface SnapshotCounts {
	settings: number;
	commands: number;
	subcommands: number;
	groups: number;
	tabs: number;
	/** 用于差集比对的键集合；快照缺失时为空。 */
	settingIds: Set<string>;
	commandKeys: Set<string>;
	groupNames: Set<string>;
	/** 快照里真实存在的词条 key（`id.label` / `id.description`），判断“缺词”用。 */
	settingKeys: Set<string>;
	/** 词条 key → 上游英文原文（设置项 `id.label` / `id.description`，选项标签也用 `id.label`）。 */
	settingSources: Map<string, string>;
	commandSources: Map<string, string>;
	optionKeys: Set<string>;
	/** 选项标签 → 首次出现的 `ui.options[].description`（申报“选项过期”用）。 */
	optionDescriptions: Map<string, string>;
	groupSources: Map<string, string>;
}

/** 上游清单；由 index.ts 抓取后传入，doctor 本身不依赖宿主包（便于测试）。 */
interface UpstreamLists {
	/** 全部设置项 id。 */
	settingIds: string[];
	/** 带 ui.label 或 ui.description 的设置项 id（与快照口径一致）。 */
	uiSettingIds: string[];
	/** TAB_GROUPS 里的分组标题（去重）。 */
	groups: string[];
	/** SETTING_TABS 顺序。 */
	tabs: string[];
	/** 命令名。 */
	commandNames: string[];
	/** "name:sub" 形式的子命令键。 */
	subNames: string[];
	/** 当前运行的宿主版本（`pi.version`）。 */
	ompVersion?: string;
	/** 当前上游清单原始数据；缺省时不能生成待写盘快照。 */
	source?: SnapshotSource;
}

interface SnapshotShape extends SnapshotSource {
	ompVersion?: string;
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/** 从快照 JSON（或本次运行抓到的上游原始数据）统计条数与键集合。 */
function countsOf(parsed: SnapshotShape): SnapshotCounts {
	const settingIds = new Set<string>();
	const settingSources = new Map<string, string>();
	const optionKeys = new Set<string>();
	const optionDescriptions = new Map<string, string>();
	for (const setting of parsed.settings ?? []) {
		if (typeof setting.id !== "string") continue;
		const label = str(setting.label);
		const description = str(setting.description);
		if (!label && !description) continue;
		settingIds.add(setting.id);
		if (label) {
			settingSources.set(`${setting.id}.label`, label);
			optionKeys.add(label);
		}
		if (description) settingSources.set(`${setting.id}.description`, description);
		for (const option of setting.options ?? []) {
			const optionLabel = str(option?.label);
			if (!optionLabel) continue;
			optionKeys.add(optionLabel);
			const optionDescription = str(option?.description);
			if (optionDescription && !optionDescriptions.has(optionLabel)) optionDescriptions.set(optionLabel, optionDescription);
		}
	}
	const commandKeys = new Set<string>();
	const commandSources = new Map<string, string>();
	for (const command of parsed.commands ?? []) {
		if (typeof command.name !== "string") continue;
		const description = str(command.description);
		commandKeys.add(command.name);
		if (description) commandSources.set(command.name, description);
		for (const sub of command.subcommands ?? []) {
			if (typeof sub.name !== "string") continue;
			const key = `${command.name}:${sub.name}`;
			commandKeys.add(key);
			if (str(sub.description)) commandSources.set(key, sub.description as string);
		}
	}
	const groupNames = new Set<string>();
	const groupSources = new Map<string, string>();
	for (const list of Object.values(parsed.tabs?.groups ?? {})) {
		if (!Array.isArray(list)) continue;
		for (const group of list) {
			if (typeof group !== "string") continue;
			groupNames.add(group);
			groupSources.set(group, group);
		}
	}
	return {
		// 与上游口径一致：设置项只数带 UI 文案的；命令数按条目数，子命令数按去重后的 `name:sub` 键数
		// （extract.ts 的探针统计与 doctor 的 diff 都用后者）。
		settings: settingIds.size,
		commands: (parsed.commands ?? []).length,
		subcommands: [...commandKeys].filter(key => key.includes(":")).length,
		groups: groupNames.size,
		tabs: Array.isArray(parsed.tabs?.settingTabs) ? parsed.tabs.settingTabs.length : 0,
		settingIds,
		commandKeys,
		groupNames,
		settingKeys: new Set(settingSources.keys()),
		settingSources,
		commandSources,
		optionKeys,
		optionDescriptions,
		groupSources,
	};
}

interface LoadedSnapshot {
	version?: string;
	counts?: SnapshotCounts;
	baseline?: SnapshotCounts;
	error?: string;
	pending?: unknown;
	note?: string;
}

let cachedSnapshot: LoadedSnapshot | undefined;

function snapshotPath(version: string, dir: string): string {
	return join(dir, `snapshot-${version}.json`);
}

/**
 * 读宿主版本对应的快照；缺失或条数对不上时用 `upstream.source` 现场生成，作为 `pending` 返回（供落盘）。
 * 结果按版本缓存，`resetSnapshotCache()` 清空。
 */
function loadSnapshot(
	diagnostics: Diagnostics | undefined,
	upstream?: Pick<UpstreamLists, "ompVersion" | "source"> | string,
	dir = SNAPSHOT_DIR,
): LoadedSnapshot {
	const requested = typeof upstream === "string" ? upstream : upstream?.ompVersion;
	const version = requested ?? "unknown";
	if (cachedSnapshot?.version === version) return cachedSnapshot;
	const path = snapshotPath(version, dir);
	let parsed: SnapshotShape | undefined;
	let error: string | undefined;
	let note: string | undefined;
	if (!requested) {
		error = "拿不到宿主版本（根包未导出 VERSION），无法匹配快照";
		note = error;
	} else if (!existsSync(path)) {
		error = `没有 ${version} 的快照：${path}`;
		note = `没有 ${version} 的基线快照：缺词只按“上游有、词表没有”判定，新增/删除无法与旧版对比`;
	} else {
		try {
			parsed = JSON.parse(readFileSync(path, "utf8")) as SnapshotShape;
		} catch (cause) {
			error = `快照解析失败：${cause instanceof Error ? cause.message : String(cause)}`;
			note = error;
		}
	}

	let pending: unknown;
	if (diagnostics && error) diagnostics.error({ area: "doctor", field: "snapshot", key: path, reason: error });
	const source = typeof upstream === "string" ? undefined : upstream?.source;
	const live = source ? countsOf(source) : undefined;
	if (!parsed) {
		// 没有基线：用本次抓到的上游清单当基线，让新增 key 照样能被发现；顺手留给下一次复用。
		if (live) pending = { ompVersion: version, generatedAt: new Date().toISOString(), source: "runtime-probe", ...source };
		cachedSnapshot = { version, error, note, pending, counts: live };
		return cachedSnapshot;
	}
	const baseline = countsOf(parsed);
	let counts = baseline;
	if (live) {
		const same =
			baseline.settings === live.settings &&
			baseline.commands === live.commands &&
			baseline.subcommands === live.subcommands &&
			baseline.groups === live.groups &&
			baseline.tabs === live.tabs;
		if (!same) {
			pending = { ompVersion: version, generatedAt: new Date().toISOString(), source: "runtime-probe", ...source };
			note = `上游清单与 ${version} 快照条数不一致（设置项 ${live.settings}/${baseline.settings}、命令 ${live.commands}/${baseline.commands}、子命令 ${live.subcommands}/${baseline.subcommands}）；会话结束时把新快照写到 <agentDir>/omp-zh-pending/snapshot-${version}.json`;
			counts = live;
		}
	}
	cachedSnapshot = { version, counts, baseline, pending, note };
	return cachedSnapshot;
}

/** 测试用：清掉快照缓存，便于换一份快照重跑。 */
function resetSnapshotCache(): void {
	cachedSnapshot = undefined;
}

/**
 * 把待写盘的快照落到 `<agentDir>/omp-zh-pending/snapshot-<版本>.json`。
 * 加载期不能写盘（Bun 模块加载中写文件会崩），所以只在会话结束或用户主动查 doctor 时调用。
 */
function flushPendingSnapshot(pending: unknown, diagnostics?: Diagnostics, agentDir?: string): string | undefined {
	if (!pending || !agentDir) return undefined;
	const version = str((pending as { ompVersion?: unknown }).ompVersion) ?? "unknown";
	const targetDir = join(agentDir, "omp-zh-pending");
	const path = join(targetDir, `snapshot-${version}.json`);
	try {
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(path, `${JSON.stringify(pending, null, "\t")}\n`, "utf8");
		return path;
	} catch (error) {
		diagnostics?.error({
			area: "doctor",
			field: "snapshot",
			key: path,
			reason: `待写盘快照写入失败：${error instanceof Error ? error.message : String(error)}`,
		});
		return undefined;
	}
}

/** 设置项申报 key 的原文：`id` 取整条，`id.description` / `id.label` 取对应字段。 */
function settingsSource(counts: SnapshotCounts | undefined, key: string): string | undefined {
	if (!counts) return undefined;
	const field = /^(.*)\.(label|description)$/.exec(key);
	if (!field) {
		const entry = counts.settingSources.get(`${key}.description`) ?? counts.settingSources.get(`${key}.label`);
		return entry;
	}
	return counts.settingSources.get(`${field[1]}.${field[2]}`);
}

function diff(actual: Iterable<string>, expected: ReadonlySet<string>): string[] {
	const out: string[] = [];
	for (const key of actual) if (!expected.has(key)) out.push(key);
	return out.sort();
}

function runDoctor(catalog: Catalog, diagnostics: Diagnostics, upstream: UpstreamLists): DoctorReport {
	const actual = {
		settings: upstream.uiSettingIds.length,
		commands: upstream.commandNames.length,
		subcommands: upstream.subNames.length,
		groups: upstream.groups.length,
		tabs: upstream.tabs.length,
	};

	const { counts, baseline, error, note } = loadSnapshot(diagnostics, upstream);
	const checks: CountCheck[] = [];
	const orphans: OrphanReport[] = [];
	const missing: OrphanReport[] = [];
	const notes: string[] = note ? [note] : [];
	let warnings = 0;

	const compare = (label: string, expected: number | undefined, actualCount: number, additions: string[]) => {
		const ok = expected === actualCount;
		checks.push({ label, expected: expected ?? -1, actual: actualCount, ok, sample: additions.slice(0, 10) });
		if (ok) return;
		// 条数变化本身不算错：新增的 key 在下面按“缺词”逐条报，删掉的 key 只是孤儿。
		warnings++;
		diagnostics.warning({
			area: "doctor",
			field: label,
			reason: `条数与快照不一致：预期 ${expected ?? "无快照"} / 实际 ${actualCount}；新增示例：${additions.slice(0, 10).join(", ") || "（无）"}`,
		});
	};
	const commandKeys = [...upstream.commandNames, ...upstream.subNames];
	compare("settings.ui 条目", counts?.settings, actual.settings, diff(upstream.uiSettingIds, counts?.settingIds ?? new Set()));
	compare("BUILTIN_SLASH_COMMANDS_INTERNAL 命令", counts?.commands, actual.commands, diff(upstream.commandNames, counts?.commandKeys ?? new Set()));
	compare("子命令", counts?.subcommands, actual.subcommands, diff(upstream.subNames, counts?.commandKeys ?? new Set()));
	compare("TAB_GROUPS 分组", counts?.groups, actual.groups, diff(upstream.groups, counts?.groupNames ?? new Set()));
	compare("SETTING_TABS 标签页", counts?.tabs, actual.tabs, []);

	// 孤儿词条：词表里有、上游清单里没有（上游删掉的译文留着无害，只列不报）。
	const liveIds = new Set([...upstream.settingIds, ...upstream.uiSettingIds]);
	const settingOrphans = Object.keys(catalog.settings).filter(id => !counts?.settingIds.has(id) && !liveIds.has(id));
	const commandOrphans = Object.keys(catalog.commands).filter(key => !counts?.commandKeys.has(key));
	const liveGroups = new Set(upstream.groups);
	const groupOrphans = Object.keys(catalog.groups).filter(name => !counts?.groupNames.has(name) && !liveGroups.has(name));
	if (settingOrphans.length > 0) orphans.push({ area: "settings", keys: settingOrphans });
	if (commandOrphans.length > 0) orphans.push({ area: "commands", keys: commandOrphans });
	if (groupOrphans.length > 0) orphans.push({ area: "groups", keys: groupOrphans });

	// 缺词（error）只按“上游有、词表没有”判定，不依赖基线：没有快照时也能发现新 key。
	// 基线只管分类——基线里也没有的算新增（新功能），基线里有、这次没了的算上游删除（看词表是否还留着）。
	const lostSettings = [...(baseline?.settingIds ?? [])].filter(id => !counts?.settingIds.has(id));
	const lostCommands = [...(baseline?.commandKeys ?? [])].filter(key => !counts?.commandKeys.has(key));
	const lostGroups = [...(baseline?.groupNames ?? [])].filter(name => !counts?.groupNames.has(name));
	const gap = (area: string, keys: Iterable<string>, level: "error" | "warning") => {
		const list = [...new Set(keys)].sort();
		if (list.length === 0) return;
		missing.push({ area, keys: list });
		const reason = `上游 ${list.length} 个 key 没有词条：${list.slice(0, 10).join(", ")}`;
		if (level === "error") diagnostics.error({ area: "doctor", field: "缺失词条", key: area, reason });
		else diagnostics.warning({ area: "doctor", field: "未译词条", key: area, reason });
		warnings++;
	};
	gap("settings", upstream.uiSettingIds.filter(id => !catalog.settings[id]), "error");
	gap("commands", commandKeys.filter(key => !catalog.commands[key]), "error");
	gap("groups", upstream.groups.filter(name => !catalog.groups[name]), "error");
	// 上游删掉、词表仍留着的：不报警（孤儿词条已列出），但记进 notes 便于批量清理。
	if (lostCommands.length + lostGroups.length + lostSettings.length > 0) {
		notes.push(`上游本次消失：设置项 ${lostSettings.length}、命令 ${lostCommands.length}、分组 ${lostGroups.length}（词表可清理）`);
	}
	// 词表申报的问题（`catalog/issues.json`）：声明过期自动转成“译文过期”告警。
	// 申报的 key 可以是设置项整条（`id`），也可以是单字段（`id.label` / `id.description`）。
	const present = (issue: KnownIssue) => {
		if (issue.area === "settings") {
			// 字段级 key（`id.label` / `id.description`）按所属设置项判定存在性。
			const id = issue.key.replace(/\.(label|description)$/, "");
			return catalog.settings[id] !== undefined;
		}
		if (issue.area === "commands") return catalog.commands[issue.key] !== undefined;
		if (issue.area === "options") return catalog.options[issue.key] !== undefined;
		return catalog.groups[issue.key] !== undefined;
	};
	const issues: IssueReport[] = catalog.knownIssues.map(issue => {
		const current =
			issue.area === "settings"
				? settingsSource(counts, issue.key)
				: issue.area === "commands"
					? counts?.commandSources.get(issue.key)
					: issue.area === "options"
						? counts?.optionDescriptions.get(issue.key) ?? (counts?.optionKeys.has(issue.key) ? issue.key : undefined)
						: counts?.groupSources.get(issue.key);
		const expired = issue.kind === "stale" && current !== undefined && current !== issue.source;
		return { ...issue, expired, resolved: !present(issue) };
	});
	for (const issue of issues) {
		if (issue.resolved) continue;
		if (issue.expired) {
			diagnostics.warning({
				area: "doctor",
				field: "译文过期",
				key: `${issue.area}:${issue.key}`,
				reason: `上游英文已变，申报的原文不再一致，需重译并更新声明（${issue.reason}）`,
			});
			warnings++;
		} else if (issue.kind === "stale") {
			diagnostics.warning({ area: "doctor", field: "译文过期", key: `${issue.area}:${issue.key}`, reason: issue.reason });
			warnings++;
		}
	}

	// 上游英文文案变了（条数不变的变更，键集合看不出来）：只对词表里已有的条目有“过期”意义。
	// 实时清单存在时以实时与快照原文逐条比对；否则退化为比对“当前词表是否仍是快照里的原文”。
	const metadata: Array<{ area: string; key: string }> = [];
	if (baseline) {
		const pairs: Array<[string, Map<string, string> | undefined]> = [
			["commands", counts?.commandSources],
			["settings", counts?.settingSources],
			["groups", counts?.groupSources],
		];
		for (const [area, current] of pairs) {
			for (const [key, fresh] of current ?? []) {
				const base = (area === "commands" ? baseline.commandSources : area === "settings" ? baseline.settingSources : baseline.groupSources).get(key);
				const id = area === "settings" ? key.slice(0, key.lastIndexOf(".")) : key;
				const present = area === "commands" ? catalog.commands[key] !== undefined : area === "settings" ? catalog.settings[id] !== undefined : catalog.groups[id] !== undefined;
				if (fresh !== undefined && base !== undefined && base !== fresh && present) metadata.push({ area, key });
			}
		}
	}
	if (metadata.length > 0) {
		warnings++;
		diagnostics.warning({
			area: "doctor",
			field: "原文变更",
			reason: `上游英文文案变了 ${metadata.length} 处，需重译并更新快照：${metadata.slice(0, 10).map(item => `${item.area}:${item.key}`).join(", ")}`,
		});
	}

	return { checks, orphans, missing, issues, metadata, warnings, notes, upstream: actual };
}

/** 供 `/zh-cn doctor` 的文本输出。 */
function formatDoctor(report: DoctorReport): string {
	const lines: string[] = ["【自检】", ...report.notes.map(note => `  · ${note}`)];
	const section = (title: string, entries: OrphanReport[]) => {
		for (const entry of entries) {
			lines.push(`  ${title} ${entry.area}：${entry.keys.length} 条`);
			for (const key of entry.keys.slice(0, 20)) lines.push(`      - ${key}`);
			if (entry.keys.length > 20) lines.push(`      … 其余 ${entry.keys.length - 20} 条`);
		}
	};
	for (const check of report.checks) {
		const expected = check.expected < 0 ? "无快照" : String(check.expected);
		lines.push(`  ${check.ok ? "✓" : "·"} ${check.label}：预期 ${expected} / 实际 ${check.actual}`);
		if (!check.ok && check.sample.length > 0) lines.push(`      新增：${check.sample.join(", ")}`);
	}
	section("✗ 缺词", report.missing);
	if (report.metadata.length > 0) section("! 原文变更（需重译）", [{ area: "", keys: report.metadata.map(item => `${item.area}:${item.key}`) }]);
	section("· 孤儿词条（上游已删，可清理）", report.orphans);
	if (report.issues.length > 0) {
		lines.push(`  · 词表申报 ${report.issues.length} 条（catalog/issues.json）`);
		for (const issue of report.issues) {
			const state = issue.resolved ? "已清理" : issue.expired ? "声明过期" : issue.kind === "stale" ? "译文过期" : "免译";
			lines.push(`      ${state} ${issue.area}:${issue.key} —— ${issue.reason}`);
		}
	}
	lines.push(report.warnings === 0 ? "  ✓ 未译/过期：无" : `  ! 未译/过期：${report.warnings} 组`);
	return lines.join("\n");
}

// ── patches/chrome.ts ──
/**
 * 界面文案（chrome 面）。
 *
 * 19.8.2 已无 `Text` 类可包，宿主也没有导出“对话框文案”的公共渲染钩子，因此本面只覆盖
 * **本扩展可及的调用路径**：
 *  1. 包装 `ctx.ui.notify/confirm/select/input`——经本扩展发出的提示与选项文案；
 *  2. 包装 `ctx.ui.addAutocompleteProvider` 注册的 provider 返回项；
 *  3. 未命中词表的文案在 capture 模式下写入 `<agentDir>/omp-zh-missing.log`。
 *
 * 助手正文、工具原始输出、模型输出不在本面范围：它们不经过这些入口。
 */


interface UiLike {
	notify?: (message: string, level?: string) => unknown;
	confirm?: (...args: unknown[]) => unknown;
	select?: (...args: unknown[]) => unknown;
	input?: (...args: unknown[]) => unknown;
	addAutocompleteProvider?: (factory: unknown) => unknown;
	requestRender?: () => unknown;
}

interface ChromeStats {
	/** 是否成功包住至少一个 ui 方法。 */
	active: boolean;
	/** 被包住的方法数。 */
	wrapped: number;
	/** 运行期翻译过的文案条数。 */
	translated: number;
	/** 运行期写进缺词日志的条数。 */
	captured: number;
}

interface ChromeOptions {
	/** 当前是否应翻译（闭包读取最新配置）。 */
	isActive: () => boolean;
	/** 是否收集未命中文案。 */
	capture: () => boolean;
	/** 缺词日志路径；缺省不写。 */
	logFile?: string;
}

/** 看起来像界面文案、而不是代码/路径/正文的行。 */
function looksLikeUiText(text: string): boolean {
	if (text.length < 4 || text.length > 200) return false;
	if (!/[A-Za-z]/.test(text)) return false;
	if (/^(?:[/~.]|https?:|git@|\$ )/.test(text)) return false;
	if (/[{};=<>|]/.test(text) && !/[A-Za-z] [A-Za-z]/.test(text)) return false;
	if (/\b(?:npm|bun|pnpm|cargo|go build|git)\b/.test(text)) return false;
	if (/[/\\][\w.-]+[/\\]/.test(text)) return false;
	return true;
}

interface CompletionItem {
	description?: unknown;
	nativeDetail?: unknown;
	hint?: unknown;
	state?: unknown;
}

/**
 * 三项说明字段的翻译：命中当前词表就换译文，否则原样。
 *
 * `translator.text` 对中文、单个单词原样返回，这与“没命中”分不开；所以补全器读过的候选会缓存进
 * `#previousSlash`，换词表后它不会再来问——命令说明大多是以空格分隔的英文句子，实测不受影响。
 */
function translateCompletionItem<T extends CompletionItem>(translator: Translator, item: T, key?: string): T {
	const keys = ["description", "nativeDetail", "hint", "state"] as const;
	let next: T | undefined;
	for (const name of keys) {
		const value = item[name];
		if (typeof value !== "string" || value.length === 0) continue;
		// 有 key（命令说明）就按 key 取：静态原文命中按 key 的译文；动态描述（`Plan: off` 等）
		// 与静态原文不同，由 `translation()` 回落到普通文案模板。
		const zh = key !== undefined ? translator.translation(key, value) : translator.text(value);
		if (zh === value) continue;
		next ??= { ...item };
		next[name] = zh as T[typeof name];
	}
	return next ?? item;
}

/**
 * 扩展命令的参数补全包装器：向内层要候选，只翻译说明字段。
 *
 * 宿主在 `/命令 参数` 这一层只问命令自己的 `getArgumentCompletions`（见下），内置命令的候选
 * 不经过扩展的 autocomplete provider，所以扩展命令要套这一层，才不至于在参数层显示英文说明。
 *
 * 候选的说明常常就是另一条命令的英文描述：`sources` 里存的是英文原文，所以先按原文查当前词表，
 * 查不到再把候选说明本身当输入翻译（文件路径、临时提示等）。
 */
function createArgumentTranslator(translator: Translator, isActive: () => boolean, sources: Map<string, string>) {
	return (inner: InputHook): InputHook => {
		return (text: string): CompletionItem[] | null => {
			const result = inner(text);
			if (!Array.isArray(result) || !isActive()) return result;
			const fromSource = (value: string) => {
				const original = sources.get(value);
				return original === undefined ? translator.text(value) : translator.current(original, sources);
			};
			let changed = false;
			const items = result.map(item => {
				const keys = ["description", "nativeDetail", "hint", "state"] as const;
				let next: CompletionItem | undefined;
				for (const key of keys) {
					const value = item[key];
					if (typeof value !== "string" || value.length === 0) continue;
					const zh = fromSource(value);
					if (zh === value) continue;
					next ??= { ...item };
					next[key] = zh as never;
				}
				if (!next) return item;
				changed = true;
				return next;
			});
			return changed ? items : result;
		};
	};
}

/**
 * 宿主的“参数补全器”形状：输入参数前缀，同步返回候选或 null。
 *
 * 只挂在 `pi.registerCommand` 的 `getArgumentCompletions` 上。19.8.2 的 composer 会带着命令对象
 * 一起交给 `CombinedAutocompleteProvider`，参数层直接问它（已在 TUI 实测），此时命令名层返回 null，
 * 扩展的 autocomplete provider 根本不会被问到——所以这里不是 provider 工厂，别往工厂位置塞。
 */
type InputHook = (text: string) => CompletionItem[] | null;

/**
 * 补全 provider 的包装工厂：只翻译候选的说明字段，其余方法原样透传。
 *
 * 注意它管不到 `/命令 参数` 那一层：composer 在参数层直接问命令对象的 `getArgumentCompletions`，
 * 压根不会转到 provider。
 */
function createCompletionFactory(translator: Translator, isActive: () => boolean) {
	return (current: Record<string, unknown>): Record<string, unknown> => {
		const translateResult = (result: unknown): unknown => {
			if (!isActive() || !result || typeof result !== "object") return result;
			const items = (result as { items?: unknown }).items;
			if (!Array.isArray(items)) return result;
			return {
				...result,
				items: items.map(item => {
					if (!item || typeof item !== "object") return item;
					const candidate = item as CompletionItem & { value?: unknown };
					// 命令名候选（`/` 补全）：按命令名取译文，与注入面的 getter 同源。
					const key = typeof candidate.value === "string" ? candidate.value : undefined;
					return translateCompletionItem(translator, item, key);
				}),
			};
		};
		return {
			...current,
			async getSuggestions(...args: unknown[]) {
				const fn = current.getSuggestions;
				if (typeof fn !== "function") return undefined;
				return translateResult(await (fn as (...a: unknown[]) => unknown).apply(current, args));
			},
			applyCompletion(...args: unknown[]) {
				const fn = current.applyCompletion;
				return typeof fn === "function" ? (fn as (...a: unknown[]) => unknown).apply(current, args) : undefined;
			},
			getInlineHint(...args: unknown[]) {
				const fn = current.getInlineHint;
				if (typeof fn !== "function") return null;
				const hint = (fn as (...a: unknown[]) => unknown).apply(current, args);
				return isActive() && typeof hint === "string" ? translator.text(hint) : (hint ?? null);
			},
			trySyncSlashCompletion(...args: unknown[]) {
				const fn = current.trySyncSlashCompletion;
				return typeof fn === "function" ? translateResult((fn as (...a: unknown[]) => unknown).apply(current, args)) : undefined;
			},
			trySyncInlineReplace(...args: unknown[]) {
				const fn = current.trySyncInlineReplace;
				return typeof fn === "function" ? (fn as (...a: unknown[]) => unknown).apply(current, args) : undefined;
			},
		};
	};
}

/**
 * 包装一组 ui 方法。返回的 `revert()` 逐条还原原方法；不可用的方法跳过。
 * 只翻译字符串参数里命中词表的整条文案，未命中时原样传下去。
 */
class ChromePatch {
	#ui: UiLike | undefined;
	#restores: Array<{ key: keyof UiLike; original: unknown }> = [];
	#stats: ChromeStats = { active: false, wrapped: 0, translated: 0, captured: 0 };
	#translator: Translator | undefined;
	#options: ChromeOptions | undefined;
	#diagnostics: Diagnostics | undefined;
	#seen = new Set<string>();

	get stats(): ChromeStats {
		return { ...this.#stats };
	}

	get active(): boolean {
		return this.#stats.active;
	}

	/** 在 session_start 拿到 ctx.ui 后调用；每个 ui 实例只包一次。 */
	install(ui: UiLike | undefined, translator: Translator, options: ChromeOptions, diagnostics: Diagnostics): ChromeStats {
		if (!ui || typeof ui !== "object") {
			diagnostics.error({ area: "chrome", symbol: "ctx.ui", reason: "当前模式没有 ctx.ui，界面文案面不可用" });
			return this.stats;
		}
		this.#translator = translator;
		this.#options = options;
		this.#diagnostics = diagnostics;
		if (this.#ui === ui) return this.stats;
		this.revert();
		this.#ui = ui;
		this.#stats = { active: false, wrapped: 0, translated: 0, captured: 0 };

		const translateArgs = (args: unknown[]): unknown[] => {
			let out: unknown[] | undefined;
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if (typeof arg !== "string" || arg.length === 0) continue;
				const zh = this.#translate(arg);
				if (zh === arg) continue;
				out ??= [...args];
				out[i] = zh;
			}
			return out ?? args;
		};

		for (const key of ["notify", "confirm", "select", "input"] as const) {
			const original = ui[key];
			if (typeof original !== "function") continue;
			const wrapper = (...args: unknown[]) => (original as (...a: unknown[]) => unknown).apply(ui, translateArgs(args));
			this.#restores.push({ key, original });
			ui[key] = wrapper as UiLike[typeof key];
			this.#stats.wrapped++;
		}
		if (this.#stats.wrapped === 0) {
			diagnostics.error({
				area: "chrome",
				symbol: "ctx.ui",
				field: "notify/confirm/select/input",
				reason: "ctx.ui 上没有任何可包装的方法，界面文案面不可用",
			});
		}
		this.#stats.active = this.#stats.wrapped > 0;
		return this.stats;
	}

	/** 翻译并（可选）记录未命中文案。 */
	#translate(text: string): string {
		const options = this.#options;
		const translator = this.#translator;
		if (!translator || !options?.isActive()) return text;
		const zh = translator.text(text);
		if (zh !== text) {
			this.#stats.translated++;
			return zh;
		}
		if (!options.capture() || !options.logFile) return text;
		const plain = stripAnsi(text).trim();
		if (!looksLikeUiText(plain) || this.#seen.has(plain)) return text;
		this.#seen.add(plain);
		this.#stats.captured++;
		try {
			appendFileSync(options.logFile, `${JSON.stringify({ at: new Date().toISOString(), text: plain })}\n`, "utf8");
		} catch (error) {
			this.#diagnostics?.error({
				area: "chrome",
				field: "capture",
				key: options.logFile,
				reason: `缺词日志写入失败：${error instanceof Error ? error.message : String(error)}`,
			});
		}
		return text;
	}

	/** 还原被包住的 ui 方法。 */
	revert(): void {
		const ui = this.#ui;
		if (ui) {
			for (const { key, original } of this.#restores.reverse()) {
				ui[key] = original as UiLike[typeof key];
			}
		}
		this.#restores = [];
		this.#ui = undefined;
		this.#stats = { active: false, wrapped: 0, translated: 0, captured: 0 };
	}
}

// ── zh-command.ts ──
/**
 * `/zh-cn` 子命令清单：补全、帮助、参数校验的唯一真源。
 *
 * 两处消费：
 *  1. `registerCommand` 的 `getArgumentCompletions` —— 输入 `/zh-cn ` 后列出子命令，宿主参数层直接调用它；
 *  2. `/zh-cn help` 与未知子命令提示。
 *
 * `values` 是该子命令的取值补全。扩展命令的参数校验交给 handler 自己做：
 * 注册项上的 `param` 是命令级 ArkType 校验，写成 `string` 就没校验、写成子命令联合类型又会
 * 在“输入 `/zh-cn ` 后只想看补全”时被查成非法参数，摘掉反而干净。
 */

interface ZhSubcommand {
	name: string;
	description: string;
	group: "state" | "content" | "inspect";
	/** 取值补全；缺省表示无参数。 */
	values?: readonly string[];
}

const SUBCOMMANDS: readonly ZhSubcommand[] = [
	{ name: "status", description: "查看状态与各面统计（默认）", group: "state" },
	{ name: "on", description: "启用中文界面", group: "state", values: [] },
	{ name: "off", description: "关闭并还原为英文界面", group: "state", values: [] },
	{ name: "toggle", description: "切换开关", group: "state", values: [] },
	{
		name: "scope",
		description: "限定汉化范围",
		group: "state",
		values: ["all", "settings", "commands", "chrome"],
	},
	{
		name: "capture",
		description: "收集未翻译的界面文案（无参切换）",
		group: "state",
		values: ["on", "off"],
	},
	{ name: "reload", description: "重新读取词表（先还原再应用）", group: "content" },
	{ name: "doctor", description: "全量自检：宿主入口、各面改写、孤儿/缺失词条、诊断", group: "inspect" },
	{ name: "help", description: "显示用法", group: "inspect" },
];

interface Candidate {
	value: string;
	label: string;
	description?: string;
}

/** 助记分组标题。 */
const GROUP_LABEL: Record<ZhSubcommand["group"], string> = {
	state: "开关与范围",
	content: "词表",
	inspect: "自检",
};

/**
 * 参数补全。`text` 是 `/zh-cn` 之后的原文（宿主传入的是 `/zh-cn ` 之后的 "参数前缀"，可能含前导空格）。
 * 第一段尚未输入完时列出匹配的子命令；已有空格后给出该子命令的取值。
 * 无候选返回 `null`（宿主约定：空数组与无候选等同）。
 *
 * 说明文案走 `liveTranslator`（`bindTranslator()` 绑定），每次调用现取，`/zh-cn reload` 后立即跟着变。
 */
function completeArguments(text: string): Candidate[] | null {
	const body = text.replace(/^\s+/, "");
	const parts = body.length > 0 ? body.split(/\s+/) : [""];
	const name = parts[0].toLowerCase();
	if (parts.length > 1) {
		const sub = SUBCOMMANDS.find(item => item.name === name);
		if (!sub?.values?.length) return null;
		const typed = parts[parts.length - 1].toLowerCase();
		const values = sub.values.filter(value => value.startsWith(typed));
		return values.length > 0
			? values.map(value => ({ value: `${name} ${value}`, label: value, description: meaning(sub.description) }))
			: null;
	}
	const matched = SUBCOMMANDS.filter(item => item.name.startsWith(name));
	return matched.length > 0
		? matched.map(item => ({ value: item.name, label: item.name, description: meaning(item.description) }))
		: null;
}

/** 帮助文本；说明文案与补全同源。 */
function helpText(): string {
	const rows = SUBCOMMANDS.map(item => {
		const values = item.values && item.values.length > 0 ? ` <${item.values.join("|")}>` : "";
		return { name: item.name, group: item.group, head: `${item.name}${values}`, description: meaning(item.description) };
	});
	// 按显示宽度补空格：中文占两列，`padEnd` 数的是码点。
	const width = (text: string) => [...text].reduce((sum, ch) => sum + (ch.codePointAt(0)! > 0x2000 ? 2 : 1), 0);
	const column = Math.max(...rows.map(row => width(row.head))) + 2;
	const lines = ["用法：/zh-cn <子命令>"];
	for (const group of Object.keys(GROUP_LABEL) as ZhSubcommand["group"][]) {
		lines.push(`【${GROUP_LABEL[group]}】`);
		for (const row of rows) {
			if (row.group !== group) continue;
			lines.push(`  ${row.head}${" ".repeat(column - width(row.head))}${row.description}`);
		}
	}
	return lines.join("\n");
}

/**
 * 当前词表的取用口：入口在注册命令前 `bindTranslator(translator)` 一次，
 * `completeArguments` / `helpText` 的说明文案都从这里现取，`/zh-cn reload` 后立即生效。
 */
let liveTranslator: Translator | undefined;

function bindTranslator(translator: Translator): void {
	liveTranslator = translator;
}

function meaning(en: string): string {
	return liveTranslator?.text(en) ?? en;
}

/**
 * 给宿主 `registerCommand` 用的 `getArgumentCompletions`：自带文案（查 `liveTranslator`），
 * 其余候选（文件路径、内置命令清单）经 `live` 的当前词表翻译说明；`isActive` 为假时原样透传。
 */
function commandCompleter(live: () => Translator, isActive: () => boolean, sources: Map<string, string>): InputHook {
	const translate = createArgumentTranslator(live(), isActive, sources);
	return translate((text: string) => completeArguments(text));
}

// ── patches/commands.ts ──
/**
 * 斜杠命令说明汉化。
 *
 * 注入方式是**装 getter**（`description` / `subcommands[].description`），不是把属性值改成译文：
 *  getter → 按命令 key 取当前译文，未命中回落到首次 `apply()` 抓到的英文原文；
 *  动态描述（`getTuiAutocompleteDescription(runtime)`）包一层，只翻译它返回的字符串。
 *
 * 这样 `/zh-cn reload`、`/zh-cn on|off`、`/zh-cn scope` 都即时生效：宿主每次读描述都会经过这里的 getter，
 * 不需要重扫注册表，也不会出现“先改值再还原、还原后读到旧译文”的问题。`revert()` 只把 getter
 * 换回原描述符，之后读到的就是宿主原始英文。
 *
 * 但 getter 只在**宿主读取之前**装上才有效：TUI 的命令清单（`/` 补全用的那份）在创建时就把描述
 * 求值成了字符串。所以入口在加载期（任何读取之前）就调用 `apply()`，晚一步就只剩英文。
 *
 * 命令名、`value`、`icon`、`usage` 一律不动；每处改写失败都记具体命令名 + 字段。
 */


interface CommandSpec {
	name?: unknown;
	description?: unknown;
	subcommands?: unknown;
	getTuiAutocompleteDescription?: unknown;
	handleTui?: unknown;
}

/**
 * 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 `specs()` 返回空数组。
 *
 * 宿主内部有三层：`BUILTIN_SLASH_COMMANDS_INTERNAL`（原始对象，扩展拿到的就是它）、
 * `BUILTIN_SLASH_COMMAND_DEFS`（每项 `{...}` 拷贝 + `get description(){ return 原对象.description }`
 * 的转发 getter）、`materializeTuiBuiltinSlashCommand` 的 TUI 快照（再 `{...}` 一次，值已定型，
 * 即 `BUILTIN_SLASH_COMMANDS`）。只改 INTERNAL 对 TUI 无效——`apply()` 三层一起装 getter。
 */
const registry = slashMod as unknown as {
	BUILTIN_SLASH_COMMANDS_INTERNAL?: unknown;
	BUILTIN_SLASH_COMMAND_DEFS?: unknown;
	BUILTIN_SLASH_COMMANDS?: unknown;
};

interface FaceFailure {
	key: string;
	field: string;
	reason: string;
}

interface CommandsStats {
	commands: number;
	subcommands: number;
	/** 包住的动态描述函数数。 */
	dynamic: number;
	skipped: number;
	failed: FaceFailure[];
}

const EMPTY_STATS = (): CommandsStats => ({ commands: 0, subcommands: 0, dynamic: 0, skipped: 0, failed: [] });

function specs(): readonly CommandSpec[] {
	const internal = registry.BUILTIN_SLASH_COMMANDS_INTERNAL;
	return Array.isArray(internal) ? (internal as CommandSpec[]) : [];
}

/**
 * 内部拷贝层：`BUILTIN_SLASH_COMMAND_DEFS[i]` 与 INTERNAL 同序，是 TUI 物化命令的唯一来源。
 * 它的 `description` 是转发 getter，但 `getTuiAutocompleteDescription` 取值时已经定成原函数——
 * 只是同一份对象引用，包在 INTERNAL 上等价。
 */
function defs(): readonly Record<string, unknown>[] {
	const defsList = registry.BUILTIN_SLASH_COMMAND_DEFS;
	return Array.isArray(defsList) ? (defsList as Record<string, unknown>[]) : [];
}

/**
 * TUI 加载期快照：`BUILTIN_SLASH_COMMANDS`，`materializeTuiBuiltinSlashCommand` 先把转发 getter 求值成
 * 字符串再 `{...}`，之后与 DEFS 再无关联。`?mtime` 重载扩展不会重建这份快照（只在 TUI 启动时建），
 * 所以它是 `/` 补全与内联提示唯一的数据源，必须一层层改到它。
 */
function tuiSnapshot(): readonly Record<string, unknown>[] {
	const list = registry.BUILTIN_SLASH_COMMANDS;
	return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
}

/** 给一条命令（含子命令）装 getter；`original` 是这一层的英文原文。 */
function hookCommand(
	spec: CommandSpec,
	layer: string,
	ctx: PatchContext,
	original: string,
	hook: (target: object, key: string, sourceKey: string, original: string) => boolean,
): void {
	const name = spec.name as string;
	if (original.length > 0) {
		if (hook(spec, "description", name, original)) ctx.stats.commands++;
	}
	if (!Array.isArray(spec.subcommands)) return;
	for (const entry of spec.subcommands) {
		if (!entry || typeof entry !== "object") continue;
		const sub = entry as Record<string, unknown>;
		if (typeof sub.name !== "string") continue;
		const subKey = `${name}:${sub.name}`;
		const own = Object.getOwnPropertyDescriptor(sub, "description");
		if (typeof own?.value !== "string" || own.value.length === 0) continue;
		if (hook(sub, "description", subKey, own.value)) ctx.stats.subcommands++;
	}
}

/** 注入层：`ALL` 三层齐装，`TABLE` 只装 TUI 快照（`/` 补全与内联提示读的那份）。 */
const Layers = { ALL: "all", TABLE: "table" } as const;
type Layer = (typeof Layers)[keyof typeof Layers];
type LayerInput = readonly Layer[];

interface PatchContext {
	stats: CommandsStats;
}

class CommandsPatch {
	#restores: PropertySnapshot[] = [];
	#byLayer = new Map<Layer, PropertySnapshot[]>();
	#ctx = { translator: undefined, diagnostics: undefined, sources: undefined } as unknown as {
		translator: Translator;
		diagnostics: Diagnostics;
		sources: Map<string, string>;
	};
	#applied = false;
	#tableApplied = false;
	#stats: CommandsStats = EMPTY_STATS();

	get applied(): boolean {
		return this.#applied;
	}

	get stats(): CommandsStats {
		return { ...this.#stats, failed: [...this.#stats.failed] };
	}

	get available(): boolean {
		return specs().length > 0;
	}

	/** 上游命令清单（含子命令），供 doctor 比对孤儿/缺失/未译词条。 */
	static upstream(): { names: string[]; subNames: string[]; dynamic: string[] } {
		const names: string[] = [];
		const subNames: string[] = [];
		const dynamic: string[] = [];
		for (const spec of specs()) {
			if (typeof spec.name !== "string") continue;
			names.push(spec.name);
			if (typeof spec.getTuiAutocompleteDescription === "function") dynamic.push(spec.name);
			if (!Array.isArray(spec.subcommands)) continue;
			for (const raw of spec.subcommands) {
				if (!raw || typeof raw !== "object") continue;
				const sub = raw as { name?: unknown };
				if (typeof sub.name === "string") subNames.push(`${spec.name}:${sub.name}`);
			}
		}
		return { names, subNames, dynamic };
	}

	/**
	 * 在 `apply()` 之前逐条抓下所有命令的英文描述（`name` 与 `name:sub`）。
	 *
	 * 给“参数层补全”用：补全候选里的 `description` 往往就是命令描述，apply 之后直接从 spec 读会拿到译文。
	 */
	static captureDescriptions(sources: Map<string, string>): void {
		for (const spec of specs()) {
			if (typeof spec.name !== "string") continue;
			const description = Object.getOwnPropertyDescriptor(spec, "description")?.value ?? spec.description;
			if (typeof description === "string" && !sources.has(spec.name)) sources.set(spec.name, description);
			if (!Array.isArray(spec.subcommands)) continue;
			for (const raw of spec.subcommands) {
				if (!raw || typeof raw !== "object") continue;
				const sub = raw as { name?: unknown; description?: unknown };
				if (typeof sub.name !== "string") continue;
				const key = `${spec.name}:${sub.name}`;
				const subDescription = Object.getOwnPropertyDescriptor(sub, "description")?.value ?? sub.description;
				if (typeof subDescription === "string" && !sources.has(key)) sources.set(key, subDescription);
			}
		}
	}

	/** 快照校准用：与 extract.ts 探针同口径的当前命令清单（apply 之前调用）。 */
	static snapshotSource() {
		return specs().flatMap(spec => {
			if (typeof spec.name !== "string") return [];
			const description = Object.getOwnPropertyDescriptor(spec, "description")?.value ?? spec.description;
			const subcommands = Array.isArray(spec.subcommands)
				? spec.subcommands.flatMap(raw => {
						if (!raw || typeof raw !== "object") return [];
						const sub = raw as { name?: unknown; description?: unknown };
						if (typeof sub.name !== "string") return [];
						return [{ name: sub.name, description: typeof sub.description === "string" ? sub.description : null }];
					})
				: [];
			return [
				{
					name: spec.name,
					description: typeof description === "string" ? description : null,
					dynamicDescription: typeof spec.getTuiAutocompleteDescription === "function",
					subcommands,
				},
			];
		});
	}

	/**
	 * `sources` 存上游英文描述：首次 apply 时抓一次、之后不覆盖（已装 getter 的描述再读会拿到译文，
	 * 不能拿它当原文）。宿主自身改写原描述时，`revert()` 之后再 `apply()` 会重新抓到新原文。
	 */
	apply(translator: Translator, diagnostics: Diagnostics, sources: Map<string, string>): CommandsStats {
		if (this.#applied) return this.stats;
		if (!this.available) {
			const reason = "BUILTIN_SLASH_COMMANDS_INTERNAL 不可用（空数组或未导出）";
			diagnostics.error({ area: "commands", symbol: "slash-commands/builtin-registry", field: "BUILTIN_SLASH_COMMANDS_INTERNAL", reason });
			throw new Error(reason);
		}
		this.#ctx = { translator, diagnostics, sources };
		this.#patch([Layers.ALL]);
		this.#applied = true;
		return this.stats;
	}

	/**
	 * TUI 命令清单那一层（`BUILTIN_SLASH_COMMANDS`）单独装。
	 *
	 * 入口在加载期装它，晚一步宿主就把英文物化进快照了；之后设为 `off` 只撤这一层，
	 * `/` 补全立刻回到英文，而注册表与拷贝层仍留着 getter 给下一次 `on` 用。
	 */
	applyTable(ctx: { translator: Translator; diagnostics: Diagnostics; sources: Map<string, string> }): CommandsStats {
		if (this.#tableApplied) return this.stats;
		this.#ctx = ctx;
		this.#patch([Layers.TABLE]);
		this.#tableApplied = true;
		return this.stats;
	}

	/** 撤掉某一层；没装过就什么也不做。 */
	revertLayer(layer: Layer): void {
		const list = this.#byLayer.get(layer);
		if (!list) return;
		this.#restores = this.#restores.filter(snapshot => !list.includes(snapshot));
		for (let i = list.length - 1; i >= 0; i--) restoreProperty(list[i]);
		this.#byLayer.delete(layer);
		if (layer === Layers.TABLE) this.#tableApplied = false;
	}

	/**
	 * 逐层装 getter。
	 *
	 * `ALL` = 注册表 + 拷贝层 + TUI 快照；`TABLE` = 只装 TUI 快照。快照与注册表里的对象不是同一个，
	 * 三层全覆盖才同时管得住 `/help`、内联提示与 `/` 补全。
	 */
	#patch(layers: LayerInput): void {
		const { translator, diagnostics, sources } = this.#ctx;
		const stats = this.#stats;
		const restores = this.#restores;
		const before = restores.length;
		const set = (target: object, key: string, get: () => unknown, field: string, ownerKey: string): boolean => {
			const outcome = patchProperty(target, key, get);
			if (outcome.ok) {
				restores.push(outcome.snapshot);
				return true;
			}
			stats.failed.push({ key: ownerKey, field, reason: outcome.reason });
			diagnostics.error({ area: "commands", symbol: "slash-commands/builtin-registry", key: ownerKey, field, reason: outcome.reason });
			return false;
		};
		// 英文原文由调用方从**同层**的属性描述符里取：三层里只有注册表是原始对象，
		// 拷贝层与 TUI 快照的描述符拿到的可能是别人装上的 getter。
		const hook = (target: object, key: string, sourceKey: string, original: string): boolean => {
			if (!sources.has(sourceKey)) sources.set(sourceKey, original);
			const [name, sub] = sourceKey.split(":");
			translator.setTranslation(sourceKey, translator.command(name, sub), original);
			return set(target, key, () => translator.translation(sourceKey, sources.get(sourceKey)!), key, sourceKey);
		};
		// 19.8.2 起内置命令带 `getTuiAutocompleteDescription(runtime)` 动态描述；三层各自装包装器，
		// 返回值走普通文案翻译（命中 ui.json 的 exact/regex 模板，如 `Plan: off` → `计划：关闭`）。
		const hookDynamic = (record: CommandSpec): void => {
			const descriptor = Object.getOwnPropertyDescriptor(record, "getTuiAutocompleteDescription");
			const original = descriptor && "value" in descriptor ? descriptor.value : record.getTuiAutocompleteDescription;
			if (typeof original !== "function") return;
			const name = record.name as string;
			const wrapped = function (this: unknown, ...args: unknown[]): unknown {
				const value = (original as (...a: unknown[]) => unknown).apply(this, args);
				return typeof value === "string" && value.length > 0 ? translator.text(value) : value;
			};
			if (set(record, "getTuiAutocompleteDescription", () => wrapped, "getTuiAutocompleteDescription", name)) stats.dynamic++;
		};
		// /wrapped 的状态句（`Wrapping up your 2026 in omp…` 等）由宿主 InteractiveMode 的
		// showStatus/showError 直接输出，不经过命令描述或 chrome 面；在 handleTui 执行期间
		// 临时包住 ctx 上这两个方法，调用前后还原，避免影响其他命令。
		const hookWrappedStatus = (record: CommandSpec): void => {
			if (record.name !== "wrapped") return;
			const descriptor = Object.getOwnPropertyDescriptor(record, "handleTui");
			const original = descriptor && "value" in descriptor ? descriptor.value : record.handleTui;
			if (typeof original !== "function") return;
			const wrapped = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
				const runtime = args[1] as { ctx?: Record<string, unknown> } | undefined;
				const ctx = runtime?.ctx;
				if (!ctx || typeof ctx !== "object") return (original as (...a: unknown[]) => unknown).apply(this, args);
				const restores: Array<() => void> = [];
				for (const key of ["showStatus", "showError"] as const) {
					const current = ctx[key];
					if (typeof current !== "function") continue;
					const own = Object.getOwnPropertyDescriptor(ctx, key);
					const patched = function (this: unknown, ...callArgs: unknown[]): unknown {
						const next = callArgs.map(arg => (typeof arg === "string" && arg.length > 0 ? translator.text(arg) : arg));
						return (current as (...a: unknown[]) => unknown).apply(this, next);
					};
					try {
						Object.defineProperty(ctx, key, { value: patched, configurable: true, writable: true, enumerable: own?.enumerable ?? true });
					} catch {
						continue;
					}
					restores.push(() => {
						if (own) Object.defineProperty(ctx, key, own);
						else delete ctx[key];
					});
				}
				try {
					return await (original as (...a: unknown[]) => unknown).apply(this, args);
				} finally {
					for (let i = restores.length - 1; i >= 0; i--) restores[i]();
				}
			};
			set(record, "handleTui", () => wrapped, "handleTui", "wrapped");
		};
		const lists: Array<[string, readonly unknown[], Layer]> = [];
		if (layers.includes(Layers.ALL)) {
			lists.push(["internal", specs(), Layers.ALL], ["defs", defs(), Layers.ALL], ["tui", tuiSnapshot(), Layers.TABLE]);
		} else {
			lists.push(["tui", tuiSnapshot(), Layers.TABLE]);
		}
		for (const [layer, list] of lists) {
			for (const spec of list) {
				if (!spec || typeof spec !== "object") continue;
				const record = spec as CommandSpec;
				if (typeof record.name !== "string") {
					if (layer === "internal") {
						stats.skipped++;
						diagnostics.warning({ area: "commands", field: "name", reason: "命令 spec 没有字符串 name，已跳过" });
					}
					continue;
				}
				const own = Object.getOwnPropertyDescriptor(record, "description");
				// 19.8.2 的 loop / switch / effort 用 getter 动态生成描述（含按键提示）：
				// 注册表那层读一次 getter 取英文原文；拷贝层转发到注册表，不重复装 getter。
				const original =
					typeof own?.value === "string"
						? own.value
						: layer === "internal" && typeof record.description === "string"
							? record.description
							: "";
				hookCommand(record, layer, { stats }, original, hook);
				hookDynamic(record);
				if (layer === "internal") hookWrappedStatus(record);
			}
		}
		for (const [, , group] of lists) {
			const own = this.#byLayer.get(group) ?? [];
			own.push(...restores.slice(before));
			this.#byLayer.set(group, own);
		}
		this.#tableApplied = this.#tableApplied || layers.includes(Layers.TABLE) || layers.includes(Layers.ALL);
	}

	revert(diagnostics: Diagnostics): void {
		for (let i = this.#restores.length - 1; i >= 0; i--) {
			const snapshot = this.#restores[i];
			const failure = restoreProperty(snapshot);
			if (failure) {
				diagnostics.error({
					area: "commands",
					symbol: "restoreProperty",
					key: snapshot.key,
					field: String(snapshot.key),
					reason: failure,
				});
			}
		}
		this.#restores = [];
		this.#byLayer.clear();
		this.#applied = false;
		this.#tableApplied = false;
		this.#stats = EMPTY_STATS();
	}
}

// ── patches/settings.ts ──
/**
 * 设置面板汉化。
 *
 * 入口：`config/__patches_settings_registry` 的 `all()`（`setting.ui` 是渲染层按引用读取的活元数据对象）
 * 与 `config/settings-__patches_settings_defs` 的 `TAB_GROUPS`（分组排序用）。
 *
 * 分组必须**成对**改：`ui.group` 与 `TAB_GROUPS[tab]` 里的同名元素同时替换，否则
 * `getSettingsForTab` 用 `order.indexOf(group)` 排序会得到 -1，分组顺序错乱。
 *
 * 注入方式是把属性换成**查当前词表的 getter**（英文原文首见即存进 `sources`），宿主每次读都即时求值：
 * `/zh-cn reload`、`/zh-cn scope`、`on/off` 之后无需重开面板。每处改动都保存属性描述符快照，
 * 还原时逐字放回；失败时记录具体 key + 字段 + 原因，不静默跳过。
 */
// 根包的副作用会注册全部设置项；不先加载它，__patches_settings_registry.all() 会返回空数组。



interface UiMeta {
	label?: unknown;
	description?: unknown;
	warning?: unknown;
	group?: unknown;
	tab?: unknown;
	options?: unknown;
}

interface SettingDef {
	id?: unknown;
	ui?: UiMeta;
}

/** 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 `all` 不是函数，由 available 兜住。 */
const __patches_settings_registry = registryMod as unknown as { all?: () => readonly SettingDef[] };
const __patches_settings_defs = defsMod as unknown as { TAB_GROUPS?: Record<string, unknown>; SETTING_TABS?: unknown };

interface __patches_settings_FaceFailure {
	key: string;
	field: string;
	reason: string;
}

interface SettingsStats {
	/** 改名（装上取词表的 getter）的设置项条目数。 */
	settings: number;
	/** 设置项 label 中命中词表的条数。 */
	labels: number;
	/** 设置项 description 中命中词表的条数。 */
	descriptions: number;
	/** 改写的选项标签/说明数。 */
	options: number;
	/** 改写的 ui.group 数。 */
	groups: number;
	/** 改写的 TAB_GROUPS 分组标题数。 */
	groupTitles: number;
	skipped: number;
	failed: __patches_settings_FaceFailure[];
}

const __patches_settings_EMPTY_STATS = (): SettingsStats => ({
	settings: 0,
	labels: 0,
	descriptions: 0,
	options: 0,
	groups: 0,
	groupTitles: 0,
	skipped: 0,
	failed: [],
});

/**
 * `TAB_GROUPS` 槽位 → 英文原文。
 *
 * `ui.group` 与 `TAB_GROUPS[i]` 必须成对改（排序靠 `order.indexOf(group)`），改完再读就只剩译文，
 * 校准快照、分组缺词判定都拿不到原文。所以在 apply 之前先抓一份。
 */
let capturedGroups: string[][] | undefined;

/** 在 apply 之前调用：把每个分组的英文标题抄下来（只认字符串槽位）。 */
function captureGroups(): void {
	capturedGroups = Object.values(__patches_settings_defs.TAB_GROUPS ?? {}).map(list => (Array.isArray(list) ? list.map((item: unknown) => String(item)) : []));
}

/** 分组槽位的英文原文；没捕获过就返回当前读取值。 */
function originalGroup(list: readonly unknown[], index: number): string {
	if (!capturedGroups) return String(list[index]);
	const tabIndex = Object.values(__patches_settings_defs.TAB_GROUPS ?? {}).indexOf(list);
	const captured = tabIndex >= 0 ? capturedGroups[tabIndex]?.[index] : undefined;
	return captured ?? String(list[index]);
}

class SettingsPatch {
	#restores: PropertySnapshot[] = [];
	#applied = false;
	#stats: SettingsStats = __patches_settings_EMPTY_STATS();

	get applied(): boolean {
		return this.#applied;
	}

	get stats(): SettingsStats {
		return { ...this.#stats, failed: [...this.#stats.failed] };
	}

	get available(): boolean {
		return typeof __patches_settings_registry.all === "function";
	}

	/**
	 * 上游清单（用于 doctor 比对与快照校准）：全部设置项 id、去重分组标题、标签页顺序，
	 * 以及原始 `settings` / `TAB_GROUPS` 数据（在生产译文之前抓，才是英文原文）。
	 *
	 * 分组标题在 `apply()` 之后读会拿到译文（getter），所以用 `captureGroups()` 抢先抄下的原文，
	 * 否则“缺词”判定会把已译分组全报成缺词。
	 */
	static upstream(): {
		settingIds: string[];
		groups: string[];
		tabs: string[];
		source: Array<{
			id: string;
			tab: string | null;
			group: string | null;
			label: string | null;
			description: string | null;
			warning: string | null;
			options: Array<{ value: string; label: string | null; description: string | null }> | null;
		}>;
		tabsRaw: { settingTabs: string[]; groups: Record<string, unknown[]> };
	} {
		const settingIds: string[] = [];
		for (const setting of typeof __patches_settings_registry.all === "function" ? __patches_settings_registry.all() : []) {
			if (typeof setting.id === "string") settingIds.push(setting.id);
		}
		const groups: string[] = [];
		const seen = new Set<string>();
		for (const list of Object.values(__patches_settings_defs.TAB_GROUPS ?? {})) {
			if (!Array.isArray(list)) continue;
			for (let i = 0; i < list.length; i++) {
				const group = originalGroup(list, i);
				if (seen.has(group)) continue;
				seen.add(group);
				groups.push(group);
			}
		}
		const tabs = Array.isArray(__patches_settings_defs.SETTING_TABS) ? (__patches_settings_defs.SETTING_TABS as unknown[]).filter((tab): tab is string => typeof tab === "string") : [];
		// 与 extract.ts 探针同口径：只收字符串，选项缺 label 也是 null。
		const text = (value: unknown) => (typeof value === "string" ? value : null);
		const source = (typeof __patches_settings_registry.all === "function" ? __patches_settings_registry.all() : []).flatMap(setting => {
			if (typeof setting.id !== "string") return [];
			const ui = setting.ui ?? ({} as UiMeta);
			const options = Array.isArray(ui.options)
				? ui.options.map(option => {
						const item = (option ?? {}) as { value?: unknown; label?: unknown; description?: unknown };
						return { value: String(item.value), label: text(item.label), description: text(item.description) };
					})
				: null;
			return [
				{
					id: setting.id,
					tab: text(ui.tab),
					group: text(ui.group),
					label: text(ui.label),
					description: text(ui.description),
					warning: text(ui.warning),
					options,
				},
			];
		});
		const tabsRaw = {
			settingTabs: tabs,
			groups: Object.fromEntries(
				Object.entries(__patches_settings_defs.TAB_GROUPS ?? {}).map(([tab, list]) => [
					tab,
					Array.isArray(list) ? list.map((_, index) => originalGroup(list, index)) : [],
				]),
			),
		};
		return { settingIds, groups, tabs, source, tabsRaw };
	}

	/** 只有带 ui 元数据（label 或 description）的设置项会进词表与设置面板。 */
	static upstreamUiIds(): string[] {
		const ids: string[] = [];
		for (const setting of typeof __patches_settings_registry.all === "function" ? __patches_settings_registry.all() : []) {
			if (typeof setting.id !== "string") continue;
			const ui = setting.ui;
			if (!ui || typeof ui !== "object") continue;
			if (typeof ui.label === "string" || typeof ui.description === "string") ids.push(setting.id);
		}
		return ids;
	}

	/**
	 * 装 getter：label / description / 选项标签与说明 / `TAB_GROUPS` 元素都按当前词表即时求值，
	 * `/zh-cn reload`、`/zh-cn scope` 改动后设置面板无需重开也会跟着变；`warning` 只有一次改写。
	 *
	 * `sources` 存上游英文原文（每个 key 首见即存，之后不覆盖）：装过 getter 的属性再读会拿到译文，
	 * 不能拿它当输入。
	 */
	apply(translator: Translator, diagnostics: Diagnostics, sources: Map<string, string>): SettingsStats {
		if (this.#applied) return this.stats;
		if (!this.available) {
			const reason = "config/__patches_settings_registry 未导出 all()";
			diagnostics.error({ area: "settings", symbol: "config/__patches_settings_registry", field: "all", reason });
			throw new Error(reason);
		}
		const stats = __patches_settings_EMPTY_STATS();
		const restores: PropertySnapshot[] = [];
		// 装 getter 并记快照；失败逐键报诊断，不静默跳过。
		const set = (target: object, key: string, get: () => unknown, field: string, ownerKey: string): boolean => {
			const outcome = patchProperty(target, key, get);
			if (outcome.ok) {
				restores.push(outcome.snapshot);
				return true;
			}
			stats.failed.push({ key: ownerKey, field, reason: outcome.reason });
			diagnostics.error({ area: "settings", symbol: "setting.ui", key: ownerKey, field, reason: outcome.reason });
			return false;
		};
		// 原文首见即存（装过 getter 的属性再读会拿到译文，不能当输入），getter 每次读都重新求值。
		// 按 key 取译文：`id` 是词表键，`original` 是这一层首次见到的英文原文。
		const hook = (target: object, key: string, sourceKey: string, original: string, translate: (sourceKey: string, en: string) => string, field: string) => {
			if (!sources.has(sourceKey)) sources.set(sourceKey, original);
			return set(target, key, () => translate(sourceKey, sources.get(sourceKey)!), field, sourceKey);
		};


		for (const setting of __patches_settings_registry.all?.() ?? []) {
			const ui = setting.ui;
			if (!ui || typeof ui !== "object") continue;
			const id = typeof setting.id === "string" ? setting.id : "(unknown)";

			let changed = false;
			if (typeof ui.label === "string" && ui.label.length > 0) {
				stats.labels++;
				changed = hook(ui, "label", `${id}.label`, ui.label, (key, en) => translator.setting(key, en)?.label ?? en, "ui.label") || changed;
			}
			if (typeof ui.description === "string" && ui.description.length > 0) {
				stats.descriptions++;
				changed = hook(ui, "description", `${id}.description`, ui.description, (key, en) => translator.setting(key, en)?.description ?? en, "ui.description") || changed;
			}
			if (changed) stats.settings++;

			if (typeof ui.warning === "string" && ui.warning.length > 0) {
				const key = `${id}.warning`;
				sources.set(key, ui.warning);
				set(ui, "warning", () => translator.text(sources.get(key)!), "ui.warning", key);
			}

			if (typeof ui.group === "string" && ui.group.length > 0) {
				if (hook(ui, "group", `group:${id}`, ui.group, (key, en) => translator.group(key, en) ?? en, "ui.group")) stats.groups++;
			}

			if (Array.isArray(ui.options)) {
				ui.options.forEach((option, index) => {
					if (!option || typeof option !== "object") {
						stats.skipped++;
						diagnostics.warning({ area: "settings", key: id, field: `ui.options[${index}]`, reason: "选项不是对象，已跳过" });
						return;
					}
					const item = option as Record<string, unknown>;
					if (typeof item.label === "string" && item.label.length > 0) {
						const key = `${id}.options[${index}].label`;
						if (hook(item, "label", key, item.label, (key, en) => translator.option(key, en) ?? en, `ui.options[${index}].label`)) stats.options++;
					}
					if (typeof item.description === "string" && item.description.length > 0) {
						const key = `${id}.options[${index}].description`;
						if (hook(item, "description", key, item.description, (_key, en) => translator.text(en), `ui.options[${index}].description`)) stats.options++;
					}
				});
			}
		}

		// 成对改 TAB_GROUPS：与 ui.group 使用同一张分组词表，保证排序索引仍然命中。
		const groups = __patches_settings_defs.TAB_GROUPS;
		if (!groups || typeof groups !== "object") {
			diagnostics.error({
				area: "settings",
				symbol: "config/settings-__patches_settings_defs",
				field: "TAB_GROUPS",
				reason: "读不到 TAB_GROUPS，分组标题与排序不会汉化（ui.group 已改，排序可能错乱）",
			});
		} else {
			for (const [tab, list] of Object.entries(groups)) {
				if (!Array.isArray(list)) {
					diagnostics.warning({ area: "settings", key: tab, field: "TAB_GROUPS", reason: "不是数组，已跳过" });
					continue;
				}
				for (let i = 0; i < list.length; i++) {
					const en = list[i];
					if (typeof en !== "string") continue;
					const key = `TAB_GROUPS:${tab}:${i}`;
					if (hook(list, String(i), key, en, (key, src) => translator.group(key, src) ?? src, `TAB_GROUPS.${tab}[${i}]`)) stats.groupTitles++;
				}
			}
		}

		this.#restores = restores;
		this.#stats = stats;
		this.#applied = true;
		return this.stats;
	}

	/** 逐条还原；失败逐条报诊断。 */
	revert(diagnostics: Diagnostics): void {
		for (let i = this.#restores.length - 1; i >= 0; i--) {
			const snapshot = this.#restores[i];
			const failure = restoreProperty(snapshot);
			if (failure) {
				diagnostics.error({
					area: "settings",
					symbol: "restoreProperty",
					key: snapshot.key,
					field: String(snapshot.key),
					reason: failure,
				});
			}
		}
		this.#restores = [];
		this.#applied = false;
		this.#stats = __patches_settings_EMPTY_STATS();
	}
}

// ── state.ts ──
/**
 * 插件配置：环境变量 > 本地文件 > 默认值。
 *
 * 本地文件位于 `<agentDir>/omp-zh.json`（agentDir 由宿主根包的 `getAgentDir()` 给出），
 * 只由 `/zh-cn` 写入，不会改动 omp 自己的 config.yml。
 */




type ZhScope = "all" | "settings" | "commands" | "chrome";

interface ZhConfig {
	enabled: boolean;
	scope: ZhScope;
	capture: boolean;
}

const DEFAULT_CONFIG: ZhConfig = { enabled: true, scope: "all", capture: false };

const SCOPES: readonly ZhScope[] = ["all", "settings", "commands", "chrome"];

function parseScope(value: unknown): ZhScope | undefined {
	return typeof value === "string" && (SCOPES as readonly string[]).includes(value) ? (value as ZhScope) : undefined;
}

function parseToggle(value: unknown, current: boolean): boolean {
	switch (String(value ?? "").trim().toLowerCase()) {
		case "on":
		case "1":
		case "true":
		case "yes":
			return true;
		case "off":
		case "0":
		case "false":
		case "no":
			return false;
		default:
			return !current;
	}
}

/** 环境变量 `OMP_ZH=0/1` 临时覆盖总开关；空值或无法识别时返回 undefined。 */
function envOverride(): boolean | undefined {
	const raw = process.env.OMP_ZH?.trim().toLowerCase();
	if (!raw) return undefined;
	if (["0", "false", "off", "no"].includes(raw)) return false;
	if (["1", "true", "on", "yes"].includes(raw)) return true;
	return undefined;
}

function configPath(agentDir: string | undefined): string {
	const dir = agentDir && agentDir.length > 0 ? agentDir : join(homedir(), ".omp", "agent");
	return join(dir, "omp-zh.json");
}

function readConfig(path: string): ZhConfig {
	let raw: Record<string, unknown> = {};
	try {
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
		}
	} catch {
		raw = {};
	}
	const config: ZhConfig = {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
		scope: parseScope(raw.scope) ?? DEFAULT_CONFIG.scope,
		capture: typeof raw.capture === "boolean" ? raw.capture : DEFAULT_CONFIG.capture,
	};
	const fromEnv = envOverride();
	return fromEnv === undefined ? config : { ...config, enabled: fromEnv };
}

/** 写盘失败只影响持久化，不影响本次会话。返回是否写入成功。 */
function writeConfig(path: string, config: ZhConfig): boolean {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

/** 当前范围是否包含某个注入面。 */
function scopeIncludes(config: ZhConfig, area: Exclude<ZhScope, "all">): boolean {
	return config.enabled && (config.scope === "all" || config.scope === area);
}

// ── index.ts ──
/**
 * omp-zh —— oh-my-pi 19.8.2 简体中文汉化扩展。
 *
 * 覆盖：
 *  - 设置面板：条目名、说明、告警、选项标签、分组标题（settings 面）
 *  - 斜杠命令：命令与子命令说明、动态说明（commands 面）
 *  - 补全提示：description / nativeDetail / hint / state
 *  - 界面文案：本扩展经手的 ctx.ui 文案（chrome 面）
 *
 * 不翻译：命令名、配置键名、代码标识符、文件路径、产品专名、模型输出、工具原始输出、助手正文、
 * 枚举 value 与 ui.tab/ui.condition。
 *
 * 开关：/zh-cn [status|on|off|toggle|scope|reload|capture|doctor|help]
 *
 * 诊断：所有失败都写 pi.logger.error、进内存列表、在 status 摘要、在 doctor 全量；
 * 不允许空 catch 静默。
 */


// 根包入口是 `#!/usr/bin/env bun` 的 CLI 脚本：动态 import 会触发 CLI 求值/banner，不能用来取 VERSION。
// 只引入设置补丁，它的副作用（加载根包注册全部设置项）由构建产物里的顶层 import 承担。

interface ExtensionContextLike {
	ui?: UiLike;
	agentDir?: string;
	mode?: string;
	hasUI?: boolean;
}

interface __index_LoggerLike {
	error?: (message: string, ...args: unknown[]) => unknown;
	warn?: (message: string, ...args: unknown[]) => unknown;
	info?: (message: string, ...args: unknown[]) => unknown;
}

interface ExtensionApiLike {
	logger?: __index_LoggerLike;
	/** 扩展 API 上没有版本字段：版本从根包导出的 `VERSION` 常量读。 */
	version?: string;
	registerCommand(
		name: string,
		spec: {
			description?: string;
			/** 输入 `/命令 ` 后的参数补全：composer 只从这个字段取候选，扩展的 provider 管不到参数层。 */
			getArgumentCompletions?: InputHook;
			handler: (args: string, ctx: ExtensionContextLike) => unknown;
		},
	): void;
	on(event: string, handler: (event: unknown, ctx: ExtensionContextLike) => unknown): void;
}

type FaceName = "settings" | "commands" | "chrome" | "completion" | "catalog";

interface FaceState {
	ok: boolean;
	error?: string;
}

interface Runtime {
	translator: Translator;
	catalog: Catalog;
	files: number;
	config: ZhConfig;
	configFile: string;
	missingLog: string;
	settings: SettingsPatch;
	commands: CommandsPatch;
	chrome: ChromePatch;
	diagnostics: Diagnostics;
	faces: Record<FaceName, FaceState>;
	completionInstalled: WeakSet<object>;
	/** 宿主版本（`pi.version`）；拿不到时自检会明说，不猜。 */
	hostVersion?: string;
	/** 会话上下文里能拿到的 agentDir（写待校准快照用）。 */
	agentDir?: string;
	/** 各面的上游英文原文（属性被换成 getter 后不能再当输入读回）。 */
	sources: Map<string, string>;
	/** 自检有错时待写盘的快照（宿主版本不在仓库里或条数对不上）；null 表示无事。 */
	pendingSnapshot: unknown;
	lastDoctor?: DoctorReport;
	/** 路径自检成功的说明，写进 doctor 输出。 */
	layoutNote?: string;
	upstream: UpstreamLists;
	announced: boolean;
	host: { registry: boolean; settingsDefs: boolean; slashCommands: boolean; agentDir: boolean };
}

const runtime: Runtime = {
	translator: new Translator(),
	catalog: emptyCatalog(),
	files: 0,
	config: { ...DEFAULT_CONFIG },
	configFile: "",
	missingLog: "",
	settings: new SettingsPatch(),
	commands: new CommandsPatch(),
	chrome: new ChromePatch(),
	diagnostics: new Diagnostics(),
	faces: {
		settings: { ok: false, error: "未应用" },
		commands: { ok: false, error: "未应用" },
		chrome: { ok: false, error: "未安装" },
		completion: { ok: false, error: "未注册" },
		catalog: { ok: false, error: "未加载" },
	},
	completionInstalled: new WeakSet(),
	hostVersion: undefined,
	agentDir: undefined,
	sources: new Map(),
	pendingSnapshot: null,
	lastDoctor: undefined,
	upstream: { settingIds: [], uiSettingIds: [], groups: [], tabs: [], commandNames: [], subNames: [] },
	announced: false,
	host: { registry: false, settingsDefs: false, slashCommands: false, agentDir: false },
};

/** `addAutocompleteProvider` 在 print/RPC 里是空实现，必须探测，不能只看 typeof。 */
function isNoopFunction(fn: unknown): boolean {
	if (typeof fn !== "function") return true;
	const source = Function.prototype.toString.call(fn).replace(/\s+/g, "");
	return /^(?:function(?:[A-Za-z_$][\w$]*)?\([^)]*\)|\([^)]*\)=>|[A-Za-z_$][\w$]*=>)\{\}$/.test(source);
}

function hostAgentDir(): string | undefined {
	const get = (root as { getAgentDir?: unknown }).getAgentDir;
	if (typeof get !== "function") return undefined;
	try {
		const value = (get as () => unknown)();
		return typeof value === "string" && value.length > 0 ? value : undefined;
	} catch (error) {
		runtime.diagnostics.error({
			area: "host",
			symbol: "@oh-my-pi/pi-coding-agent",
			field: "getAgentDir()",
			reason: `调用抛错：${error instanceof Error ? error.message : String(error)}`,
		});
		return undefined;
	}
}

/** 会话上下文里的 agentDir（宿主未挂 getAgentDir 时的兜底）。 */
function contextAgentDir(ctx: ExtensionContextLike | undefined): string | undefined {
	const value = ctx?.agentDir;
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 读取上游清单（供 doctor 与 status 比对）。
 *
 * 必须在 `applyAll()` **之前**调用：apply 之后设置项的 label/description 变成查词表的 getter，
 * 快照里存进去的就是译文，而不是校准基线要的英文原文。
 */
function refreshUpstream(): void {
	const settings = SettingsPatch.upstream();
	runtime.upstream = {
		settingIds: settings.settingIds,
		uiSettingIds: SettingsPatch.upstreamUiIds(),
		groups: settings.groups,
		tabs: settings.tabs,
		commandNames: CommandsPatch.upstream().names,
		subNames: CommandsPatch.upstream().subNames,
		ompVersion: runtime.hostVersion,
		source: { settings: settings.source, commands: CommandsPatch.snapshotSource(), tabs: settings.tabsRaw },
	};
}

/** 启动自检：四个静态 import 的宿主入口是否可用。 */
function checkHost(): void {
	runtime.host = {
		registry: runtime.settings.available,
		settingsDefs: runtime.upstream.groups.length > 0,
		slashCommands: runtime.commands.available,
		agentDir: hostAgentDir() !== undefined,
	};
	const entries: Array<[keyof Runtime["host"], string, string]> = [
		["registry", "config/registry", "all() 不可用"],
		["settingsDefs", "config/settings-defs", "TAB_GROUPS 为空或不可读"],
		["slashCommands", "slash-commands/builtin-registry", "BUILTIN_SLASH_COMMANDS_INTERNAL 为空或不可读"],
		["agentDir", "@oh-my-pi/pi-coding-agent", "getAgentDir() 不可用"],
	];
	for (const [key, symbol, reason] of entries) {
		if (runtime.host[key]) continue;
		runtime.diagnostics.error({ area: "host", symbol, reason });
	}
}

/**
 * 加载期路径校验：定位不到词表/快照时显式抛错（带 import.meta.url 原值、推导路径、期望文件），
 * 不静默当空词表跑下去；成功时把定位结果记进 runtime 供 doctor 展示。
 */
function verifyLayout(pi: ExtensionApiLike): LayoutCheck {
	try {
		const layout = assertLayout();
		runtime.layoutNote = `词表目录已定位：${layout.catalogDir}（import.meta.url=${layout.loadUrl}，PACKAGE_ROOT=${layout.packageRoot}）`;
		return layout;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		runtime.diagnostics.error({ area: "catalog", field: "layout", key: "PACKAGE_ROOT", reason });
		pi.logger?.error?.(`[omp-zh] catalog layout: ${reason}`);
		throw new Error(reason);
	}
}

function refreshCatalog(): void {
	runtime.diagnostics.clear("catalog");
	const loaded = loadCatalog();
	runtime.catalog = loaded.catalog;
	runtime.files = loaded.files.length;
	runtime.translator.replace(loaded.catalog);
	for (const issue of loaded.issues) {
		runtime.diagnostics.error({
			area: "catalog",
			key: issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`,
			reason: issue.reason,
		});
	}
	runtime.faces.catalog = loaded.issues.length === 0 ? { ok: true } : { ok: false, error: `${loaded.issues.length} 个词表问题` };
}

function revertFaces(): void {
	try {
		runtime.settings.revert(runtime.diagnostics);
	} catch (error) {
		runtime.diagnostics.error({ area: "settings", field: "revert", reason: error instanceof Error ? error.message : String(error) });
	}
	try {
		runtime.commands.revert(runtime.diagnostics);
	} catch (error) {
		runtime.diagnostics.error({ area: "commands", field: "revert", reason: error instanceof Error ? error.message : String(error) });
	}
	try {
		runtime.chrome.revert();
	} catch (error) {
		runtime.diagnostics.error({ area: "chrome", field: "revert", reason: error instanceof Error ? error.message : String(error) });
	}
	runtime.faces.settings = { ok: false, error: "未应用" };
	runtime.faces.commands = { ok: false, error: "未应用" };
	runtime.faces.chrome = { ok: false, error: "未安装" };
}

/** 应用一个注入面；异常只让该面降级，但必须记录具体原因。 */
function applyFace(name: "settings" | "commands"): void {
	runtime.diagnostics.clear(name);
	try {
		if (name === "settings") runtime.settings.apply(runtime.translator, runtime.diagnostics, runtime.sources);
		else runtime.commands.apply(runtime.translator, runtime.diagnostics, runtime.sources);
		const failed = name === "settings" ? runtime.settings.stats.failed : runtime.commands.stats.failed;
		runtime.faces[name] = failed.length === 0 ? { ok: true } : { ok: false, error: `${failed.length} 处改写失败` };
	} catch (error) {
		runtime.faces[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function applyAll(): void {
	revertFaces();
	if (scopeIncludes(runtime.config, "settings")) applyFace("settings");
	if (scopeIncludes(runtime.config, "commands")) applyFace("commands");
}

function installChrome(ctx: ExtensionContextLike | undefined): void {
	runtime.diagnostics.clear("chrome");
	try {
		const stats: ChromeStats = runtime.chrome.install(
			ctx?.ui,
			runtime.translator,
			{
				isActive: () => scopeIncludes(runtime.config, "chrome"),
				capture: () => runtime.config.capture,
				logFile: runtime.missingLog || undefined,
			},
			runtime.diagnostics,
		);
		runtime.faces.chrome = stats.active ? { ok: true } : { ok: false, error: "ctx.ui 没有可包装的方法" };
	} catch (error) {
		runtime.faces.chrome = { ok: false, error: error instanceof Error ? error.message : String(error) };
		runtime.diagnostics.error({ area: "chrome", field: "install", reason: runtime.faces.chrome.error! });
	}
}

function installCompletion(ctx: ExtensionContextLike | undefined): void {
	runtime.diagnostics.clear("completion");
	const ui = ctx?.ui;
	const add = ui?.addAutocompleteProvider;
	if (!ui || typeof add !== "function" || isNoopFunction(add)) {
		runtime.faces.completion = { ok: false, error: "当前模式不支持补全 provider" };
		return;
	}
	if (runtime.completionInstalled.has(ui)) {
		runtime.faces.completion = { ok: true };
		return;
	}
	try {
		add.call(
			ui,
			createCompletionFactory(runtime.translator, () => scopeIncludes(runtime.config, "commands")),
		);
		runtime.completionInstalled.add(ui);
		runtime.faces.completion = { ok: true };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		runtime.faces.completion = { ok: false, error: reason };
		runtime.diagnostics.error({ area: "completion", symbol: "ctx.ui.addAutocompleteProvider", reason });
	}
}

const SCOPE_LABEL: Record<string, string> = {
	all: "全部",
	settings: "仅设置面板",
	commands: "仅命令与补全",
	chrome: "仅界面文案",
};

function faceLine(name: string, state: FaceState, detail: string): string {
	return state.ok ? `${name}：${detail}` : `${name}：降级（${state.error ?? "未知原因"}）`;
}

function settingsDetail(): string {
	const s: SettingsStats = runtime.settings.stats;
	return `条目 ${s.settings}（名称 ${s.labels}、说明 ${s.descriptions}），选项 ${s.options}，分组 ${s.groups}（标题 ${s.groupTitles}），失败 ${s.failed.length}`;
}

function commandsDetail(): string {
	const s: CommandsStats = runtime.commands.stats;
	return `命令 ${s.commands}，子命令 ${s.subcommands}，动态 ${s.dynamic}，失败 ${s.failed.length}`;
}

function chromeDetail(): string {
	const s = runtime.chrome.stats;
	return `已接管 ${s.wrapped} 个方法，已译 ${s.translated} 条，缺词 ${s.captured} 条`;
}

function statusText(): string {
	const config = runtime.config;
	const stats = runtime.translator.stats;
	return [
		`中文界面：${config.enabled ? "已启用" : "已关闭"}`,
		`范围：${SCOPE_LABEL[config.scope] ?? config.scope}`,
		`缺词收集：${config.capture ? `开启（${runtime.missingLog}）` : "关闭"}`,
		`配置文件：${runtime.configFile}`,
		`词表：${runtime.files} 个文件，${stats.total} 条（设置项 ${stats.settings} / 选项 ${stats.options} / 分组 ${stats.groups} / 命令 ${stats.commands} / 界面文案 ${stats.exact + stats.prefix + stats.regex + stats.span}）`,
		faceLine("设置面板", runtime.faces.settings, settingsDetail()),
		faceLine("斜杠命令", runtime.faces.commands, commandsDetail()),
		faceLine("补全说明", runtime.faces.completion, "已注册"),
		faceLine("界面文案", runtime.faces.chrome, chromeDetail()),
		"标签页名/导语：不支持（上游无注入面）",
		runtime.diagnostics.summary(),
	].join("\n");
}

function doctorText(): string {
	const report = runDoctor(runtime.catalog, runtime.diagnostics, runtime.upstream);
	runtime.lastDoctor = report;
	const stats = runtime.translator.stats;
	const lines = [
		"【宿主入口】",
		`  ${runtime.host.registry ? "✓" : "✗"} config/registry all()`,
		`  ${runtime.host.settingsDefs ? "✓" : "✗"} config/settings-defs TAB_GROUPS`,
		`  ${runtime.host.slashCommands ? "✓" : "✗"} slash-commands/builtin-registry`,
		`  ${runtime.host.agentDir ? "✓" : "✗"} @oh-my-pi/pi-coding-agent getAgentDir()`,
		"【注入面】",
		`  settings: applied=${runtime.settings.applied} rewritten=${runtime.settings.stats.settings + runtime.settings.stats.options + runtime.settings.stats.groups + runtime.settings.stats.groupTitles} skipped=${runtime.settings.stats.skipped} failed=${runtime.settings.stats.failed.length}`,
		...runtime.settings.stats.failed.slice(0, 20).map(f => `      ✗ ${f.key} ${f.field}：${f.reason}`),
		`  commands: applied=${runtime.commands.applied} rewritten=${runtime.commands.stats.commands + runtime.commands.stats.subcommands + runtime.commands.stats.dynamic} skipped=${runtime.commands.stats.skipped} failed=${runtime.commands.stats.failed.length}`,
		...runtime.commands.stats.failed.slice(0, 20).map(f => `      ✗ ${f.key} ${f.field}：${f.reason}`),
		`  chrome: active=${runtime.chrome.active} wrapped=${runtime.chrome.stats.wrapped}`,
		`  completion: ok=${runtime.faces.completion.ok}`,
		`  catalog: files=${runtime.files} entries=${stats.total}${runtime.layoutNote ? `\n      ${runtime.layoutNote}` : ""}`,
		formatDoctor(report),
		...flushHint(),
		"【诊断】",
		runtime.diagnostics.items.length === 0 ? "  无" : formatDiagnostics(runtime.diagnostics.items, 40),
	];
	return lines.join("\n");
}

const help = () => helpText();

function persistConfig(): string {
	return writeConfig(runtime.configFile, runtime.config) ? "" : "（配置未能写入磁盘，仅本次会话生效）";
}

/** 待校准快照落盘（会话结束、done、`/zh-cn doctor` 都走这里）；写成功返回路径。 */
function flushSnapshot(): string | undefined {
	if (!runtime.pendingSnapshot) return undefined;
	const path = flushPendingSnapshot(runtime.pendingSnapshot, runtime.diagnostics, runtime.agentDir ?? hostAgentDir());
	if (path) runtime.pendingSnapshot = null;
	return path;
}

/** 有错的自检结果在会话结束时落盘；写成功就把路径告诉用户。 */
function flushHint(): string[] {
	const path = flushSnapshot();
	return path ? [`  待校准快照已写入：${path}（拷到 scripts/ 即成为新基线）`] : [];
}

async function handleCommand(args: string, ctx: ExtensionContextLike): Promise<void> {
	const raw = (args ?? "").trim();
	const [action = "status", ...rest] = raw.split(/\s+/);
	const verb = action.toLowerCase();
	let message: string;
	let level: "info" | "warning" | "error" = "info";

	switch (verb) {
		case "on":
		case "enable":
			runtime.config.enabled = true;
			applyAll();
			installChrome(ctx);
			installCompletion(ctx);
			message = `中文界面已启用。\n${statusText()}`;
			if (runtime.diagnostics.errors > 0) level = "warning";
			message += persistConfig();
			break;
		case "off":
		case "disable":
			runtime.config.enabled = false;
			revertFaces();
			message = "已恢复 omp 原始英文界面（设置项、命令说明、界面文案均已还原）。";
			message += persistConfig();
			break;
		case "toggle":
			runtime.config.enabled = !runtime.config.enabled;
			if (runtime.config.enabled) {
				applyAll();
				installChrome(ctx);
				installCompletion(ctx);
				message = `中文界面已启用。\n${statusText()}`;
				if (runtime.diagnostics.errors > 0) level = "warning";
			} else {
				revertFaces();
				message = "已恢复 omp 原始英文界面。";
			}
			message += persistConfig();
			break;
		case "scope": {
			const scope = parseScope(rest[0]);
			if (!scope) {
				level = "error";
				message = "范围只能是 all / settings / commands / chrome。";
				break;
			}
			runtime.config.scope = scope;
			applyAll();
			installChrome(ctx);
			installCompletion(ctx);
			message = `汉化范围已设为：${SCOPE_LABEL[scope]}。设置面板需重新打开 /settings 才生效。`;
			message += persistConfig();
			break;
		}
		case "reload":
			refreshCatalog();
			applyAll();
			installChrome(ctx);
			installCompletion(ctx);
			message = `词表已重新加载。\n${statusText()}`;
			if (runtime.faces.catalog.ok === false) level = "error";
			break;
		case "capture":
			runtime.config.capture = parseToggle(rest[0], runtime.config.capture);
			message = runtime.config.capture
				? `缺词收集已开启，未翻译的界面文案会写入 ${runtime.missingLog}。`
				: "缺词收集已关闭。";
			message += persistConfig();
			break;
		case "doctor":
			message = doctorText();
			if (runtime.diagnostics.errors > 0) level = "error";
			break;
		case "status":
			message = statusText();
			if (runtime.diagnostics.errors > 0) level = "warning";
			break;
		case "help":
			message = help();
			break;
		default:
			level = "warning";
			message = `未知子命令：${action}\n${help()}`;
			break;
	}

	try {
		ctx?.ui?.requestRender?.();
	} catch (error) {
		runtime.diagnostics.warning({
			area: "chrome",
			symbol: "ctx.ui.requestRender",
			reason: `重绘失败：${error instanceof Error ? error.message : String(error)}`,
		});
	}
	ctx?.ui?.notify?.(message, level);
}

function ompZh(pi: ExtensionApiLike): void {
	runtime.diagnostics.setLogger(pi.logger);
	// 扩展 API 不含版本号；根包的 `VERSION` 常量（`19.8.2`）才是可靠来源。
	const version = (root as { VERSION?: unknown }).VERSION;
	runtime.hostVersion = typeof version === "string" && version.length > 0 ? version : undefined;
	const agentDir = hostAgentDir();
	runtime.configFile = configPath(agentDir);
	runtime.missingLog = join(dirname(runtime.configFile), "omp-zh-missing.log");
	runtime.config = readConfig(runtime.configFile);

	// 加载期只装命令层：不调任何 session 运行时动作。
	//
	// 前一半（注册表 `BUILTIN_SLASH_COMMANDS_INTERNAL` + 拷贝层 `BUILTIN_SLASH_COMMAND_DEFS`）必须
	// 留在英文原文上，直到 `session_start` 才换成译文：宿主要在启动时读 `theme.dark` 这类配置值
	// 初始化主题、状态行与符号集，而这些值此刻正由我们装的 getter 提供。装早了，界面用中文主题名
	// 去查主题，整块渲染退回默认；看上去就像“设置页没汉化”。
	//
	// 后一半（TUI 快照 `BUILTIN_SLASH_COMMANDS`）必须在这里装：宿主把命令清单物化成快照的动作
	 // 就在加载期，晚一步 `/` 补全与内联提示就永远是英文。
	refreshCatalog();
	const bootSources = new Map<string, string>();
	CommandsPatch.captureDescriptions(bootSources);
	// 没开就用英文原文当“译文”：getter 也装上，`/zh-cn on` 之后下一次读立刻变中文。
	if (!runtime.config.enabled) runtime.translator.replace({ ...emptyCatalog(), commands: Object.fromEntries(bootSources) });
	runtime.commands.applyTable({ translator: runtime.translator, diagnostics: runtime.diagnostics, sources: bootSources });
	runtime.faces.commands = runtime.commands.stats.failed.length === 0 ? { ok: true } : { ok: false, error: `${runtime.commands.stats.failed.length} 处改写失败` };
	runtime.translator.replace(runtime.catalog);
	runtime.sources = bootSources;

	const description = "中文界面开关：状态、启停、范围、热重载、缺词收集与自检";
	// 补全器必须挂在注册项上：composer 只从命令对象取 `getArgumentCompletions`，
	// 扩展的 autocomplete provider 只在命令名层被询问，管不到参数。
	// 补全与帮助文案经 translator 现取，`/zh-cn reload` 之后立即生效。
	bindTranslator(runtime.translator);
	const completer = commandCompleter(
		() => runtime.translator,
		() => scopeIncludes(runtime.config, "commands"),
		runtime.sources,
	);
	pi.registerCommand("zh-cn", { description, getArgumentCompletions: completer, handler: handleCommand });
	pi.registerCommand("zhcn", {
		description: "中文界面开关（/zh-cn 的简写）",
		getArgumentCompletions: completer,
		handler: handleCommand,
	});

	pi.on("session_start", (_event, ctx) => {
		runtime.agentDir = contextAgentDir(ctx) ?? runtime.agentDir;
		// 顺序要紧：先还原上一轮改动（入口可能被重复执行，属性上还挂着 getter），
		// 再抓干净的英文上游清单，最后才按配置应用。反过来抓到的就是上一轮的译文。
		revertFaces();
		captureGroups();
		CommandsPatch.captureDescriptions(runtime.sources);
		refreshUpstream();
		resetSnapshotCache();
		const snapshot = loadSnapshot(runtime.diagnostics, runtime.upstream);
		runtime.pendingSnapshot = snapshot.pending ?? null;
		if (runtime.config.enabled) applyAll();
		installChrome(ctx);
		installCompletion(ctx);
		const report = runDoctor(runtime.catalog, runtime.diagnostics, runtime.upstream);
		// 宿主入口已全部读过一遍，这时再记自检：入口在加载期判会误报（根包副作用尚未注册设置项）。
		checkHost();
		if (runtime.announced) return;
		runtime.announced = true;
		const stats = runtime.translator.stats;
		const text = runtime.config.enabled
			? `omp-zh：中文界面已启用（词表 ${stats.total} 条）。输入 /zh-cn help 查看用法。`
			: "omp-zh：当前为英文界面。输入 /zh-cn on 启用中文。";
		ctx?.ui?.notify?.(text, runtime.config.enabled ? "info" : "warning");
		const notify = ctx?.ui?.notify;
		if (runtime.diagnostics.errors > 0 && notify) {
			const top = formatDiagnostics(runtime.diagnostics.items.filter(item => item.level === "error"), 5);
			notify.call(ctx?.ui, `omp-zh 自检发现 ${runtime.diagnostics.errors} 个错误、${report.warnings} 组未译/过期：\n${top}\n输入 /zh-cn doctor 查看全量。`, "error");
		}
	});

	// `done` 与 `session_shutdown` 都落盘：前者一定在 dispose 之前到，后者覆盖交互式退出。
	const flushOnExit = () => {
		const path = flushSnapshot();
		pi.logger?.info?.(`[omp-zh/debug] flush: pending=${runtime.pendingSnapshot ? "有" : "无"} path=${path ?? "-"} agentDir=${runtime.agentDir ?? "-"}`);
	};
	pi.on("done", flushOnExit);

	pi.on("session_shutdown", () => {
		// 进程可能被复用：保留补丁（getter 继续查当前词表），只清渲染缓存。
		runtime.translator.replace(runtime.catalog);
		// 加载期不能写盘（Bun 模块加载中写文件会崩），待校准快照统一在这里落盘。
		flushOnExit();
	});
}

export default ompZh;
