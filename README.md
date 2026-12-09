# omp-zh

`oh-my-pi`（omp）**19.4.9** 的简体中文汉化扩展。用 TypeScript 源码直接加载，无需编译。

> 只针对 omp 19.4.9 实测过。扩展依赖宿主的内部子路径（`config/registry` 等），升级 omp 后请先跑
> `bun scripts/coverage.ts`，再用 `scripts/extract.ts` 重新抓快照补词表。

## 覆盖范围

| 注入面 | 内容 | 入口 |
|---|---|---|
| settings | 设置项名称、说明、告警、选项标签、分组标题 | `config/registry` 的 `all()` + `config/settings-defs` 的 `TAB_GROUPS` |
| commands | 斜杠命令与子命令说明（`/help`、补全、ACP） | `slash-commands/builtin-registry` 的 `BUILTIN_SLASH_COMMANDS_INTERNAL` |
| completion | 补全列表里的 `description` / `nativeDetail` / `hint` / `state` | `ctx.ui.addAutocompleteProvider` |
| chrome | 本扩展发出的提示、经本扩展调用 `ctx.ui.*` 的文案 | 包装 `ctx.ui.notify/confirm/select/input` |
| 扩展自身 | `/zh-cn`、`/zhcn` 的全部提示 | 本扩展 |

**只译“界面元数据”，不译内容**：命令名、配置键名、`ui.options[].value`、`ui.tab`、`ui.condition`、
代码标识符、文件路径、模型输出、工具原始输出、助手正文一律保持原样。

### 已知边界

- **标签页名 / 导语：不支持。** 19.4.9 里它们硬编码在未导出的 `SETTINGS_PAGES` 里，扩展侧没有公共注入面；
  `/zh-cn status` 会如实标注“不支持”。
- **omp 自发的中文范围外界面文案**（状态栏、dialog 内部文案等）不在 chrome 面覆盖内：19.4.9 已无 `Text` 类可包，
  扩展只能翻译“自己经手”的消息。用 `/zh-cn capture on` 可以把遗漏文案收集到日志。
- 设置面板打开期间改语言，需要关掉重开 `/settings` 才生效。
- 不含 `ui.tab` 的 170 个设置项不出现在面板里（registry 中也没有 label/description），不翻译。

## 安装

1. 把本仓库放到任意目录，例如 `~/.omp/extensions/omp-zh`。
2. 在 `~/.omp/agent/config.yml` 里登记扩展（或按你现有的扩展加载方式）：

```yaml
extensions:
  - /home/you/.omp/extensions/omp-zh/src/index.ts
```

3. 启动 omp，输入 `/zh-cn status` 看状态。

也可以在单次运行时验证：`omp -p "hi" -e /path/to/omp-zh/src/index.ts`。

## `/zh-cn` 用法

| 命令 | 作用 |
|---|---|
| `/zh-cn` 或 `/zh-cn status` | 显示开关、范围、各面统计、词表条数 |
| `/zh-cn on` / `enable` | 启用并立即应用 |
| `/zh-cn off` / `disable` | 关闭并逐条还原为英文 |
| `/zh-cn toggle` | 切换 |
| `/zh-cn scope all\|settings\|commands\|chrome` | 限定范围 |
| `/zh-cn reload` | 重新读 `catalog/`，先还原再应用 |
| `/zh-cn capture on\|off` | 把未命中词表的界面文案写入 `<agentDir>/omp-zh-missing.log`（JSONL；无参=切换） |
| `/zh-cn help` | 帮助 |

状态存于 `<agentDir>/omp-zh.json`（不会改动 `config.yml`）。环境变量 `OMP_ZH=0/1` 可临时覆盖总开关。

## 词表

`catalog/` 下所有 `*.json` 会被合并加载，新增分片不用改代码：

| 文件 | 结构 |
|---|---|
| `catalog/settings.json` | `{ "<setting.id>": { "label": "…", "description": "…" } }`（字段可缺省） |
| `catalog/options.json` | `{ "<英文选项标签>": "中文" }` |
| `catalog/groups.json` | `{ "<英文分组>": "中文" }` |
| `catalog/commands.json` | `{ "命令名": "中文", "命令名:子命令": "中文" }` |
| `catalog/ui.json` | `{ "exact": {}, "prefix": [[en,zh]], "regex": [[src,tmpl]], "span": [[en,zh]] }` |

合并规则：设置项按 `id` 合并字段；其余同名键后加载者覆盖（按文件名排序）。

## 脚本

- `bun test` —— 引擎 / 词表 / 状态测试
- `bun scripts/extract.ts` —— 用 headless 探针抓 `all()`、`BUILTIN_SLASH_COMMANDS_INTERNAL`、`TAB_GROUPS`
  到 `scripts/snapshot/snapshot-19.4.9.json`
- `bun scripts/skeleton.ts` —— 从快照生成/补齐词表骨架（缺条目以英文原文占位）
- `bun scripts/coverage.ts` —— 对照快照统计翻译覆盖率；有缺口退出码 1

## 开发

- 只用顶层静态 `import` 引用宿主包；运行时 `await import("@oh-my-pi/...")` 在 19.4.9 会 `ResolveMessage`
  （宿主只重写静态 import）。
- 加载期只注册，不调用 `pi.sendMessage()` 等运行时动作；后台定时器用 `ctx.setInterval`。
- 每个注入面独立 try/catch，坏了只降级该面。
- 所有改写保存 `Object.getOwnPropertyDescriptor` 快照，`off` 逐条还原；`ui.group` 与 `TAB_GROUPS[tab][i]` 成对改、成对还原。

术语表见 `docs/glossary.md`。
