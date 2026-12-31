/**
 * two-compaction-handoff bridge.
 *
 * The skill owns judgement and wording: is this a real ongoing task, has the
 * handoff been written, and what warning should the user see. This Host plugin
 * owns the mechanical part after that: verify the compaction threshold from
 * session events, create a fresh ordinary session in the same workspace, send
 * it the handoff, clear the old inbox, and conclude the old turn.
 */
import { randomUUID } from 'node:crypto'

export const name = 'two-compaction-handoff-bridge'
export const inject = ['agents', 'sessionController', 'workspaceRegistry', 'tools']

export const TOOL_NAME = 'handoff_to_new_session'
export const REQUIRED_COMPACTIONS = 2

/** Count distinct successful compaction summaries, matching the skill's checker. */
export function countCompletedCompactions(events) {
  const seen = new Set()
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!event || event.type !== 'compaction/summary') continue
    const id = event.data && typeof event.data.compactionId === 'string'
      ? event.data.compactionId
      : null
    seen.add(id ?? 'missing-id:' + (event.seq ?? index))
  }
  return seen.size
}

/** The first message a fresh continuation session receives. */
export function buildHandoffPrompt({ oldSessionId, count, handoff, reason = 'compaction', newSessionTitle = '' }) {
  const cause = reason === 'stage_transition' ? '因任务推进到新阶段而自动交接的任务' : '因上下文压缩阈值而自动交接的任务'
  return [
    '你正在接手上一个会话' + cause + '。',
    ...(newSessionTitle === '' ? [] : ['新阶段/新会话标题：' + newSessionTitle]),
    '',
    '原会话：' + oldSessionId,
    '原会话累计成功压缩：' + count + ' 次',
    '原会话本轮已停止。这是一个全新的普通会话，压缩计数从 0 开始。',
    '',
    '请直接读完下面的交接单并接着执行，不要要求用户重述背景，也不要把这次交接当成普通讨论。先按交接单核对现状，再从它写明的下一步继续；遵守其中的验收标准与约束。',
    '技术文档优先与持续维护：若本交接单与工作区的技术文档（设计、架构、接口、验收标准等）冲突，一律以技术文档为准；请先核对相关文档。即使没有冲突，也要持续维护这些文档：把新确认的设计、决策、接口、进度与验收结果及时写回，不能只依赖对话或本交接单。',
    '',
    '<<< 交接单开始 >>>',
    handoff,
    '<<< 交接单结束 >>>',
    '',
    '现在请继续执行任务。',
  ].join('\n')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function cleanTitleText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/** Threshold handoff title: current progress, then the previous session title. */
export function buildCompactionTitle(progress, previousTitle) {
  const head = cleanTitleText(progress)
  const tail = cleanTitleText(previousTitle)
  return tail === '' ? head : head + '｜' + tail
}

function validateArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('handoff_to_new_session 的参数必须是对象。')
  }
  if (args.mode !== 'task_execution') {
    throw new Error('handoff_to_new_session 只供“正在执行且还有下一步”的任务使用，不供普通讨论、问答、解释或闲聊使用。' +
      ' 若只是普通讨论，请直接在旧会话回答，不要调用本工具。')
  }
  if (typeof args.handoff !== 'string' || args.handoff.trim() === '') {
    throw new Error('handoff 必须是非空的完整交接单 Markdown 文本。')
  }
  if (args.reason !== 'compaction' && args.reason !== 'stage_transition') {
    throw new Error('reason 必须是 "compaction"（当前会话达到压缩阈值）或 "stage_transition"（任务推进到新阶段）。')
  }
  const allowed = new Set(['mode', 'reason', 'handoff', 'progress', 'new_title'])
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new Error('handoff_to_new_session 不接受未知参数：' + key)
  }
  if (args.reason === 'compaction') {
    if (typeof args.progress !== 'string' || cleanTitleText(args.progress) === '') {
      throw new Error('reason="compaction" 时必须提供非空的 progress（简短的当前任务进度前缀），插件会生成「进度｜前一个会话标题」。')
    }
    if (args.new_title !== undefined) throw new Error('reason="compaction" 不接受 new_title；它会自动沿用「进度｜前一个会话标题」的命名。')
  } else {
    if (typeof args.new_title !== 'string' || cleanTitleText(args.new_title) === '') {
      throw new Error('reason="stage_transition" 时必须提供非空的 new_title（AI 为新阶段自行拟定的新标题，不能沿用旧标题）。')
    }
    if (args.progress !== undefined) throw new Error('reason="stage_transition" 不接受 progress；请用 new_title 为新阶段命名。')
  }
}

function clearPendingInbox(ctx, agent) {
  try {
    if (agent.inbox && typeof agent.inbox.clear === 'function') {
      agent.inbox.clear()
      return true
    }
  } catch (error) {
    ctx.logger?.warn?.('two-compaction-handoff: failed to clear the old inbox: ' + errorMessage(error))
  }
  return false
}

/**
 * Stop the old session's automatic Goal Round continuation.
 *
 * concludeTurn() only ends the current turn. An active, armed goal remains and
 * dsh-goal-round-driver will queue another goal round as soon as the agent is
 * idle, effectively reviving the old task. Pausing the goal disarms it
 * (host-initiated pause aborts a running turn, but this call runs inside the
 * agent's own turn so it is model-initiated and finishes normally).
 */
function pauseActiveGoal(ctx, agent) {
  const goals = typeof ctx.get === 'function' ? ctx.get('goals') : undefined
  if (!goals || typeof goals.get !== 'function' || typeof goals.pause !== 'function') {
    return { paused: false, hadGoal: false }
  }
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const goal = goals.get(agent)
      if (goal === undefined || goal === null) return { paused: false, hadGoal: false }
      if (goal.phase !== 'active') return { paused: false, hadGoal: true, phase: goal.phase }
      try {
        const after = goals.pause(agent, { id: goal.id, revision: goal.revision })
        if (after && after.phase === 'paused') return { paused: true, hadGoal: true, goalId: goal.id, phase: 'paused' }
      } catch (error) {
        if (attempt < 2 && error && error.code === 'GOAL_STALE_REVISION') continue
        throw error
      }
    }
  } catch (error) {
    throw new Error('未能暂停旧会话的 active goal，旧会话可能自动开启下一轮：' + errorMessage(error), { cause: error })
  }
  throw new Error('未能确认旧会话的 active goal 已暂停。')
}

export function apply(ctx) {
  /** Successful handoffs, keyed by old session id. This is an in-process duplicate guard. */
  const completed = new Map()
  /** Partially created handoffs that can be retried without making a second fresh session. */
  const pending = new Map()

  async function findWorkspace(agent) {
    try {
      const bySession = ctx.workspaceRegistry.resolveBySession(agent.id)
      if (bySession) return bySession
      if (agent.session.header.cwd) {
        const byPath = await ctx.workspaceRegistry.resolveByPath(agent.session.header.cwd)
        if (byPath) return byPath
      }
    } catch (error) {
      ctx.logger?.warn?.('two-compaction-handoff: workspace lookup failed: ' + errorMessage(error))
    }
    return undefined
  }

  async function createTarget(agent, handoff, count, args) {
    let previousTitle = ''
    let titleService
    try {
      titleService = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
      previousTitle = titleService?.get?.(agent.session)?.title ?? ''
    } catch (error) {
      ctx.logger?.warn?.('two-compaction-handoff: could not read the old session title: ' + errorMessage(error))
    }
    if (args.reason === 'stage_transition' && previousTitle !== '' &&
      cleanTitleText(args.new_title) === cleanTitleText(previousTitle)) {
      throw new Error('阶段推进的 new_title 必须反映新阶段，不能沿用前一个会话的标题。')
    }

    const workspace = await findWorkspace(agent)
    const request = {}
    if (workspace) {
      request.workspaceId = workspace.id
    } else {
      const cwd = agent.session.header.cwd
      if (typeof cwd !== 'string' || cwd === '') {
        throw new Error('无法确定当前工作区：当前会话既没有工作区归属，也没有记录的 cwd。')
      }
      request.cwd = cwd
    }
    const preset = agent.session.header.agentPreset
    if (typeof preset === 'string' && preset !== '') request.agentPreset = preset

    let created
    try {
      created = await ctx.sessionController.create(request)
    } catch (error) {
      throw new Error('创建交接新会话失败：' + errorMessage(error), { cause: error })
    }
    if (!created || typeof created.sessionId !== 'string') {
      throw new Error('创建交接新会话失败：sessionController 没有返回 sessionId。')
    }
    const newAgent = ctx.agents.get(created.sessionId)
    if (!newAgent) {
      throw new Error('新会话 ' + created.sessionId + ' 已创建，但当前找不到它的实时 Agent。')
    }

    let newSessionTitle
    if (args.reason === 'stage_transition') {
      newSessionTitle = cleanTitleText(args.new_title)
    } else {
      newSessionTitle = buildCompactionTitle(args.progress, previousTitle)
    }

    return {
      newSessionId: created.sessionId,
      workspaceId: workspace ? String(workspace.id) : '',
      workspaceTitle: workspace ? String(workspace.title ?? '') : '',
      workingDirectory: newAgent.session.header.cwd ?? agent.session.header.cwd ?? '',
      compactionCount: count,
      handoffReason: args.reason,
      previousTitle,
      newSessionTitle,
      titleApplied: false,
      requestId: 'handoff-' + randomUUID(),
      promptText: buildHandoffPrompt({ oldSessionId: agent.id, count, handoff, reason: args.reason, newSessionTitle }),
      modelApplied: false,
      promptAccepted: false,
      warnings: previousTitle === '' && args.reason === 'compaction' ? ['原会话没有可用标题，交接标题只使用 progress。'] : [],
    }
  }

  async function startTarget(state, oldAgent, signal) {
    const newAgent = ctx.agents.get(state.newSessionId)
    if (!newAgent) {
      throw new Error('无法继续交接：之前创建的新会话 ' + state.newSessionId + ' 已不在线。')
    }

    if (!state.titleApplied) {
      const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
      if (titles && typeof titles.rename === 'function') {
        try {
          titles.rename(newAgent.session, state.newSessionTitle)
          state.titleApplied = true
        } catch (error) {
          state.warnings.push('未能设置新会话标题「' + state.newSessionTitle + '」：' + errorMessage(error))
          state.titleApplied = true
        }
      } else {
        state.warnings.push('未找到 sessionTitle 服务，未能设置新会话标题「' + state.newSessionTitle + '」。')
        state.titleApplied = true
      }
    }

    if (!state.modelApplied) {
      const selection = oldAgent.model?.current?.()
      if (selection) {
        try {
          newAgent.model.select({ ...selection })
        } catch (error) {
          state.warnings.push('未能复制原会话的模型选择（新会话将使用自己的默认模型）：' + errorMessage(error))
          ctx.logger?.warn?.('two-compaction-handoff: model selection copy failed: ' + errorMessage(error))
        }
      }
      state.modelApplied = true
    }

    if (!state.promptAccepted) {
      try {
        await ctx.sessionController.prompt({
          sessionId: state.newSessionId,
          requestId: state.requestId,
          mode: 'queue',
          content: [{ type: 'text', text: state.promptText }],
        }, signal)
      } catch (error) {
        throw new Error('新会话 ' + state.newSessionId + ' 已创建，但交接消息尚未被接受。' +
          '可以再次调用 handoff_to_new_session 重试；它会复用这个新会话，不会重复新建。原因：' + errorMessage(error), { cause: error })
      }
      state.promptAccepted = true
    }
  }

  ctx.tools.register({
    name: TOOL_NAME,
    host: 'independent',
    description: '完成“上下文压缩阈值”或“任务进入新阶段”时的会话交接：' +
      '在当前工作区新建独立普通 Session，把完整交接单作为首条消息发送，暂停旧会话的 active goal、结束旧轮次并清空未处理排队输入。' +
      'reason="compaction" 时必须已有至少 2 次成功压缩，并自动用“progress｜旧会话标题”命名新会话；' +
      'reason="stage_transition" 时无需压缩阈值，必须由 AI 根据新阶段自拟 new_title（不能沿用旧标题）。' +
      '只应在“正在执行且尚未完成的任务”中、已向用户发出提醒并生成完整交接单后调用；普通讨论、问答、解释、闲聊绝不调用。' +
      '调用后不要继续原任务，也不要再调用其他工具；本工具会通过 concludeTurn 自动结束旧轮次。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: {
          type: 'string',
          description: '必须是 "task_execution"。它是明确的语义门：只给仍在执行、还有下一步的任务使用；普通讨论不能调用。',
        },
        reason: {
          type: 'string',
          description: '交接原因，必须是 "compaction"（达到 2 次成功压缩）或 "stage_transition"（任务推进到新阶段）。',
        },
        progress: {
          type: 'string',
          description: '仅 reason="compaction" 时必填：简短的当前任务进度（例如“核心渲染实现中”）。插件会生成「progress｜前一个会话标题」。',
        },
        new_title: {
          type: 'string',
          description: '仅 reason="stage_transition" 时必填：AI 根据新阶段自行拟定的完整新会话标题，例如“核心渲染实现”；不得沿用旧会话标题。',
        },
        handoff: {
          type: 'string',
          description: '完整、自包含的 Markdown 交接单。它会作为新会话的首条消息发送；包含目标、验收标准、已确认事实、已完成事项、下一步、证据与风险。',
        },
      },
      required: ['mode', 'reason', 'handoff'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          newSessionId: { type: 'string' },
          workspaceId: { type: 'string' },
          workspaceTitle: { type: 'string' },
          workingDirectory: { type: 'string' },
          compactionCount: { type: 'number' },
          handoffReason: { type: 'string' },
          previousTitle: { type: 'string' },
          newSessionTitle: { type: 'string' },
          titleApplied: { type: 'boolean' },
          oldTurnConcluded: { type: 'boolean' },
          clearedPendingInbox: { type: 'boolean' },
          goalPaused: { type: 'boolean' },
          reusedExistingSession: { type: 'boolean' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['newSessionId', 'workspaceId', 'workspaceTitle', 'workingDirectory', 'compactionCount', 'handoffReason',
          'previousTitle', 'newSessionTitle', 'titleApplied', 'oldTurnConcluded', 'clearedPendingInbox', 'goalPaused',
          'reusedExistingSession', 'warnings'],
      },
      render(_args, value) {
        const where = value.workspaceTitle || value.workingDirectory || value.workspaceId
        const action = value.reusedExistingSession
          ? '已复用之前为这次交接建立的新会话'
          : '已创建交接新会话'
        const lines = [
          action + '：' + value.newSessionId,
          '新会话标题：' + (value.newSessionTitle || '（未设置）') + (value.titleApplied ? '' : '（命名未应用）'),
          '工作区：' + (where || '（当前会话目录）'),
          '交接原因：' + (value.handoffReason === 'stage_transition' ? '任务进入新阶段' : '上下文压缩阈值'),
          '已向新会话发送交接单；它将继续原来的任务。',
          value.goalPaused ? '已暂停旧会话的 active goal，阻止自动 Goal Round 继续。' : null,
          '旧会话本轮已结束，不再继续原任务。',
        ].filter(Boolean)
        if (value.warnings && value.warnings.length > 0) lines.push('提示：' + value.warnings.join('；'))
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      validateArgs(args)
      const oldAgent = exec.agent
      if (!oldAgent) {
        throw new Error('handoff_to_new_session 只能由正在会话中执行任务的 Agent 调用。')
      }

      const events = await oldAgent.session.readEvents()
      const count = countCompletedCompactions(events)
      if (args.reason === 'compaction' && count < REQUIRED_COMPACTIONS) {
        throw new Error('handoff_to_new_session 的 compaction 交接需要当前会话累计至少 ' + REQUIRED_COMPACTIONS +
          ' 次成功的上下文压缩（compaction/summary），当前只有 ' + count + ' 次，不能创建交接会话。' +
          ' 若任务已推进到新阶段，请用 reason="stage_transition" 与 new_title。')
      }

      const prior = completed.get(oldAgent.id)
      if (prior) {
        const goalNow = pauseActiveGoal(ctx, oldAgent)
        const cleared = clearPendingInbox(ctx, oldAgent)
        exec.concludeTurn()
        return { ...prior, clearedPendingInbox: cleared, goalPaused: prior.goalPaused || goalNow.paused, reusedExistingSession: true }
      }

      let state = pending.get(oldAgent.id)
      let reusedExistingSession = state !== undefined
      if (state && !ctx.agents.get(state.newSessionId)) {
        pending.delete(oldAgent.id)
        state = undefined
        reusedExistingSession = false
      }
      if (!state) {
        state = await createTarget(oldAgent, args.handoff, count, args)
        pending.set(oldAgent.id, state)
      }

      await startTarget(state, oldAgent, exec.signal)

      const goalState = pauseActiveGoal(ctx, oldAgent)
      state.goalPaused = Boolean(state.goalPaused || goalState.paused)
      const cleared = clearPendingInbox(ctx, oldAgent)
      exec.concludeTurn()
      const receipt = {
        newSessionId: state.newSessionId,
        workspaceId: state.workspaceId,
        workspaceTitle: state.workspaceTitle,
        workingDirectory: state.workingDirectory,
        compactionCount: count,
        handoffReason: state.handoffReason,
        previousTitle: state.previousTitle,
        newSessionTitle: state.newSessionTitle,
        titleApplied: Boolean(state.titleApplied),
        oldTurnConcluded: true,
        clearedPendingInbox: cleared,
        goalPaused: Boolean(state.goalPaused),
        reusedExistingSession,
        warnings: [...state.warnings],
      }
      completed.set(oldAgent.id, receipt)
      pending.delete(oldAgent.id)
      return receipt
    },
    isConcurrencySafe() {
      return false
    },
  })
}