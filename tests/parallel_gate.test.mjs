import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import {
  assessParallelBatch,
  resolveParallelToolGate,
  DEFAULT_PARALLEL_TOOL_GATE,
  createRotatingJsonlWriter,
  PARALLEL_GATE_LOG_MAX_BYTES,
} from '../src/parallelGate.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE = path.resolve(ROOT, '..')
const DATA_ROOT = path.join(ROOT, 'data')
fs.mkdirSync(DATA_ROOT, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeTmp(label) {
  return fs.mkdtempSync(path.join(DATA_ROOT, `tmp-parallel-${label}-`))
}

function makeTracker() {
  const st = { active: 0, maxActive: 0, started: 0, finished: 0 }
  function next(ms = 15, fail = false) {
    return async () => {
      st.active += 1
      st.started += 1
      st.maxActive = Math.max(st.maxActive, st.active)
      try {
        await sleep(ms)
        if (fail) throw new Error('fake tool failure')
        return { isError: false, value: { ok: true } }
      } finally {
        st.finished += 1
        st.active -= 1
      }
    }
  }
  return { st, next }
}

function makeHarness({ gate, definitions, sessionIds = ['in-1'], getAll, logger } = {}) {
  const listeners = new Map()
  const gateRegistrations = []
  const sessions = Object.fromEntries(sessionIds.map((id) => [id, {
    id,
    header: { cwd: WORKSPACE },
  }]))
  const defs = definitions || [
    { name: 'read', isConcurrencySafe: () => true },
    { name: 'read_image', isConcurrencySafe: () => true },
    { name: 'glob', isConcurrencySafe: () => true },
    { name: 'grep', isConcurrencySafe: () => true },
    { name: 'web_search', isConcurrencySafe: () => true },
    { name: 'web_fetch', isConcurrencySafe: () => true },
    { name: 'enhancer_readonly_branch', isConcurrencySafe: () => true },
    { name: 'write', isConcurrencySafe: () => false },
  ]
  const tools = {
    getAll(agent) { return getAll ? getAll(agent) : defs },
    register() { return () => {} },
    guard() { return () => {} },
  }
  const ctx = {
    ...(logger === undefined ? {} : { logger }),
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions[id] }
      if (name === 'tools') return tools
      return undefined
    },
    on(event, fn, options = {}) {
      listeners.set(event, fn)
      if (event === 'tools/execute') gateRegistrations.push(options)
      return () => listeners.delete(event)
    },
  }
  const tmp = makeTmp('host')
  const dispose = apply(ctx, {
    workspaceRoot: WORKSPACE,
    dataDir: tmp,
    profile: 'full',
    features: {},
    ...(gate === undefined ? {} : { parallelToolGate: gate }),
  })
  let seq = 1

  function emitAssistant(sessionId, calls, { turn = 1, step = 1 } = {}) {
    const handler = listeners.get('session/event')
    assert.equal(typeof handler, 'function')
    handler(sessions[sessionId], {
      type: 'assistant/message',
      seq: seq++,
      time: Date.now(),
      data: {
        turn,
        step,
        message: {
          role: 'assistant',
          content: calls.map((call) => ({
            type: 'tool-call',
            id: call.id,
            name: call.name,
            arguments: typeof call.arguments === 'string'
              ? call.arguments
              : JSON.stringify(call.arguments ?? {}),
          })),
        },
      },
    })
  }

  function runTool({ callId, sessionId = 'in-1', name = 'read', signal }, next) {
    const handler = listeners.get('tools/execute')
    assert.equal(typeof handler, 'function')
    return handler({
      callId,
      name,
      arguments: {},
      agent: { id: sessionId },
      toolStep: {},
      signal: signal || new AbortController().signal,
    }, next)
  }

  function records() {
    const file = path.join(tmp, 'parallel_gate.jsonl')
    if (!fs.existsSync(file)) return []
    return fs.readFileSync(file, 'utf8').trim().split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }

  function cleanup() {
    try { dispose() } catch {}
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  return { tmp, listeners, gateRegistrations, sessions, defs, emitAssistant, runTool, records, cleanup }
}

function pureCall(callId, overrides = {}) {
  return {
    callId,
    name: 'read',
    args: { path: `/tmp/${callId}` },
    argsValid: true,
    concurrencySafe: true,
    ...overrides,
  }
}

test('defaults, trustConcurrencySafe, and pure fail-closed assessment', () => {
  const cfg = resolveParallelToolGate(undefined)
  assert.deepEqual(cfg, {
    enabled: true,
    mode: 'enforce',
    maxParallel: 8,
    trustConcurrencySafe: true,
    allow: ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'enhancer_readonly_branch'],
    block: [],
    warnings: [],
  })
  assert.equal(DEFAULT_PARALLEL_TOOL_GATE.allow.includes('enhancer_readonly_branch'), true)
  assert.equal(DEFAULT_PARALLEL_TOOL_GATE.maxParallel, 8)
  assert.equal(resolveParallelToolGate({ enabled: false, mode: 'observe' }).enabled, false)
  assert.equal(resolveParallelToolGate({ mode: 'observe' }).mode, 'observe')

  const opts = {
    allow: cfg.allow,
    block: cfg.block,
    trustConcurrencySafe: cfg.trustConcurrencySafe,
    maxParallel: cfg.maxParallel,
  }
  const four = ['call-1', 'call-2', 'call-3', 'call-4'].map((id) => pureCall(id))
  assert.equal(assessParallelBatch(four, opts).decision, 'allow')

  const nine = Array.from({ length: 9 }, (_, i) => pureCall(`call-${i + 1}`))
  let result = assessParallelBatch(nine, opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('batch_too_large'))

  const fiveWebSearches = Array.from({ length: 5 }, (_, i) => pureCall(`search-${i + 1}`, {
    name: 'web_search',
    args: { query: `q-${i + 1}` },
  }))
  assert.equal(assessParallelBatch(fiveWebSearches, opts).decision, 'allow')

  const subagents = [
    pureCall('subagent-a', { name: 'subagent', args: { job: 'one' } }),
    pureCall('subagent-b', { name: 'subagent', args: { job: 'two' } }),
  ]
  assert.equal(assessParallelBatch(subagents, opts).decision, 'allow')
  result = assessParallelBatch(subagents, { ...opts, trustConcurrencySafe: false })
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('not_allowlisted:subagent'))

  // The allowlist is an explicit extra-trust exception.
  assert.equal(assessParallelBatch([
    pureCall('call-1'),
    pureCall('call-2', { concurrencySafe: false }),
  ], opts).decision, 'allow')

  result = assessParallelBatch([
    pureCall('call-1'),
    pureCall('call-2', { name: 'write', concurrencySafe: false }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('not_concurrency_safe:write'))
  assert.ok(!result.reasons.includes('not_allowlisted:write'))

  result = assessParallelBatch([pureCall('call-1'), pureCall('call-2', { name: 'mystery_tool' })], opts)
  assert.equal(result.decision, 'allow')
  result = assessParallelBatch([
    pureCall('call-1'),
    pureCall('call-2', { name: 'mystery_tool', concurrencySafe: false }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('not_concurrency_safe:mystery_tool'))

  result = assessParallelBatch(subagents, { ...opts, block: ['subagent'] })
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('blocked:subagent'))

  result = assessParallelBatch([
    pureCall('call-1', { args: { path: '/same', depth: 1 } }),
    pureCall('call-2', { args: { depth: 1, path: '/same' } }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('duplicate_signature:read'))

  result = assessParallelBatch([
    pureCall('call-1'),
    pureCall('call-2', { name: 'custom_tool', concurrencySafe: false }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('not_concurrency_safe:custom_tool'))

  result = assessParallelBatch([
    pureCall('call-1'),
    pureCall('call-2', { argsValid: false, args: null }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('invalid_arguments:call-2'))

  result = assessParallelBatch([
    pureCall('call-1'),
    pureCall('call-2', { args: { path: '/x', depends_on: 'call-1' } }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('dependency_reference:call-2'))

  assert.equal(assessParallelBatch([
    pureCall('solo', { name: 'write', concurrencySafe: false, argsValid: false, args: null }),
  ], opts).decision, 'allow')
})

test('parallelToolGate config accepts documented aliases and warns on bad values', () => {
  for (const [value, expected] of [
    ['true', true], ['1', true], ['yes', true], ['on', true],
    ['false', false], ['0', false], ['no', false], ['off', false],
  ]) {
    const parsed = resolveParallelToolGate({ enabled: value })
    assert.equal(parsed.enabled, expected)
    assert.deepEqual(parsed.warnings, [])
  }
  assert.equal(resolveParallelToolGate({ enabled: false }).enabled, false)
  assert.equal(resolveParallelToolGate({ enabled: 'false' }).enabled, false)
  assert.equal(resolveParallelToolGate({ mode: 'OBSERVE' }).mode, 'observe')
  assert.equal(resolveParallelToolGate({ maxParallel: '2' }).maxParallel, 2)
  assert.deepEqual(resolveParallelToolGate({ allow: 'read, glob' }).allow, ['read', 'glob'])

  const parsed = resolveParallelToolGate({
    enabled: 'on',
    mode: ' OBSERVE ',
    maxParallel: '2',
    trustConcurrencySafe: 'no',
    allow: 'read, glob\nweb_search',
    block: 'subagent, write',
  })
  assert.equal(parsed.enabled, true)
  assert.equal(parsed.mode, 'observe')
  assert.equal(parsed.maxParallel, 2)
  assert.equal(parsed.trustConcurrencySafe, false)
  assert.deepEqual(parsed.allow, ['read', 'glob', 'web_search'])
  assert.deepEqual(parsed.block, ['subagent', 'write'])
  assert.deepEqual(parsed.warnings, [])
  assert.equal(resolveParallelToolGate({ mode: ' EnForce ' }).mode, 'enforce')
  assert.equal(resolveParallelToolGate({ maxParallel: '2.9' }).maxParallel, 2)
  assert.equal(resolveParallelToolGate({ maxParallel: '99' }).maxParallel, 10)
  assert.equal(resolveParallelToolGate({ maxParallel: '0' }).maxParallel, 1)

  let bad = resolveParallelToolGate({ mode: 'strict' })
  assert.ok(bad.warnings.some((warning) => warning.includes('mode')))
  assert.equal(bad.mode, 'observe')

  bad = resolveParallelToolGate({ maxParallel: 'many' })
  assert.ok(bad.warnings.some((warning) => warning.includes('maxParallel')))
  assert.equal(bad.maxParallel, 8)
  assert.equal(bad.mode, 'observe')

  bad = resolveParallelToolGate({ enabled: 'maybe' })
  assert.equal(bad.enabled, false)
  assert.ok(bad.warnings.length > 0)

  bad = resolveParallelToolGate({ allow: 42, block: 'subagent' })
  assert.ok(bad.warnings.some((warning) => warning.includes('allow')))
  assert.equal(bad.mode, 'observe')
  assert.deepEqual(bad.block, ['subagent'])

  bad = resolveParallelToolGate({ trustConcurrencySafe: 'sure' })
  assert.equal(bad.trustConcurrencySafe, false)
  assert.equal(bad.mode, 'observe')
  assert.ok(bad.warnings.some((warning) => warning.includes('trustConcurrencySafe')))
})

test('dependency detection ignores short ids, token substrings, and path-like values', () => {
  const opts = {
    allow: DEFAULT_PARALLEL_TOOL_GATE.allow,
    block: [],
    trustConcurrencySafe: true,
    maxParallel: 8,
  }
  assert.equal(assessParallelBatch([
    pureCall('a', { args: { text: 'one' } }),
    pureCall('b', { args: { text: 'alpha' } }),
  ], opts).decision, 'allow')

  const longId = 'call_abcdef'
  let result = assessParallelBatch([
    pureCall(longId, { args: { tag: 1 } }),
    pureCall('call_other', { args: { note: `please use ${longId} now` } }),
  ], opts)
  assert.equal(result.decision, 'serial')
  assert.ok(result.reasons.includes('dependency_reference:call_other'))

  result = assessParallelBatch([
    pureCall(longId, { args: { tag: 1 } }),
    pureCall('call_other', { args: { note: `prefix${longId}suffix` } }),
  ], opts)
  assert.equal(result.decision, 'allow')

  result = assessParallelBatch([
    pureCall(longId, { args: { tag: 1 } }),
    pureCall('call_other', { args: { path: `/tmp/${longId}/file.txt` } }),
  ], opts)
  assert.equal(result.decision, 'allow')
})

test('invalid gate config warns through logger and degrades to observe', async () => {
  const messages = []
  const h = makeHarness({
    gate: { mode: 'strict', maxParallel: '2' },
    logger: { warn(message) { messages.push(String(message)) } },
  })
  try {
    assert.equal(messages.length, 1)
    assert.match(messages[0], /parallelToolGate/)
    assert.match(messages[0], /mode/)
    h.emitAssistant('in-1', [
      { id: 'call-1', name: 'read', arguments: { path: '/a' } },
      { id: 'call-2', name: 'write', arguments: { path: '/b' } },
    ])
    const tracker = makeTracker()
    await Promise.all([
      h.runTool({ callId: 'call-1' }, tracker.next(20)),
      h.runTool({ callId: 'call-2' }, tracker.next(20)),
    ])
    assert.ok(tracker.st.maxActive >= 2)
    const rows = h.records()
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.decision === 'serial' && row.enforced === false))
    assert.ok(rows.every((row) => row.mode === 'observe'))
  } finally {
    h.cleanup()
  }
})

test('invalid gate config falls back to console.warn when no ctx logger is available', () => {
  const original = console.warn
  const messages = []
  console.warn = (...args) => { messages.push(args.join(' ')) }
  let h
  try {
    h = makeHarness({ gate: { mode: 'strict' } })
    assert.equal(messages.length, 1)
    assert.match(messages[0], /parallelToolGate/)
  } finally {
    if (h) h.cleanup()
    console.warn = original
  }
})

test('four allowlisted reads overlap and records contain no raw arguments', async () => {
  const h = makeHarness()
  try {
    const calls = ['call-a', 'call-b', 'call-c', 'call-d'].map((id, index) => ({
      id,
      name: 'read',
      arguments: { path: `/x/SECRET_PATH_${index}`, query: 'SECRET_QUERY_VALUE' },
    }))
    h.emitAssistant('in-1', calls, { turn: 3, step: 2 })
    const tracker = makeTracker()
    await Promise.all(calls.map((call) => h.runTool({ callId: call.id }, tracker.next(20))))

    assert.ok(tracker.st.maxActive >= 2, `expected overlap, got ${tracker.st.maxActive}`)
    const rows = h.records()
    assert.equal(rows.length, 4)
    for (const row of rows) {
      for (const key of [
        'ts', 'session_id', 'turn', 'step', 'batch_id', 'call_id', 'tool',
        'decision', 'reasons', 'enforced', 'started_ms', 'ended_ms', 'ok',
      ]) assert.ok(Object.hasOwn(row, key), `missing ${key}`)
      assert.equal(row.session_id, 'in-1')
      assert.equal(row.turn, 3)
      assert.equal(row.step, 2)
      assert.equal(row.decision, 'allow')
      assert.deepEqual(row.reasons, [])
      assert.equal(row.enforced, false)
      assert.equal(row.ok, true)
      assert.equal(row.batch_size, 4)
      assert.equal(Object.hasOwn(row, 'args_hash'), false)
      assert.equal(typeof row.args_preview, 'string')
    }
    assert.equal(new Set(rows.map((row) => row.batch_id)).size, 1)
    const raw = fs.readFileSync(path.join(h.tmp, 'parallel_gate.jsonl'), 'utf8')
    assert.ok(!raw.includes('SECRET_PATH'))
    assert.ok(!raw.includes('SECRET_QUERY'))
    assert.ok(!raw.includes('args_hash'))
    assert.equal(fs.existsSync(path.join(h.tmp, 'host_events.jsonl')), false)
  } finally {
    h.cleanup()
  }
})

test('gate log writer rotates at the cap, keeps one .1 backup, and stats once at init', () => {
  assert.equal(PARALLEL_GATE_LOG_MAX_BYTES, 5 * 1024 * 1024)
  const dir = makeTmp('rotate')
  const readLines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  try {
    const file = path.join(dir, 'parallel_gate.jsonl')
    const payload = (i) => ({ i, text: 'x'.repeat(40) })
    const per = Buffer.byteLength(`${JSON.stringify(payload(0))}\n`)
    const maxBytes = per * 2 + 1
    const writer = createRotatingJsonlWriter(file, { maxBytes })
    for (let i = 0; i < 3; i += 1) assert.equal(writer.append(payload(i)), true)
    assert.equal(writer.rotations, 1)
    assert.deepEqual(readLines(`${file}.1`).map((row) => row.i), [0, 1])
    assert.deepEqual(readLines(file).map((row) => row.i), [2])
    assert.ok(fs.statSync(file).size <= maxBytes)

    writer.append(payload(3))
    writer.append(payload(4))
    assert.equal(writer.rotations, 2)
    assert.deepEqual(readLines(`${file}.1`).map((row) => row.i), [2, 3])
    assert.deepEqual(readLines(file).map((row) => row.i), [4])
    assert.equal(fs.existsSync(`${file}.2`), false)

    // A pre-existing file is measured once at construction, so the first
    // append rotates before the cap can be exceeded.
    const existing = path.join(dir, 'existing.jsonl')
    fs.writeFileSync(existing, `${JSON.stringify(payload(0))}\n${JSON.stringify(payload(1))}\n`, 'utf8')
    const second = createRotatingJsonlWriter(existing, { maxBytes })
    second.append(payload(2))
    assert.equal(second.rotations, 1)
    assert.deepEqual(readLines(`${existing}.1`).map((row) => row.i), [0, 1])
    assert.deepEqual(readLines(existing).map((row) => row.i), [2])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('single-call fast path skips classification and successful single allow is not logged', async () => {
  let getAllCalls = 0
  let concurrencyCalls = 0
  const definitions = [{
    name: 'read',
    isConcurrencySafe: () => {
      concurrencyCalls += 1
      return true
    },
  }]
  const h = makeHarness({
    definitions,
    getAll() {
      getAllCalls += 1
      return definitions
    },
  })
  try {
    h.emitAssistant('in-1', [{ id: 'call-solo', name: 'read', arguments: { path: '/x/single' } }])
    assert.deepEqual(
      await h.runTool({ callId: 'call-solo' }, async () => ({ isError: false })),
      { isError: false },
    )
    assert.equal(getAllCalls, 0)
    assert.equal(concurrencyCalls, 0)
    assert.equal(h.records().length, 0)
    assert.equal(fs.existsSync(path.join(h.tmp, 'parallel_gate.jsonl')), false)

    h.emitAssistant('in-1', [{ id: 'call-fail', name: 'read', arguments: { path: '/x/fail' } }])
    await assert.rejects(
      h.runTool({ callId: 'call-fail' }, async () => { throw new Error('single boom') }),
      /single boom/,
    )
    assert.equal(getAllCalls, 0)
    assert.equal(concurrencyCalls, 0)
    let rows = h.records()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].call_id, 'call-fail')
    assert.equal(rows[0].decision, 'allow')
    assert.equal(rows[0].ok, false)

    h.emitAssistant('in-1', [{ id: 'call-solo-2', name: 'read', arguments: { path: '/x/single2' } }])
    await h.runTool({ callId: 'call-solo-2' }, async () => ({ isError: false }))
    rows = h.records()
    assert.equal(rows.length, 1)
  } finally {
    h.cleanup()
  }
})

test('nine reads over the default maxParallel are serialized with maxActive=1', async () => {
  const h = makeHarness()
  try {
    const ids = ['call-1', 'call-2', 'call-3', 'call-4', 'call-5', 'call-6', 'call-7', 'call-8', 'call-9']
    h.emitAssistant('in-1', ids.map((id) => ({ id, name: 'read', arguments: { path: `/tmp/${id}` } })))
    const tracker = makeTracker()
    await Promise.all(ids.map((id) => h.runTool({ callId: id }, tracker.next(10))))
    assert.equal(tracker.st.maxActive, 1)
    const rows = h.records()
    assert.equal(rows.length, 9)
    assert.ok(rows.every((row) => row.decision === 'serial' && row.enforced === true))
    assert.ok(rows.every((row) => row.reasons.includes('batch_too_large')))
  } finally {
    h.cleanup()
  }
})

test('default trustConcurrencySafe admits subagents not on the allowlist and five web searches', async () => {
  const definitions = [
    { name: 'subagent', isConcurrencySafe: () => true },
    { name: 'web_search', isConcurrencySafe: () => true },
  ]
  const h = makeHarness({ definitions })
  try {
    h.emitAssistant('in-1', [
      { id: 'subagent-a', name: 'subagent', arguments: { job: 'one' } },
      { id: 'subagent-b', name: 'subagent', arguments: { job: 'two' } },
    ])
    let tracker = makeTracker()
    await Promise.all([
      h.runTool({ callId: 'subagent-a' }, tracker.next(15)),
      h.runTool({ callId: 'subagent-b' }, tracker.next(15)),
    ])
    assert.ok(tracker.st.maxActive >= 2)
    let rows = h.records()
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.decision === 'allow' && row.enforced === false))

    const searches = Array.from({ length: 5 }, (_, i) => ({
      id: `web-${i + 1}`,
      name: 'web_search',
      arguments: { query: `q-${i + 1}` },
    }))
    h.emitAssistant('in-1', searches, { step: 2 })
    tracker = makeTracker()
    await Promise.all(searches.map((call) => h.runTool({ callId: call.id }, tracker.next(15))))
    assert.ok(tracker.st.maxActive >= 2)
    rows = h.records().filter((row) => row.tool === 'web_search')
    assert.equal(rows.length, 5)
    assert.ok(rows.every((row) => row.decision === 'allow' && row.enforced === false))
  } finally {
    h.cleanup()
  }
})

test('block list forces serial for a concurrency-safe allowlisted tool', async () => {
  const h = makeHarness({ gate: { enabled: true, block: ['web_search'], maxParallel: 8 } })
  try {
    h.emitAssistant('in-1', [
      { id: 'web-1', name: 'web_search', arguments: { query: 'one' } },
      { id: 'web-2', name: 'web_search', arguments: { query: 'two' } },
    ])
    const tracker = makeTracker()
    await Promise.all([
      h.runTool({ callId: 'web-1' }, tracker.next(15)),
      h.runTool({ callId: 'web-2' }, tracker.next(15)),
    ])
    assert.equal(tracker.st.maxActive, 1)
    const rows = h.records()
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.decision === 'serial' && row.enforced === true))
    assert.ok(rows.every((row) => row.reasons.includes('blocked:web_search')))
  } finally {
    h.cleanup()
  }
})

test('runtime consults ToolDefinition.isConcurrencySafe and serializes the batch', async () => {
  const definitions = [{
    name: 'custom_read',
    isConcurrencySafe: (args) => args.safe === true,
  }]
  const h = makeHarness({ definitions })
  try {
    h.emitAssistant('in-1', [
      { id: 'call-1', name: 'custom_read', arguments: { path: '/a', safe: true } },
      { id: 'call-2', name: 'custom_read', arguments: { path: '/b', safe: false } },
    ])
    const tracker = makeTracker()
    await Promise.all([
      h.runTool({ callId: 'call-1' }, tracker.next(15)),
      h.runTool({ callId: 'call-2' }, tracker.next(15)),
    ])
    assert.equal(tracker.st.maxActive, 1)
    const rows = h.records()
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.decision === 'serial' && row.enforced === true))
    assert.ok(rows.some((row) => row.reasons.includes('not_concurrency_safe:custom_read')))
  } finally {
    h.cleanup()
  }
})

test('per-session queues do not block each other', async () => {
  const h = makeHarness({ sessionIds: ['in-1', 'in-2'] })
  try {
    h.emitAssistant('in-1', [
      { id: 's1-a', name: 'read', arguments: { path: '/1a' } },
      { id: 's1-b', name: 'write', arguments: { path: '/1b' } },
    ])
    h.emitAssistant('in-2', [
      { id: 's2-a', name: 'read', arguments: { path: '/2a' } },
      { id: 's2-b', name: 'write', arguments: { path: '/2b' } },
    ])
    const tracker = makeTracker()
    await Promise.all([
      h.runTool({ callId: 's1-a', sessionId: 'in-1' }, tracker.next(25)),
      h.runTool({ callId: 's1-b', sessionId: 'in-1' }, tracker.next(25)),
      h.runTool({ callId: 's2-a', sessionId: 'in-2' }, tracker.next(25)),
      h.runTool({ callId: 's2-b', sessionId: 'in-2' }, tracker.next(25)),
    ])
    assert.equal(tracker.st.maxActive, 2)
    const rows = h.records()
    assert.equal(rows.length, 4)
    assert.equal(new Set(rows.map((row) => row.session_id)).size, 2)
    assert.ok(rows.every((row) => row.decision === 'serial' && row.enforced === true))
  } finally {
    h.cleanup()
  }
})

test('observe records serial decisions without queueing', async () => {
  const h = makeHarness({ gate: { enabled: true, mode: 'observe', maxParallel: 1 } })
  try {
    h.emitAssistant('in-1', [
      { id: 'call-1', name: 'read', arguments: { path: '/a' } },
      { id: 'call-2', name: 'read', arguments: { path: '/b' } },
    ])
    const tracker = makeTracker()
    await Promise.all([
      h.runTool({ callId: 'call-1' }, tracker.next(20)),
      h.runTool({ callId: 'call-2' }, tracker.next(20)),
    ])
    assert.ok(tracker.st.maxActive >= 2)
    const rows = h.records()
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.decision === 'serial' && row.enforced === false))
    assert.ok(rows.every((row) => row.reasons.includes('batch_too_large')))
  } finally {
    h.cleanup()
  }
})

test('unlinked calls pass through without a gate record; enabled:false installs no gate hooks', async () => {
  const h = makeHarness()
  try {
    let called = 0
    const value = await h.runTool({ callId: 'not-in-snapshot' }, async () => {
      called += 1
      return { isError: false, value: 42 }
    })
    assert.equal(called, 1)
    assert.equal(value.value, 42)
    assert.equal(h.records().length, 0)
  } finally {
    h.cleanup()
  }

  const off = makeHarness({ gate: { enabled: false } })
  try {
    assert.equal(off.listeners.has('session/event'), false)
    assert.equal(off.listeners.has('tools/execute'), false)
  } finally {
    off.cleanup()
  }
})

test('aborting the only waiter does not let a newcomer bypass the active dispatch', async () => {
  const h = makeHarness({ gate: { enabled: true, mode: 'enforce', maxParallel: 1 } })
  try {
    h.emitAssistant('in-1', ['call-1', 'call-2', 'call-3'].map((id) => ({
      id, name: 'read', arguments: { path: `/tmp/${id}` },
    })))
    let active = 0
    let maxActive = 0
    let releaseFirst
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    let signalFirstStarted
    const firstStarted = new Promise((resolve) => { signalFirstStarted = resolve })
    const first = h.runTool({ callId: 'call-1' }, async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      signalFirstStarted()
      try {
        await firstGate
        return { isError: false }
      } finally {
        active -= 1
      }
    })
    await firstStarted

    const abort = new AbortController()
    let abortedNextCalls = 0
    const abortedWaiter = h.runTool({ callId: 'call-2', signal: abort.signal }, async () => {
      abortedNextCalls += 1
      return { isError: false }
    }).catch((error) => error)
    await sleep(5)
    abort.abort()
    assert.equal((await abortedWaiter).name, 'AbortError')
    assert.equal(abortedNextCalls, 0)

    let newcomerStarted = false
    const newcomer = h.runTool({ callId: 'call-3' }, async () => {
      active += 1
      newcomerStarted = true
      maxActive = Math.max(maxActive, active)
      try {
        return { isError: false }
      } finally {
        active -= 1
      }
    })
    await sleep(10)
    assert.equal(newcomerStarted, false, 'newcomer must wait for the still-active dispatch')
    assert.equal(maxActive, 1)
    releaseFirst()
    await Promise.all([first, newcomer])
    assert.equal(newcomerStarted, true)
    assert.equal(maxActive, 1)
  } finally {
    h.cleanup()
  }
})

test('gate tools/execute listener is prepended so timeout starts after the serial wait', async () => {
  const h = makeHarness({ gate: { enabled: true, mode: 'enforce', maxParallel: 1 } })
  try {
    assert.equal(h.gateRegistrations.length, 1)
    assert.equal(h.gateRegistrations[0].prepend, true)
    h.emitAssistant('in-1', [
      { id: 'call-1', name: 'read', arguments: { path: '/a' } },
      { id: 'call-2', name: 'read', arguments: { path: '/b' } },
    ])

    // The prepended gate is outermost; this next callback models the inner
    // timeout-policy wrapper, whose timer only starts once gate calls next().
    const timeoutStarts = []
    let releaseFirst
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    let signalFirstEntered
    const firstEntered = new Promise((resolve) => { signalFirstEntered = resolve })
    const first = h.runTool({ callId: 'call-1' }, async () => {
      timeoutStarts.push('call-1')
      signalFirstEntered()
      await firstGate
      return { isError: false }
    })
    await firstEntered
    assert.deepEqual(timeoutStarts, ['call-1'])
    const second = h.runTool({ callId: 'call-2' }, async () => {
      timeoutStarts.push('call-2')
      return { isError: false }
    })
    await sleep(10)
    assert.deepEqual(timeoutStarts, ['call-1'], 'queued call must not enter the timeout wrapper while waiting')
    releaseFirst()
    await Promise.all([first, second])
    assert.deepEqual(timeoutStarts, ['call-1', 'call-2'])
  } finally {
    h.cleanup()
  }
})

test('a throwing serial call releases the queue for later calls', async () => {
  const h = makeHarness({ gate: { enabled: true, mode: 'enforce', maxParallel: 1 } })
  try {
    h.emitAssistant('in-1', ['call-1', 'call-2', 'call-3'].map((id) => ({
      id, name: 'read', arguments: { path: `/tmp/${id}` },
    })))
    const tracker = makeTracker()
    const first = h.runTool({ callId: 'call-1' }, tracker.next(5, true)).catch((error) => error)
    const rest = [
      h.runTool({ callId: 'call-2' }, tracker.next(5)),
      h.runTool({ callId: 'call-3' }, tracker.next(5)),
    ]
    const [firstResult, ...restResults] = await Promise.all([first, ...rest])
    assert.equal(firstResult.message, 'fake tool failure')
    assert.ok(restResults.every((result) => result.isError === false))
    assert.equal(tracker.st.maxActive, 1)
    const rows = h.records()
    assert.equal(rows.length, 3)
    assert.equal(rows.find((row) => row.call_id === 'call-1').ok, false)
    assert.ok(rows.filter((row) => row.call_id !== 'call-1').every((row) => row.ok === true))
  } finally {
    h.cleanup()
  }
})

test('aborting a queued call frees it without breaking ordering or the queue', async () => {
  const h = makeHarness({ gate: { enabled: true, mode: 'enforce', maxParallel: 1 } })
  try {
    h.emitAssistant('in-1', ['call-1', 'call-2', 'call-3'].map((id) => ({
      id, name: 'read', arguments: { path: `/tmp/${id}` },
    })))
    let active = 0
    let maxActive = 0
    let releaseFirst
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    let signalFirstStarted
    const firstStarted = new Promise((resolve) => { signalFirstStarted = resolve })
    const first = h.runTool({ callId: 'call-1' }, async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      signalFirstStarted()
      try {
        await firstGate
        return { isError: false }
      } finally {
        active -= 1
      }
    })
    await firstStarted
    const abort = new AbortController()
    let abortedNextCalls = 0
    const second = h.runTool({ callId: 'call-2', signal: abort.signal }, async () => {
      abortedNextCalls += 1
      return { isError: false }
    }).catch((error) => error)
    const third = h.runTool({ callId: 'call-3' }, async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        await sleep(5)
        return { isError: false }
      } finally {
        active -= 1
      }
    })
    await sleep(5)
    abort.abort()
    const secondResult = await second
    assert.equal(secondResult.name, 'AbortError')
    assert.equal(abortedNextCalls, 0)
    releaseFirst()
    const [firstResult, thirdResult] = await Promise.all([first, third])
    assert.equal(firstResult.isError, false)
    assert.equal(thirdResult.isError, false)
    assert.equal(maxActive, 1)
    const rows = h.records()
    assert.equal(rows.length, 3)
    const abortedRow = rows.find((row) => row.call_id === 'call-2')
    assert.equal(abortedRow.aborted, true)
    assert.equal(abortedRow.dispatched, false)
    assert.equal(abortedRow.enforced, true)
    assert.equal(abortedRow.started_ms, null)
  } finally {
    h.cleanup()
  }
})
