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

export interface Catalog {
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

export function emptyCatalog(): Catalog {
	return { exact: {}, prefix: [], regex: [], span: [], settings: {}, options: {}, groups: {}, commands: {} };
}

export function stripAnsi(text: string): string {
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

export const DEFAULT_CACHE_SIZE = 2048;

export class Translator {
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
export function boundaryOk(text: string, index: number, en: string): boolean {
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
export function visibleSpan(line: string): [number, number] {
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
export interface PropertySnapshot {
	target: Record<string, unknown>;
	key: string;
	descriptor: PropertyDescriptor | undefined;
}

export type PatchOutcome = { ok: true; snapshot: PropertySnapshot } | { ok: false; reason: string };

export function snapshotProperty(target: object, key: string): PropertySnapshot {
	return { target: target as Record<string, unknown>, key, descriptor: Object.getOwnPropertyDescriptor(target, key) };
}

/**
 * 改写一个属性。失败时返回具体原因（不可写 / 不可配置 / 对象不可扩展 / defineProperty 抛错），
 * 调用方必须把原因记进诊断，不得静默跳过。
 */
export function patchProperty(target: object, key: string, value: unknown): PatchOutcome {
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
export function restoreProperty(snapshot: PropertySnapshot): string | undefined {
	try {
		if (snapshot.descriptor) Object.defineProperty(snapshot.target, snapshot.key, snapshot.descriptor);
		else delete snapshot.target[snapshot.key];
		return undefined;
	} catch (error) {
		return `还原失败：${error instanceof Error ? error.message : String(error)}`;
	}
}
