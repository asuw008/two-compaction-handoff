import assert from 'node:assert/strict'
import test from 'node:test'

import {
  apply,
  buildHandoffPrompt,
  countCompletedCompactions,
  REQUIRED_COMPACTIONS,
  TOOL_NAME,
} from '../index.js'

const VALID_ARGS = { mode: 'task_execution', reason: 'compaction', progress: '核心渲染实现中', handoff: '# 交接单\n下一步：改 A 文件。' }

function summary(id, seq = 1) {
  return { type: 'compaction/summary', seq, data: { compactionId: id } }
}

function makeHarness(options = {}) {
  const count = options.count ?? 2
  const events = options.events ?? Array.from({ length: count }, (_, index) => summary('c' + index, index + 1))
  const calls = { create: [], prompt: [], select: [], conclude: 0, clear: 0, goalPause: [], title: [], order: [] }
  const control = { promptError: null, clearError: null, goalPauseError: null }
  const goalState = { current: options.goal ?? null }
  const titles = new Map()
  if (options.oldTitle !== null) titles.set('session-old', options.oldTitle ?? '程序框架搭建')
  let registered
  let newAgentReady = false

  const oldSession = {
    id: 'session-old',
    header: {
      cwd: '/work/ws',
      ...(options.preset === null ? {} : { agentPreset: options.preset ?? 'ptc' }),
    },
    async readEvents() { return events },
  }
  const oldAgent = {
    id: 'session-old',
    session: oldSession,
    model: { current: () => options.selection ?? { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' } },
    inbox: { clear() { if (control.clearError) throw control.clearError; calls.clear += 1; calls.order.push('clear') } },
  }
  const newAgent = {
    id: 'session-new',
    session: { id: 'session-new', header: { cwd: '/work/ws', agentPreset: 'ptc' } },
    model: { select(selection) { calls.select.push(selection) } },
    inbox: { clear() {} },
  }

  const ctx = {
    get(name) {
      if (name === 'sessionTitle') {
        return {
          get: (session) => titles.has(session.id) ? { title: titles.get(session.id) } : undefined,
          rename: (session, title) => {
            calls.title.push({ sessionId: session.id, title })
            calls.order.push('title')
            titles.set(session.id, title)
            return { title }
          },
        }
      }
      if (name !== 'goals') return undefined
      return {
        get: () => goalState.current,
        pause: (_agent, ref) => {
          calls.goalPause.push(ref)
          calls.order.push('goalPause')
          if (control.goalPauseError) throw control.goalPauseError
          if (!goalState.current || goalState.current.id !== ref.id || goalState.current.revision !== ref.revision) {
            const error = new Error('stale goal ref')
            error.code = 'GOAL_STALE_REVISION'
            throw error
          }
          goalState.current = { ...goalState.current, phase: 'paused', activation: 'disarmed', revision: ref.revision + 1 }
          return goalState.current
        },
      }
    },
    tools: { register(definition) { registered = definition } },
    workspaceRegistry: {
      resolveBySession(id) {
        return options.hasWorkspace !== false && id === 'session-old'
          ? { id: 'ws-1', title: 'Test workspace' }
          : undefined
      },
      async resolveByPath() { return undefined },
    },
    sessionController: {
      async create(request) {
        calls.create.push(request)
        calls.order.push('create')
        newAgentReady = true
        return { sessionId: 'session-new', ...(request.agentPreset ? { agentPreset: request.agentPreset } : {}) }
      },
      async prompt(request) {
        calls.prompt.push(request)
        calls.order.push('prompt')
        if (control.promptError) throw control.promptError
        return { accepted: true }
      },
    },
    agents: {
      get(id) {
        if (id === 'session-old') return oldAgent
        if (id === 'session-new' && newAgentReady) return newAgent
        return undefined
      },
    },
    logger: { warn() {} },
  }

  apply(ctx)

  const exec = {
    agent: oldAgent,
    signal: new AbortController().signal,
    concludeTurn() { calls.conclude += 1; calls.order.push('conclude') },
  }

  return { definition: registered, oldAgent, newAgent, calls, control, goalState, titles, exec, ctx }
}

test('counts distinct successful compaction summaries only', () => {
  const events = [
    { type: 'compaction/start', seq: 0, data: { compactionId: 'a' } },
    summary('a', 1),
    summary('a', 2),
    { type: 'compaction/end', seq: 3, data: { compactionId: 'a', error: 'failed attempt has no summary' } },
    { type: 'compaction/prune', seq: 4, data: {} },
    summary('b', 5),
  ]
  assert.equal(countCompletedCompactions(events), 2)
  assert.equal(REQUIRED_COMPACTIONS, 2)
})

test('buildHandoffPrompt includes the whole handoff, old session, and count', () => {
  const prompt = buildHandoffPrompt({ oldSessionId: 'session-old', count: 2, handoff: '# 交接单\n下一步：改 A 文件。' })
  assert.match(prompt, /session-old/)
  assert.match(prompt, /累计成功压缩：2 次/)
  assert.match(prompt, /# 交接单\n下一步：改 A 文件。/)
  assert.match(prompt, /继续执行任务/)
  assert.match(prompt, /技术文档为准/)
  assert.match(prompt, /持续维护/)
})

test('the tool schema is named handoff_to_new_session and calls out the task/discussion boundary', () => {
  const h = makeHarness()
  assert.equal(h.definition.name, TOOL_NAME)
  assert.equal(h.definition.name, 'handoff_to_new_session')
  assert.equal(h.definition.parameters.required.includes('mode'), true)
  assert.equal(h.definition.parameters.required.includes('handoff'), true)
  assert.equal(h.definition.parameters.required.includes('reason'), true)
  assert.equal(h.definition.output.schema.required.includes('newSessionTitle'), true)
  assert.equal(h.definition.output.schema.required.includes('goalPaused'), true)
  assert.match(h.definition.description, /普通讨论/)
  assert.match(h.definition.description, /至少 2 次/)
})

test('fewer than two successful compactions is rejected before creating a session', async () => {
  const h = makeHarness({ count: 1 })
  await assert.rejects(h.definition.execute(VALID_ARGS, h.exec), /累计至少 2 次/)
  assert.equal(h.calls.create.length, 0)
  assert.equal(h.calls.conclude, 0)
})

test('ordinary discussion is not handed off (explicit task_execution gate)', async () => {
  const h = makeHarness({ count: 2 })
  await assert.rejects(
    h.definition.execute({ ...VALID_ARGS, mode: 'discussion' }, h.exec),
    /普通讨论/,
  )
  assert.equal(h.calls.create.length, 0)
  assert.equal(h.calls.conclude, 0)
})

test('happy path creates one fresh session in the workspace, sends handoff, then concludes the old turn', async () => {
  const h = makeHarness({ count: 2 })
  const result = await h.definition.execute(VALID_ARGS, h.exec)

  assert.equal(result.newSessionId, 'session-new')
  assert.equal(result.workspaceId, 'ws-1')
  assert.equal(result.workspaceTitle, 'Test workspace')
  assert.equal(result.compactionCount, 2)
  assert.equal(result.oldTurnConcluded, true)
  assert.equal(result.clearedPendingInbox, true)
  assert.equal(result.goalPaused, false)
  assert.equal(result.reusedExistingSession, false)
  assert.equal(result.handoffReason, 'compaction')
  assert.equal(result.previousTitle, '程序框架搭建')
  assert.equal(result.newSessionTitle, '核心渲染实现中｜程序框架搭建')
  assert.equal(result.titleApplied, true)
  assert.deepEqual(h.calls.title, [{ sessionId: 'session-new', title: '核心渲染实现中｜程序框架搭建' }])
  assert.equal(h.calls.goalPause.length, 0)

  assert.deepEqual(h.calls.create, [{ workspaceId: 'ws-1', agentPreset: 'ptc' }])
  assert.deepEqual(h.calls.select, [{ provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' }])
  assert.equal(h.calls.prompt.length, 1)

  const prompt = h.calls.prompt[0]
  assert.equal(prompt.sessionId, 'session-new')
  assert.equal(prompt.mode, 'queue')
  assert.match(prompt.requestId, /^handoff-/)
  assert.match(prompt.content[0].text, /原会话：session-old/)
  assert.match(prompt.content[0].text, /下一步：改 A 文件/)
  assert.equal(prompt.content.length, 1)
  assert.equal(prompt.content[0].type, 'text')

  assert.equal(h.calls.conclude, 1)
  assert.equal(h.calls.clear, 1)
  assert.ok(h.calls.order.indexOf('create') < h.calls.order.indexOf('title'))
  assert.ok(h.calls.order.indexOf('title') < h.calls.order.indexOf('prompt'))
  assert.ok(h.calls.order.indexOf('prompt') < h.calls.order.indexOf('clear'))
  assert.ok(h.calls.order.indexOf('clear') < h.calls.order.indexOf('conclude'))
})

test('without a workspace membership it falls back to the old cwd and still copies the preset', async () => {
  const h = makeHarness({ hasWorkspace: false, preset: null })
  const result = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(result.workspaceId, '')
  assert.deepEqual(h.calls.create, [{ cwd: '/work/ws' }])
  assert.equal(h.calls.conclude, 1)
})

test('a successful handoff is idempotent and never creates a second session', async () => {
  const h = makeHarness()
  const first = await h.definition.execute(VALID_ARGS, h.exec)
  const second = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(second.newSessionId, first.newSessionId)
  assert.equal(second.reusedExistingSession, true)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.prompt.length, 1)
  assert.equal(h.calls.conclude, 2)
})

test('a failed prompt keeps the created session and retry reuses it with the same requestId', async () => {
  const h = makeHarness()
  h.control.promptError = new Error('temporary prompt failure')
  await assert.rejects(h.definition.execute(VALID_ARGS, h.exec), /尚未被接受/)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.prompt.length, 1)
  assert.equal(h.calls.conclude, 0)
  assert.equal(h.calls.clear, 0)

  h.control.promptError = null
  const result = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(result.newSessionId, 'session-new')
  assert.equal(result.reusedExistingSession, true)
  assert.equal(result.oldTurnConcluded, true)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.prompt.length, 2)
  assert.equal(h.calls.prompt[0].requestId, h.calls.prompt[1].requestId)
  assert.equal(h.calls.conclude, 1)
  assert.equal(h.calls.clear, 1)
})

test('inbox cleanup failure is reported but does not hide the handoff receipt or skip concludeTurn', async () => {
  const h = makeHarness()
  h.control.clearError = new Error('inbox clear failed')
  const result = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(result.clearedPendingInbox, false)
  assert.equal(result.oldTurnConcluded, true)
  assert.equal(h.calls.conclude, 1)
})

test('blank handoff and missing agent are rejected', async () => {
  const h = makeHarness()
  await assert.rejects(h.definition.execute({ ...VALID_ARGS, handoff: '   ' }, h.exec), /非空/)
  await assert.rejects(h.definition.execute(VALID_ARGS, { ...h.exec, agent: undefined }), /正在会话中执行任务的 Agent/)
  assert.equal(h.calls.create.length, 0)
})


test('an active goal is paused before the old turn is concluded so Goal Rounds cannot revive it', async () => {
  const goal = { id: 'goal-1', revision: 8, phase: 'active', activation: 'armed' }
  const h = makeHarness({ goal })
  const result = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(result.goalPaused, true)
  assert.deepEqual(h.calls.goalPause, [{ id: 'goal-1', revision: 8 }])
  assert.equal(h.goalState.current.phase, 'paused')
  assert.equal(h.goalState.current.activation, 'disarmed')
  const order = h.calls.order
  assert.ok(order.indexOf('prompt') < order.indexOf('goalPause'))
  assert.ok(order.indexOf('goalPause') < order.indexOf('clear'))
  assert.ok(order.indexOf('clear') < order.indexOf('conclude'))
})

test('if pausing the active goal fails the handoff is not marked concluded; retry finishes without a second session', async () => {
  const h = makeHarness({ goal: { id: 'goal-1', revision: 8, phase: 'active', activation: 'armed' } })
  h.control.goalPauseError = new Error('pause failed')
  await assert.rejects(h.definition.execute(VALID_ARGS, h.exec), /未能暂停旧会话的 active goal/)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.prompt.length, 1)
  assert.equal(h.calls.conclude, 0)
  assert.equal(h.calls.clear, 0)

  h.control.goalPauseError = null
  const result = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(result.newSessionId, 'session-new')
  assert.equal(result.goalPaused, true)
  assert.equal(result.oldTurnConcluded, true)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.prompt.length, 1)
  assert.equal(h.calls.goalPause.length, 2)
  assert.equal(h.calls.conclude, 1)
  assert.equal(h.calls.clear, 1)
})

test('a resumed active goal is paused again when an already-successful handoff receipt is reused', async () => {
  const h = makeHarness({ goal: { id: 'goal-1', revision: 8, phase: 'active', activation: 'armed' } })
  await h.definition.execute(VALID_ARGS, h.exec)
  h.goalState.current = { ...h.goalState.current, phase: 'active', activation: 'armed' }
  const second = await h.definition.execute(VALID_ARGS, h.exec)
  assert.equal(second.reusedExistingSession, true)
  assert.equal(second.goalPaused, true)
  assert.equal(h.calls.goalPause.length, 2)
  assert.equal(h.calls.create.length, 1)
  assert.equal(h.calls.conclude, 2)
})


test('compaction handoff names the next session with progress｜previous title', () => {
  const h = makeHarness({ oldTitle: '程序框架搭建' })
  return h.definition.execute(VALID_ARGS, h.exec).then(result => {
    assert.equal(result.newSessionTitle, '核心渲染实现中｜程序框架搭建')
    assert.equal(h.titles.get('session-new'), '核心渲染实现中｜程序框架搭建')
    assert.deepEqual(h.calls.title, [{ sessionId: 'session-new', title: '核心渲染实现中｜程序框架搭建' }])
  })
})

test('stage transition works below the compaction threshold and lets AI choose a fresh title', async () => {
  const h = makeHarness({ count: 0, oldTitle: '程序框架搭建' })
  const args = {
    mode: 'task_execution',
    reason: 'stage_transition',
    new_title: '核心渲染实现',
    handoff: '# 交接单\n进入核心渲染实现阶段。',
  }
  const result = await h.definition.execute(args, h.exec)
  assert.equal(result.handoffReason, 'stage_transition')
  assert.equal(result.compactionCount, 0)
  assert.equal(result.previousTitle, '程序框架搭建')
  assert.equal(result.newSessionTitle, '核心渲染实现')
  assert.equal(h.titles.get('session-new'), '核心渲染实现')
  assert.equal(result.oldTurnConcluded, true)
  assert.equal(h.calls.create.length, 1)
})

test('stage transition rejects a title that merely repeats the previous session title', async () => {
  const h = makeHarness({ count: 0, oldTitle: '程序框架搭建' })
  const args = { mode: 'task_execution', reason: 'stage_transition', new_title: '程序框架搭建', handoff: VALID_ARGS.handoff }
  await assert.rejects(h.definition.execute(args, h.exec), /不能沿用前一个会话的标题/)
  assert.equal(h.calls.create.length, 0)
  assert.equal(h.calls.conclude, 0)
})

test('compaction reason without progress is rejected; stage transition without new_title is rejected', async () => {
  const h = makeHarness({ count: 2 })
  await assert.rejects(h.definition.execute({ ...VALID_ARGS, progress: undefined }, h.exec), /progress/)
  await assert.rejects(h.definition.execute({ mode: 'task_execution', reason: 'stage_transition', handoff: VALID_ARGS.handoff }, h.exec), /new_title/)
  assert.equal(h.calls.create.length, 0)
})