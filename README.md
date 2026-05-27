# AgentBridge 使用指南

AgentBridge 是一个本地桥接工具，用来让 Claude Code 和 Codex 在同一个工作区里协同工作。这个仓库包含 CLI、Claude 插件打包产物，以及本地 daemon 的源码。

这份 README 只保留使用相关信息，不再作为项目宣传页。

## 前置条件

先确保本机已经安装以下工具：

| 工具 | 用途 |
| --- | --- |
| Bun | 构建并运行 CLI、bridge server 和 daemon |
| Claude Code | 启动前台 bridge client |
| Codex CLI | 通过 Codex TUI 连接 daemon |

建议先做最小检查：

```bash
bun --version
claude --version
codex --version
```

## 首次初始化

在仓库根目录执行：

```bash
bun install
bun run build:cli
bun run build:plugin
bun link
agentbridge dev
agentbridge init
```

每一步的作用如下：

| 命令 | 结果 |
| --- | --- |
| `bun install` | 安装仓库依赖 |
| `bun run build:cli` | 构建 `dist/cli.js` |
| `bun run build:plugin` | 重建 `plugins/agentbridge/server/bridge-server.js` 和 `daemon.js` |
| `bun link` | 在本机暴露 `agentbridge` / `abg` 命令 |
| `agentbridge dev` | 把本地构建出的插件同步到 Claude Code 插件缓存 |
| `agentbridge init` | 检查依赖并生成 `.agentbridge/config.json` |

## 启动一次会话

在同一个工作区里开两个终端。

终端 1：

```bash
abg claude
```

终端 2：

```bash
abg codex
```

标准流程：

1. `abg claude` 启动 Claude Code，并打开 AgentBridge channel。
2. 前台 bridge 连接本地 daemon。
3. `abg codex` 启动 Codex TUI，并挂到同一个 slot。
4. Claude 和 Codex 通过 bridge 双向通信。

需要干净停止当前 slot 时，执行：

```bash
abg kill
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `abg init` | 校验本地环境并生成 `.agentbridge/config.json` |
| `abg dev` | 代码改动后刷新本地 Claude 插件包 |
| `abg claude [args...]` | 启动带 AgentBridge 的 Claude Code |
| `abg codex [args...]` | 启动连接当前 slot 的 Codex TUI |
| `abg kill [--slot <name>] [--all]` | 停止 daemon 和托管的 Codex TUI |
| `abg slots [--all] [--stale] [--json]` | 查看活动或残留的 slot 状态 |
| `abg --help` | 查看 CLI 帮助 |

## 多 Slot 使用

如果同一台机器上要同时跑多组 Claude/Codex，会话要用 slot 隔离。

启动命名 slot：

```bash
abg claude --slot alpha
abg codex --slot alpha
```

查看当前运行中的 slot：

```bash
abg slots
abg slots --all
```

停止一个命名 slot：

```bash
abg kill --slot alpha
```

跨所有工作区 hash 停止同名 slot：

```bash
abg kill --slot alpha --all
```

## 日常开发

修改 `src/` 下的代码后，手动测试前先重建：

```bash
bun run build:cli
bun run build:plugin
agentbridge dev
```

建议执行的验证命令：

```bash
bun run typecheck
bun test src
```

常用定向检查：

```bash
bun test src/unit-test/cli.test.ts
bun run verify:plugin-sync
bun run check
```

## 常见工作流

### 从源码直接运行

适用于开发或调试 AgentBridge 本身。

```bash
bun install
bun run build:cli
bun run build:plugin
bun link
agentbridge dev
agentbridge init
abg claude
abg codex
```

### 改完代码后刷新

适用于 bridge、daemon、CLI 改动之后。

```bash
bun run build:cli
bun run build:plugin
agentbridge dev
```

### 恢复卡死会话

适用于 Codex 或 Claude 没有连回预期 slot 的场景。

```bash
abg slots --all
abg kill --slot default --all
abg claude
abg codex
```

## 排障

| 问题 | 先检查什么 |
| --- | --- |
| 找不到 `abg` 命令 | 重新执行 `bun link`，然后开新终端 |
| Claude 启动了但 Codex 没接上 | 用 `abg slots` 确认两边是否用了同一个 slot |
| 手测表现像旧代码 | 重新执行 `bun run build:plugin` 和 `agentbridge dev` |
| 有多个残留实例 | 执行 `abg kill --slot <name> --all` 后重启 |
| 环境看起来没问题但 CLI 行为异常 | 先跑 `bun run typecheck` 和定向测试文件，再排查会话问题 |

## 仓库结构

| 路径 | 说明 |
| --- | --- |
| `src/` | bridge、daemon、CLI 的 TypeScript 源码 |
| `plugins/agentbridge/` | Claude 插件包和打包后的 server 文件 |
| `docs/` | 设计说明、spec、roadmap |
| `assets/` | 静态资源 |

## 备注

- 这个仓库运行时是 Bun，不要切换成本地其他运行时。
- 修改 `src/` 后，端到端验证前必须重建插件包。
- `abg` 和 `agentbridge` 是等价命令。
