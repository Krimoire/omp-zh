/**
 * 设置面板汉化。
 *
 * 入口：`config/registry` 的 `all()`（`setting.ui` 是渲染层按引用读取的活元数据对象）
 * 与 `config/settings-defs` 的 `TAB_GROUPS`（分组排序用）。
 *
 * 分组必须**成对**改：`ui.group` 与 `TAB_GROUPS[tab]` 里的同名元素同时替换，否则
 * `getSettingsForTab` 用 `order.indexOf(group)` 排序会得到 -1，分组顺序错乱。
 *
 * 每处改写都保存属性描述符快照；失败时记录具体 key + 字段 + 原因，不静默跳过。
 */
// 根包的副作用会注册全部设置项；不先加载它，registry.all() 会返回空数组。
import "@oh-my-pi/pi-coding-agent";
import * as defsMod from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import * as registryMod from "@oh-my-pi/pi-coding-agent/config/registry";
import type { Diagnostics } from "../diagnostics";
import { patchProperty, type PropertySnapshot, restoreProperty, type Translator } from "../i18n/engine";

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
const registry = registryMod as unknown as { all?: () => readonly SettingDef[] };
const defs = defsMod as unknown as { TAB_GROUPS?: Record<string, unknown>; SETTING_TABS?: unknown };

export interface FaceFailure {
	key: string;
	field: string;
	reason: string;
}

export interface SettingsStats {
	/** 改写的设置项条目数（label 或 description 命中）。 */
	settings: number;
	/** 改写的选项标签/说明数。 */
	options: number;
	/** 改写的 ui.group 数。 */
	groups: number;
	/** 改写的 TAB_GROUPS 分组标题数。 */
	groupTitles: number;
	skipped: number;
	failed: FaceFailure[];
}

const EMPTY_STATS = (): SettingsStats => ({ settings: 0, options: 0, groups: 0, groupTitles: 0, skipped: 0, failed: [] });

export class SettingsPatch {
	#restores: PropertySnapshot[] = [];
	#applied = false;
	#stats: SettingsStats = EMPTY_STATS();

	get applied(): boolean {
		return this.#applied;
	}

	get stats(): SettingsStats {
		return { ...this.#stats, failed: [...this.#stats.failed] };
	}

	get available(): boolean {
		return typeof registry.all === "function";
	}

	/** 上游清单（用于 doctor 比对）：全部设置项 id、去重分组标题、标签页顺序。 */
	static upstream(): { settingIds: string[]; groups: string[]; tabs: string[] } {
		const settingIds: string[] = [];
		for (const setting of typeof registry.all === "function" ? registry.all() : []) {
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
		for (const setting of typeof registry.all === "function" ? registry.all() : []) {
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
			const reason = "config/registry 未导出 all()";
			diagnostics.error({ area: "settings", symbol: "config/registry", field: "all", reason });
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
			diagnostics.error({ area: "settings", symbol: "setting.ui", key: ownerKey, field, reason: outcome.reason });
			return false;
		};

		const settings = registry.all?.() ?? [];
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
		this.#stats = EMPTY_STATS();
	}
}
