/**
 * 设置面板汉化。
 *
 * omp 的设置面板由 `config/registry` 里的定义对象驱动：`setting.ui` 是活元数据对象，
 * 渲染层按引用读取，因此改写即可让 `/settings` 的条目名、说明、告警、选项与分组显示中文，
 * 无需改 omp 源码、无需重启（面板打开期间改需重开）。
 *
 * 分组必须**成对**改：`ui.group` 与 `TAB_GROUPS[tab]` 里的同名元素同时替换，否则
 * `getSettingsForTab` 用 `order.indexOf(group)` 排序会得到 -1，分组顺序错乱。
 *
 * 每处改写都保存属性描述符快照，`revert()` 逐条放回原值（值、可写性、可配置性）。
 */
import * as defsMod from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import * as registryMod from "@oh-my-pi/pi-coding-agent/config/registry";
import { type PropertySnapshot, patchProperty, restoreProperty, type Translator } from "../i18n/engine";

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

export interface SettingsStats {
	/** 改写的设置项条目数（label 或 description 命中）。 */
	settings: number;
	/** 改写的选项标签/说明数。 */
	options: number;
	/** 改写的 ui.group 数。 */
	groups: number;
	/** 改写的 TAB_GROUPS 分组标题数。 */
	groupTitles: number;
	/** 无法改写的属性数（不可配置等）。 */
	skipped: number;
}

/** 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 `all` 不是函数，由 available 兜住。 */
const registry = registryMod as unknown as { all?: () => readonly SettingDef[] };
const defs = defsMod as unknown as { TAB_GROUPS?: Record<string, unknown> };

const EMPTY_STATS: SettingsStats = { settings: 0, options: 0, groups: 0, groupTitles: 0, skipped: 0 };

export class SettingsPatch {
	#restores: PropertySnapshot[] = [];
	#applied = false;
	#stats: SettingsStats = { ...EMPTY_STATS };

	get applied(): boolean {
		return this.#applied;
	}

	get stats(): SettingsStats {
		return { ...this.#stats };
	}

	/** 宿主入口是否可用；不可用时调用方按“降级”处理。 */
	get available(): boolean {
		return typeof registry.all === "function";
	}

	apply(translator: Translator): SettingsStats {
		if (this.#applied) return { ...this.#stats };
		if (!this.available) throw new Error("config/registry 未导出 all()");
		const stats: SettingsStats = { ...EMPTY_STATS };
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

		const settings = registry.all?.() ?? [];
		for (const setting of settings) {
			const ui = setting.ui;
			if (!ui || typeof ui !== "object") continue;
			const id = typeof setting.id === "string" ? setting.id : undefined;
			const entry = id ? translator.setting(id) : undefined;

			let changed = false;
			if (entry?.label && typeof ui.label === "string" && ui.label !== entry.label) {
				changed = set(ui, "label", entry.label) || changed;
			}
			if (entry?.description && typeof ui.description === "string" && ui.description !== entry.description) {
				changed = set(ui, "description", entry.description) || changed;
			}
			if (changed) stats.settings++;

			if (typeof ui.warning === "string" && ui.warning.length > 0) {
				const warning = translator.text(ui.warning);
				if (warning !== ui.warning) set(ui, "warning", warning);
			}

			if (typeof ui.group === "string") {
				const group = translator.group(ui.group);
				if (group && group !== ui.group && set(ui, "group", group)) stats.groups++;
			}

			if (Array.isArray(ui.options)) {
				for (const option of ui.options as unknown[]) {
					if (!option || typeof option !== "object") continue;
					const item = option as Record<string, unknown>;
					if (typeof item.label === "string") {
						const zh = translator.option(item.label);
						if (zh && zh !== item.label && set(item, "label", zh)) stats.options++;
					}
					if (typeof item.description === "string") {
						const zh = translator.text(item.description);
						if (zh !== item.description && set(item, "description", zh)) stats.options++;
					}
				}
			}
		}

		// 成对改 TAB_GROUPS：与 ui.group 使用同一张分组词表，保证排序索引仍然命中。
		const groups = defs.TAB_GROUPS;
		if (groups && typeof groups === "object") {
			for (const list of Object.values(groups)) {
				if (!Array.isArray(list)) continue;
				for (let i = 0; i < list.length; i++) {
					const en = list[i];
					if (typeof en !== "string") continue;
					const zh = translator.group(en);
					if (zh && zh !== en && set(list, String(i), zh)) stats.groupTitles++;
				}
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
