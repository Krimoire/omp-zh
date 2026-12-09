/**
 * 斜杠命令说明汉化。
 *
 * `BUILTIN_SLASH_COMMANDS_INTERNAL` 里的 spec 被 `BUILTIN_SLASH_COMMAND_DEFS` 的 getter
 * 实时读取，改写 `description` / `subcommands[].description` 后 `/help`、补全与 ACP 同步变中文。
 * 动态描述（`getTuiAutocompleteDescription(runtime)`）包一层，只翻译它返回的字符串。
 *
 * 命令名、`value`、`icon`、`usage` 一律不动。
 */
import * as slashMod from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { type PropertySnapshot, patchProperty, restoreProperty, type Translator } from "../i18n/engine";

interface CommandSpec {
	name?: unknown;
	description?: unknown;
	subcommands?: unknown;
	getTuiAutocompleteDescription?: unknown;
}

export interface CommandsStats {
	commands: number;
	subcommands: number;
	/** 包住的动态描述函数数。 */
	dynamic: number;
	skipped: number;
}

/** 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 specs() 返回空数组。 */
const registry = slashMod as unknown as { BUILTIN_SLASH_COMMANDS_INTERNAL?: unknown };

const EMPTY_STATS: CommandsStats = { commands: 0, subcommands: 0, dynamic: 0, skipped: 0 };

function specs(): readonly CommandSpec[] {
	const internal = registry.BUILTIN_SLASH_COMMANDS_INTERNAL;
	return Array.isArray(internal) ? (internal as CommandSpec[]) : [];
}

export class CommandsPatch {
	#restores: PropertySnapshot[] = [];
	#applied = false;
	#stats: CommandsStats = { ...EMPTY_STATS };

	get applied(): boolean {
		return this.#applied;
	}

	get stats(): CommandsStats {
		return { ...this.#stats };
	}

	get available(): boolean {
		return specs().length > 0;
	}

	apply(translator: Translator): CommandsStats {
		if (this.#applied) return { ...this.#stats };
		if (!this.available) throw new Error("BUILTIN_SLASH_COMMANDS_INTERNAL 不可用");
		const stats: CommandsStats = { ...EMPTY_STATS };
		const restores: PropertySnapshot[] = [];
		const set = (target: object, key: string, value: unknown): boolean => {
			const snapshot = patchProperty(target, key, value);
			if (!snapshot) {
				stats.skipped++;
				return false;
			}
			restores.push(snapshot);
			return true;
		};

		for (const spec of specs()) {
			const name = typeof spec.name === "string" ? spec.name : undefined;
			if (!name) continue;
			const zh = translator.command(name);
			if (zh && typeof spec.description === "string" && spec.description !== zh) {
				if (set(spec, "description", zh)) stats.commands++;
			}

			if (Array.isArray(spec.subcommands)) {
				for (const raw of spec.subcommands) {
					if (!raw || typeof raw !== "object") continue;
					const sub = raw as { name?: unknown; description?: unknown };
					if (typeof sub.name !== "string" || typeof sub.description !== "string") continue;
					const subZh = translator.command(name, sub.name);
					if (subZh && subZh !== sub.description && set(sub, "description", subZh)) stats.subcommands++;
				}
			}

			// 动态描述：保持原函数签名与 this，只翻译返回值里的字符串。
			const original = spec.getTuiAutocompleteDescription;
			if (typeof original === "function") {
				const wrapped = function (this: unknown, ...args: unknown[]): unknown {
					const value = (original as (...a: unknown[]) => unknown).apply(this, args);
					return typeof value === "string" ? translator.text(value) : value;
				};
				if (set(spec, "getTuiAutocompleteDescription", wrapped)) stats.dynamic++;
			}
		}

		this.#restores = restores;
		this.#stats = stats;
		this.#applied = true;
		return { ...stats };
	}

	revert(): void {
		for (let i = this.#restores.length - 1; i >= 0; i--) restoreProperty(this.#restores[i]);
		this.#restores = [];
		this.#applied = false;
		this.#stats = { ...EMPTY_STATS };
	}
}
