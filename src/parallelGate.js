// Parallel tool gate v1: pure batch assessment plus a per-session serial queue.
import fs from 'node:fs'
import path from 'node:path'

export const PARALLEL_GATE_LOG_MAX_BYTES = 5 * 1024 * 1024

export const DEFAULT_PARALLEL_TOOL_GATE = Object.freeze({
  enabled: true,
  mode: 'enforce',
  maxParallel: 8,
  trustConcurrencySafe: true,
  allow: Object.freeze([
    'read',
    'read_image',
    'glob',
    'grep',
    'web_search',
    'web_fetch',
    'enhancer_readonly_branch',
  ]),
  block: Object.freeze([]),
})

const BOOLEAN_TEXT = new Map([
  ['true', true], ['1', true], ['yes', true], ['on', true],
  ['false', false], ['0', false], ['no', false], ['off', false],
])

function shown(value) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text.slice(0, 80)
  } catch {
    return String(value)
  }
}

function parseBoolean(value, defaultValue, invalidFallback, key, warnings) {
  if (value === undefined) return defaultValue
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (BOOLEAN_TEXT.has(normalized)) return BOOLEAN_TEXT.get(normalized)
  }
  warnings.push(`${key}: 非法布尔值 ${shown(value)}；改用 ${invalidFallback}`)
  return invalidFallback
}

function parseNameList(value, defaultValue, key, warnings) {
  if (value === undefined) return [...defaultValue]
  let items
  if (typeof value === 'string') items = value.split(/[\s,，]+/)
  else if (Array.isArray(value)) items = value
  else {
    warnings.push(`${key}: 需要数组或逗号/空白分隔字符串；使用默认值`)
    return [...defaultValue]
  }
  const names = []
  let invalid = 0
  for (const item of items) {
    if (typeof item !== 'string') {
      invalid += 1
      continue
    }
    const name = item.trim()
    if (name) names.push(name)
  }
  if (invalid) warnings.push(`${key}: 忽略了 ${invalid} 个非字符串项`)
  return [...new Set(names)]
}

function parseMaxParallel(value, warnings) {
  if (value === undefined) return DEFAULT_PARALLEL_TOOL_GATE.maxParallel
  let number
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value.trim())
  else {
    warnings.push(`maxParallel: 非法数值 ${shown(value)}；改用 ${DEFAULT_PARALLEL_TOOL_GATE.maxParallel}`)
    return DEFAULT_PARALLEL_TOOL_GATE.maxParallel
  }
  if (!Number.isFinite(number)) {
    warnings.push(`maxParallel: 非法数值 ${shown(value)}；改用 ${DEFAULT_PARALLEL_TOOL_GATE.maxParallel}`)
    return DEFAULT_PARALLEL_TOOL_GATE.maxParallel
  }
  return Math.min(10, Math.max(1, Math.trunc(number)))
}

export function resolveParallelToolGate(config) {
  const warnings = []
  const defaults = DEFAULT_PARALLEL_TOOL_GATE
  if (config === false) {
    return {
      enabled: false,
      mode: defaults.mode,
      maxParallel: defaults.maxParallel,
      trustConcurrencySafe: defaults.trustConcurrencySafe,
      allow: [...defaults.allow],
      block: [...defaults.block],
      warnings,
    }
  }
  if (config !== undefined && config !== null
    && (typeof config !== 'object' || Array.isArray(config))) {
    warnings.push('parallelToolGate: 配置必须是对象或 false；已禁用')
    return {
      enabled: false,
      mode: 'observe',
      maxParallel: defaults.maxParallel,
      trustConcurrencySafe: defaults.trustConcurrencySafe,
      allow: [...defaults.allow],
      block: [...defaults.block],
      warnings,
    }
  }
  const raw = config || {}
  const enabled = parseBoolean(raw.enabled, defaults.enabled, false, 'enabled', warnings)
  let mode
  if (raw.mode === undefined) {
    mode = defaults.mode
  } else if (typeof raw.mode === 'string'
    && ['observe', 'enforce'].includes(raw.mode.trim().toLowerCase())) {
    mode = raw.mode.trim().toLowerCase()
  } else {
    warnings.push(`mode: 非法值 ${shown(raw.mode)}；改用 observe`)
    mode = 'observe'
  }
  const maxParallel = parseMaxParallel(raw.maxParallel, warnings)
  const trustConcurrencySafe = parseBoolean(
    raw.trustConcurrencySafe, defaults.trustConcurrencySafe, false, 'trustConcurrencySafe', warnings,
  )
  const allow = parseNameList(raw.allow, defaults.allow, 'allow', warnings)
  const block = parseNameList(raw.block, defaults.block, 'block', warnings)
  if (warnings.length > 0 && enabled && mode === 'enforce') {
    mode = 'observe'
    warnings.push('parallelToolGate: 非法值已降级为 mode=observe')
  }
  return { enabled, mode, maxParallel, trustConcurrencySafe, allow, block, warnings }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseToolArguments(raw) {
  if (isPlainObject(raw)) return { ok: true, value: raw }
  if (typeof raw !== 'string') return { ok: false, value: null }
  if (raw === '') return { ok: true, value: {} }
  try {
    const value = JSON.parse(raw)
    return isPlainObject(value) ? { ok: true, value } : { ok: false, value: null }
  } catch {
    return { ok: false, value: null }
  }
}

// Stable JSON lets semantically identical argument objects share a signature.
export function stableStringify(value) {
  const seen = new WeakSet()
  const walk = (current) => {
    if (current === null || typeof current !== 'object') return current
    if (seen.has(current)) throw new TypeError('circular arguments')
    seen.add(current)
    let out
    if (Array.isArray(current)) {
      out = current.map(walk)
    } else {
      out = {}
      for (const key of Object.keys(current).sort()) out[key] = walk(current[key])
    }
    seen.delete(current)
    return out
  }
  return JSON.stringify(walk(value))
}

function valueShape(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `array(${value.length})`
  if (typeof value === 'string') return `string(${value.length})`
  if (typeof value === 'object') return `object(${Object.keys(value).length})`
  return typeof value
}

// Structural preview only: never copy an argument value into the record.
export function previewToolArguments(value) {
  if (!isPlainObject(value)) return valueShape(value)
  const keys = Object.keys(value)
  const parts = keys.slice(0, 12).map((key) => {
    const safeKey = JSON.stringify(String(key)).slice(0, 40)
    return `${safeKey}:${valueShape(value[key])}`
  })
  const suffix = keys.length > 12 ? `,+${keys.length - 12}` : ''
  return `{${parts.join(',')}${suffix}}`.slice(0, 200)
}

export function captureToolCalls(content) {
  if (!Array.isArray(content)) return []
  const blocks = content.filter((block) => block && block.type === 'tool-call')
  return blocks.map((block, order) => {
    let rawArguments
    try {
      rawArguments = typeof block.arguments === 'string'
        ? block.arguments
        : JSON.stringify(block.arguments ?? {})
    } catch {
      rawArguments = ''
    }
    const parsed = parseToolArguments(rawArguments)
    return {
      callId: block.id !== undefined && block.id !== null ? String(block.id) : '',
      name: block.name !== undefined && block.name !== null ? String(block.name) : '',
      order,
      args: parsed.ok ? parsed.value : null,
      argsValid: parsed.ok,
      argsPreview: parsed.ok ? previewToolArguments(parsed.value) : `invalid-json(${rawArguments.length})`,
    }
  })
}

export const MIN_DEPENDENCY_CALL_ID_LENGTH = 6

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function callIdPattern(callId) {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_-])${escapeRegExp(callId)}(?![\\p{L}\\p{N}_-])`,
    'u',
  )
}

function isPathLikeReference(text) {
  const value = text.trim()
  if (!value) return false
  if (/^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|[\\/])/.test(value)) return true
  return /[\\/]/.test(value) && !/\s/.test(value)
}

function valueReferencesCallId(value, patterns) {
  if (typeof value === 'string') {
    return !isPathLikeReference(value) && patterns.some((pattern) => pattern.test(value))
  }
  if (Array.isArray(value)) return value.some((item) => valueReferencesCallId(item, patterns))
  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => valueReferencesCallId(item, patterns))
  }
  return false
}

/**
 * Assess one assistant tool-call batch. This is pure: callers resolve each
 * ToolDefinition's isConcurrencySafe(args) result before calling it.
 *
 * A call needs { callId, name, args, argsValid, concurrencySafe }.
 * Batches of at most one call are never touched. Every other batch must pass
 * argument validation, a trusted concurrency-safe classification (or the
 * explicit allowlist), unique signatures, maxParallel, call-id and dependency
 * checks, and must not be blocked; otherwise it returns serial.
 */
export function assessParallelBatch(calls, options = {}) {
  if (!Array.isArray(calls)) return { decision: 'serial', reasons: ['invalid_batch'], size: 0 }
  const size = calls.length
  if (size <= 1) return { decision: 'allow', reasons: [], size }

  const allow = new Set(Array.isArray(options.allow) ? options.allow : DEFAULT_PARALLEL_TOOL_GATE.allow)
  const block = new Set(Array.isArray(options.block) ? options.block : [])
  const trustConcurrencySafe = options.trustConcurrencySafe !== false
  const requestedMaxParallel = Number(options.maxParallel)
  const maxParallel = options.maxParallel !== undefined && Number.isFinite(requestedMaxParallel)
    ? Math.min(10, Math.max(1, Math.trunc(requestedMaxParallel)))
    : DEFAULT_PARALLEL_TOOL_GATE.maxParallel
  const reasons = []
  const addReason = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason)
  }
  if (size > maxParallel) addReason('batch_too_large')

  const entries = calls.map((raw, index) => {
    const call = raw && typeof raw === 'object' ? raw : {}
    const callId = call.callId === undefined || call.callId === null ? '' : String(call.callId)
    const name = typeof call.name === 'string' ? call.name : ''
    let argsValid = call.argsValid === undefined
      ? isPlainObject(call.args)
      : call.argsValid === true && isPlainObject(call.args)
    let signature = null
    if (argsValid) {
      try {
        signature = `${name}\u0000${stableStringify(call.args)}`
      } catch {
        argsValid = false
      }
    }
    const entry = {
      order: index,
      callId,
      name,
      args: call.args,
      argsValid,
      signature,
      concurrencySafe: call.concurrencySafe === true,
    }
    if (!callId) addReason(`missing_call_id:${index + 1}`)
    if (!name) addReason(`missing_tool:${index + 1}`)
    if (!argsValid) addReason(`invalid_arguments:${callId || `#${index + 1}`}`)
    if (block.has(name)) {
      addReason(`blocked:${name || callId || '?'}`)
    } else if (!allow.has(name) && !(trustConcurrencySafe && entry.concurrencySafe)) {
      if (!trustConcurrencySafe) addReason(`not_allowlisted:${name || callId || '?'}`)
      if (!entry.concurrencySafe) addReason(`not_concurrency_safe:${name || callId || '?'}`)
    }
    return entry
  })

  const seenIds = new Set()
  for (const entry of entries) {
    if (!entry.callId) continue
    if (seenIds.has(entry.callId)) addReason(`duplicate_call_id:${entry.callId}`)
    else seenIds.add(entry.callId)
  }

  const seenSignatures = new Set()
  for (const entry of entries) {
    if (!entry.argsValid || entry.signature === null) continue
    if (seenSignatures.has(entry.signature)) addReason(`duplicate_signature:${entry.name || '?'}`)
    else seenSignatures.add(entry.signature)
  }

  for (const entry of entries) {
    if (!entry.argsValid) continue
    const patterns = entries
      .map((other) => other.callId)
      .filter((id) => id && id !== entry.callId && id.length >= MIN_DEPENDENCY_CALL_ID_LENGTH)
      .map((id) => callIdPattern(id))
    if (patterns.length && valueReferencesCallId(entry.args, patterns)) {
      addReason(`dependency_reference:${entry.callId || `#${entry.order + 1}`}`)
    }
  }

  return { decision: reasons.length ? 'serial' : 'allow', reasons, size }
}

/**
 * Append-only JSONL writer with one rotated backup. Directory creation and the
 * initial size stat happen once at construction; appends do neither. The file
 * rotates to "<path>.1" only when the next line would exceed maxBytes.
 */
export function createRotatingJsonlWriter(filePath, options = {}) {
  const target = path.resolve(filePath)
  const backup = `${target}.1`
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : PARALLEL_GATE_LOG_MAX_BYTES
  try { fs.mkdirSync(path.dirname(target), { recursive: true }) } catch {}
  let bytes = 0
  try { bytes = fs.statSync(target).size } catch {}
  let rotations = 0

  function append(value) {
    let line
    try {
      line = `${JSON.stringify(value)}\n`
    } catch {
      return false
    }
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (bytes > 0 && bytes + lineBytes > maxBytes) {
      try {
        try { fs.rmSync(backup, { force: true }) } catch {}
        fs.renameSync(target, backup)
        bytes = 0
        rotations += 1
      } catch {}
    }
    try {
      fs.appendFileSync(target, line, 'utf8')
      bytes += lineBytes
      return true
    } catch {
      return false
    }
  }

  return {
    append,
    path: target,
    backupPath: backup,
    maxBytes,
    get bytes() { return bytes },
    get rotations() { return rotations },
  }
}

function abortError() {
  const error = new Error('parallel tool gate: aborted while queued')
  error.name = 'AbortError'
  return error
}

/**
 * Per-session FIFO. acquire() only resolves after the previous dispatch in the
 * same session has released its gate; different sessions never share a tail.
 * The returned release is idempotent. Aborting while waiting releases this
 * placeholder immediately, while later waiters still wait for the active call.
 */
export function createSessionSerialQueue() {
  const tails = new Map()

  function waitForPrevious(previous, signal) {
    if (!signal) return previous.then(() => undefined)
    if (signal.aborted) return Promise.reject(abortError())
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (ok) => {
        if (settled) return
        settled = true
        try { signal.removeEventListener('abort', onAbort) } catch {}
        if (ok) resolve()
        else reject(abortError())
      }
      const onAbort = () => finish(false)
      try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
      previous.then(() => finish(true), () => finish(true))
    })
  }

  async function acquire(sessionKey, signal) {
    const key = String(sessionKey)
    const previous = tails.get(key) || Promise.resolve()
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    const tail = previous.then(() => gate)
    tails.set(key, tail)
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseGate()
    }
    // Do not delete on release: an aborted waiter releases its own gate while
    // the previous dispatch may still be active. Only a settled tail that is
    // still the current tail may be removed, or a newcomer could bypass it.
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    try {
      await waitForPrevious(previous, signal)
      if (signal && signal.aborted) throw abortError()
    } catch (error) {
      release()
      throw error
    }
    return release
  }

  async function run(sessionKey, signal, task) {
    const release = await acquire(sessionKey, signal)
    try { return await task() } finally { release() }
  }

  return { acquire, run }
}
