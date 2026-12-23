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
import * as slashMod from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { Diagnostics } from "../diagnostics";
import { patchProperty, type PropertySnapshot, restoreProperty, type Translator } from "../i18n/engine";
import { patchWrappedView } from "../wrapped";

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

export interface FaceFailure {
	key: string;
	field: string;
	reason: string;
}

export interface CommandsStats {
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
export const Layers = { ALL: "all", TABLE: "table" } as const;
export type Layer = (typeof Layers)[keyof typeof Layers];
type LayerInput = readonly Layer[];

interface PatchContext {
	stats: CommandsStats;
}

export class CommandsPatch {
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
				// 卡片正文在 overlay 视图工厂里才构建出来：/wrapped 整个执行期间包住 overlays.show，
				// 把工厂返回的节点交给 patchWrappedView 就地翻译 deck.cards，结束后还原。
				const shell = (ctx as { shell?: Record<string, unknown> }).shell;
				const overlays = shell && typeof shell.overlays === "object" ? (shell.overlays as Record<string, unknown>) : undefined;
				const showOriginal = overlays?.show;
				if (overlays && typeof showOriginal === "function") {
					const ownShow = Object.getOwnPropertyDescriptor(overlays, "show");
					const showPatched = function (this: unknown, factory: unknown, options?: unknown): unknown {
						if (typeof factory !== "function") return (showOriginal as (...a: unknown[]) => unknown).apply(this, [factory, options]);
						const wrappedFactory = () => patchWrappedView((factory as () => unknown)());
						const result = (showOriginal as (...a: unknown[]) => unknown).apply(this, [wrappedFactory, options]);
						return result;
					};
					try {
						Object.defineProperty(overlays, "show", { value: showPatched, configurable: true, writable: true, enumerable: ownShow?.enumerable ?? true });
						restores.push(() => {
							if (ownShow) Object.defineProperty(overlays, "show", ownShow);
							else delete overlays.show;
						});
					} catch {
						// overlays.show 不可配置：底部提示仍由 painter 翻译，卡片正文降级为原文。
					}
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
				// 19.8.11 的 loop / switch / effort 用 getter 动态生成描述（含按键提示）：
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
