import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, contractVerifyOptIn } from '../index.js'

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const FISH_HOME = path.join(os.homedir(), '.dsh-fish', 'home')

function makeCtx(sessionsMap, listeners, llm) {
  return {
    get(name) {
      if (name === 'sessions') return { get: (id) => sessionsMap[id] }
      if (name === 'llm') return llm
      return undefined
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
  }
}

async function runPreStep(listeners, text) {
  return listeners.get('agent/pre-step')({
    agent: { id: 'in-1' },
    turn: 1,
    step: 1,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  }, async () => ({ kind: 'enter', messages: [] }))
}

test('records only sessions inside the workspace', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  fs.mkdirSync(path.join(here, '..', 'data'), { recursive: true })
  const tmp = fs.mkdtempSync(path.join(here, '..', 'data', 'tmp-host-'))
  const listeners = new Map()
  const sessions = {
    'in-1': { header: { cwd: WORKSPACE } },
    'sub-1': { header: { cwd: path.join(WORKSPACE, 'some-subdir') } },
    'out-1': { header: { cwd: path.join(os.tmpdir(), '1214-outside-workspace') } },
    'fish-1': { header: { cwd: path.join(FISH_HOME, 'room') } },
  }
  const ctx = makeCtx(sessions, listeners)
  const dispose = apply(ctx, {
    workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full',
    features: { ledger: true, events: true },
  })

  const stream = listeners.get('llm/stream')
  const preStep = listeners.get('agent/pre-step')
  assert.ok(stream && preStep)

  for (const id of ['in-1', 'out-1']) {
    preStep({
      agent: { id },
      turn: 1,
      step: 1,
      messages: [{ role: 'user', content: [{ type: 'text', text: '帮我修这个 python 函数的报错' }] }],
      modelSelection: { provider: 'p', model: 'm' },
    }, async () => ({ kind: 'enter', messages: [] }))
  }

  async function runStream(sessionId) {
    const inner = () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    const iterable = stream({ sessionId, provider: 'deepseek-account', model: 'deepseek-flash' }, inner)
    for await (const chunk of iterable) { /* consume */ }
  }

  await runStream('in-1')
  await runStream('sub-1')
  await runStream('out-1')
  await runStream('fish-1')

  const ledger = fs.readFileSync(path.join(tmp, 'cost_ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(ledger.length, 2)
  assert.equal(ledger[0].model_version, '1214')
  assert.equal(ledger[0].input_tokens, 13)
  assert.equal(ledger[0].output_tokens, 5)
  assert.equal(ledger[0].cache_hit_tokens, 3)
  assert.equal(ledger[0].schema_version, 3)
  assert.equal(ledger[0].task_bucket, 'code')

  const events = fs.readFileSync(path.join(tmp, 'host_events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const preSteps = events.filter((e) => e.type === 'pre_step')
  assert.equal(preSteps.length, 1)
  assert.equal(preSteps[0].sessionId, 'in-1')
  assert.equal(preSteps[0].bucket, 'code')
  assert.equal(preSteps[0].capability_gate, 'ok')

  dispose()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('pre-existing ledger/events files do not opt in without explicit features', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const tmp = fs.mkdtempSync(path.join(here, '..', 'data', 'tmp-host-off-'))
  const ledgerFile = path.join(tmp, 'cost_ledger.jsonl')
  const eventsFile = path.join(tmp, 'host_events.jsonl')
  fs.writeFileSync(ledgerFile, 'ledger-sentinel\n')
  fs.writeFileSync(eventsFile, 'events-sentinel\n')
  const listeners = new Map()
  const ctx = makeCtx({ 'in-1': { header: { cwd: WORKSPACE } } }, listeners)
  const dispose = apply(ctx, { workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full' })
  try {
    await runPreStep(listeners, '帮我修这个 python 函数的报错')
    const stream = listeners.get('llm/stream')
    const inner = () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    })()
    for await (const _ of stream({ sessionId: 'in-1', provider: 'p', model: 'deepseek-flash' }, inner)) { /* consume */ }
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), 'ledger-sentinel\n')
    assert.equal(fs.readFileSync(eventsFile, 'utf8'), 'events-sentinel\n')
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['cost_ledger.jsonl', 'host_events.jsonl'])
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('explicit feature true still writes when ledger/events files pre-exist', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const tmp = fs.mkdtempSync(path.join(here, '..', 'data', 'tmp-host-on-'))
  const ledgerFile = path.join(tmp, 'cost_ledger.jsonl')
  const eventsFile = path.join(tmp, 'host_events.jsonl')
  fs.writeFileSync(ledgerFile, '')
  fs.writeFileSync(eventsFile, '')
  const listeners = new Map()
  const ctx = makeCtx({ 'in-1': { header: { cwd: WORKSPACE } } }, listeners)
  const dispose = apply(ctx, {
    workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full',
    features: { ledger: true, events: true },
  })
  try {
    const stream = listeners.get('llm/stream')
    const inner = () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    })()
    for await (const _ of stream({ sessionId: 'in-1', provider: 'p', model: 'deepseek-flash' }, inner)) { /* consume */ }
    assert.ok(fs.statSync(ledgerFile).size > 0)
    assert.match(fs.readFileSync(eventsFile, 'utf8'), /"type":"plugin_applied"/)
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('bucket cache stores only sha256 keys and reuses a cached classification', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const tmp = fs.mkdtempSync(path.join(here, '..', 'data', 'tmp-host-cache-'))
  const prompt = '整理一下今天的安排 zq-cache-sentinel-7f3a'
  const expectedKey = createHash('sha256').update(prompt.trim().slice(0, 1200), 'utf8').digest('hex')
  const makeLlm = (counter) => ({
    stream() {
      counter.calls += 1
      return (async function* () {
        yield { type: 'text-delta', text: 'conversation' }
      })()
    },
  })
  const first = { calls: 0 }
  let listeners = new Map()
  let ctx = makeCtx({ 'in-1': { header: { cwd: WORKSPACE } } }, listeners, makeLlm(first))
  let dispose = apply(ctx, {
    workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full', features: { events: true },
  })
  try {
    await runPreStep(listeners, prompt)
    assert.equal(first.calls, 3)
    const cacheFile = path.join(tmp, 'bucket_cache.json')
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    assert.deepEqual(Object.keys(cache), [expectedKey])
    assert.equal(cache[expectedKey], 'conversation')
    assert.ok(!fs.readFileSync(cacheFile, 'utf8').includes('zq-cache-sentinel-7f3a'))
    const events = fs.readFileSync(path.join(tmp, 'host_events.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((event) => event.type === 'pre_step')
    assert.equal(events.at(-1).bucket_source, 'llm')
  } finally {
    dispose()
  }
  const second = { calls: 0 }
  listeners = new Map()
  ctx = makeCtx({ 'in-1': { header: { cwd: WORKSPACE } } }, listeners, makeLlm(second))
  dispose = apply(ctx, {
    workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full', features: { events: true },
  })
  try {
    await runPreStep(listeners, prompt)
    assert.equal(second.calls, 0)
    const events = fs.readFileSync(path.join(tmp, 'host_events.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((event) => event.type === 'pre_step')
    assert.equal(events.at(-1).bucket_source, 'llm_cached')
    assert.equal(events.at(-1).bucket, 'conversation')
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('legacy plaintext bucket cache keys are migrated to sha256 on load', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const tmp = fs.mkdtempSync(path.join(here, '..', 'data', 'tmp-host-migrate-'))
  const prompt = '整理一下今天的安排 zq-legacy-sentinel-1c9b'
  const expectedKey = createHash('sha256').update(prompt.trim().slice(0, 1200), 'utf8').digest('hex')
  const cacheFile = path.join(tmp, 'bucket_cache.json')
  fs.writeFileSync(cacheFile, JSON.stringify({ [prompt]: 'conversation' }))
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      return (async function* () { yield { type: 'text-delta', text: 'conversation' } })()
    },
  }
  const listeners = new Map()
  const ctx = makeCtx({ 'in-1': { header: { cwd: WORKSPACE } } }, listeners, llm)
  const dispose = apply(ctx, {
    workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full', features: { events: true },
  })
  try {
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    assert.deepEqual(Object.keys(cache), [expectedKey])
    assert.equal(cache[expectedKey], 'conversation')
    assert.ok(!fs.readFileSync(cacheFile, 'utf8').includes('zq-legacy-sentinel-1c9b'))
    await runPreStep(listeners, prompt)
    assert.equal(calls, 0)
    const events = fs.readFileSync(path.join(tmp, 'host_events.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((event) => event.type === 'pre_step')
    assert.equal(events.at(-1).bucket_source, 'llm_cached')
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('legacy 1200-boundary cache key ending in whitespace still hits after migration', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const tmp = fs.mkdtempSync(path.join(here, '..', 'data', 'tmp-host-boundary-'))
  const prompt = 'a'.repeat(1199) + ' ' + 'b'.repeat(20)
  const oldKey = prompt.trim().slice(0, 1200)
  assert.equal(oldKey.length, 1200)
  assert.ok(oldKey.endsWith(' '))
  const expectedKey = createHash('sha256').update(oldKey, 'utf8').digest('hex')
  const cacheFile = path.join(tmp, 'bucket_cache.json')
  fs.writeFileSync(cacheFile, JSON.stringify({ [oldKey]: 'conversation' }))
  let calls = 0
  const llm = {
    stream() {
      calls += 1
      return (async function* () { yield { type: 'text-delta', text: 'conversation' } })()
    },
  }
  const listeners = new Map()
  const ctx = makeCtx({ 'in-1': { header: { cwd: WORKSPACE } } }, listeners, llm)
  const dispose = apply(ctx, {
    workspaceRoot: WORKSPACE, dataDir: tmp, profile: 'full', features: { events: true },
  })
  try {
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    assert.deepEqual(Object.keys(cache), [expectedKey])
    assert.equal(cache[expectedKey], 'conversation')
    await runPreStep(listeners, prompt)
    assert.equal(calls, 0)
    const events = fs.readFileSync(path.join(tmp, 'host_events.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((event) => event.type === 'pre_step')
    assert.equal(events.at(-1).bucket_source, 'llm_cached')
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('contract verification requires explicit true opt-in', () => {
  assert.equal(contractVerifyOptIn(undefined), false)
  assert.equal(contractVerifyOptIn({}), false)
  assert.equal(contractVerifyOptIn({ contractVerifyEnabled: false }), false)
  assert.equal(contractVerifyOptIn({ contractVerifyEnabled: 'true' }), false)
  assert.equal(contractVerifyOptIn({ contractVerifyEnabled: true }), true)
})

test('refuses to activate when workspaceRoot points at the fish home', () => {
  const listeners = new Map()
  const ctx = makeCtx({}, listeners)
  const dispose = apply(ctx, { workspaceRoot: FISH_HOME, dataDir: path.join(FISH_HOME, 'x') })
  assert.equal(listeners.size, 0)
  dispose()
})

test('rejects dataDir outside the workspace', () => {
  const listeners = new Map()
  const ctx = makeCtx({}, listeners)
  assert.throws(() => apply(ctx, {
    workspaceRoot: WORKSPACE,
    dataDir: path.join(WORKSPACE, '..', '1214-outside-data'),
    profile: 'full',
  }), /dataDir/)
  assert.equal(listeners.size, 0)
})
