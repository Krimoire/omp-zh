/**
 * 斜杠命令说明汉化。
 *
 * 注入方式是**装 getter**（`description` / `subcommands[].description`），不是把属性值改成译文：
 *  getter → 当前词表命中就用当前译文，否则回落到首次 `apply()` 抓到的英文原文 → `translator.current()`；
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

interface CommandSpec {
	name?: unknown;
	description?: unknown;
	subcommands?: unknown;
	getTuiAutocompleteDescription?: unknown;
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

export class CommandsPatch {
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
			return [{ name: spec.name, description: typeof description === "string" ? description : null, subcommands }];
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
		const stats = EMPTY_STATS();
		const restores: PropertySnapshot[] = [];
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
		// 装 getter：读时按 key 算当前译文（并记进 `translator`，供补全候选按 key 取），
		// 未命中回落到首次抓到的英文原文。`revert()` 不删 `sources`、也不撤 `overrides`：
		// 之后重新 apply 时读到的仍是英文原文，才能继续查词表。
		const hook = (target: object, key: string, original: string, sourceKey: string, field: string): boolean => {
			if (!sources.has(sourceKey)) sources.set(sourceKey, original);
			const [name, sub] = sourceKey.split(":");
			translator.setTranslation(sourceKey, translator.command(name, sub));
			const ok = set(target, key, () => translator.current(sources.get(sourceKey)!, sources), field, sourceKey);
			return ok;
		};

		// 一条命令（含子命令）装 getter；同一对象出现多层时重复装无害。
		const hookCommand = (spec: CommandSpec, layer: string) => {
			const name = spec.name as string;
			const description = Object.getOwnPropertyDescriptor(spec, "description")?.value ?? spec.description;
			if (typeof description === "string" && description.length > 0) {
				if (hook(spec, "description", description, name, `${layer}.description`)) stats.commands++;
			}
			if (!Array.isArray(spec.subcommands)) return;
			for (const raw of spec.subcommands) {
				if (!raw || typeof raw !== "object") continue;
				const sub = raw as Record<string, unknown>;
				if (typeof sub.name !== "string") continue;
				const subKey = `${name}:${sub.name}`;
				const subDescription = Object.getOwnPropertyDescriptor(sub, "description")?.value ?? sub.description;
				if (typeof subDescription !== "string" || subDescription.length === 0) continue;
				if (hook(sub, "description", subDescription, subKey, `${layer}.subcommands[].description`)) stats.subcommands++;
			}
		};

		// 三层叠加：注册表（TUI 快照的物化源）、拷贝层（`description` 转发）、TUI 快照（`/` 补全直接读它）。
		// 同一对象在多层出现时重复装 getter 无害，快照已经由 `patchProperty` 记录过原描述符。
		const layers: Array<[string, readonly unknown[]]> = [
			["internal", specs()],
			["defs", defs().map(entry => entry as CommandSpec)],
			["tui", tuiSnapshot().map(entry => entry as CommandSpec)],
		];
		for (const [layer, list] of layers) {
			for (const spec of list) {
				if (!spec || typeof spec !== "object") continue;
				if (typeof spec.name !== "string") {
					if (layer === "internal") {
						stats.skipped++;
						diagnostics.warning({ area: "commands", field: "name", reason: "命令 spec 没有字符串 name，已跳过" });
					}
					continue;
				}
				hookCommand(spec, layer);
			}
		}

		// 动态描述只包注册表那层：`getTuiAutocompleteDescription` 在物化时按引用传给快照，包一次两层都生效。
		for (const spec of specs()) {
			const name = typeof spec.name === "string" ? spec.name : undefined;
			if (!name) continue;
			const original = spec.getTuiAutocompleteDescription;
			if (typeof original !== "function") continue;
			const wrapped = function (this: unknown, ...args: unknown[]): unknown {
				const value = (original as (...a: unknown[]) => unknown).apply(this, args);
				return typeof value === "string" ? translator.text(value) : value;
			};
			if (set(spec, "getTuiAutocompleteDescription", () => wrapped, "getTuiAutocompleteDescription", name)) stats.dynamic++;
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
