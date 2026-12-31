#!/usr/bin/env node
/**
 * Read-only counter for successful context compactions in the CURRENT DSH Session.
 *
 * It locates the current Session's JSONL log via DSH_SESSION_ID / DSH_HOME, picks the
 * highest session.vN generation, and counts distinct compaction/summary events.
 * Failed attempts, tool-result pruning, and partially-written JSON lines do not inflate
 * the count. No Session state, Session file, or profile configuration is modified.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

export const DEFAULT_THRESHOLD = 2
const LOG_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/

export class CountError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'CountError'
    this.code = code
  }
}

/** Locate the directory named exactly after the current Session id under <home>/sessions. */
export function findSessionDirectory(home, sessionId) {
  if (!sessionId) {
    throw new CountError(
      'SESSION_ID_MISSING',
      'DSH_SESSION_ID is not set. Run this checker from a DSH Session shell, or pass --session-id <id> (or --session-dir <path>).',
    )
  }
  const root = path.join(home, 'sessions')
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new CountError('SESSIONS_ROOT_MISSING', 'DSH sessions directory was not found: ' + root)
  }

  const matches = []
  const visit = (directory, depth) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = path.join(directory, entry.name)
      if (entry.name === sessionId) {
        matches.push(child)
        continue
      }
      if (depth < 4) visit(child, depth + 1)
    }
  }
  visit(root, 0)

  if (matches.length === 0) {
    throw new CountError(
      'SESSION_DIRECTORY_MISSING',
      'No session directory named "' + sessionId + '" was found under ' + root + '. Pass --session-dir <path> if needed.',
    )
  }
  matches.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  return matches[0]
}

/** Pick the highest session.vN generation in a Session directory. */
export function findLogFile(sessionDirectory) {
  let names
  try {
    names = fs.readdirSync(sessionDirectory)
  } catch (error) {
    throw new CountError('SESSION_DIRECTORY_UNREADABLE', 'Cannot read Session directory: ' + sessionDirectory, { cause: error })
  }
  const candidates = []
  for (const name of names) {
    const match = LOG_FILE_RE.exec(name)
    if (!match) continue
    candidates.push({
      name,
      version: match[1] === undefined ? 0 : Number(match[1]),
      compressed: name.endsWith('.zstd'),
    })
  }
  if (candidates.length === 0) {
    throw new CountError(
      'SESSION_LOG_MISSING',
      'No session[.vN].jsonl[.zstd] log was found in ' + sessionDirectory + '. This counter reads the default DSH JSONL Session persistence.',
    )
  }
  candidates.sort((a, b) => b.version - a.version || Number(b.compressed) - Number(a.compressed))
  return path.join(sessionDirectory, candidates[0].name)
}

/** Read and decompress one log file. Node's built-in zstd is used for .zstd logs. */
export function readLogText(logFile) {
  let stored
  try {
    stored = fs.readFileSync(logFile)
  } catch (error) {
    throw new CountError('LOG_READ_FAILED', 'Could not read Session log: ' + logFile + ' (' + (error?.message ?? error) + ')', { cause: error })
  }
  if (!logFile.endsWith('.zstd')) return stored.toString('utf8')
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new CountError(
      'NODE_ZSTD_UNAVAILABLE',
      'This Node runtime has no built-in Zstandard decoder. Run the checker with DSH\'s Node (set DSH_NODE_EXECUTABLE and ELECTRON_RUN_AS_NODE=1).',
    )
  }
  try {
    return zlib.zstdDecompressSync(stored).toString('utf8')
  } catch (error) {
    throw new CountError('LOG_DECODE_FAILED', 'Could not decode the Session log (it may still be being written): ' + (error?.message ?? error), { cause: error })
  }
}

/** Parse JSONL without letting one torn line abort the whole read. */
export function parseEvents(text) {
  const lines = text.split(/\r?\n/)
  const events = []
  let parseErrors = 0
  const badLines = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (line === '') continue
    try {
      const event = JSON.parse(line)
      if (event === null || typeof event !== 'object' || Array.isArray(event)) throw new Error('not an event object')
      events.push(event)
    } catch {
      parseErrors += 1
      if (badLines.length < 5) badLines.push(i + 1)
    }
  }
  return { events, parseErrors, badLines }
}

/**
 * A successful compaction is identified by its compaction/summary event.
 * Count distinct compactionIds: one summary per successful transaction.
 * compaction/end.error marks a failed attempt and never has a summary.
 */
export function summarizeCompactions(events) {
  const summaries = new Map()
  const starts = new Map()
  const ends = new Map()
  let failedAttempts = 0

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    const id = typeof data.compactionId === 'string' ? data.compactionId : null

    if (event.type === 'compaction/start') {
      if (id) starts.set(id, event)
    } else if (event.type === 'compaction/summary') {
      const key = id ?? 'missing-id:' + (event.seq ?? i)
      if (!summaries.has(key)) summaries.set(key, { event, id })
    } else if (event.type === 'compaction/end') {
      if (id) ends.set(id, event)
      if (data.error !== undefined && data.error !== null && data.error !== '') failedAttempts += 1
    }
  }

  const items = [...summaries.values()]
    .map(({ event, id }) => {
      const start = id ? starts.get(id) : undefined
      const end = id ? ends.get(id) : undefined
      const sourceCommandId = event.data?.sourceCommandId ?? start?.data?.sourceCommandId
      return {
        compactionId: id,
        summarySeq: typeof event.seq === 'number' ? event.seq : null,
        time: typeof event.time === 'number' ? new Date(event.time).toISOString() : null,
        source: sourceCommandId ? 'manual' : 'automatic',
        cleanClose: Boolean(end && !end.data?.error),
      }
    })
    .sort((a, b) => (a.summarySeq ?? 0) - (b.summarySeq ?? 0))

  return { count: summaries.size, items, failedAttempts }
}

/** Read the current Session and return the machine-readable answer printed by the CLI. */
export function inspectSession(options = {}) {
  const threshold = options.threshold ?? DEFAULT_THRESHOLD
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw new CountError('BAD_THRESHOLD', 'threshold must be a positive integer')
  }
  const home = options.home ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  const sessionId = options.sessionId ?? process.env.DSH_SESSION_ID ?? null
  const sessionDirectory = options.sessionDirectory
    ? path.resolve(options.sessionDirectory)
    : findSessionDirectory(home, sessionId)

  const logPath = findLogFile(sessionDirectory)
  const { events, parseErrors, badLines } = parseEvents(readLogText(logPath))

  const header = events.find((event) => event.type === 'session')
  const headerId = header && typeof header.id === 'string' ? header.id : null
  if (sessionId && headerId && sessionId !== headerId) {
    throw new CountError('SESSION_MISMATCH', 'Reading ' + logPath + ' found session ' + headerId + ', not ' + sessionId)
  }

  const summary = summarizeCompactions(events)
  const warnings = []
  if (parseErrors > 0) {
    warnings.push(
      parseErrors + ' log line(s) could not be parsed (first: ' + badLines.join(', ') + '). The reported count is a lower bound.',
    )
  }
  if (!headerId) warnings.push('The Session header (type "session") was not found.')

  const items = summary.items.slice(-20)
  const itemsOmitted = summary.items.length - items.length

  return {
    ok: true,
    readOnly: true,
    checkedAt: new Date().toISOString(),
    sessionId: headerId ?? sessionId,
    logPath,
    threshold,
    count: summary.count,
    reached: summary.count >= threshold,
    remaining: Math.max(0, threshold - summary.count),
    isSeeded: Boolean(header?.isSeeded),
    items,
    itemsOmitted,
    failedAttempts: summary.failedAttempts,
    warnings,
  }
}

async function inspectWithTransientRetry(options) {
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return inspectSession(options)
    } catch (error) {
      lastError = error
      const retryable = error instanceof CountError && (error.code === 'LOG_READ_FAILED' || error.code === 'LOG_DECODE_FAILED')
      if (!retryable || attempt === 3) throw error
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt))
    }
  }
  throw lastError
}

function usage() {
  return [
    'Usage: node compaction-count.mjs [--session-id <id>] [--home <dir>] [--session-dir <dir>] [--threshold <n>]',
    '',
    'Default: uses DSH_SESSION_ID and DSH_HOME (or ~/.dsh) to locate the current Session\'s',
    'JSONL log, counts distinct successful compaction/summary events, and prints one JSON line.',
    'Exit code 0 when the log was read (whether or not the threshold is reached); 1 on error.',
    '',
  ].join('\n')
}

function parseCliArgs(argv) {
  const options = {}
  const assign = (key, value) => {
    if (value === undefined) throw new CountError('BAD_ARGUMENT', 'Missing value for ' + key)
    if (key === '--session-id' || key === '--session') options.sessionId = value
    else if (key === '--home') options.home = value
    else if (key === '--session-dir') options.sessionDirectory = value
    else if (key === '--threshold') {
      const parsed = Number(value)
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new CountError('BAD_ARGUMENT', '--threshold must be a positive integer')
      }
      options.threshold = parsed
    } else throw new CountError('BAD_ARGUMENT', 'Unknown argument: ' + key)
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--json') continue
    if (arg.startsWith('--') && arg.includes('=')) {
      const at = arg.indexOf('=')
      assign(arg.slice(0, at), arg.slice(at + 1))
    } else if (arg.startsWith('--')) {
      assign(arg, argv[i + 1])
      i += 1
    } else {
      throw new CountError('BAD_ARGUMENT', 'Unexpected argument: ' + arg)
    }
  }
  return options
}

async function runCli(argv) {
  try {
    const options = parseCliArgs(argv)
    if (options.help) {
      process.stdout.write(usage())
      return 0
    }
    const result = await inspectWithTransientRetry(options)
    process.stdout.write(JSON.stringify(result) + '\n')
    return 0
  } catch (error) {
    const payload = {
      ok: false,
      readOnly: true,
      error: {
        code: error instanceof CountError ? error.code : 'UNEXPECTED_ERROR',
        message: error?.message ?? String(error),
      },
    }
    process.stdout.write(JSON.stringify(payload) + '\n')
    return 1
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  process.exitCode = await runCli(process.argv.slice(2))
}

