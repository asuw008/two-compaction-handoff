import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

import {
  CountError,
  inspectSession,
  parseEvents,
  summarizeCompactions,
} from '../scripts/compaction-count.mjs'

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'compaction-count.mjs')
const roots = []

function tempHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'two-compaction-handoff-test-'))
  roots.push(root)
  return root
}

function header(sessionId, extra = {}) {
  return { type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: '/tmp', isSeeded: false, ...extra }
}

function makeEvents(id) {
  return [
    { type: 'compaction/start', seq: 1, time: 1000, data: { compactionId: id, turn: 1 } },
    { type: 'compaction/summary', seq: 2, time: 1100, data: { compactionId: id, summary: [{ type: 'text', text: 'SHOULD NOT BE PRINTED' }], shadowedSeqs: [0] } },
    { type: 'compaction/end', seq: 3, time: 1200, data: { compactionId: id, turn: 1 } },
  ]
}

function writeLog(home, sessionId, events, options = {}) {
  const version = options.version ?? 4
  const compressed = options.compressed ?? true
  const directory = path.join(home, 'sessions', 'test-project', sessionId)
  fs.mkdirSync(directory, { recursive: true })
  const text = [header(sessionId, options.headerExtra), ...events].map((entry) => JSON.stringify(entry)).join('\n') + '\n'
  const filename = 'session' + (version === 0 ? '' : '.v' + version) + '.jsonl' + (compressed ? '.zstd' : '')
  fs.writeFileSync(path.join(directory, filename), compressed ? zlib.zstdCompressSync(Buffer.from(text)) : text)
  return directory
}

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

test('zero, one, and two completed compactions', () => {
  const home = tempHome()
  writeLog(home, 'session-zero', [])
  let result = inspectSession({ home, sessionId: 'session-zero' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 0)
  assert.equal(result.reached, false)
  assert.equal(result.remaining, 2)

  writeLog(home, 'session-one', makeEvents('one'))
  result = inspectSession({ home, sessionId: 'session-one' })
  assert.equal(result.count, 1)
  assert.equal(result.reached, false)
  assert.equal(result.remaining, 1)
  assert.deepEqual(result.items.map((item) => item.compactionId), ['one'])
  assert.equal(JSON.stringify(result).includes('SHOULD NOT BE PRINTED'), false)
  assert.equal(result.items[0].cleanClose, true)

  writeLog(home, 'session-two', [...makeEvents('one'), ...makeEvents('two')])
  result = inspectSession({ home, sessionId: 'session-two' })
  assert.equal(result.count, 2)
  assert.equal(result.reached, true)
  assert.equal(result.remaining, 0)
  assert.equal(result.items.length, 2)
})

test('failed attempts, duplicate ids, prune, and an unclosed summary', () => {
  const failed = [
    { type: 'compaction/start', seq: 1, data: { compactionId: 'failed', turn: 1 } },
    { type: 'compaction/end', seq: 2, data: { compactionId: 'failed', turn: 1, error: 'summary failed' } },
    { type: 'compaction/prune', seq: 3, data: { shadowedSeqs: [0], shadowedTokenCount: 10 } },
    { type: 'compaction/summary', seq: 4, data: { compactionId: 'one' } },
    { type: 'compaction/summary', seq: 5, data: { compactionId: 'one' } },
  ]
  let summary = summarizeCompactions(failed)
  assert.equal(summary.count, 1)
  assert.equal(summary.failedAttempts, 1)
  assert.equal(summary.items[0].cleanClose, false)

  const home = tempHome()
  writeLog(home, 'session-failed', failed)
  const result = inspectSession({ home, sessionId: 'session-failed' })
  assert.equal(result.count, 1)
  assert.equal(result.reached, false)
  assert.equal(result.failedAttempts, 1)
  assert.equal(result.items[0].source, 'automatic')
})

test('manual /compact is counted and source is reported', () => {
  const manual = [
    { type: 'compaction/start', seq: 1, data: { compactionId: 'manual', turn: null, sourceCommandId: 'cmd-1' } },
    { type: 'compaction/summary', seq: 2, data: { compactionId: 'manual', sourceCommandId: 'cmd-1' } },
    { type: 'compaction/end', seq: 3, data: { compactionId: 'manual', turn: null, sourceCommandId: 'cmd-1' } },
  ]
  const summary = summarizeCompactions(manual)
  assert.equal(summary.count, 1)
  assert.equal(summary.items[0].source, 'manual')
})

test('latest generation wins and plain JSONL also works', () => {
  const home = tempHome()
  const directory = writeLog(home, 'session-gen', makeEvents('old'), { version: 3, compressed: true })
  writeLog(home, 'session-gen', makeEvents('one'), { version: 4, compressed: false })
  const result = inspectSession({ home, sessionId: 'session-gen' })
  assert.equal(result.count, 1)
  assert.equal(result.logPath.endsWith('session.v4.jsonl'), true)
  assert.equal(result.items[0].compactionId, 'one')
  assert.equal(fs.existsSync(directory), true)
})

test('a torn JSON line becomes a warning rather than a crash', () => {
  const { events, parseErrors, badLines } = parseEvents('{"type":"session","id":"x"}\nnot json\n{"type":"compaction/summary","seq":2,"data":{"compactionId":"a"}}\n')
  assert.equal(events.length, 2)
  assert.equal(parseErrors, 1)
  assert.deepEqual(badLines, [2])
  assert.equal(summarizeCompactions(events).count, 1)

  const home = tempHome()
  const directory = writeLog(home, 'session-torn', [], { compressed: false })
  fs.appendFileSync(path.join(directory, 'session.v4.jsonl'), 'broken tail\n')
  const result = inspectSession({ home, sessionId: 'session-torn' })
  assert.equal(result.count, 0)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /lower bound/)
})

test('seeded (forked) history is counted in the current Session', () => {
  const home = tempHome()
  writeLog(home, 'session-seeded', [
    ...makeEvents('inherited-one'),
    { type: 'session/end-seed', seq: 4, data: { inherited: true } },
    ...makeEvents('own-two').map((event) => ({ ...event, seq: event.seq + 4 })),
  ], { headerExtra: { isSeeded: true } })
  const result = inspectSession({ home, sessionId: 'session-seeded' })
  assert.equal(result.count, 2)
  assert.equal(result.reached, true)
  assert.equal(result.isSeeded, true)
})

test('missing session id and missing session directory are explicit errors', () => {
  assert.throws(() => inspectSession({ home: tempHome(), sessionId: '' }), (error) => error instanceof CountError && error.code === 'SESSION_ID_MISSING')
  const homeMissing = tempHome()
  fs.mkdirSync(path.join(homeMissing, 'sessions'))
  assert.throws(() => inspectSession({ home: homeMissing, sessionId: 'does-not-exist' }), (error) => error instanceof CountError && error.code === 'SESSION_DIRECTORY_MISSING')
})

test('CLI prints one machine-readable line and uses DSH_SESSION_ID / DSH_HOME', () => {
  const home = tempHome()
  writeLog(home, 'session-cli', [...makeEvents('a'), ...makeEvents('b')])
  const child = spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, DSH_HOME: home, DSH_SESSION_ID: 'session-cli' },
    encoding: 'utf8',
  })
  assert.equal(child.status, 0)
  assert.equal(child.stdout.trim().split('\n').length, 1)
  const payload = JSON.parse(child.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.count, 2)
  assert.equal(payload.reached, true)
})

test('CLI error is JSON with exit code 1', () => {
  const child = spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, DSH_HOME: path.join(tempHome(), 'missing'), DSH_SESSION_ID: 'nope' },
    encoding: 'utf8',
  })
  assert.equal(child.status, 1)
  const payload = JSON.parse(child.stdout)
  assert.equal(payload.ok, false)
  assert.equal(typeof payload.error.code, 'string')
})
