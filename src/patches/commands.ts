/**
 * 斜杠命令说明汉化。
 *
 * `BUILTIN_SLASH_COMMANDS_INTERNAL` 里的 spec 被 `BUILTIN_SLASH_COMMAND_DEFS` 的 getter
 * 实时读取，改写 `description` / `subcommands[].description` 后 `/help`、补全与 ACP 同步变中文。
 * 动态描述（`getTuiAutocompleteDescription(runtime)`）包一层，只翻译它返回的字符串。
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
