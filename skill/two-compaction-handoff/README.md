# two-compaction-handoff

一个给 DeepSeek Harness（DSH）用的 skill：**执行任务期间累计成功压缩达到 2 次，或任务推进到新的阶段时，停止原任务、生成完整交接简报，并通过联动插件在当前工作区新建会话继续任务。** 普通交流、问答、闲聊和未进入执行的规划不触发。

## 两种触发方式

1. **压缩阈值（reason: "compaction"）**：当前会话日志中成功 `compaction/summary` 达到 2 次。只在任务开始/恢复、出现新 `<compacted-summary>` 或 `/compact` 结果、用户明确要求时核查（事件驱动，不每步查）。
2. **阶段推进（reason: "stage_transition"）**：任务已真实进入下一阶段；**不需要等压缩次数达到 2**。AI 根据新阶段自行拟一个更合适的全新标题，不沿用旧标题。

**两种交接简报（包括阶段推进）都必须写明：与权威技术文档冲突时以技术文档为准；新会话还要持续维护技术文档。** 两种都必须属于“正在执行、有未完成步骤”的任务。普通交流、知识问答、解释、闲聊、只是规划项目/比较方案/拆步骤，以及任务完成后的复盘，不提醒、不总结、不停止、不新建。不确定时按普通讨论。

## 命名标准

- 压缩阈值交接：`<当前任务进度>｜<前一个会话标题>`。例：旧「程序框架搭建」+ progress「核心渲染实现中」→ **核心渲染实现中｜程序框架搭建**。插件自动拼接，`progress` 只传进度短语。
- 阶段推进交接：AI 自行想新的阶段标题，通过 `new_title` 传入，例旧「程序框架搭建」→ **核心渲染实现**。不得与旧标题相同或只做继承式拼接。
- 两种交接都必须生成完整、自包含的 `handoff` 简报（不是只写标题或摘要）。

## 联动插件

- 插件：工作区根目录 `two-compaction-handoff-plugin/`（v0.1.2，工具 `handoff_to_new_session`）。
- 压缩阈值调用：`{ mode: "task_execution", reason: "compaction", progress, handoff }`
- 阶段推进调用：`{ mode: "task_execution", reason: "stage_transition", new_title, handoff }`
- 插件在当前工作区新建**全新普通会话**（不是 fork，计数从 0 开始）、设置新标题、发送交接简报、复制 preset/模型、暂停旧 active goal、清空旧 inbox、`concludeTurn()` 结束旧轮次。

## 技术文档权威与维护

- 简报必须列出技术文档路径、相关章节和更新时间，并写明冲突时以技术文档为准。
- 交接前先把已确认的设计、决策、接口、验收结果和重要坑写回技术文档；来不及则列「文档待维护清单」作为新会话第一步。
- 持续维护不是可选项：不能只依赖对话摘要。

## 文件

| 文件 | 用途 |
|---|---|
| `SKILL.md` | 触发判断、命名标准、停告与交接流程 |
| `references/handoff-template.md` | 精简交接简报模板（50 行、约 800 字，为旧稿的三分之一） |
| `scripts/compaction-count.mjs` / `.sh` | 只读压缩计数器 |
| `tests/compaction-count.test.mjs` | 计数器 9 项单测 |

## 计数口径

统计当前 Session 日志中按 `compactionId` 去重的成功 `compaction/summary`；失败尝试与 `compaction/prune` 不算。新普通会话从 0 开始；fork 继承计数仍算。只读，不输出压缩摘要正文。

## 手动运行 / 测试

```bash
sh "<skill-dir>/scripts/compaction-count.sh"
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/compaction-count.test.mjs
```

## 边界

- 语义判断（任务/讨论、是否进入新阶段、标题与简报内容）仍由 skill 驱动模型完成，不是代码校验。
- 插件确认阈值、创建会话、写标题、发送简报、暂停 goal、结束旧轮次等机械动作；完整简报始终由 AI 通过 `handoff` 参数提供。
- 其他后台 job/子代理不会因交接而被撤销，应写进简报。
- 全局 `~/.dsh/AGENTS.md` 同步了同一套两种触发与命名规则。