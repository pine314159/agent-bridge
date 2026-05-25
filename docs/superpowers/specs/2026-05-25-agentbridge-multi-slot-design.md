# AgentBridge 多槽位实例设计

> 日期：2026-05-25
>
> 状态：草案已完成，等待用户审核

## 1. 背景

当前 AgentBridge 的运行模型是机器级单实例：

- 仅支持一个活跃的 Claude 前台连接
- 仅支持一个活跃的 Codex thread
- 运行态文件写入单一全局状态目录
- 默认端口使用固定值，天然假设同一台机器只运行一个 AgentBridge 实例

这个模型适合单链路协作，但无法满足同一仓库内并行多个需求的工作方式。用户的核心诉求是：

- 在同一个仓库中并行运行多组 Claude 和 Codex
- 每组通信严格限定在自己的配对链路内
- 不依赖 git worktree 或额外 clone
- 默认单链路用法保持兼容

## 2. 目标与非目标

### 2.1 目标

- 引入显式 `slot` 作为并行需求的隔离维度
- 将 AgentBridge 实例从机器级单例改为 `workspace + slot` 级别实例
- 保持默认用法兼容，不传 `--slot` 时自动落到 `default`
- 保持每个 slot 内的当前语义：一个 Claude 前台连接，一个 Codex thread
- 让端口 状态目录 日志 PID 文件 健康检查和 kill 行为全部按 slot 隔离
- 为未来扩展到同一 slot 内多 Claude 或多 Codex 预留清晰边界

### 2.2 非目标

- 本期不支持同一 slot 内多个 Claude 同时连接
- 本期不支持同一 slot 内多个 Codex thread 同时存活
- 本期不引入中央多路由 daemon
- 本期不自动根据需求名或终端窗口推断 slot
- 本期不重写现有 bridge 和 daemon 的基本职责边界

## 3. 术语

| 术语 | 定义 |
|------|------|
| `workspace` | 由当前目录向上查找 `.git` 得到的仓库根目录；找不到时退回当前目录绝对路径 |
| `slot` | 用户显式指定的并行任务槽位，默认值为 `default` |
| `instance` | 一个 `workspace + slot` 组合，对应一套独立运行态 |
| `instanceKey` | 由 `workspaceKey + slot` 派生的稳定实例标识 |
| `slot scoped daemon` | 仅服务于单个 instance 的 daemon，不承担跨 slot 路由 |

## 4. 方案概览

### 4.1 系统架构图

```mermaid
flowchart TD
    UserA[终端 A]
    UserB[终端 B]
    ClaudeA[Claude slot alpha]
    CodexA[Codex slot alpha]
    ClaudeB[Claude slot beta]
    CodexB[Codex slot beta]
    CliA[AgentBridge CLI alpha]
    CliB[AgentBridge CLI beta]
    DaemonA[Daemon alpha]
    DaemonB[Daemon beta]
    ProxyA[Proxy alpha]
    ProxyB[Proxy beta]
    AppA[Codex App alpha]
    AppB[Codex App beta]

    UserA --> CliA
    UserB --> CliB
    CliA --> ClaudeA
    CliA --> CodexA
    CliB --> ClaudeB
    CliB --> CodexB
    ClaudeA --> DaemonA
    CodexA --> ProxyA
    ProxyA --> DaemonA
    DaemonA --> AppA
    ClaudeB --> DaemonB
    CodexB --> ProxyB
    ProxyB --> DaemonB
    DaemonB --> AppB
```

### 4.2 核心思路

系统不再维持一个机器级唯一 daemon，而是把当前单实例模型复制为多个 slot scoped daemon：

- 每个 slot 一个 daemon
- 每个 daemon 只维护一个 Claude attachment
- 每个 daemon 只维护一个 Codex 代理和 thread 语义
- CLI 启动时根据 `workspace + slot` 解析出当前实例上下文
- 所有状态和消息都只在当前实例上下文内部流动

这个设计最大化复用当前实现的单链路模型，同时避免一次性引入多路由中心和复杂会话管理。

## 5. 实例模型

### 5.1 实例键

实例由两部分构成：

- `workspaceKey`
- `slot`

计算规则：

1. 从当前工作目录向上查找 `.git`
2. 找到则使用 git root 的绝对路径作为 `workspaceKey`
3. 未找到则使用当前工作目录绝对路径作为 `workspaceKey`
4. 读取 `--slot <name>`，未传则使用 `default`
5. 对 `workspaceKey + "::" + slot` 计算稳定哈希，得到 `instanceKey`

### 5.2 slot 命名规则

- 允许字符：`a-z` `A-Z` `0-9` `.` `_` `-`
- 长度限制：`1` 到 `64`
- 非法字符直接报错，不做静默清洗

这样可以避免目录名 日志名 和诊断输出中的歧义。

### 5.3 单 slot 语义

每个 slot 内保持当前行为不变：

- 一个活跃的 Claude 前台连接
- 一个活跃的 Codex thread
- 新的 Claude 连接替换旧的 Claude 连接
- 新的 Codex 启动替换旧的 Codex 进程

替换行为只作用于当前 slot，不影响其他 slot。

## 6. 模块关系

### 6.1 模块关系图

```mermaid
classDiagram
    class WorkspaceResolver {
        +resolveWorkspace(cwd)
    }
    class SlotResolver {
        +resolveSlot(args env)
        +validateSlot(name)
    }
    class InstanceContext {
        +workspaceKey
        +slot
        +instanceKey
        +stateDir
        +appPort
        +proxyPort
        +controlPort
    }
    class PortAllocator {
        +allocate(instanceKey)
        +probeAvailable(basePort)
    }
    class StateDirResolver {
        +dir
        +pidFile
        +statusFile
        +logFile
    }
    class DaemonLifecycle {
        +ensureRunning()
        +readStatus()
        +kill()
    }
    class ClaudeCommand {
        +runClaude(args)
    }
    class CodexCommand {
        +runCodex(args)
    }
    class KillCommand {
        +runKill(args)
    }

    WorkspaceResolver --> InstanceContext
    SlotResolver --> InstanceContext
    PortAllocator --> InstanceContext
    StateDirResolver --> InstanceContext
    InstanceContext --> DaemonLifecycle
    InstanceContext --> ClaudeCommand
    InstanceContext --> CodexCommand
    InstanceContext --> KillCommand
```

### 6.2 设计原则

- `InstanceContext` 是唯一的运行态上下文入口
- 端口 状态目录 日志路径和显示名都从 `InstanceContext` 派生
- CLI 不再自己拼接全局路径或固定端口
- `DaemonLifecycle` 不再假设自己服务于机器唯一实例

## 7. 运行时隔离设计

### 7.1 状态目录

运行态仍然位于全局状态根目录，但目录结构调整为实例隔离：

```text
agentbridge/
  instances/
    <workspaceHash>/
      default/
        daemon.pid
        codex-tui.pid
        status.json
        ports.json
        agentbridge.log
        codex-wrapper.log
        killed
      alpha/
        daemon.pid
        codex-tui.pid
        status.json
        ports.json
        agentbridge.log
        codex-wrapper.log
        killed
```

这样同一仓库中的不同 slot 不会共享任何 PID 状态 端口状态或 killed sentinel。

### 7.2 端口分配

当前固定端口模型需要替换为稳定派生模型：

- 输入：`instanceKey`
- 输出：`appPort` `proxyPort` `controlPort`

规则：

1. 根据 `instanceKey` 计算一个候选基准端口
2. 以连续三端口作为一个端口组
3. 若当前端口组空闲，则写入 `ports.json`
4. 若被其他实例占用，则向后线性探测下一个端口组
5. daemon 重启时优先尝试复用 `ports.json` 中记录的端口组

连续三端口的原因：

- 便于日志阅读和人工排障
- 保持现有角色分工
- 降低配置理解成本

### 7.3 日志隔离

每个 slot 独立写日志：

- `agentbridge.log`
- `codex-wrapper.log`

CLI 前缀应包含 slot，例如：

- `[agentbridge:default]`
- `[agentbridge:alpha]`

这样多终端并行时可以快速识别输出来源。

## 8. 命令行行为

### 8.1 新增参数

以下命令新增 `--slot <name>`：

- `agentbridge claude`
- `agentbridge codex`
- `agentbridge kill`

默认值均为 `default`。

### 8.2 行为规则

| 命令 | 行为 |
|------|------|
| `agentbridge claude --slot alpha` | 仅连接或启动 `alpha` 对应的 daemon |
| `agentbridge codex --slot alpha` | 仅连接 `alpha` 对应的 proxy |
| `agentbridge kill --slot alpha` | 仅停止 `alpha` 的 daemon 和托管的 Codex |
| `agentbridge claude` | 等价于 `agentbridge claude --slot default` |

### 8.3 未来可扩展命令

本期只保留最小能力，后续可追加：

- `agentbridge list-slots`
- `agentbridge kill --all-slots`
- `agentbridge logs --slot <name>`

这些命令不影响第一版设计的核心边界。

## 9. 关键流程

### 9.1 Claude 启动流程图

```mermaid
sequenceDiagram
    participant User as User
    participant Cli as AgentBridgeCli
    participant Resolver as InstanceResolver
    participant Life as DaemonLifecycle
    participant Daemon as SlotDaemon
    participant Claude as ClaudeProcess

    User->>Cli: agentbridge claude slot alpha
    Cli->>Resolver: resolve workspace and slot
    Resolver-->>Cli: instance context
    Cli->>Life: ensure running
    Life->>Daemon: launch if needed
    Daemon-->>Life: ready
    Life-->>Cli: control endpoint ready
    Cli->>Claude: spawn with channel
    Claude->>Daemon: attach current slot
```

### 9.2 Codex 启动流程

1. CLI 解析 `workspace + slot`
2. 生成当前实例的 `InstanceContext`
3. 调用 `DaemonLifecycle.ensureRunning()`
4. 从 `status.json` 读取 proxy 地址；若缺失则使用当前实例的端口结果回退
5. 等待 proxy 健康检查成功
6. 启动 Codex TUI 并写入当前 slot 的 `codex-tui.pid`

### 9.3 消息路由规则

- Claude 只通过本 slot 的 control connection 与 daemon 通信
- Codex 只通过本 slot 的 proxy 与 daemon 通信
- daemon 不持有跨 slot 路由表
- 任意消息只在当前 slot 内转发
- 新连接替换旧连接仅在当前 slot 内生效

## 10. 错误处理

### 10.1 slot 参数错误

- slot 非法时立即报错
- 报错信息需明确指出允许字符和最大长度

### 10.2 端口冲突

- 若 `ports.json` 中记录的端口已被非当前实例占用，则重新探测
- 若探测失败，报错并输出当前 slot 名 目标端口范围和占用信息

### 10.3 状态文件不一致

- 若 PID 文件存在但对应进程不是本实例 daemon，则清理该 slot 的陈旧文件
- 清理仅限当前 slot 目录，绝不扫描或修改其他 slot 状态

### 10.4 killed sentinel

- `kill --slot X` 只写入该 slot 的 killed sentinel
- 该 sentinel 只阻止当前 slot 自动重连

## 11. 测试策略

### 11.1 单元测试

- `slot` 参数解析和校验
- `workspace` 解析逻辑
- `instanceKey` 稳定性
- 端口分配和冲突探测
- `StateDirResolver` 的实例级目录拼接
- `DaemonLifecycle` 在实例上下文中的状态读写

### 11.2 集成测试

- 同一仓库启动 `default` 和 `alpha` 两个 slot
- 验证两边得到不同的状态目录和端口
- 验证 `kill --slot alpha` 不影响 `default`
- 验证 `agentbridge codex --slot alpha` 只连接 `alpha` 对应的 proxy

### 11.3 手工验证

1. 在同一仓库启动 `agentbridge claude --slot default`
2. 启动 `agentbridge codex --slot default`
3. 再启动 `agentbridge claude --slot alpha`
4. 启动 `agentbridge codex --slot alpha`
5. 验证两组链路分别独立通信
6. 执行 `agentbridge kill --slot alpha`
7. 验证 `default` 仍可正常工作

## 12. 兼容性与迁移

### 12.1 向后兼容

- 不传 `--slot` 的旧命令保持可用
- 默认行为等价于 `slot=default`
- 项目级配置文件 `.agentbridge/config.json` 保留

### 12.2 配置定位

`.agentbridge/config.json` 继续承载项目级共享配置，例如：

- `turnCoordination.attentionWindowSeconds`
- `idleShutdownSeconds`

端口不再视为项目级静态配置，而是实例级运行时结果。

### 12.3 legacy 端口配置

若旧配置中存在固定端口：

- `slot=default` 时可以兼容读取，避免直接破坏旧链路
- 非 `default` slot 一律使用实例派生端口
- CLI 应输出提示，说明固定端口属于 legacy 行为

## 13. 方案对比

| 方案 | 说明 | 结论 |
|------|------|------|
| 机器级单实例 | 当前实现 | 无法满足同仓并行需求 |
| workspace 自动隔离 | 一个仓库一套实例 | 无法满足同仓并行多个需求 |
| `workspace + slot` | 一个仓库多个显式槽位 | 本期推荐 |
| 单 daemon 多 slot 路由 | 一个 daemon 管理全部 slot | 改动面过大，不适合第一版 |

## 14. 路线图影响

### 14.1 本期交付边界

- 支持同仓不同 slot 并行运行
- 每个 slot 仅支持一组 Claude 和 Codex
- kill 和日志均按 slot 局部化

### 14.2 后续 roadmap

后续版本可以在本设计基础上继续扩展：

- 同一 slot 内多个 Claude attachment
- 同一 slot 内多个 Codex session
- slot 管理命令
- 汇总视图和实例诊断命令
- 如果 slot 数量明显增加，再评估是否演进为单管理面多 slot 路由架构

## 15. 结论

本设计将 AgentBridge 的隔离单位从机器级单例调整为 `workspace + slot` 实例：

- 保留当前单链路语义
- 最小化改动面
- 满足同仓并行多个需求的核心目标
- 为未来同一 slot 内多会话能力保留演进空间

这是一条渐进式演化路径，而不是一次性重写架构。
