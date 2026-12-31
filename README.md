# two-compaction-handoff

> **AI 生成与上传声明**
>
> 本仓库完全由 AI 生成并上传。skill、Host 插件、脚本、测试和全部文档均由 AI 编写，Git 提交、仓库创建与推送也由 AI 完成；用户提出需求、确认方向并授权发布。

DeepSeek Harness（DSH）的任务交接 skill 与配套 Host 插件。

任务执行期间，满足下面任一条件时，skill 会要求 Agent 提醒用户、停止原任务、生成交接简报，并通过插件在当前工作区新建会话继续任务：

1. 当前会话累计成功上下文压缩达到 2 次；
2. 任务真实推进到新的阶段。

普通交流、问答、闲聊以及尚未进入执行的规划不触发。

## 仓库结构

- `skill/two-compaction-handoff/`：技能正文、交接简报模板、压缩计数脚本与测试。
- `plugin/two-compaction-handoff-plugin/`：DSH Host 插件，注册 `handoff_to_new_session` 工具。

## 功能

### 压缩阈值交接

- 条件：当前会话日志里按 `compactionId` 去重的成功 `compaction/summary` 达到 2 次。
- 新会话标题：`<当前任务进度>｜<前一个会话标题>`，例如“核心渲染实现中｜程序框架搭建”。
- 调用参数：`mode: "task_execution"`、`reason: "compaction"`、`progress`、`handoff`。

### 阶段推进交接

- 任务完成一个阶段并进入新的执行阶段时触发，不要求压缩达到 2 次。
- AI 需要自行想一个新的阶段标题，通过 `new_title` 传入，不得沿用旧标题。
- 同样生成完整交接简报（`handoff`），不是只换标题。
- 调用参数：`mode: "task_execution"`、`reason: "stage_transition"`、`new_title`、`handoff`。

### 交接简报

压缩阈值交接和阶段推进交接共用 `references/handoff-template.md`。简报必须包含目标与验收、已确认现状、已完成、决定与坑、下一步、风险、文件与命令、交接边界，以及权威技术文档。

简报与技术文档冲突时，以技术文档为准；新会话需要持续把新确认的设计、决策、接口和验收结果写回技术文档，不能只依赖对话。

### 停止旧会话

插件在交接成功后：暂停旧会话的 active goal，避免 Goal Round 自动续跑；清空旧会话此刻的未处理 inbox；调用 `exec.concludeTurn()` 结束旧轮次。

## 安装

### Skill

在 DSH home 中安装到用户级技能目录，所有工作区都可发现：

```bash
mkdir -p ~/.dsh/skills
cp -R skill/two-compaction-handoff ~/.dsh/skills/
```

也可以复制到当前项目的 `.dsh/skills/`。DSH 的 `dsh-skill-filesystem` 会自动发现它。

### 插件

要求 DSH `^0.4.0-rc.2`。在 DSH 的 Plugin Manager 选择“Add plugin”，选中 `plugin/two-compaction-handoff-plugin/`；或者在 DSH 内用 `plugin_manager` 的 `install_bundle` 安装这个目录。

安装后插件行 `two-compaction-handoff-bridge` 应为 enabled、fiber active，工具列表中出现 `handoff_to_new_session`。

## 工具接口

`handoff_to_new_session` 的参数：

| 参数 | 用途 |
|---|---|
| `mode` | 必须为 `task_execution`，这是任务与普通讨论的语义门。 |
| `reason` | `compaction` 或 `stage_transition`。 |
| `progress` | 仅 `compaction` 使用：简短进度，插件生成 `<progress>｜<旧会话标题>`。 |
| `new_title` | 仅 `stage_transition` 使用：AI 为新阶段拟定的新标题，不得与旧标题相同。 |
| `handoff` | 完整交接简报 Markdown 原文。 |

返回值包含 `newSessionId`、`newSessionTitle`、`titleApplied`、`handoffReason`、`oldTurnConcluded`、`goalPaused` 等字段。

## 职责边界

- Skill 负责语义判断和内容：是否在执行任务、是否进入新阶段、提醒文字、标题与完整交接简报。
- 插件负责机械动作和校验：压缩阈值、创建同工作区的新会话、设置标题、发送简报、暂停 goal、清空旧 inbox、结束旧轮次、防止重复新建。
- 插件无法从语义上判断普通讨论；它只接受显式的 `mode: "task_execution"`。

## 测试

在项目根目录分别运行：

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test skill/two-compaction-handoff/tests/compaction-count.test.mjs
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test plugin/two-compaction-handoff-plugin/tests/plugin.test.mjs
```

当前测试：计数器 9 项、插件 18 项，共 27 项通过。

## 更多文档

- [Skill 说明](skill/two-compaction-handoff/README.md)
- [插件说明](plugin/two-compaction-handoff-plugin/README.md)
- [交接简报模板](skill/two-compaction-handoff/references/handoff-template.md)
