/**
 * 宿主侧接入：`/wrapped` 底部快捷键提示由终端 painter 生成。
 * 用同角色 painter 包一层，只翻译最后一行提示里的可见片段，保留 ANSI 颜色。
 */
import * as paint from "@oh-my-pi/pi-tui/term/paint";
import { setWrappedActive, translateHintLine } from "./wrapped";

let installedPainter: { original: unknown } | undefined;

/** 安装底部快捷键提示的 painter 覆盖；重复调用幂等。 */
export function installWrappedPainter(active: () => boolean): boolean {
	setWrappedActive(active);
	if (installedPainter) return true;
	const probe = { kind: "col", props: () => ({ role: "omp.wrapped" }) };
	const original = paint.painterFor(probe as never);
	if (typeof original !== "function") return false;
	const wrapped = (node: unknown, cx: unknown) => {
		const block = (original as (n: unknown, c: unknown) => { rows: string[]; hits?: unknown[] })(node, cx);
		if (!block || !Array.isArray(block.rows) || block.rows.length === 0) return block;
		const rows = [...block.rows];
		const last = rows.length - 1;
		rows[last] = translateHintLine(rows[last]);
		return { ...block, rows };
	};
	paint.defineRolePainter("col", "omp.wrapped", wrapped as never);
	installedPainter = { original };
	return true;
}

/** 还原 painter（`/zh-cn off`）。 */
export function revertWrappedPainter(): void {
	setWrappedActive(() => false);
	if (!installedPainter) return;
	const original = installedPainter.original;
	installedPainter = undefined;
	if (typeof original === "function") paint.defineRolePainter("col", "omp.wrapped", original as never);
}
