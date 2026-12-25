import Schema from '@deepseek-ai/schemastery'

export const name = 'turn-doctor'
export const inject = ['commands']

export const DEFAULT_TIMEOUTS = Object.freeze({
  streamIdleTimeoutMs: 300000,
  // dsh passes no timeout unless the route sets timeoutMs, so the OpenAI SDK's own 10 minutes apply.
  timeoutMs: 600000,
  undiciTimeoutMs: 300000,
})

// No defaults here: a verdict tells the values the user set from the ones it assumes.
export const Config = Schema.object({
  providers: Schema.dict(Schema.object({
    streamIdleTimeoutMs: Schema.number().min(1),
    timeoutMs: Schema.number().min(1),
    undiciTimeoutMs: Schema.number().min(1),
  })).default({}),
  keep: Schema.number().min(1).max(100).default(10),
})


const sec = (ms) => (ms / 1000).toFixed(1)
const NEAR = 0.15
const near = (x, target) => x != null && target > 0 && Math.abs(x - target) <= target * NEAR
const CONNECT_MS = 15000   // Node gives a connection 10 s
// A key that the settings file names but leaves empty is null, and counts as not set.
const defined = (object) => Object.fromEntries(Object.entries(object ?? {}).filter(([, value]) => value != null))

export function evidenceOf(record) {
  if (!record) return 'no timing recorded for this call'
  const total = (record.endedAt ?? record.startedAt) - record.startedAt
  if (!record.chunks) return `no reply bytes in ${sec(total)} s`
  const first = record.firstChunkAt - record.startedAt
  return `${record.chunks} chunks, first at ${sec(first)} s, longest silence ${sec(record.longestGapMs)} s, total ${sec(total)} s`
}

const FETCH_HINT = "install dsh-fetch-timeouts to raise Node's HTTP timers"
const RECENT_MS = 5000

/** `configured`: the timeouts the user set for this route, or true when all three are theirs. */
export function classify({ code = 'UNKNOWN', message = '', record, timeouts, configured = false }) {
  timeouts = { ...DEFAULT_TIMEOUTS, ...defined(timeouts) }
  const elapsed = record ? (record.endedAt ?? record.startedAt) - record.startedAt : undefined
  const chunks = record?.chunks ?? 0
  // The silence that ended in the failure. A slow start of the same call is not what a body timer saw last.
  const gap = record?.finalGapMs ?? record?.longestGapMs
  const evidence = evidenceOf(record)
  const set = (key) => configured === true || (Boolean(configured) && configured[key] != null)
  const which = (key) => (set(key) ? 'your configured' : 'the default')
  // Only someone who told us they raised Node's timers is asked to raise them further. The time alone does not
  // say it: the request may have waited in a queue first, or the server sent keepalive pings.
  const raised = set('undiciTimeoutMs') && timeouts.undiciTimeoutMs > DEFAULT_TIMEOUTS.undiciTimeoutMs
  const fetchHint = raised
    ? 'raise headersTimeoutMs and bodyTimeoutMs of dsh-fetch-timeouts further'
    : `${FETCH_HINT}, or raise its limits if it is installed`
  const v = (layer, confidence, verdict, hint, extraEvidence) =>
    ({ layer, confidence, verdict, hint, evidence: extraEvidence ?? evidence })
  const after = elapsed === undefined ? '' : ` after ${sec(elapsed)} s`
  const headers = (confidence) => v('undici-headers', confidence,
    `Node's HTTP headers timer (undici) gave up waiting for the server's first response${after}.`,
    `${fetchHint}; on llama.cpp this usually means the request was deferred behind a busy slot`)
  const sdk = (confidence) => v('sdk-timer', confidence,
    `the SDK request timer (timeoutMs) expired${after} with no response headers.`,
    'raise llm-pi-ai.providers.<route>.timeoutMs')
  const unreachable = (confidence) => v('server-unreachable', confidence,
    `the connection failed${after}; the server did not answer at all.`,
    'is the model server running, and is the route base URL and port right?')

  const watchdog = /stream idle timeout after (\d+)ms/.exec(message)
  if (watchdog) {
    const fired = Number(watchdog[1])
    const base = `raise llm-pi-ai.providers.<route>.streamIdleTimeoutMs (it fired at ${watchdog[1]} ms)`
    const queued = chunks === 0
      ? '; no reply bytes ever arrived, so on llama.cpp the request may have been queued behind a busy slot (dsh-llm-gate or --parallel help)'
      : ''
    // Raising only dsh's limit runs into Node's, unless the server keeps the connection busy. A watchdog that
    // waited much longer than Node's limit shows that Node's timers are not in the way.
    const nodeNext = near(fired, timeouts.undiciTimeoutMs)
      ? `; Node's HTTP timers end a silent request after ${sec(timeouts.undiciTimeoutMs)} s as well, so with a server that sends no keepalive pings (Ollama, LM Studio) also ${raised ? 'raise the limits of dsh-fetch-timeouts' : 'install dsh-fetch-timeouts'}`
      : ''
    return v('dsh-watchdog', 'exact', `dsh's own idle watchdog gave up after ${sec(fired)} s of silence.`, base + queued + nodeNext)
  }
  // dsh 0.2.2 and later add the cause to the text. It decides, whatever code dsh files the failure under.
  // Not for an HTTP error: there the server answered, and such words in its reply are about a hop behind it.
  const status = /^(\d{3})\b|API error \((\d{3})\)/.exec(message)
  const answered = status !== null || ['SERVER', 'AUTH', 'RATE_LIMIT', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED'].includes(code)
  if (!answered) {
    if (/UND_ERR_HEADERS_TIMEOUT|Headers Timeout Error|waiting for response headers/i.test(message)) return headers('exact')
    if (/UND_ERR_BODY_TIMEOUT|Body Timeout Error/i.test(message))
      return v('undici-body', 'exact',
        `Node's HTTP body timer (undici) cut the reply${gap === undefined ? '' : ` after ${sec(gap)} s of silence`}.`,
        `${fetchHint}, or use a server that sends keepalive pings (llama.cpp does, Ollama does not)`)
    // Once the reply has started, the same words mean that the connection broke, which the rules further down cover.
    if (chunks === 0 && /UND_ERR_CONNECT_TIMEOUT|Connect Timeout Error|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH|EAI_AGAIN/i.test(message)) return unreachable('exact')
    if (code === 'TIMEOUT' && /This operation was aborted/i.test(message)) return sdk('exact')
  }
  if (!answered && code === 'TIMEOUT' && /request timed out/i.test(message)) {
    if (chunks === 0) {
      const nearUndici = near(elapsed, timeouts.undiciTimeoutMs)
      const nearSdk = near(elapsed, timeouts.timeoutMs)
      // Set to the same value, the SDK timer fires first.
      if (nearSdk && (!nearUndici || Math.abs(elapsed - timeouts.timeoutMs) <= Math.abs(elapsed - timeouts.undiciTimeoutMs))) return sdk('timing')
      if (nearUndici) return headers('timing')
      if (elapsed !== undefined && elapsed < CONNECT_MS) return unreachable('timing')
    }
    return v('undici-or-sdk', 'guess',
      `a request timer expired after ${elapsed === undefined ? 'an unknown time' : `${sec(elapsed)} s`}; that matches neither ${which('undiciTimeoutMs')} undici timer (${sec(timeouts.undiciTimeoutMs)} s) nor ${which('timeoutMs')} timeoutMs (${sec(timeouts.timeoutMs)} s) closely.`,
      `${FETCH_HINT}, or raise timeoutMs; if you have changed either, set providers.<route> in my config and I can be specific`)
  }
  const closedText = /terminated|other side closed|premature close/i.test(message)
  const closedByPeer = /other side closed|UND_ERR_SOCKET|ECONNRESET/i.test(message)
  if (!answered && (code === 'TRANSPORT' || code === 'STREAM_CLOSED')) {
    if (closedText && !closedByPeer && chunks > 0 && near(gap, timeouts.undiciTimeoutMs))
      return v('undici-body', 'timing',
        `Node's HTTP body timer (undici) cut the reply after ${sec(gap)} s of silence mid-stream.`,
        `${fetchHint}, or use a server that sends keepalive pings (llama.cpp does, Ollama does not)`)
    if ((closedText || /connection error/i.test(message)) && chunks > 0)
      return v('server-closed', 'timing', 'the model server closed the connection while replying.',
        'check the model server log: crash, model unload, or a proxy dropping the stream')
    if (closedByPeer)
      return v('server-closed', 'exact', 'the model server closed the connection before it answered.',
        'check the model server log: crash, a model that failed to load, or a proxy dropping the request')
    if (chunks === 0 && elapsed !== undefined && elapsed < 10000) return unreachable('timing')
    return v('transport', 'guess', 'the network transport failed; timing does not single out one layer.',
      `raw: ${code}: ${message}; possibilities: Node's HTTP timers (${FETCH_HINT}) or the server closing the connection`)
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || /exceeds the available context size/i.test(message)) {
    const m = /(\d+) tokens?\D+?(\d+) tokens?/.exec(message)
    return v('context-overflow', 'exact', "the prompt is bigger than the server's context window.",
      'compact the conversation, start the server with a larger context, or lower the compaction threshold',
      m ? `server reported ${m[1]} tokens requested, ${m[2]} available` : evidence)
  }
  if (code === 'EMPTY_RESPONSE')
    return v('empty-response', 'exact', 'the model finished without producing any content.',
      'usually a thinking model spending the whole output cap on reasoning: raise maxTokens or lower reasoningEffort')
  if (code === 'QUEUE_TIMEOUT' || code === 'QUEUE_FULL' || code === 'GATE_DISPOSED')
    return v('llm-gate', 'exact', 'dsh-llm-gate refused or timed out the request in its queue.',
      'raise llm-gate queueTimeoutMs or maxQueued, or run fewer concurrent subagents')
  if (/ErrorDeviceLost|decode\(\) failed/i.test(message))
    return v('gpu-fault', 'exact', 'the model server hit a GPU fault.',
      'restart the model server; the context was probably too large for the GPU')
  if (code === 'SERVER' && /proxy error/i.test(message))
    return v('router-lost-child', 'exact', 'the llama.cpp router lost its model process (reload in progress?).',
      'wait for the reload or check --models-max; a second model may be evicting the first')
  if (code === 'AUTH')
    return v('auth', 'exact', 'the server rejected the API key.', 'fix the apiKey on the route')
  if (code === 'RATE_LIMIT')
    return v('rate-limit', 'exact', 'the provider rate limited the request.', 'slow down or raise the provider limit')
  if (code === 'INVALID_REQUEST') {
    const m = /model '([^']+)' not found/.exec(message)
    return v('invalid-request', 'exact',
      m ? `the server does not know the model '${m[1]}'.` : 'the server rejected the request as invalid.',
      m ? `fix the model name '${m[1]}' on the route (or add the preset on the server)` : `raw: ${message}`)
  }
  if (code === 'SERVER')
    return v('server-error', 'exact', 'the model server returned a 5xx error.', 'check the model server log')
  if (status !== null)
    return v('http-error', 'exact', `the model server answered with HTTP ${status[1] ?? status[2]}.`, `check the model server log; raw: ${message}`)
  return v('unknown', 'guess', 'no rule matched this failure.', `raw: ${code}: ${message}`)
}

export function classifyCompaction(error, record, timeouts = DEFAULT_TIMEOUTS, configured = false) {
  if (/truncated at the token cap/i.test(error))
    return { layer: 'compaction-token-cap', confidence: 'exact',
      verdict: 'the compaction summary was cut off at its token cap before it was complete.',
      hint: "raise the compaction preset's summary token limit, or use a model with a larger output cap for compaction",
      evidence: error }
  if (/no text summary content/i.test(error))
    return { layer: 'compaction-empty', confidence: 'exact',
      verdict: 'the compaction model produced no summary text (probably only reasoning).',
      hint: 'lower reasoningEffort for the compaction call or raise its token cap',
      evidence: error }
  return classify({ code: codeFromText(error), message: error, record, timeouts, configured })
}

/** A failed compaction carries only the error text, so read from it what dsh would put in the code. */
function codeFromText(text) {
  const status = /^(\d{3})\b/.exec(text)?.[1]
  if (status === '401' || status === '403') return 'AUTH'
  if (status === '429') return 'RATE_LIMIT'
  if (status?.startsWith('5')) return 'SERVER'
  if (/\btimed?\s*out\b|timeout/i.test(text)) return 'TIMEOUT'
  if (/terminated|other side closed|premature close|connection error|\bsocket\b|\bnetwork\b|fetch failed|ECONN/i.test(text)) return 'TRANSPORT'
  return 'UNKNOWN'
}

export function classifyToolTimeout(toolName, message) {
  return { layer: 'tool-timeout', confidence: 'exact',
    verdict: `the tool ${toolName} hit its own deadline; the turn continued without its result.`,
    hint: "raise that tool's timeout in its plugin config (timeoutMs for most tools, fetchTimeoutMs or searchTimeoutMs for the web tools)", evidence: message }
}

// dsh-llm-gate notes here when a request left its queue.
const DISPATCHED = Symbol.for('dsh-llm-gate.dispatched')

export function createStopwatch(now) {
  const last = new Map()
  const keyOf = (sessionId, purpose) => purpose ? `${sessionId}:${purpose}` : sessionId
  const store = (record) => {
    if (!record.sessionId) return
    const key = keyOf(record.sessionId, record.purpose)
    if (!last.has(key) && last.size >= 200) last.delete(last.keys().next().value)
    last.delete(key)
    last.set(key, record)
  }
  async function* wrap(options, next) {
    const record = { sessionId: options.sessionId, provider: options.provider, model: options.model,
      purpose: options.purpose, startedAt: now(), firstChunkAt: undefined, endedAt: undefined,
      longestGapMs: 0, finalGapMs: undefined, chunks: 0, finish: undefined, failed: false }
    let lastAt = record.startedAt
    let lastContentAt = record.startedAt
    // If this listener runs outside dsh-llm-gate, the clock started while the request still waited for a slot.
    const leaveQueue = () => {
      const sent = globalThis[DISPATCHED]?.get(options)
      if (!(sent > record.startedAt)) return
      record.startedAt = sent
      lastAt = Math.max(lastAt, sent)
      lastContentAt = Math.max(lastContentAt, sent)
    }
    const fail = (t) => { leaveQueue(); record.failed = true; record.finalGapMs = t - lastContentAt }
    try {
      for await (const chunk of next()) {
        const t = now()
        leaveQueue()
        if (t - lastAt > record.longestGapMs) record.longestGapMs = t - lastAt
        lastAt = t
        // usage and finish chunks are synthesized even on the error path, so only
        // content chunks count as reply bytes (verified live: a request that got
        // zero network bytes still yields usage + finish at failure time)
        if (chunk?.type === 'finish') {
          record.finish = chunk.reason
          if (chunk.reason?.kind === 'error') fail(t)
        } else if (chunk?.type !== 'usage') {
          if (record.chunks === 0) record.firstChunkAt = t
          record.chunks += 1
          lastContentAt = t
        }
        yield chunk
      }
    } catch (error) {
      fail(now())
      throw error
    } finally {
      record.endedAt = now()
      store(record)
    }
  }
  const lastFor = (id, purpose) => last.get(keyOf(id, purpose))
  /** The last call, if it ended just now. An older one is not what failed. */
  const recentFor = (id, purpose) => {
    const record = lastFor(id, purpose)
    return record !== undefined && now() - (record.endedAt ?? record.startedAt) <= RECENT_MS ? record : undefined
  }
  return { wrap, store, lastFor, recentFor, size: () => last.size }
}

const capAt200 = (map, key) => {
  if (!map.has(key) && map.size >= 200) map.delete(map.keys().next().value)
}

export function createReporter(ctx, config, now = Date.now) {
  const rings = new Map()
  const report = (session, verdict) => {
    const full = { ...verdict, at: now(), sessionId: session.id,
      parentSession: session.header?.parentSession }
    const head = full.kind === 'model'
      ? `turn ${full.turn ?? '?'}${full.attempt ? ` attempt ${full.attempt}` : ''}${full.terminal ? ' (terminal)' : ''}`
      : full.kind
    ctx.logger.info(`turn-doctor: session=${String(session.id).slice(0, 16)} ${head}\n  verdict: ${full.verdict}\n  evidence: ${full.evidence}\n  fix: ${full.hint}`)
    capAt200(rings, session.id)
    const ring = rings.get(session.id) ?? []
    ring.push(full)
    while (ring.length > config.keep) ring.shift()
    rings.set(session.id, ring)
    // Verdicts stay in memory. dsh refuses to load a session log that contains an
    // event type it does not know, and session.append() cannot mark one ignorable.
  }
  return { report, list: (id) => rings.get(id) ?? [], rings }
}

const PAUSED_BY_BUDGET = /context-budget paused compaction/

export function createCollector({ stopwatch, reporter, config }) {
  const seen = new Map()
  const remember = (session, key) => {
    capAt200(seen, session.id)
    const s = seen.get(session.id) ?? new Set()
    if (s.has(key)) return false
    s.add(key)
    if (s.size > (config.keep ?? 10) * 4) s.delete(s.values().next().value)
    seen.set(session.id, s)
    return true
  }
  const contain = (fn) => (...args) => {
    try { return fn(...args) } catch (error) {
      if (reporter.internalError) reporter.internalError(error)
    }
  }
  const timeoutsFor = (provider) => ({ ...DEFAULT_TIMEOUTS, ...defined(config.providers?.[provider]) })
  const configuredFor = (provider) => config.providers?.[provider] ?? false
  // dsh 0.2 and later say it in the header. On 0.1 only the id tells: main sessions start with "session-".
  const origin = (session) => {
    if (session.header?.isSeeded !== undefined) return session.header.origin === 'subagent' ? 'subagent' : undefined
    return String(session.id).startsWith('session-') ? undefined : 'subagent'
  }
  // dsh 0.1.1 exposes the session log as `events`; 0.1.2 (alpha.4 onward) only through snapshotEvents().
  const logOf = (session) => (typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : session.events) ?? []
  const lastRetry = (session, turn, step) => logOf(session).findLast(
    (e) => e.type === 'llm/retry' && e.data.turn === turn && (step === undefined || e.data.step === step))?.data

  const modelVerdict = (session, { turn, step, provider, failure, attempt, attemptId, terminal, retrying }) => {
    if (failure?.code === 'ABORTED') return
    if (terminal) {
      const prev = reporter.list(session.id).findLast((x) => x.kind === 'model' && x.turn === turn)
      if (prev && !prev.terminal
        && prev.failure?.code === failure?.code && prev.failure?.message === failure?.message) {
        prev.terminal = true
        return
      }
    }
    const numbered = `m:${turn}:${step}:${attempt}`
    if (terminal) {
      if (!remember(session, `m:${turn}:t`)) return
    } else if (attemptId !== undefined) {
      // dsh 0.4 names every attempt. The number alone repeats when dsh retries without a retry event.
      if (!remember(session, `m:a:${attemptId}`)) return
      remember(session, numbered)   // the retry event for this attempt, if one follows, is the same failure
    } else if (!remember(session, numbered)) return
    // The last call of the session is the failed one only if it failed, just now. Otherwise something else ended the turn.
    const last = stopwatch.recentFor(session.id)
    const record = last?.failed === false ? undefined : last
    const verdict = classify({ code: failure?.code, message: failure?.message, record,
      timeouts: timeoutsFor(provider), configured: configuredFor(provider) })
    let evidence = verdict.evidence
    if (terminal) {
      const retry = lastRetry(session, turn)
      if (retry && retry.retry >= retry.maxRetries) evidence += `; retries exhausted (${retry.maxRetries})`
    }
    reporter.report(session, { ...verdict, evidence, kind: 'model', turn, step, attempt, terminal,
      retrying, origin: origin(session), failure: { code: failure?.code, message: failure?.message } })
  }

  const onSessionEvent = contain((session, event) => {
    const d = event.data
    if (event.type === 'llm/retry') {
      modelVerdict(session, { turn: d.turn, step: d.step, provider: d.provider, failure: d.failure,
        attempt: d.retry, retrying: { retry: d.retry, maxRetries: d.maxRetries, delayMs: d.delayMs } })
    } else if (event.type === 'turn/end' && d.reason?.kind === 'error') {
      // dsh-context-budget stopped a compaction on purpose and says so itself.
      if (PAUSED_BY_BUDGET.test(d.reason.error?.message ?? '')) return
      modelVerdict(session, { turn: d.turn, provider: session.requestHeader?.()?.config?.provider,
        failure: d.reason.error, attempt: (lastRetry(session, d.turn)?.retry ?? 0) + 1, terminal: true })
    } else if (event.type === 'turn/end' && d.reason?.kind === 'max-tokens') {
      if (remember(session, `mt:${d.turn}`)) {
        reporter.report(session, { layer: 'max-tokens', confidence: 'exact', kind: 'model', turn: d.turn,
          origin: origin(session),
          verdict: 'the turn stopped because the output token cap was reached.',
          evidence: 'turn/end reason max-tokens',
          hint: 'raise maxTokens on the model, or ask the model to continue; on a local route dsh may have lowered the limit by itself, which dsh-output-room corrects' })
      }
    } else if (event.type === 'compaction/end' && d.error) {
      // dsh-context-budget skips a compaction that keeps not helping and says so itself.
      if (PAUSED_BY_BUDGET.test(d.error)) return
      if (remember(session, `c:${event.seq}`)) {
        const record = stopwatch.recentFor(session.id, 'compaction')
        reporter.report(session, { ...classifyCompaction(d.error, record, timeoutsFor(record?.provider), configuredFor(record?.provider)),
          kind: 'compaction', origin: origin(session) })
      }
    } else if (event.type === 'tool/result' && d.error?.code === 'TOOL_TIMEOUT') {
      if (remember(session, `tt:${event.seq}`)) {
        // The call id and readable text live on the tool message. dsh 0.1.x wraps
        // the text in a tool-result block; 0.2.x puts it directly in the content.
        const callId = d.message?.source?.callId
        const call = logOf(session).findLast((e) => e.type === 'tool/call' && e.data.callId === callId)
        const blocks = d.message?.content ?? []
        const inner = blocks.find?.((b) => b.type === 'tool-result')?.content ?? blocks
        const text = (inner.find?.((b) => b.type === 'text')?.text ?? '').replace(/^Error: /, '')
        reporter.report(session, { ...classifyToolTimeout(call?.data.name ?? 'a tool', text),
          kind: 'tool', turn: d.turn, origin: origin(session) })
      }
    }
  })

  const onRequestError = contain((payload) => {
    const session = payload.agent.session
    modelVerdict(session, { turn: payload.turn, step: payload.step, provider: payload.provider,
      failure: payload.failure, attemptId: payload.attemptId,
      attempt: (lastRetry(session, payload.turn, payload.step)?.retry ?? 0) + 1 })
  })

  return { onSessionEvent, onRequestError }
}

// stdout carries dsh's answer in headless mode and its protocol with --json, ACP and the SDK, so lines go to stderr.
// A write to a closed stderr pipe (a tee that died) comes back as an 'error' event, which ends dsh when nobody listens.
// Listen only while a line of ours is on its way, so dsh's own writes behave as they do without this plugin.
const swallow = () => {}
let writing = 0
const written = () => { if (--writing === 0) process.stderr.off('error', swallow) }
function print(line) {
  if (writing++ === 0) process.stderr.on('error', swallow)
  // Node reports a failed write to the callback first and emits the error on the next tick, before any setImmediate.
  let once = () => { once = () => {}; setImmediate(written) }
  try { process.stderr.write(`${line}\n`, () => once()) } catch { once = () => {}; written() }
}

export function apply(ctx, config = {}, internals = {}) {
  const now = internals.now ?? Date.now
  const merged = { providers: {}, keep: 10, ...config }
  const stopwatch = createStopwatch(now)
  const reporter = createReporter(ctx, merged, now)
  reporter.internalError = (error) => ctx.logger.warn(`turn-doctor: internal error ${error?.stack ?? error}`)
  const collector = createCollector({ stopwatch, reporter, config: merged })

  ctx.logger.exporter({ export: (m) => {
    const line = m.args?.[0]
    if (typeof line === 'string' && line.startsWith('turn-doctor:')) print(line)
  } })

  ctx.effect(() => ctx.on('llm/stream', (options, next) => stopwatch.wrap(options, next)), 'turn-doctor: stopwatch')
  ctx.effect(() => ctx.on('session/event', (session, event) => collector.onSessionEvent(session, event)), 'turn-doctor: session events')
  const explain = (payload) => {
    try { collector.onRequestError(payload) } catch (error) { reporter.internalError(error) }
  }
  ctx.effect(() => ctx.on('agent/request-error', (payload, next) => {
    explain(payload)
    return next()
  }), 'turn-doctor: request errors')
  // dsh 0.4 sends this one instead, after every attempt. Only a failed one carries a failure.
  ctx.effect(() => ctx.on('agent/request-finish', (payload, next) => {
    const failure = payload.reason?.failure
    if (failure !== undefined) explain({ ...payload, failure, provider: payload.config?.provider })
    return next()
  }), 'turn-doctor: finished requests')
  ctx.effect(() => ctx.commands.register({
    name: 'why',
    description: 'Explain recent turn failures',
    handler: async (invocation) => {
      const id = invocation.agent?.session?.id
      const own = reporter.list(id)
      const children = [...reporter.rings.entries()]
        .filter(([sid]) => sid !== id)
        .flatMap(([, list]) => list)
        .filter((v) => v.origin === 'subagent' && v.parentSession === id)
      const all = [...own, ...children].sort((a, b) => b.at - a.at).slice(0, merged.keep)
      if (!all.length) return { kind: 'success', text: 'No failures recorded in this session.' }
      const text = all.map((v) => [
        `${v.kind}${v.turn != null ? ` turn ${v.turn}` : ''}${v.attempt ? ` attempt ${v.attempt}` : ''}${v.terminal ? ' (terminal)' : ''}${v.origin === 'subagent' ? ` [subagent ${String(v.sessionId).slice(0, 8)}]` : ''}`,
        `  verdict: ${v.verdict}`,
        `  evidence: ${v.evidence}`,
        `  fix: ${v.hint}`,
      ].join('\n')).join('\n\n')
      return { kind: 'success', text }
    },
  }), 'turn-doctor: /why')
}
