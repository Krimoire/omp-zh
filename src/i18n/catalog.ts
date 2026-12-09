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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Catalog, emptyCatalog } from "./engine";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CATALOG_DIR = join(PACKAGE_ROOT, "catalog");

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

function readJson(path: string): Json | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : undefined;
	} catch {
		return undefined;
	}
}

function isPlainObject(value: unknown): value is Json {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function pairs(input: unknown, file: string, field: string, warn: (msg: string) => void): Array<[string, string]> {
	if (!Array.isArray(input)) return [];
	const out: Array<[string, string]> = [];
	for (const pair of input) {
		if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
			warn(`[omp-zh] ${file}: ${field} 条目格式错误，已跳过：${JSON.stringify(pair)}`);
			continue;
		}
		out.push([pair[0], pair[1]]);
	}
	return out;
}

function addSetting(catalog: Catalog, id: string, entry: unknown): void {
	if (!isPlainObject(entry)) return;
	const target = catalog.settings[id] ?? {};
	if (typeof entry.label === "string" && entry.label.length > 0) target.label = entry.label;
	if (typeof entry.description === "string" && entry.description.length > 0) target.description = entry.description;
	catalog.settings[id] = target;
}

function addStrings(catalog: Catalog, section: "exact" | "options" | "groups" | "commands", entries: Json): void {
	for (const [en, zh] of Object.entries(entries)) {
		if (typeof zh === "string" && zh.length > 0) catalog[section][en] = zh;
	}
}

function absorb(catalog: Catalog, file: string, data: Json, shard: string, warn: (msg: string) => void): void {
	const direct = BY_FILE[shard];
	for (const [key, value] of Object.entries(data)) {
		if (SECTIONS[key]) {
			if (key === "prefix" || key === "regex" || key === "span") {
				catalog[key].push(...pairs(value, file, key, warn));
				continue;
			}
			if (!isPlainObject(value)) continue;
			if (key === "settings") {
				for (const [id, entry] of Object.entries(value)) addSetting(catalog, id, entry);
			} else if (key === "exact" || key === "options" || key === "groups" || key === "commands") {
				addStrings(catalog, key, value);
			}
			continue;
		}
		// 直挂写法：按分片类型解释。
		if (!direct) continue;
		if (direct === "settings") addSetting(catalog, key, value);
		else if (typeof value === "string" && value.length > 0) catalog[direct][key] = value;
	}
}

export interface LoadedCatalog {
	catalog: Catalog;
	files: string[];
	/** 加载过程中被跳过的坏文件/坏条目说明。 */
	warnings: string[];
}

export function loadCatalog(dir = CATALOG_DIR, warn: (msg: string) => void = console.warn): LoadedCatalog {
	const catalog = emptyCatalog();
	const warnings: string[] = [];
	const files: string[] = [];
	const report = (msg: string) => {
		warnings.push(msg);
		warn(msg);
	};

	let names: string[] = [];
	try {
		names = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".json")).sort() : [];
	} catch {
		names = [];
	}

	for (const name of names) {
		const path = join(dir, name);
		const data = readJson(path);
		if (!data) {
			report(`[omp-zh] ${name}：无法解析，已跳过`);
			continue;
		}
		absorb(catalog, name, data, name.slice(0, -".json".length), report);
		files.push(path);
	}
	return { catalog, files, warnings };
}
