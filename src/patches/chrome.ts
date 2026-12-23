/**
 * 界面文案（chrome 面）。
 *
 * 19.8.11 已无 `Text` 类可包，宿主也没有导出“对话框文案”的公共渲染钩子，因此本面只覆盖
 * **本扩展可及的调用路径**：
 *  1. 包装 `ctx.ui.notify/confirm/select/input`——经本扩展发出的提示与选项文案；
 *  2. 包装 `ctx.ui.addAutocompleteProvider` 注册的 provider 返回项；
 *  3. 未命中词表的文案在 capture 模式下写入 `<agentDir>/omp-zh-missing.log`。
 *
 * 助手正文、工具原始输出、模型输出不在本面范围：它们不经过这些入口。
 */
import { appendFileSync } from "node:fs";
import type { Diagnostics } from "../diagnostics";
import { type Translator, stripAnsi } from "../i18n/engine";

export interface UiLike {
	notify?: (message: string, level?: string) => unknown;
	confirm?: (...args: unknown[]) => unknown;
	select?: (...args: unknown[]) => unknown;
	input?: (...args: unknown[]) => unknown;
	addAutocompleteProvider?: (factory: unknown) => unknown;
	requestRender?: () => unknown;
}

export interface ChromeStats {
	/** 是否成功包住至少一个 ui 方法。 */
	active: boolean;
	/** 被包住的方法数。 */
	wrapped: number;
	/** 运行期翻译过的文案条数。 */
	translated: number;
	/** 运行期写进缺词日志的条数。 */
	captured: number;
}

export interface ChromeOptions {
	/** 当前是否应翻译（闭包读取最新配置）。 */
	isActive: () => boolean;
	/** 是否收集未命中文案。 */
	capture: () => boolean;
	/** 缺词日志路径；缺省不写。 */
	logFile?: string;
}

/** 看起来像界面文案、而不是代码/路径/正文的行。 */
export function looksLikeUiText(text: string): boolean {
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
export function translateCompletionItem<T extends CompletionItem>(translator: Translator, item: T, key?: string): T {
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
export function createArgumentTranslator(translator: Translator, isActive: () => boolean, sources: Map<string, string>) {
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
 * 只挂在 `pi.registerCommand` 的 `getArgumentCompletions` 上。19.8.11 的 composer 会带着命令对象
 * 一起交给 `CombinedAutocompleteProvider`，参数层直接问它（已在 TUI 实测），此时命令名层返回 null，
 * 扩展的 autocomplete provider 根本不会被问到——所以这里不是 provider 工厂，别往工厂位置塞。
 */
export type InputHook = (text: string) => CompletionItem[] | null;

/**
 * 补全 provider 的包装工厂：只翻译候选的说明字段，其余方法原样透传。
 *
 * 注意它管不到 `/命令 参数` 那一层：composer 在参数层直接问命令对象的 `getArgumentCompletions`，
 * 压根不会转到 provider。
 */
export function createCompletionFactory(translator: Translator, isActive: () => boolean) {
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
export class ChromePatch {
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
