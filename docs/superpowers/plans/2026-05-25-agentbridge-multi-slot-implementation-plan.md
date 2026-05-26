# AgentBridge 多槽位实例实施计划

> 日期：2026-05-25
>
> 来源 spec：`docs/superpowers/specs/2026-05-25-agentbridge-multi-slot-design.md`
>
> 状态：待执行

## 1. 交付目标

本计划把 AgentBridge 从机器级单实例改造成 `workspace + slot` 级实例，同时保持默认命令兼容：

- `agentbridge claude`、`agentbridge codex`、`agentbridge kill` 默认等价于 `--slot default`
- `agentbridge claude --slot alpha` 与 `agentbridge codex --slot alpha` 使用同一套独立状态目录、端口组和日志
- `kill --slot X` 只停止当前 slot 的 daemon 和托管 Codex TUI
- 单个 slot 内仍保持现有语义：一个 Claude 前台连接、一个 Codex thread、新连接只替换本 slot 内旧连接

非目标保持不变：不做中央多路由 daemon，不支持同 slot 多 Claude 或多 Codex，不新增 slot 管理命令。

## 2. 总体策略

先引入实例上下文，再让现有模块改为消费上下文，最后接入 CLI 参数和测试。这样可以把改动集中在运行态解析层，避免 `bridge.ts`、`daemon.ts`、CLI 命令各自拼状态路径和端口。

核心新增模块建议：

- `src/instance-context.ts`：解析 workspace、slot、instanceKey、stateDir、端口组
- `src/slot.ts`：slot 参数提取与校验，也可并入 `instance-context.ts`
- `src/port-allocator.ts`：稳定端口组派生、复用 `ports.json`、冲突探测

现有模块调整原则：

- `StateDirResolver` 负责“根目录 + 实例目录”的路径拼接
- `DaemonLifecycle` 只依赖传入的 `StateDirResolver` 和 `controlPort`，不自己推断实例
- `bridge.ts`、`daemon.ts` 和 CLI 入口统一通过 `InstanceContext` 拿端口、状态目录、日志前缀

## 3. 阶段一：实例上下文基础设施

### 3.1 新增 slot 解析与校验

涉及文件：

- `src/instance-context.ts`
- `src/unit-test/instance-context.test.ts`

实现内容：

1. 提供 `parseSlotArg(args: string[]): { slot: string; restArgs: string[] }`。
2. 支持 `--slot alpha` 和 `--slot=alpha`。
3. 未传时返回 `default`。
4. 非法 slot 直接抛错，错误信息包含允许字符和长度限制。
5. 从传给 Claude/Codex 的原始参数中移除 `--slot`，避免下游原生命令误解析。

校验规则：

```text
^[A-Za-z0-9._-]{1,64}$
```

测试点：

- 默认 slot
- `--slot alpha`
- `--slot=alpha`
- slot 参数缺值
- 空字符串、超过 64 字符、包含空格或路径分隔符时报错
- `restArgs` 保留其他原生命令参数顺序

### 3.2 新增 workspace 解析

涉及文件：

- `src/instance-context.ts`
- `src/unit-test/instance-context.test.ts`

实现内容：

1. 从 `cwd` 向上查找 `.git`。
2. 找到则使用 git root 绝对路径作为 `workspaceKey`。
3. 未找到则使用当前目录绝对路径作为 `workspaceKey`。
4. 路径标准化使用 Node `resolve()`，不要依赖 shell 命令。

测试点：

- `.git` 在当前目录
- `.git` 在父目录
- 无 `.git` 时回退当前目录
- nested cwd 返回同一个 workspaceKey

### 3.3 实例 key 与目录结构

涉及文件：

- `src/instance-context.ts`
- `src/state-dir.ts`
- `src/unit-test/instance-context.test.ts`
- `src/unit-test/state-dir.test.ts`

实现内容：

1. 用 `workspaceKey + "::" + slot` 生成稳定 `instanceKey`。
2. 用 workspace hash 生成实例目录：
   `agentbridge/instances/<workspaceHash>/<slot>/`
3. 保留 `AGENTBRIDGE_STATE_DIR` 作为运行态根目录覆盖。
4. `StateDirResolver` 增加可选 `instancePath` 或 `instanceContext` 构造参数。
5. 默认旧构造行为可暂时保留，便于测试和渐进迁移。

建议类型：

```ts
export interface InstanceContext {
  workspaceKey: string;
  workspaceHash: string;
  slot: string;
  instanceKey: string;
  stateDir: StateDirResolver;
  appPort: number;
  proxyPort: number;
  controlPort: number;
  logPrefix: string;
}
```

测试点：

- 同 workspace 同 slot 生成相同 instanceKey
- 同 workspace 不同 slot 生成不同 instanceKey
- 不同 workspace 同 slot 生成不同 instanceKey
- state paths 落在 `instances/<workspaceHash>/<slot>/`
- `logPrefix` 为 `[agentbridge:<slot>]`

## 4. 阶段二：端口组分配

涉及文件：

- `src/port-allocator.ts`
- `src/instance-context.ts`
- `src/unit-test/port-allocator.test.ts`

实现内容：

1. 根据 `instanceKey` 派生候选基准端口。
2. 每个实例使用连续三端口：`appPort`、`proxyPort`、`controlPort`。
3. 优先读取当前 slot 的 `ports.json` 并验证三端口可用或已被本实例 daemon 使用。
4. 若不可用，按端口组三个一组向后线性探测。
5. 成功后写回当前 slot 的 `ports.json`。

建议约束：

- 端口范围避开当前固定默认端口附近的冲突，可选 `46000-59999`。
- 端口组必须完整可用，不能只替换其中一个端口。
- `slot=default` 且存在 legacy 配置端口时，第一版可以优先使用旧配置端口组以保持兼容。
- 非 `default` slot 不读取 `.agentbridge/config.json` 里的固定端口作为运行端口。

测试点：

- 相同 instanceKey 稳定派生同一候选端口组
- 不同 slot 通常得到不同端口组
- `ports.json` 存在且可用时复用
- `ports.json` 指向被占用端口时重新探测并覆盖
- 探测失败时错误包含 slot 和候选端口范围

## 5. 阶段三：运行态模块接入 InstanceContext

### 5.1 CLI 命令接入

涉及文件：

- `src/cli.ts`
- `src/cli/claude.ts`
- `src/cli/codex.ts`
- `src/cli/kill.ts`
- `src/unit-test/cli.test.ts`

实现内容：

1. `claude`、`codex`、`kill` 三个命令解析 `--slot`。
2. `cli.ts` 将 `restArgs` 传给 `runKill(restArgs)`，而不是无参调用。
3. `runClaude` 和 `runCodex` 用解析后的 `restArgs` 继续做 owned flag 检查。
4. 三个命令都通过 `resolveInstanceContext({ args, cwd, env })` 获取上下文。
5. 日志统一使用 `context.logPrefix`。
6. `agentbridge --help` 增加 slot 示例，但不新增 list/logs 等未来命令。

注意事项：

- `--slot` 是 AgentBridge 自有参数，不应传给 `claude` 或 `codex`。
- `agentbridge codex exec --slot alpha` 的语义需要明确：推荐仍由 AgentBridge CLI 消费 `--slot`，但非 TUI subcommand 不注入 bridge flags。
- `agentbridge kill --slot alpha` 的输出需要说明只停止当前 slot。

测试点：

- `runClaude(["--slot", "alpha", "--resume"])` 传给 shim 的参数不包含 `--slot`
- `runCodex(["--slot=alpha", "--model", "o3"])` 使用 alpha 的 proxyUrl
- `runKill(["--slot", "alpha"])` 只读取 alpha 状态目录
- 非法 slot 退出码为 1 且 stderr 有清晰错误

### 5.2 bridge 前台接入

涉及文件：

- `src/bridge.ts`
- `src/unit-test/e2e-reconnect.test.ts`
- `src/unit-test/dual-mode.test.ts`

实现内容：

1. `bridge.ts` 从环境读取 `AGENTBRIDGE_SLOT`，默认 `default`。
2. 使用 `InstanceContext` 创建 stateDir 和 control port。
3. `runClaude` 启动 Claude 时注入 `AGENTBRIDGE_SLOT`、`AGENTBRIDGE_STATE_DIR`、`AGENTBRIDGE_CONTROL_PORT`。
4. 提示文案中的 `agentbridge codex` 补上当前 slot，例如 `agentbridge codex --slot alpha`。
5. killed sentinel 检查只针对当前 slot 的状态目录。

测试点：

- bridge 在不同 slot 环境下连接不同 control port
- killed sentinel 只让当前 slot 进入 disabled state
- ready/killed/reconnect 文案包含正确 slot 或对应命令

### 5.3 daemon 接入

涉及文件：

- `src/daemon.ts`
- `src/codex-adapter.ts`（如需要传日志路径，无行为重写）
- `src/unit-test/e2e-reconnect.test.ts`

实现内容：

1. `daemon.ts` 从环境读取当前实例的 state dir 与三端口。
2. `CodexAdapter` 使用 `context.appPort` 和 `context.proxyPort`。
3. `DaemonLifecycle.writeStatus()` 写入 `slot`、`workspaceKey`、`instanceKey`、三端口和 pid。
4. 日志前缀包含 slot。
5. current status/ready 响应可包含 `slot` 和 `instanceKey`，便于排障。

测试点：

- daemon 写出的 `status.json` 包含当前 slot 和端口组
- 两个 slot 的 status/log/pid 文件互不覆盖
- 当前已有 turn/buffer/reconnect 行为不变

## 6. 阶段四：生命周期与 kill 隔离

涉及文件：

- `src/daemon-lifecycle.ts`
- `src/cli/kill.ts`
- `src/unit-test/daemon-lifecycle.test.ts`
- `src/e2e-cli.test.ts`

实现内容：

1. `DaemonLifecycle.launch()` 启动 daemon 时传入：
   - `AGENTBRIDGE_SLOT`
   - `AGENTBRIDGE_WORKSPACE_KEY`
   - `AGENTBRIDGE_INSTANCE_KEY`
   - `AGENTBRIDGE_STATE_DIR`
   - `CODEX_WS_PORT`
   - `CODEX_PROXY_PORT`
   - `AGENTBRIDGE_CONTROL_PORT`
2. `markKilled()`、`clearKilled()`、`wasKilled()` 已天然跟 stateDir 走，只需确保 stateDir 是 slot 级。
3. `cleanup()` 只删除当前 slot 的 pid/status/lock 文件，不扫描其他目录。
4. `killManagedCodexTui()` 只读当前 slot 的 `codex-tui.pid`。
5. PID 校验继续保守，避免误杀非 AgentBridge 进程。

测试点：

- alpha kill 后 default 的 pid/status 仍存在
- alpha killed sentinel 不影响 default bridge auto reconnect
- stale pid 清理只发生在 alpha 目录
- launch env 包含 slot 和三端口

## 7. 阶段五：兼容与 legacy 配置

涉及文件：

- `src/config-service.ts`
- `src/instance-context.ts`
- `src/cli/codex.ts`
- `src/unit-test/config-service.test.ts`
- `src/e2e-cli.test.ts`

实现内容：

1. `.agentbridge/config.json` 继续作为项目级配置，只保留行为配置和 legacy 端口读取能力。
2. `slot=default` 时，如果旧配置存在 `codex.appPort` / `codex.proxyPort`，允许作为默认候选端口。
3. 非 default slot 不使用 legacy 固定端口。
4. CLI 在 default slot 使用 legacy 端口时输出一次提示：固定端口是 legacy 行为，多 slot 使用实例派生端口。
5. 不在第一版迁移或删除用户 config 字段。

测试点：

- default slot 保持旧 config 端口可用
- alpha slot 即使 config 写了 4500/4501，也会使用实例派生端口
- legacy 提示不会污染 JSON 状态文件

## 8. 阶段六：集成测试与手工验证

### 8.1 自动测试

新增或扩展：

- `src/unit-test/instance-context.test.ts`
- `src/unit-test/port-allocator.test.ts`
- `src/unit-test/state-dir.test.ts`
- `src/unit-test/daemon-lifecycle.test.ts`
- `src/unit-test/cli.test.ts`
- `src/e2e-cli.test.ts`

建议新增 E2E 场景：

1. 在同一 fake project 中运行 `agentbridge claude --slot default` 和 `agentbridge claude --slot alpha`。
2. 验证两个 fake daemon launch 使用不同 state dir 与 control port。
3. 启动 `agentbridge codex --slot alpha`，验证 shim 收到 alpha proxyUrl。
4. 执行 `agentbridge kill --slot alpha`，验证 default slot 的 pid/status 未被删除。
5. 非法 slot 调用直接失败，不启动 daemon。

执行命令：

```bash
bun run typecheck
bun test src/unit-test/instance-context.test.ts
bun test src/unit-test/port-allocator.test.ts
bun test src/unit-test/state-dir.test.ts
bun test src/unit-test/daemon-lifecycle.test.ts
bun test src/unit-test/cli.test.ts
bun test src/e2e-cli.test.ts
```

最终提交前执行：

```bash
bun run typecheck && bun test src
bun run build:plugin
bun run verify:plugin-sync
```

### 8.2 手工验证

在同一仓库中验证：

```bash
agentbridge claude --slot default
agentbridge codex --slot default
agentbridge claude --slot alpha
agentbridge codex --slot alpha
agentbridge kill --slot alpha
```

检查点：

- 两组链路状态目录不同
- 两组端口组不同
- alpha 通信不会出现在 default Claude 中
- kill alpha 后 default 仍能继续收发消息
- `agentbridge claude` 旧用法仍可启动 default slot

## 9. 风险与处理

| 风险 | 影响 | 处理 |
|------|------|------|
| 端口探测和 daemon 启动竞态 | 两个进程可能同时选中同一端口组 | 端口写入应在当前 slot lock 内完成；启动前再次验证端口组 |
| `--slot` 被传给原生命令 | Claude/Codex 参数解析失败 | slot parser 返回 `restArgs`，后续 owned flag 检查只看 `restArgs` |
| legacy 默认端口与新派生端口混用 | default 行为回归或用户困惑 | default slot 明确兼容旧配置，非 default slot 明确使用派生端口并输出提示 |
| stale PID 清理误删其他 slot | 并行任务被误停 | 所有 cleanup 只基于当前 `StateDirResolver` 路径 |
| bridge 插件进程不知道 slot | Claude 前台连回 default | `runClaude` 必须注入 `AGENTBRIDGE_SLOT` 和当前 control port env |
| 测试 harness 假设单 stateDir | E2E 大量失败 | 先更新 harness 支持 instance state dir，再扩展多 slot 场景 |

## 10. 推荐提交切分

1. `feat: add instance context and slot parsing`
   - 新增 slot/workspace/hash/stateDir 基础设施和单测
2. `feat: allocate ports per agentbridge slot`
   - 新增端口分配器和端口单测
3. `feat: scope daemon lifecycle by instance`
   - daemon lifecycle、bridge、daemon 接入 context
4. `feat: add slot flag to claude codex kill`
   - CLI 参数、help 文案、wrapper 日志前缀
5. `test: cover multi-slot cli isolation`
   - E2E 和兼容性测试补齐

每个提交都应保持 `bun run typecheck` 通过；第三个提交之后需要开始同步关注 `build:plugin`。

## 11. 完成标准

- `agentbridge claude/codex/kill --slot <name>` 可用，默认不传 slot 兼容旧用法
- 同一仓库至少两个 slot 可并行启动，端口、状态、日志、PID、killed sentinel 全部隔离
- `kill --slot alpha` 不影响 `default`
- 非法 slot 有清晰错误
- 单元测试覆盖 slot、workspace、instanceKey、stateDir、port allocator、lifecycle
- E2E 覆盖同仓双 slot 隔离
- 完成 `bun run typecheck && bun test src`，并在修改 `src/` 后执行 `bun run build:plugin`
