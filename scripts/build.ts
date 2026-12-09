/**
 * 把 src/ 内联成单一扩展入口 `dist/omp-zh.extension.ts`。
 *
 * 为什么需要：omp 19.4.9 只重写**扩展入口模块**里的裸包名（宿主 Bun onLoad 钩子），
 * import 进来的其它文件（无论同目录相对路径还是跨目录绝对路径）里的
 * `@oh-my-pi/pi-coding-agent` 会报 `ResolveMessage: Cannot find package`（实测见 README）。
 * 把全部宿主 import 提升到入口顶层，即可让宿主解析。
 *
 * 语义保守：
 *  - 深度优先按 import 顺序展开 `.ts` 相对依赖；每个模块只内联一次（等同 ES 模块求值一次）。
 *  - 宿主包（`@...`）与 `node:` 内建一律原样保留在入口顶层，顺序即首次出现顺序。
 *  - 命名冲突时给后出现的绑定加 `__<模块>_` 前缀，并同步改写该模块体内的标识符引用。
 *  - 不注入任何绝对路径：`import.meta.url` 原样保留，产物按自身位置（仓根下一级）推导仓库根。
 *  - 不支持 `export default`（入口由本脚本生成）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 本脚本自身在 scripts/ 下：不导入 src/ 的任何模块（否则会被内联进产物），按自身位置定位仓库。
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(PKG_ROOT, "src"); // 分模块源码目录，只用于内联与相对路径展示
const OUT_DIR = join(PKG_ROOT, "dist");
const OUT = join(OUT_DIR, "omp-zh.extension.ts");

interface HostImport {
	kind: "namespace" | "named" | "side";
	/** namespace 绑定名，或具名列表 `a, b as c`。 */
	names?: string;
	module: string;
}

function splitNames(list: string): string[] {
	return list
		.split(",")
		.map(name => name.trim())
		.filter(name => name && !name.startsWith("type "));
}

interface ModuleInfo {
	path: string;
	source: string;
	hostImports: HostImport[];
	deps: string[];
}

const IMPORT_RE =
	/^import\s+(?:(\*\s+as\s+[A-Za-z_$][\w$]*)|(type\s+)?\{([\s\S]*?)\})\s+from\s+(["'])([^"']+)\4\s*;?[ \t]*$/gm;

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(path));
		else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(path);
	}
	return out.sort();
}

function parse(path: string): ModuleInfo {
	const source = readFileSync(path, "utf8");
	const hostImports: HostImport[] = [];
	const deps: string[] = [];
	for (const match of source.matchAll(IMPORT_RE)) {
		const [, namespaceName, isType, specifiers, , spec] = match;
		if (isType) continue;
		if (spec.startsWith(".")) {
			const base = resolve(dirname(path), spec);
			deps.push(base.endsWith(".ts") ? base : `${base}.ts`);
			continue;
		}
		// `import type { … } from …` 在类型层，普通 stripTypeSpecifiers 会把它清空。
		if (/^\s*type(?:\s|\{|,)/.test(specifiers ?? "")) continue;
		if (namespaceName) hostImports.push({ kind: "namespace", names: namespaceName.replace(/^\*\s+as\s+/, "").trim(), module: spec });
		else if (specifiers !== undefined) hostImports.push({ kind: "named", names: stripTypeSpecifiers(specifiers), module: spec });
		else hostImports.push({ kind: "side", module: spec });
	}
	// 裸副作用 import 与 node: 导入分别处理。
	for (const match of source.matchAll(/^import\s+(["'])([^"']+)\1\s*;?[ \t]*$/gm)) {
		hostImports.push({ kind: "side", module: match[2] });
	}
	return { path, source, hostImports, deps };
}

function stripImports(source: string, drop: Set<string>): string {
	let out = source;
	out = out.replace(/^import\s+(?:type\s+)?[\s\S]*?from\s+(["'])([^"']+)\1\s*;?[ \t]*$/gm, (whole, _q: string, spec: string) =>
		drop.has(spec) ? "" : whole,
	);
	out = out.replace(/^import\s+(["'])([^"']+)\1\s*;?[ \t]*$/gm, (whole, _q: string, spec: string) => (drop.has(spec) ? "" : whole));
	return out
		.split("\n")
		.filter(line => !/^\s*import\s.*\sfrom\s/.test(line))
		.join("\n");
}

/** 非入口模块内联后不再需要 `export`：`export default` 会与入口重复，导出声明会因重名冲突。 */
function stripExports(source: string): string {
	return source
		.replace(/^export\s+default\s+function\s+([A-Za-z_$][\w$]*)/gm, "function $1")
		.replace(/^export\s+default\s+/gm, "const __default_export = ")
		.replace(/^export\s+(?=(?:const|let|var|function|class|async|interface|type|enum)\b)/gm, "");
}

/** 去掉 `type X` 与 `{ type X }` 这类只在类型层出现的名字；空串表示纯类型导入。 */
function stripTypeSpecifiers(specifiers: string): string {
	const names = splitNames(specifiers);
	const inner = names.filter(name => !/^\{\s*type\b/.test(name));
	return inner.join(", ");
}

function rewriteMetaImports(source: string): string {
	// 保留 import.meta.url：宿主加载时它就是 dist 入口文件的真实 URL（仓根下一级）。
	return source;
}

const modules = new Map<string, ModuleInfo>();
const order: string[] = [];

function visit(path: string): void {
	if (modules.has(path)) return;
	if (!existsSync(path)) throw new Error(`缺少依赖模块：${path}`);
	const info = parse(path);
	modules.set(path, info);
	for (const dep of info.deps) visit(dep);
	order.push(path);
}

const entry = join(SRC, "index.ts");
visit(entry);

const ENTRY_EXPORTS = new Set<string>();

// 收集所有模块的本地绑定名，检测冲突。
const bindingOwner = new Map<string, string>();
const renames = new Map<string, Map<string, string>>();
for (const path of order) {
	const info = modules.get(path)!;
	const local = new Map<string, string>();
	const moduleTag = relative(SRC, path).replace(/[\\/]/g, "_").replace(/\.ts$/, "").replace(/[^\w]/g, "_");
	for (const match of info.source.matchAll(/^(?:export\s+)?(?:const|let|var|function|class|interface|type)\s+([A-Za-z_$][\w$]*)/gm)) {
		const name = match[1];
		const owner = bindingOwner.get(name);
		if (name === "__hostWarning") throw new Error(`保留名冲突：${name}（${path}）`);
		if (owner && owner !== path) {
			const fresh = `__${moduleTag}_${name}`;
			local.set(name, fresh);
			bindingOwner.set(fresh, path);
		} else {
			bindingOwner.set(name, path);
		}
	}
	renames.set(path, local);
	if (path === entry) for (const name of bindingOwner.keys()) ENTRY_EXPORTS.add(name);
}

function renameIn(source: string, ...maps: Array<Map<string, string>>): string {
	let out = source;
	for (const local of maps) {
		for (const [from, to] of local) {
			const pattern = new RegExp(`\\b${from.replace(/\$/g, "\\$")}\\b`, "g");
			// 成员表达式直接替换；重命名用 $& 占位避免 `$` 被当成替换模式。
			out = out.replace(pattern, to.includes(".") ? () => to : to);
		}
	}
	return out;
}

// 内联后每个宿主模块只留一条顶层 import：namespace / 具名 / 副作用 三种绑定合并。
//  - 该模块在本入口内任意处出现过 namespace 导入 → 用 `import * as ns`，具名导入的引用改成 `ns.x`；
//  - 否则用 `import { x } from` 合并具名；只要有一条副作用导入就保留 `import "m"`。
const merged = new Map<string, { namespaces: string[]; named: Set<string>; required: boolean }>();
/** 每个模块体内要改写的本地绑定：原名 → 新名/成员表达式。 */
const bodyRenames = new Map<string, Map<string, string>>();
for (const path of order) {
	const local = bodyRenames.get(path) ?? new Map<string, string>();
	bodyRenames.set(path, local);
	for (const host of modules.get(path)!.hostImports) {
		const slot = merged.get(host.module) ?? { namespaces: [], named: new Set(), required: false };
		if (host.kind === "namespace") slot.namespaces.push(host.names ?? "ns");
		else if (host.kind === "named") {
			for (const raw of splitNames(host.names ?? "")) {
				const [name, alias] = raw.split(/\s+as\s+/).map(part => part.trim());
				slot.named.add(raw);
				if (alias) local.set(name, alias);
			}
		} else slot.required = true;
		merged.set(host.module, slot);
	}
}
const namespaceOf = new Map<string, string>();
for (const [spec, slot] of merged) if (slot.namespaces.length > 0) namespaceOf.set(spec, slot.namespaces[0]);
// 有 namespace 时，具名导入在体内改为成员引用。
for (const [spec, slot] of merged) {
	const ns = namespaceOf.get(spec);
	if (!ns) continue;
	for (const [path, local] of bodyRenames) {
		const info = modules.get(path)!;
		for (const host of info.hostImports) {
			if (host.kind !== "named" || host.module !== spec) continue;
			for (const raw of splitNames(host.names ?? "")) {
				const [name, alias] = raw.split(/\s+as\s+/).map(part => part.trim());
				local.set(alias ?? name, `${ns}.${name}`);
				slot.named.delete(raw);
			}
		}
	}
}

const hasEntryFileURL = order.some(path => /import\.meta\.url/.test(modules.get(path)!.source));
const chunks: string[] = [];
chunks.push(`// 由 scripts/build.ts 生成，请勿手改。源文件：src/（${order.length} 个模块）。`);
chunks.push(`// 宿主只重写扩展入口里的裸包名，所以全部 @oh-my-pi/* 与 node:* import 都集中在这里。`);
// 不注入任何绝对路径：catalog.ts 的 `dirname(fileURLToPath(import.meta.url))` 原样保留。
// 源码里它在 src/i18n/ 下，`..` 只到 src —— 因此源码加载只支持经由构建产物（见 README）。
// dist 入口在仓根下一级，`resolve(dirname(fileURLToPath(import.meta.url)), "..")` 即仓根。
for (const [spec, slot] of merged) {
	if (slot.namespaces.length > 0) chunks.push(`import * as ${slot.namespaces[0]} from ${JSON.stringify(spec)};`);
	else if (slot.named.size > 0) chunks.push(`import { ${[...slot.named].join(", ")} } from ${JSON.stringify(spec)};`);
	if (slot.required && /@oh-my-pi/.test(spec) && !spec.endsWith("@oh-my-pi/pi-coding-agent")) chunks.push(`import ${JSON.stringify(spec)};`);
}

if (!hasEntryFileURL) throw new Error("catalog.ts 不再用 import.meta.url 推导目录，检查 rewriteMetaImports");

for (const path of order) {
	const info = modules.get(path)!;
	const keep = new Set(info.hostImports.map(host => host.module));
	// 非入口模块的导出收成模块私有：内联后同名的 `export` 会重复声明。
	const source = path === entry ? info.source.replace(/^export\s+default\s+/gm, "") : stripExports(info.source);
	const body = renameIn(rewriteMetaImports(stripImports(source, keep)), renames.get(path)!, bodyRenames.get(path)!);
	chunks.push(`\n// ── ${relative(SRC, path)} ──`);
	chunks.push(body.trim());
}

const entryInfo = modules.get(entry)!;
const defaultMatch = /export\s+default\s+function\s+([A-Za-z_$][\w$]*)/.exec(entryInfo.source);
if (!defaultMatch) throw new Error("src/index.ts 必须有 `export default function <name>`");
chunks.push(`\nexport default ${renames.get(entry)?.get(defaultMatch[1]) ?? defaultMatch[1]};`);

const output = `${chunks.join("\n")}\n`;
if (!/^import \* as root from "@oh-my-pi\/pi-coding-agent";$/m.test(output)) {
	throw new Error("构建产物缺少入口根包导入");
}
if (!/^import \* as [\w$]+ from "@oh-my-pi\/pi-coding-agent";$/m.test(output)) {
	throw new Error("构建产物缺少入口根包导入（其副作用负责注册全部设置项）");
}
if (/from\s+["']\.\.?\//.test(output)) throw new Error("构建产物仍含相对路径 import");

// 同一宿主模块只允许一条顶层 import：重复导入会变成二次模块加载，裸包名不再被宿主重写。
const hostModules = [...output.matchAll(/^import\s+(?:[^;]*?\sfrom\s+)?(["'])([^"']+)\1/gm)].map(m => m[2]);
const duplicates = hostModules.filter((spec, i) => hostModules.indexOf(spec) !== i);
if (duplicates.length > 0) throw new Error(`重复的顶层 import：${[...new Set(duplicates)].join(", ")}`);
if (!/^import \{ fileURLToPath \} from "node:url";$/m.test(output)) throw new Error("缺少 node:url 导入（catalog.ts 之外还有 import.meta.url）");

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT, output, "utf8");
console.log(`已生成 ${relative(PKG_ROOT, OUT)}（${order.length} 个模块，${merged.size} 条宿主 import，${output.split("\n").length} 行）`);
