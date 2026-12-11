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

/** 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 specs() 返回空数组。 */
const registry = slashMod as unknown as { BUILTIN_SLASH_COMMANDS_INTERNAL?: unknown };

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
		// 装 getter：每次读都查当前词表，未命中回落到首次抓到的英文原文。
		// 注意 `revert()` 不删 `sources`：之后重新 apply 时读到的仍是英文原文，才能继续查词表。
		const hook = (target: object, key: string, original: string, sourceKey: string, field: string) => {
			if (!sources.has(sourceKey)) sources.set(sourceKey, original);
			return set(target, key, () => translator.current(sources.get(sourceKey)!, sources), field, sourceKey);
		};

		for (const spec of specs()) {
			const name = typeof spec.name === "string" ? spec.name : undefined;
			if (!name) {
				stats.skipped++;
				diagnostics.warning({ area: "commands", field: "name", reason: "命令 spec 没有字符串 name，已跳过" });
				continue;
			}
			const description = Object.getOwnPropertyDescriptor(spec, "description")?.value ?? spec.description;
			if (typeof description === "string" && description.length > 0) {
				if (hook(spec, "description", description, name, "description")) stats.commands++;
			}

			if (Array.isArray(spec.subcommands)) {
				for (const raw of spec.subcommands) {
					if (!raw || typeof raw !== "object") {
						stats.skipped++;
						diagnostics.warning({ area: "commands", key: name, field: "subcommands[]", reason: "子命令不是对象，已跳过" });
						continue;
					}
					const sub = raw as Record<string, unknown>;
					if (typeof sub.name !== "string") continue;
					const subKey = `${name}:${sub.name}`;
					const subDescription = Object.getOwnPropertyDescriptor(sub, "description")?.value ?? sub.description;
					if (typeof subDescription !== "string" || subDescription.length === 0) continue;
					if (hook(sub, "description", subDescription, subKey, "subcommands[].description")) stats.subcommands++;
				}
			}

			// 动态描述：保持原函数签名与 this，只翻译返回值里的字符串。
			const original = spec.getTuiAutocompleteDescription;
			if (typeof original === "function") {
				const wrapped = function (this: unknown, ...args: unknown[]): unknown {
					const value = (original as (...a: unknown[]) => unknown).apply(this, args);
					return typeof value === "string" ? translator.text(value) : value;
				};
				if (set(spec, "getTuiAutocompleteDescription", () => wrapped, "getTuiAutocompleteDescription", name)) stats.dynamic++;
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
