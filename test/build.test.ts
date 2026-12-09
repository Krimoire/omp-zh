import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/i18n/catalog";

/**
 * 构建产物的静态检查。宿主只重写入口里的裸包名（同一文件内），
 * 所以产物必须是单文件、顶层 import 全部是裸包名或 node: 内建、每个模块只导一次。
 */
describe("dist/omp-zh.extension.ts", () => {
	const path = join(PACKAGE_ROOT, "dist/omp-zh.extension.ts");
	const source = existsSync(path) ? readFileSync(path, "utf8") : "";

	test("构建产物存在", () => {
		expect(source.length).toBeGreaterThan(1000);
	});

	test("顶层 import 只有裸包名与 node: 内建", () => {
		const specs = [...source.matchAll(/^import\s+(?:[^;]*?\sfrom\s+)?(["'])([^"']+)\1/gm)].map(m => m[2]);
		expect(specs.length).toBeGreaterThan(0);
		expect(specs.filter(spec => !spec.startsWith("@oh-my-pi/") && !spec.startsWith("node:"))).toEqual([]);
		expect(source).not.toMatch(/^import\s.*from\s+["']\./m);
	});

	test("每个宿主模块只有一条顶层 import，且包含入口根包与四个子路径", () => {
		const specs = [...source.matchAll(/^import\s+(?:[^;]*?\sfrom\s+)?(["'])([^"']+)\1/gm)].map(m => m[2]);
		expect(specs.length).toBe(new Set(specs).size);
		for (const required of [
			"@oh-my-pi/pi-coding-agent",
			"@oh-my-pi/pi-coding-agent/config/registry",
			"@oh-my-pi/pi-coding-agent/config/settings-defs",
			"@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry",
		]) {
			expect(specs).toContain(required);
		}
	});

	test("不重复 default 导出，且以工厂函数默认导出", () => {
		expect([...source.matchAll(/^export\s+default\b/gm)].length).toBe(1);
		expect(source).toMatch(/^export default ompZh;$/m);
	});

	test("PACKAGE_ROOT 由 import.meta.url 推导，产物里没有硬编码绝对路径", () => {
		expect(source).toMatch(/resolveLayout\(import\.meta\.url\)/);
		expect(source).toMatch(/const url = new URL\(loadUrl\);/);
		expect(source).toMatch(/url\.search = "";/);
		for (const pattern of [/\/disk\//, /\/home\//, /\/tmp\//, /[A-Za-z]:\\\\/]) {
			expect(source).not.toMatch(pattern);
		}
	});
});
