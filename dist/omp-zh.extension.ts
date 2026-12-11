// 由 scripts/build.ts 生成，请勿手改。源文件：src/（10 个模块）。
// 宿主只重写扩展入口里的裸包名，所以全部 @oh-my-pi/* 与 node:* import 都集中在这里。
import { existsSync, readdirSync, readFileSync, appendFileSync, mkdirSync, writeFileSync } from "node:fs";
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
}

/** ANSI / OSC 转义序列（含光标控制、超链接）。 */
const ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const WORD = /[A-Za-z0-9]/;

function emptyCatalog(): Catalog {
	return { exact: {}, prefix: [], regex: [], span: [], settings: {}, options: {}, groups: {}, commands: {} };
}

function stripAnsi(text: string): string {
	return text.replace(ESCAPE, "");
}

/** 是否含可翻译的拉丁字母（纯符号、纯数字、纯中文都直接跳过）。 */
const LATIN = /[A-Za-z]/;

interface Compiled {
	exact: Map<string, string>;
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

	constructor(catalog: Catalog = emptyCatalog(), cacheSize = DEFAULT_CACHE_SIZE) {
		this.#catalog = catalog;
		this.#compiled = compile(catalog);
		this.#limit = Math.max(0, cacheSize);
	}

	get catalog(): Catalog {
		return this.#catalog;
	}

	/** 换词表（热重载用），清空全部缓存。 */
	replace(catalog: Catalog): void {
		this.#catalog = catalog;
		this.#compiled = compile(catalog);
		this.#cache.clear();
		this.#spanCache.clear();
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
		const { exact, prefix, regex } = this.#compiled;

		const direct = exact.get(text);
		if (direct !== undefined) return direct;

		const trimmed = text.trim();
		if (trimmed !== text) {
			const inner = exact.get(trimmed);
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

	/** 设置项翻译：命中返回部分字段。 */
	setting(id: string): { label?: string; description?: string } | undefined {
		return this.#catalog.settings[id];
	}

	option(label: string): string | undefined {
		return this.#catalog.options[label];
	}

	group(name: string): string | undefined {
		return this.#catalog.groups[name];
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
	target: Record<string, unknown>;
	key: string;
	descriptor: PropertyDescriptor | undefined;
}

type PatchOutcome = { ok: true; snapshot: PropertySnapshot } | { ok: false; reason: string };

function snapshotProperty(target: object, key: string): PropertySnapshot {
	return { target: target as Record<string, unknown>, key, descriptor: Object.getOwnPropertyDescriptor(target, key) };
}

/**
 * 改写一个属性。失败时返回具体原因（不可写 / 不可配置 / 对象不可扩展 / defineProperty 抛错），
 * 调用方必须把原因记进诊断，不得静默跳过。
 */
function patchProperty(target: object, key: string, value: unknown): PatchOutcome {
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
			value,
			configurable: descriptor?.configurable ?? true,
			enumerable: descriptor?.enumerable ?? true,
			writable: descriptor ? ("value" in descriptor ? descriptor.writable : true) : true,
		});
		return { ok: true, snapshot };
	} catch (error) {
		return { ok: false, reason: `defineProperty 抛错：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 按快照原样还原（值、可写性、可配置性、可枚举性）；原本不存在的属性删掉。失败返回原因。 */
function restoreProperty(snapshot: PropertySnapshot): string | undefined {
	try {
		if (snapshot.descriptor) Object.defineProperty(snapshot.target, snapshot.key, snapshot.descriptor);
		else delete snapshot.target[snapshot.key];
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
	snapshotFile: string;
	missing: string[];
	/** 失败时的完整说明；成功为空。 */
	error?: string;
}

const PACKAGE_ROOT = resolveLayout(import.meta.url).packageRoot;
const CATALOG_DIR = join(PACKAGE_ROOT, "catalog");
const SNAPSHOT_FILE = join(PACKAGE_ROOT, "scripts/snapshot-19.4.9.json");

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
	const snapshotFile = join(packageRoot, "scripts/snapshot-19.4.9.json");
	const missing: string[] = [];
	if (!catalogDir) missing.push(...[...new Set(candidates.map(dir => join(dir, "catalog")))]);
	if (options.needSnapshot !== false && !existsSync(snapshotFile)) missing.push(snapshotFile);
	return {
		ok: missing.length === 0,
		loadUrl,
		path: sourcePath,
		entry: base,
		dirname: here,
		candidates,
		packageRoot,
		catalogDir: catalogDir ?? join(packageRoot, "catalog"),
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
		names = readdirSync(dir).filter(name => name.endsWith(".json")).sort();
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
		absorb(catalog, path, result.data, name.slice(0, -".json".length), report);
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
 * 检查四件事，任何不一致都作为 error 上报，不静默：
 *  1. 静态 import 的宿主子路径是否可用（`config/registry`、`config/settings-defs`、
 *     `slash-commands/builtin-registry`、根包 `getAgentDir`）；
 *  2. 上游清单条数与 `scripts/snapshot-19.4.9.json` 是否一致（设置项、命令、子命令、TAB_GROUPS 分组、标签页）；
 *  3. 词表里的 key 是否仍在上游清单里（孤儿词条）；
 *  4. 上游清单里哪些 key 没有词条（缺失词条）。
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

interface DoctorReport {
	/** 每项检查一行；false 即报警。 */
	checks: CountCheck[];
	orphans: OrphanReport[];
	missing: OrphanReport[];
	/** 上游各清单的实际条数。 */
	upstream: { settings: number; commands: number; subcommands: number; groups: number; tabs: number };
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
}

const SNAPSHOT_PATH = SNAPSHOT_FILE;

/** 上游清单；由 index.ts 从宿主模块取出后传入，doctor 本身不依赖宿主包（便于测试）。 */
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
}

interface SnapshotShape {
	settings?: Array<{ id?: unknown }>;
	commands?: Array<{ name?: unknown; subcommands?: Array<{ name?: unknown }> }>;
	tabs?: { pages?: unknown[]; groups?: Record<string, unknown[]> };
}

let cachedSnapshot: SnapshotCounts | undefined;

/** 读快照；缺失或损坏时返回 undefined 并给出原因。 */
function loadSnapshot(diagnostics?: Diagnostics, path = SNAPSHOT_PATH): { counts?: SnapshotCounts; error?: string } {
	if (cachedSnapshot) return { counts: cachedSnapshot };
	if (!existsSync(path)) {
		const error = `快照不存在：${path}`;
		diagnostics?.error({ area: "doctor", field: "snapshot", key: path, reason: error });
		return { error };
	}
	let parsed: SnapshotShape;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8")) as SnapshotShape;
	} catch (error) {
		const reason = `快照解析失败：${error instanceof Error ? error.message : String(error)}`;
		diagnostics?.error({ area: "doctor", field: "snapshot", key: path, reason });
		return { error: reason };
	}

	const settingIds = new Set<string>();
	const withUi: string[] = [];
	for (const setting of parsed.settings ?? []) {
		if (typeof setting.id !== "string") continue;
		settingIds.add(setting.id);
		const candidate = setting as { label?: unknown; description?: unknown };
		if (candidate.label || candidate.description) withUi.push(setting.id);
	}
	const commandKeys = new Set<string>();
	let subcommands = 0;
	for (const command of parsed.commands ?? []) {
		if (typeof command.name !== "string") continue;
		commandKeys.add(command.name);
		for (const sub of command.subcommands ?? []) {
			if (typeof sub.name !== "string") continue;
			commandKeys.add(`${command.name}:${sub.name}`);
			subcommands++;
		}
	}
	const groupNames = new Set<string>();
	for (const list of Object.values(parsed.tabs?.groups ?? {})) {
		if (!Array.isArray(list)) continue;
		for (const group of list) if (typeof group === "string") groupNames.add(group);
	}

	cachedSnapshot = {
		// 设置项只收带 label/description 的（词表也只覆盖这批）。
		settings: withUi.length,
		commands: (parsed.commands ?? []).length,
		subcommands,
		groups: groupNames.size,
		tabs: Array.isArray(parsed.tabs?.pages) ? parsed.tabs.pages.length : 0,
		settingIds: new Set(withUi),
		commandKeys,
		groupNames,
	};
	return { counts: cachedSnapshot };
}

/** 测试用：清掉快照缓存，便于换一份快照重跑。 */
function resetSnapshotCache(): void {
	cachedSnapshot = undefined;
}

function countCheck(label: string, expected: number, actual: number, sample: string[]): CountCheck {
	return { label, expected, actual, ok: expected === actual, sample: sample.slice(0, 10) };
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

	const { counts, error } = loadSnapshot(diagnostics);
	const checks: CountCheck[] = [];
	const orphans: OrphanReport[] = [];
	const missing: OrphanReport[] = [];

	const compare = (label: string, expected: number | undefined, actualCount: number, sample: string[]) => {
		if (expected === undefined) {
			checks.push({ label, expected: -1, actual: actualCount, ok: false, sample: [error ?? "无快照"] });
			return;
		}
		const check = countCheck(label, expected, actualCount, sample);
		checks.push(check);
		if (!check.ok) {
			diagnostics.error({
				area: "doctor",
				field: label,
				reason: `条数与快照不一致：预期 ${expected} / 实际 ${actualCount}；差集示例：${check.sample.join(", ") || "（无）"}`,
			});
		}
	};

	compare("settings.ui 条目", counts?.settings, actual.settings, diff(upstream.uiSettingIds, counts?.settingIds ?? new Set()));
	compare(
		"BUILTIN_SLASH_COMMANDS_INTERNAL 命令",
		counts?.commands,
		actual.commands,
		diff(upstream.commandNames, counts?.commandKeys ?? new Set()),
	);
	compare("子命令", counts?.subcommands, actual.subcommands, diff(upstream.subNames, counts?.commandKeys ?? new Set()));
	compare("TAB_GROUPS 分组", counts?.groups, actual.groups, diff(upstream.groups, counts?.groupNames ?? new Set()));
	compare("SETTING_TABS 标签页", counts?.tabs, actual.tabs, []);

	// 孤儿词条：词表里有、上游清单里没有。
	const liveSettingIds = new Set([...upstream.settingIds, ...upstream.uiSettingIds]);
	const settingOrphans = Object.keys(catalog.settings).filter(id => !counts?.settingIds.has(id) && !liveSettingIds.has(id));
	const commandOrphans = Object.keys(catalog.commands).filter(key => !counts?.commandKeys.has(key));
	const liveGroups = new Set(upstream.groups);
	const groupOrphans = Object.keys(catalog.groups).filter(name => !counts?.groupNames.has(name) && !liveGroups.has(name));
	if (settingOrphans.length > 0) orphans.push({ area: "settings", keys: settingOrphans });
	if (commandOrphans.length > 0) orphans.push({ area: "commands", keys: commandOrphans });
	if (groupOrphans.length > 0) orphans.push({ area: "groups", keys: groupOrphans });
	for (const orphan of orphans) {
		diagnostics.error({
			area: "doctor",
			field: "孤儿词条",
			key: orphan.area,
			reason: `词表里有 ${orphan.keys.length} 个上游不存在的 key：${orphan.keys.slice(0, 10).join(", ")}`,
		});
	}

	// 缺失词条：上游有、词表没有。
	const missingSettings = [...(counts?.settingIds ?? [])].filter(id => !catalog.settings[id]);
	const missingCommands = [...(counts?.commandKeys ?? [])].filter(key => !catalog.commands[key]);
	const missingGroups = [...(counts?.groupNames ?? [])].filter(name => !catalog.groups[name]);
	if (missingSettings.length > 0) missing.push({ area: "settings", keys: missingSettings.sort() });
	if (missingCommands.length > 0) missing.push({ area: "commands", keys: missingCommands.sort() });
	if (missingGroups.length > 0) missing.push({ area: "groups", keys: missingGroups.sort() });
	for (const gap of missing) {
		diagnostics.warning({
			area: "doctor",
			field: "缺失词条",
			key: gap.area,
			reason: `上游有 ${gap.keys.length} 个 key 没有词条：${gap.keys.slice(0, 10).join(", ")}`,
		});
	}

	return { checks, orphans, missing, upstream: actual };
}

/** 供 `/zh-cn doctor` 的文本输出。 */
function formatDoctor(report: DoctorReport): string {
	const lines: string[] = ["【自检】"];
	for (const check of report.checks) {
		const mark = check.ok ? "✓" : "✗";
		const expected = check.expected < 0 ? "无快照" : String(check.expected);
		lines.push(`  ${mark} ${check.label}：预期 ${expected} / 实际 ${check.actual}`);
		if (!check.ok && check.sample.length > 0) lines.push(`      差集：${check.sample.join(", ")}`);
	}
	if (report.orphans.length === 0) lines.push("  ✓ 孤儿词条：无");
	else {
		for (const orphan of report.orphans) {
			lines.push(`  ✗ 孤儿词条 ${orphan.area}：${orphan.keys.length} 条`);
			for (const key of orphan.keys.slice(0, 20)) lines.push(`      - ${key}`);
			if (orphan.keys.length > 20) lines.push(`      … 其余 ${orphan.keys.length - 20} 条`);
		}
	}
	if (report.missing.length === 0) lines.push("  ✓ 缺失词条：无");
	else {
		for (const gap of report.missing) {
			lines.push(`  ! 缺失词条 ${gap.area}：${gap.keys.length} 条`);
			for (const key of gap.keys.slice(0, 20)) lines.push(`      - ${key}`);
			if (gap.keys.length > 20) lines.push(`      … 其余 ${gap.keys.length - 20} 条`);
		}
	}
	return lines.join("\n");
}

// ── patches/chrome.ts ──
/**
 * 界面文案（chrome 面）。
 *
 * 19.4.9 已无 `Text` 类可包，宿主也没有导出“对话框文案”的公共渲染钩子，因此本面只覆盖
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

/** 只翻译说明类字段，永远不动 value / label / icon，否则补全会错位。 */
function translateCompletionItem<T extends CompletionItem>(translator: Translator, item: T): T {
	const keys = ["description", "nativeDetail", "hint", "state"] as const;
	let next: T | undefined;
	for (const key of keys) {
		const value = item[key];
		if (typeof value !== "string" || value.length === 0) continue;
		const zh = translator.text(value);
		if (zh === value) continue;
		next ??= { ...item };
		next[key] = zh as T[typeof key];
	}
	return next ?? item;
}

/**
 * 宿主的“参数补全器”形状：输入参数前缀，同步返回候选或 null。
 *
 * 只挂在 `pi.registerCommand` 的 `getArgumentCompletions` 上。19.4.9 的 composer 会带着命令对象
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
			return { ...result, items: items.map(item => (item && typeof item === "object" ? translateCompletionItem(translator, item) : item)) };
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
			? values.map(value => ({ value: `${name} ${value}`, label: value, description: sub.description }))
			: null;
	}
	const matched = SUBCOMMANDS.filter(item => item.name.startsWith(name));
	return matched.length > 0
		? matched.map(item => ({ value: item.name, label: item.name, description: item.description }))
		: null;
}

/** 帮助文本。 */
function helpText(): string {
	const rows = SUBCOMMANDS.map(item => {
		const values = item.values && item.values.length > 0 ? ` <${item.values.join("|")}>` : "";
		return { name: item.name, group: item.group, head: `${item.name}${values}`, description: item.description };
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

/** 给宿主 `registerCommand` 用的 `getArgumentCompletions`。 */
function commandCompleter(): InputHook {
	return (text: string): Candidate[] | null => completeArguments(text);
}

// ── patches/commands.ts ──
/**
 * 斜杠命令说明汉化。
 *
 * `BUILTIN_SLASH_COMMANDS_INTERNAL` 里的 spec 被 `BUILTIN_SLASH_COMMAND_DEFS` 的 getter
 * 实时读取，改写 `description` / `subcommands[].description` 后 `/help`、补全与 ACP 同步变中文。
 * 动态描述（`getTuiAutocompleteDescription(runtime)`）包一层，只翻译它返回的字符串。
 *
 * 命令名、`value`、`icon`、`usage` 一律不动；每处改写失败都记具体命令名 + 字段。
 */


interface CommandSpec {
	name?: unknown;
	description?: unknown;
	subcommands?: unknown;
	getTuiAutocompleteDescription?: unknown;
}

/** 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 specs() 返回空数组。 */
const registry = slashMod as unknown as { BUILTIN_SLASH_COMMANDS_INTERNAL?: unknown };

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

class CommandsPatch {
	#restores: PropertySnapshot[] = [];
	#applied = false;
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

	/** 上游命令清单（含子命令），供 doctor 比对孤儿/缺失词条。 */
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

	apply(translator: Translator, diagnostics: Diagnostics): CommandsStats {
		if (this.#applied) return this.stats;
		if (!this.available) {
			const reason = "BUILTIN_SLASH_COMMANDS_INTERNAL 不可用（空数组或未导出）";
			diagnostics.error({ area: "commands", symbol: "slash-commands/builtin-registry", field: "BUILTIN_SLASH_COMMANDS_INTERNAL", reason });
			throw new Error(reason);
		}
		const stats = EMPTY_STATS();
		const restores: PropertySnapshot[] = [];
		const set = (target: object, key: string, field: string, value: unknown, ownerKey: string): boolean => {
			const outcome = patchProperty(target, key, value);
			if (outcome.ok) {
				restores.push(outcome.snapshot);
				return true;
			}
			stats.failed.push({ key: ownerKey, field, reason: outcome.reason });
			diagnostics.error({ area: "commands", symbol: "slash-commands/builtin-registry", key: ownerKey, field, reason: outcome.reason });
			return false;
		};

		for (const spec of specs()) {
			const name = typeof spec.name === "string" ? spec.name : undefined;
			if (!name) {
				stats.skipped++;
				diagnostics.warning({ area: "commands", field: "name", reason: "命令 spec 没有字符串 name，已跳过" });
				continue;
			}
			const zh = translator.command(name);
			if (zh && typeof spec.description === "string" && spec.description !== zh) {
				if (set(spec, "description", "description", zh, name)) stats.commands++;
			}

			if (Array.isArray(spec.subcommands)) {
				for (const raw of spec.subcommands) {
					if (!raw || typeof raw !== "object") {
						stats.skipped++;
						diagnostics.warning({ area: "commands", key: name, field: "subcommands[]", reason: "子命令不是对象，已跳过" });
						continue;
					}
					const sub = raw as { name?: unknown; description?: unknown };
					if (typeof sub.name !== "string") continue;
					const subKey = `${name}:${sub.name}`;
					if (typeof sub.description !== "string") continue;
					const subZh = translator.command(name, sub.name);
					if (subZh && subZh !== sub.description && set(sub, "description", "subcommands[].description", subZh, subKey)) {
						stats.subcommands++;
					}
				}
			}

			// 动态描述：保持原函数签名与 this，只翻译返回值里的字符串。
			const original = spec.getTuiAutocompleteDescription;
			if (typeof original === "function") {
				const wrapped = function (this: unknown, ...args: unknown[]): unknown {
					const value = (original as (...a: unknown[]) => unknown).apply(this, args);
					return typeof value === "string" ? translator.text(value) : value;
				};
				if (set(spec, "getTuiAutocompleteDescription", "getTuiAutocompleteDescription", wrapped, name)) stats.dynamic++;
			}
		}

		this.#restores = restores;
		this.#stats = stats;
		this.#applied = true;
		return this.stats;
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
		this.#applied = false;
		this.#stats = EMPTY_STATS();
	}
}

// ── patches/settings.ts ──
/**
 * 设置面板汉化。
 *
 * 入口：`config/__patches_settings_registry` 的 `all()`（`setting.ui` 是渲染层按引用读取的活元数据对象）
 * 与 `config/settings-defs` 的 `TAB_GROUPS`（分组排序用）。
 *
 * 分组必须**成对**改：`ui.group` 与 `TAB_GROUPS[tab]` 里的同名元素同时替换，否则
 * `getSettingsForTab` 用 `order.indexOf(group)` 排序会得到 -1，分组顺序错乱。
 *
 * 每处改写都保存属性描述符快照；失败时记录具体 key + 字段 + 原因，不静默跳过。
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
const defs = defsMod as unknown as { TAB_GROUPS?: Record<string, unknown>; SETTING_TABS?: unknown };

interface __patches_settings_FaceFailure {
	key: string;
	field: string;
	reason: string;
}

interface SettingsStats {
	/** 改写的设置项条目数（label 或 description 命中）。 */
	settings: number;
	/** 改写的选项标签/说明数。 */
	options: number;
	/** 改写的 ui.group 数。 */
	groups: number;
	/** 改写的 TAB_GROUPS 分组标题数。 */
	groupTitles: number;
	skipped: number;
	failed: __patches_settings_FaceFailure[];
}

const __patches_settings_EMPTY_STATS = (): SettingsStats => ({ settings: 0, options: 0, groups: 0, groupTitles: 0, skipped: 0, failed: [] });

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

	/** 上游清单（用于 doctor 比对）：全部设置项 id、去重分组标题、标签页顺序。 */
	static upstream(): { settingIds: string[]; groups: string[]; tabs: string[] } {
		const settingIds: string[] = [];
		for (const setting of typeof __patches_settings_registry.all === "function" ? __patches_settings_registry.all() : []) {
			if (typeof setting.id === "string") settingIds.push(setting.id);
		}
		const groups: string[] = [];
		const seen = new Set<string>();
		for (const list of Object.values(defs.TAB_GROUPS ?? {})) {
			if (!Array.isArray(list)) continue;
			for (const group of list) {
				if (typeof group !== "string" || seen.has(group)) continue;
				seen.add(group);
				groups.push(group);
			}
		}
		const tabs = Array.isArray(defs.SETTING_TABS) ? (defs.SETTING_TABS as unknown[]).filter((tab): tab is string => typeof tab === "string") : [];
		return { settingIds, groups, tabs };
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

	apply(translator: Translator, diagnostics: Diagnostics): SettingsStats {
		if (this.#applied) return this.stats;
		if (!this.available) {
			const reason = "config/__patches_settings_registry 未导出 all()";
			diagnostics.error({ area: "settings", symbol: "config/__patches_settings_registry", field: "all", reason });
			throw new Error(reason);
		}
		const stats = __patches_settings_EMPTY_STATS();
		const restores: PropertySnapshot[] = [];
		const set = (target: object, key: string, field: string, value: unknown, ownerKey: string): boolean => {
			const outcome = patchProperty(target, key, value);
			if (outcome.ok) {
				restores.push(outcome.snapshot);
				return true;
			}
			stats.failed.push({ key: ownerKey, field, reason: outcome.reason });
			diagnostics.error({ area: "settings", symbol: "setting.ui", key: ownerKey, field, reason: outcome.reason });
			return false;
		};

		const settings = __patches_settings_registry.all?.() ?? [];
		for (const setting of settings) {
			const ui = setting.ui;
			if (!ui || typeof ui !== "object") continue;
			const id = typeof setting.id === "string" ? setting.id : "(unknown)";
			const entry = typeof setting.id === "string" ? translator.setting(setting.id) : undefined;

			let changed = false;
			if (entry?.label && typeof ui.label === "string" && ui.label !== entry.label) {
				changed = set(ui, "label", "ui.label", entry.label, id) || changed;
			}
			if (entry?.description && typeof ui.description === "string" && ui.description !== entry.description) {
				changed = set(ui, "description", "ui.description", entry.description, id) || changed;
			}
			if (changed) stats.settings++;

			if (typeof ui.warning === "string" && ui.warning.length > 0) {
				const warning = translator.text(ui.warning);
				if (warning !== ui.warning) set(ui, "warning", "ui.warning", warning, id);
			}

			if (typeof ui.group === "string") {
				const group = translator.group(ui.group);
				if (group && group !== ui.group && set(ui, "group", "ui.group", group, id)) stats.groups++;
			}

			if (Array.isArray(ui.options)) {
				ui.options.forEach((option, index) => {
					if (!option || typeof option !== "object") {
						stats.skipped++;
						diagnostics.warning({ area: "settings", key: id, field: `ui.options[${index}]`, reason: "选项不是对象，已跳过" });
						return;
					}
					const item = option as Record<string, unknown>;
					if (typeof item.label === "string") {
						const zh = translator.option(item.label);
						if (zh && zh !== item.label && set(item, "label", `ui.options[${index}].label`, zh, id)) stats.options++;
					}
					if (typeof item.description === "string") {
						const zh = translator.text(item.description);
						if (zh !== item.description && set(item, "description", `ui.options[${index}].description`, zh, id)) stats.options++;
					}
				});
			}
		}

		// 成对改 TAB_GROUPS：与 ui.group 使用同一张分组词表，保证排序索引仍然命中。
		const groups = defs.TAB_GROUPS;
		if (!groups || typeof groups !== "object") {
			diagnostics.error({
				area: "settings",
				symbol: "config/settings-defs",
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
					const zh = translator.group(en);
					if (!zh || zh === en) continue;
					if (set(list, String(i), `TAB_GROUPS.${tab}[${i}]`, zh, en)) stats.groupTitles++;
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
 * omp-zh —— oh-my-pi 19.4.9 简体中文汉化扩展。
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



interface ExtensionContextLike {
	ui?: UiLike;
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

/** 读取上游清单（供 doctor 与 status 比对）。 */
function refreshUpstream(): void {
	const settings = SettingsPatch.upstream();
	runtime.upstream = {
		settingIds: settings.settingIds,
		uiSettingIds: SettingsPatch.upstreamUiIds(),
		groups: settings.groups,
		tabs: settings.tabs,
		commandNames: CommandsPatch.upstream().names,
		subNames: CommandsPatch.upstream().subNames,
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
function applyFace(name: "settings" | "commands", fn: () => void): void {
	runtime.diagnostics.clear(name);
	try {
		fn();
		const failed = name === "settings" ? runtime.settings.stats.failed : runtime.commands.stats.failed;
		runtime.faces[name] = failed.length === 0 ? { ok: true } : { ok: false, error: `${failed.length} 处改写失败` };
	} catch (error) {
		runtime.faces[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function applyAll(): void {
	revertFaces();
	if (scopeIncludes(runtime.config, "settings")) applyFace("settings", () => runtime.settings.apply(runtime.translator, runtime.diagnostics));
	if (scopeIncludes(runtime.config, "commands")) applyFace("commands", () => runtime.commands.apply(runtime.translator, runtime.diagnostics));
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
		add.call(ui, createCompletionFactory(runtime.translator, () => scopeIncludes(runtime.config, "commands")));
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
	return `条目 ${s.settings}，选项 ${s.options}，分组 ${s.groups}/${s.groupTitles}，失败 ${s.failed.length}`;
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
		`  commands: applied=${runtime.commands.applied} rewritten=${runtime.commands.stats.commands + runtime.commands.stats.subcommands} skipped=${runtime.commands.stats.skipped} failed=${runtime.commands.stats.failed.length}`,
		...runtime.commands.stats.failed.slice(0, 20).map(f => `      ✗ ${f.key} ${f.field}：${f.reason}`),
		`  chrome: active=${runtime.chrome.active} wrapped=${runtime.chrome.stats.wrapped}`,
		`  completion: ok=${runtime.faces.completion.ok}`,
		`  catalog: files=${runtime.files} entries=${stats.total}${runtime.layoutNote ? `\n      ${runtime.layoutNote}` : ""}`,
		formatDoctor(report),
		"【诊断】",
		runtime.diagnostics.items.length === 0 ? "  无" : formatDiagnostics(runtime.diagnostics.items, 40),
	];
	return lines.join("\n");
}

const HELP = helpText();

function persistConfig(): string {
	return writeConfig(runtime.configFile, runtime.config) ? "" : "（配置未能写入磁盘，仅本次会话生效）";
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
			message = HELP;
			break;
		default:
			level = "warning";
			message = `未知子命令：${action}\n${HELP}`;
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
	const agentDir = hostAgentDir();
	runtime.configFile = configPath(agentDir);
	runtime.missingLog = join(dirname(runtime.configFile), "omp-zh-missing.log");
	runtime.config = readConfig(runtime.configFile);

	// 加载期只注册与纯对象改写：不调用任何 session 运行时动作。
	refreshUpstream();
	checkHost();
	refreshCatalog();
	const layout = verifyLayout(pi);
	loadSnapshot(runtime.diagnostics);
	pi.logger?.info?.(
		`[omp-zh] catalog files=${runtime.files} entries=${runtime.translator.stats.total} root=${layout.packageRoot} catalog=${layout.catalogDir} issues=${runtime.diagnostics.items.filter(item => item.area === "catalog").length}`,
	);
	if (runtime.config.enabled) applyAll();

	const description = "中文界面开关：状态、启停、范围、热重载、缺词收集与自检";
	// 补全器必须挂在注册项上：composer 只从命令对象取 `getArgumentCompletions`，
	// 扩展的 autocomplete provider 只在命令名层被询问，管不到参数。
	pi.registerCommand("zh-cn", { description, getArgumentCompletions: commandCompleter(), handler: handleCommand });
	pi.registerCommand("zhcn", {
		description: "中文界面开关（/zh-cn 的简写）",
		getArgumentCompletions: commandCompleter(),
		handler: handleCommand,
	});

	pi.on("session_start", (_event, ctx) => {
		refreshUpstream();
		checkHost();
		loadSnapshot(runtime.diagnostics);
		installChrome(ctx);
		installCompletion(ctx);
		if (runtime.config.enabled && scopeIncludes(runtime.config, "settings") && !runtime.settings.applied) {
			applyFace("settings", () => runtime.settings.apply(runtime.translator, runtime.diagnostics));
		}
		if (runtime.config.enabled && scopeIncludes(runtime.config, "commands") && !runtime.commands.applied) {
			applyFace("commands", () => runtime.commands.apply(runtime.translator, runtime.diagnostics));
		}
		runDoctor(runtime.catalog, runtime.diagnostics, runtime.upstream);
		if (runtime.announced) return;
		runtime.announced = true;
		const stats = runtime.translator.stats;
		const text = runtime.config.enabled
			? `omp-zh：中文界面已启用（词表 ${stats.total} 条）。输入 /zh-cn help 查看用法。`
			: "omp-zh：当前为英文界面。输入 /zh-cn on 启用中文。";
		ctx?.ui?.notify?.(text, runtime.config.enabled ? "info" : "warning");
		if (runtime.diagnostics.errors > 0) {
			ctx?.ui?.notify(
				`omp-zh 自检发现 ${runtime.diagnostics.errors} 个错误：\n${formatDiagnostics(
					runtime.diagnostics.items.filter(item => item.level === "error"),
					5,
				)}\n输入 /zh-cn doctor 查看全量。`,
				"error",
			);
		}
	});

	pi.on("session_shutdown", () => {
		// 进程可能被复用：保留补丁，只清渲染缓存。
		runtime.translator.replace(runtime.catalog);
	});
}

export default ompZh;
