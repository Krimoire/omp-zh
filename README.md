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

1. 把本仓库放到任意目录，例如 `~/.omp/extensions/omp-zh`，并构建单文件入口：

```bash
bun scripts/build.ts    # 生成 dist/omp-zh.extension.ts
```

2. 在 `~/.omp/agent/config.yml` 里登记**构建产物**：

```yaml
extensions:
  - /home/you/.omp/extensions/omp-zh/dist/omp-zh.extension.ts
```

3. 启动 omp，输入 `/zh-cn status` 看状态。

单次验证：`omp -p "hi" -e /path/to/omp-zh/dist/omp-zh.extension.ts`。

### 为什么必须用 dist 单文件

omp 19.4.9 由宿主重写扩展**入口模块**里的裸包名（`@oh-my-pi/*`），只对入口文件本身生效。
实测（`/tmp/mini/entry.ts` 分别 import `./a.ts`、`/tmp/mini/b.ts`、运行时 `await import`）：

| 形式 | 结果 |
|---|---|
| 入口同目录相对 import（`./a.ts`） | ✅ `registry.all().length = 692` |
| 跨目录绝对 import（`/tmp/mini/b.ts`） | ❌ `ResolveMessage: Cannot find package '@oh-my-pi/pi-coding-agent' imported from /tmp/mini/b.ts` |
| 入口内运行时 `await import("@oh-my-pi/…")` | ✅ `692` |

所以直接登记 `src/index.ts` 会失败：它的 `src/patches/settings.ts` 等文件里的宿主 import 不在入口文件里。
`scripts/build.ts` 把 `src/**` 按依赖顺序内联成一个入口，所有宿主 import 提升到入口顶层且每个模块只一条
（重复 import 会导致二次模块加载、同样报错）。`src/` 保持分文件可读，`dist/` 由脚本生成。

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

## 诊断与报错

**不会静默降级。** 任何失败都会同时：写 `pi.logger.error`/`warn`（结构化前缀 `[omp-zh] area symbol key field: reason`）、
进内存 `diagnostics` 列表、`/zh-cn status` 显示摘要、`/zh-cn doctor` 显示全量，并在 `session_start` 时把错误
用 `ctx.ui.notify(..., "error")` 直接推到 TUI。

### 何时会报警

| 场景 | 级别 | 说明 |
|---|---|---|
| 静态 import 的子路径不可用（`config/registry`、`config/settings-defs`、`slash-commands/builtin-registry`、根包 `getAgentDir`） | error | `doctor` 的【宿主入口】一节逐条打勾/叉 |
| `all()` / `BUILTIN_SLASH_COMMANDS_INTERNAL` / `TAB_GROUPS` 条数与 `scripts/snapshot-19.4.9.json` 不一致 | error | 给出「预期 N / 实际 M」与最多 10 个差集示例 |
| 词表里有上游不存在的 key（孤儿词条） | error | 按 `settings` / `commands` / `groups` 分组列出 |
| 上游有、词表没有（缺失词条） | warning | 同上 |
| 单个设置项/命令/选项/分组的改写失败 | error | 逐键报：`设置项 theme.dark ui.label 改写失败：属性不可写且不可配置` |
| 词表 JSON 解析失败 / 目录缺失 / 字段类型不对 | error | 带文件路径与行号（`JSON.parse` 报错含 `line N` 时） |
| `ctx.ui` 上没有可包装的方法 | error | chrome 面不可用 |
| 缺词日志写入失败 | error | 带路径与系统错误 |

### `/zh-cn doctor` 输出格式

```
【宿主入口】
  ✓ config/registry all()
  ✓ config/settings-defs TAB_GROUPS
  ✓ slash-commands/builtin-registry
  ✓ @oh-my-pi/pi-coding-agent getAgentDir()
【注入面】
  settings: applied=true rewritten=847 skipped=0 failed=0
      ✗ theme.dark ui.label：属性不可写且不可配置   ← 仅在有失败时出现，逐键列出
  commands: applied=true rewritten=250 skipped=0 failed=0
  chrome: active=true wrapped=4
  completion: ok=true
  catalog: files=6 entries=1596
【自检】
  ✓ settings.ui 条目：预期 522 / 实际 522
  ✗ BUILTIN_SLASH_COMMANDS_INTERNAL 命令：预期 93 / 实际 92
      差集：model
  ✓ 子命令：预期 157 / 实际 157
  ✓ TAB_GROUPS 分组：预期 63 / 实际 63
  ✓ SETTING_TABS 标签页：预期 10 / 实际 10
  ✗ 孤儿词条 settings：1 条
      - not.a.real.setting
  ! 缺失词条 commands：1 条
      - new-command
【诊断】
  [error] doctor 孤儿词条 settings：词表里有 1 个上游不存在的 key：not.a.real.setting
```

`status` 只给一行摘要（`诊断：N 个错误 / M 个警告，例：…`），全量走 `doctor`。
告警链路有测试兜底：`test/doctor.test.ts` 故意往词表塞一个上游不存在的 key，断言 `doctor` 能报出孤儿词条。

## 词表

覆盖率（`bun scripts/coverage.ts`，对照 `scripts/snapshot-19.4.9.json`）：

| 类别 | 覆盖 |
|---|---|
| 设置项（label + description） | 522 / 522 |
| 命令与子命令 | 250 / 250 |
| 设置分组 | 63 / 63 |
| 选项标签 | 513 / 513 |
| 界面文案 exact | 248 / 248 |

产品专名、字体/格式名、量化档位与采样后缀（如 `Nerd Font`、`q4`、`:nitro`、`Amazon S3`）按汉化边界保留英文，
白名单在 `scripts/proper-nouns.json`，`coverage.ts` 会跳过它们；纯数字、百分比、倍数（`0.5`、`20%`、`1.2×`）同理。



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

- `bun scripts/build.ts` —— 内联 `src/**/*.ts` 为 `dist/omp-zh.extension.ts`（安装入口）
- `bun test` —— 引擎 / 词表 / 状态 / doctor / 构建产物静态检查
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
