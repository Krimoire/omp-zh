/**
 * 诊断收集。
 *
 * 所有失败都必须可见：写 `pi.logger.error`、进内存列表、`/zh-cn status` 显示摘要、
 * `/zh-cn doctor` 显示全量。禁止空 `catch` 静默。
 */
export type DiagLevel = "error" | "warning";

export interface Diagnostic {
	level: DiagLevel;
	/** 注入面或子系统：settings / commands / chrome / completion / catalog / host。 */
	area: string;
	/** 上游符号：子路径、导出名或函数名。 */
	symbol?: string;
	/** 上游 key（设置项 id、命令名、分组名等）。 */
	key?: string;
	/** 上游字段（label / description / group / warning / options[].label…）。 */
	field?: string;
	reason: string;
}

interface LoggerLike {
	error?: (message: string, ...args: unknown[]) => unknown;
	warn?: (message: string, ...args: unknown[]) => unknown;
	info?: (message: string, ...args: unknown[]) => unknown;
}

const MAX_ITEMS = 500;

export class Diagnostics {
	#items: Diagnostic[] = [];
	#logger: LoggerLike | undefined;

	setLogger(logger: LoggerLike | undefined): void {
		this.#logger = logger;
	}

	get items(): readonly Diagnostic[] {
		return this.#items;
	}

	get errors(): number {
		return this.#items.filter(item => item.level === "error").length;
	}

	clear(area?: string): void {
		this.#items = area ? this.#items.filter(item => item.area !== area) : [];
	}

	/** 记一条并立刻打到日志；返回该条便于调用方复用文案。 */
	add(diag: Diagnostic): Diagnostic {
		const entry = { ...diag };
		this.#items.push(entry);
		if (this.#items.length > MAX_ITEMS) this.#items.shift();
		const where = [entry.area, entry.symbol, entry.key, entry.field].filter(Boolean).join(" ");
		const line = `[omp-zh] ${where}: ${entry.reason}`;
		const logger = this.#logger;
		try {
			if (entry.level === "error") logger?.error?.(line);
			else logger?.warn?.(line);
		} catch {
			// 日志后端自己抛错时不能连累调用方；条目已进内存列表。
		}
		return entry;
	}

	error(diag: Omit<Diagnostic, "level">): Diagnostic {
		return this.add({ ...diag, level: "error" });
	}

	warning(diag: Omit<Diagnostic, "level">): Diagnostic {
		return this.add({ ...diag, level: "warning" });
	}

	/** 单行摘要，给 status 用。 */
	summary(): string {
		if (this.#items.length === 0) return "诊断：无异常";
		const errors = this.errors;
		const warnings = this.#items.length - errors;
		const sample = this.#items[0];
		const head = sample ? `，例：${sample.area}${sample.key ? ` ${sample.key}` : ""} ${sample.reason}` : "";
		return `诊断：${errors} 个错误 / ${warnings} 个警告${head}`;
	}
}

export const diagnostics = new Diagnostics();

/** 只保留一条诊断的前 N 个字符，避免把整段堆栈塞进通知。 */
export function shortReason(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

/** 把一组诊断压成通知文本，最多列出 limit 条。 */
export function formatDiagnostics(items: readonly Diagnostic[], limit = 10): string {
	return items
		.slice(0, limit)
		.map(item => {
			const where = [item.area, item.key, item.field].filter(Boolean).join(" ");
			return `  [${item.level}] ${where}：${item.reason}`;
		})
		.join("\n");
}
