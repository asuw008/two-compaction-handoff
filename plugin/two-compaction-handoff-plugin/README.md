# two-compaction-handoff-plugin

`two-compaction-handoff` skill 的联动 DSH Host 插件。它提供 Agent 可调用的工具 `handoff_to_new_session`，用于两种任务交接：

- `reason: "compaction"`：任务会话累计成功压缩达到 2 次；
- `reason: "stage_transition"`：任务真实推进到了新的阶段（不需要压缩达到 2 次）。

两种路径都要求先停止原任务、生成完整交接简报，并在当前工作区新建独立普通会话、把简报发送给它继续任务。**两种简报都必须写明：与技术文档冲突时以技术文档为准；新会话还要持续维护技术文档。** 普通交流、知识问答、闲聊和尚未进入执行的规划不触发。

## 参数

| 参数 | 必填 | 说明 |
|---|---:|---|
| `mode` | 是 | 必须是 `"task_execution"`。普通讨论不能调用。 |
| `reason` | 是 | `"compaction"` 或 `"stage_transition"`。 |
| `progress` | compaction 时是 | 当前任务进度短语，插件会生成 `<progress>｜<旧会话标题>`。不要传分隔符。 |
| `new_title` | stage_transition 时是 | AI 为新阶段自拟的完整新标题；不得与旧标题相同。 |
| `handoff` | 是 | 完整自包含的 Markdown 交接简报正文。会作为新会话第一条消息发送。 |

## 命名标准

- **压缩阈值交接**：`<当前任务进度>｜<前一个会话标题>`。例：旧标题「程序框架搭建」+ progress「核心渲染实现中」→ **核心渲染实现中｜程序框架搭建**。
- **阶段推进交接**：AI 自行思考一个适合新阶段的新标题，例如旧标题「程序框架搭建」→ **核心渲染实现**。不得只加进度前缀或继续沿用旧标题；插件拒绝与旧标题完全相同的 `new_title`。
- 插件通过 `sessionTitle.rename(newAgent.session, newSessionTitle)` 写入新会话标题，并在回执里返回 `newSessionTitle` / `titleApplied`。

## 执行动作

1. 学习当前 `exec.agent.session.readEvents()`，按 `compactionId` 去重统计成功 `compaction/summary`。`compaction` 路径少于 2 次直接拒绝；`stage_transition` 路径不需要计数阈值。
2. 读取旧会话标题（`sessionTitle.get`），检查阶段新标题不能只是旧标题。
3. 优先用 `workspaceRegistry.resolveBySession(oldId)` 找当前工作区，再用 `sessionController.create({ workspaceId, agentPreset })` 创建**全新普通会话**（不是 fork，压缩计数从 0 开始）；没有工作区归属时退回旧会话 `cwd`。
4. 用新标题调用 `sessionTitle.rename`；把旧会话模型选择复制到新会话（失败只记 warning，继续）；发送 `mode: 'queue'` 的完整交接简报，requestId 固定，可用于重试去重。
5. 若旧会话有 phase 为 `active` 的 goal，用当前 `{id, revision}` 调用 `ctx.goals.pause(agent, ref)`，变为 `paused` 并 disarm 自动续行。**必须在 `concludeTurn()` 之前完成**，否则 `goal-round-driver` 会用新的 Goal Round 再次唤醒旧会话（v0.1.1）。
6. 清空旧会话此刻的未处理 inbox，调用 `exec.concludeTurn()`。
7. 返回 `newSessionId`、`newSessionTitle`、`titleApplied`、`handoffReason`、`oldTurnConcluded`、`goalPaused` 等收据。

## 幂等与失败

- 同一 Host 进程里，旧会话成功交接后再次调用会返回同一收据，不会再次新建会话。
- 新会话已建好但发送交接消息失败时，下一次调用复用这个新会话与同一个 requestId；不会重复建会话。
- 暂停 active goal 失败时不会把交接伪装成成功，也不会 `concludeTurn`；重试时复用新会话。
- 幂等记录在插件内存中，DSH 重启后不保留；重启后再次调用会再建一个新会话。
- `clearedPendingInbox` 只表示清空 inbox 成功；后台 job、子代理和外部副作用不会被本插件撤销。交接单必须写明它们的状态。

## Skill vs Plugin 职责边界（已验证）

| 需求 | 归属 | 原因 / 验证 |
|---|---|---|
| 判断执行任务还是普通交流/规划 | **Skill** | 语义判断，事件日志不能可靠区分；不确定时按普通讨论不触发。 |
| 判断是否进入新阶段、为什么进度短语/新阶段标题合适 | **Skill** | 语义判断；插件只要求 `reason`、`progress` / `new_title` 并拒绝明显不合规的标题。 |
| 压缩阈值的真实计数 | **Plugin 再校验 + Skill 预检** | 模型可能误判；插件从 `compaction/summary` 重新数一次，<2 的 `compaction` 路径拒绝。 |
| 用户提醒文案与完整交接简报 | **Skill** | 需要上下文、语言和归纳；两种交接路径都要写 `handoff` 简报。 |
| 新建会话、同工作区、标题写入、复制模型/preset、发送简报、暂停 goal、结束旧轮次 | **Plugin** | 需要 Host 服务权限与原子动作；skill 只能提醒模型，不能强制。 |
| 防重复新建、失败重试 | **Plugin** | 内存收据与固定 requestId，代码保证。 |
| 不要把普通讨论当任务 | **Skill 主判断 + Plugin 的 mode 门** | 插件不能读心；插件只接受显式 `mode: "task_execution"`，仍可能误判语义。 |

## 实际修复记录

### v0.1.1：旧会话在 concludeTurn 后仍被 Goal Round 复活

实际旧会话日志：`handoff_to_new_session` 成功后 turn 38 以 `completed` 结束，但旧会话 goal 仍 active；随后 `goal-round-driver` 入队 `<goal_round>` Round 25/26，旧会话又启动 turn 39、40。`exec.concludeTurn()` 只结束当前 turn，不会暂停 goal。

修复：在 `concludeTurn()` 前通过 `ctx.goals.get(agent)` 取 `{id, revision}` 并调用 `ctx.goals.pause(agent, ref)`；返回新增 `goalPaused`。暂停失败时不 `concludeTurn`，再次调用可复用同一新会话重试。

### v0.1.2：阶段推进交接与命名

新增 `reason: "stage_transition"`：无需 2 次压缩，由 AI 自拟新阶段 `new_title`，同样生成完整交接简报并换到新会话。`reason: "compaction"` 新增 `progress`，新标题自动拼成 `<进度>｜<旧会话标题>`。

### v0.1.3：技术文档权威与持续维护

两种交接（含阶段推进）的简报模板新增第 0 节「权威技术文档」：列出文档路径，并写明简报冲突时以技术文档为准；新会话持续维护技术文档。插件发送给新会话的首条消息也固定加入同一要求，避免漏写。

测试新增断言：首条交接消息包含「技术文档为准」与「持续维护」。当前插件 18 项 + 计数器 9 项 = 27/27 通过。

## 测试

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/plugin.test.mjs
```

当前插件 18 项单测 + 计数器 9 项单测，共 27/27 通过；覆盖阈值门、任务/讨论门、同工作区新建、双路径命名、阶段推进低于阈值、标题写入、active goal 暂停、停止、幂等与重试。

## 安装验证

- `plugin_manager` 中 `include:two-compaction-handoff-bridge` 为 `enabled: true`、`fiberPhase: active`。
- 当前步骤工具表有 `tools.handoff_to_new_session`。
- 在 0/2 压缩的真实会话调用该工具被阈值门拒绝；不再创建会话。
- 真实两次压缩的端到端触发未在本会话重做（会改变真实会话），由 mock Host 的单测覆盖。