import { describe, it, expect } from 'vitest'
import { createCollector, createStopwatch, createReporter } from '../src/index.js'
import { fakeCtx, fakeSession, fakeSessionAlpha } from './helpers.js'

function setup(config = { providers: {}, keep: 10 }) {
  const ctx = fakeCtx()
  const sw = createStopwatch(() => 0)
  const rep = createReporter(ctx, config, () => 0)
  rep.internalError = (e) => { throw e }   // tests fail loudly on swallowed bugs
  const col = createCollector({ stopwatch: sw, reporter: rep, config })
  return { ctx, sw, rep, col }
}

// tool/result data as dsh commits it. The error info carries only name and code
// in both versions; the call id and text live on the tool message, whose shape
// changed between 0.1.1 (user message wrapping a tool-result block) and 0.2.2.
const timeoutResult = (callId) => ({
  message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
    content: [{ type: 'text', text: 'Error: tool call timed out after 120000ms' }], isError: true },
  error: { name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT' },
})
const timeoutResult011 = (callId) => ({
  message: { role: 'user', source: { kind: 'tool', callId },
    content: [{ type: 'tool-result', toolCallId: callId, isError: true,
      content: [{ type: 'text', text: 'Error: tool call timed out after 120000ms' }] }] },
  error: { name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT' },
})

describe('collector', () => {
  it('llm/retry event produces a retrying verdict with attempt', () => {
    const { sw, rep, col } = setup()
    const session = fakeSession()
    sw.store({ sessionId: session.id, startedAt: 0, endedAt: 302000, chunks: 0, longestGapMs: 302000 })
    col.onSessionEvent(session, { type: 'llm/retry', seq: 5, data: { retryId: 'r1', turn: 1, step: 2, provider: 'llamacpp',
      retry: 1, maxRetries: 5, delayMs: 500, failure: { code: 'TIMEOUT', message: 'Request timed out.' } } })
    const [v] = rep.list(session.id)
    expect(v.layer).toBe('undici-headers')
    expect(v.attempt).toBe(1)
    expect(v.terminal).toBeFalsy()
    expect(v.retrying).toEqual({ retry: 1, maxRetries: 5, delayMs: 500 })
  })
  it('turn/end error is terminal and notes exhaustion', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    session.events.push({ type: 'llm/retry', seq: 1, data: { turn: 3, step: 1, retry: 5, maxRetries: 5, provider: 'llamacpp', failure: { code: 'TRANSPORT', message: 'Connection error.' } } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 9, data: { turn: 3, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    const [v] = rep.list(session.id)
    expect(v.terminal).toBe(true)
    expect(v.evidence).toContain('retries exhausted (5)')
  })
  it('reads the session log through snapshotEvents() on dsh 0.1.2 (events array removed)', () => {
    const { rep, col } = setup()
    const session = fakeSessionAlpha()
    session.log.push({ type: 'llm/retry', seq: 1, data: { turn: 3, step: 1, retry: 5, maxRetries: 5, provider: 'llamacpp', failure: { code: 'TRANSPORT', message: 'Connection error.' } } })
    session.log.push({ type: 'tool/call', seq: 2, data: { turn: 3, step: 1, callId: 'c9', name: 'web_fetch', arguments: '{}' } })
    col.onSessionEvent(session, { type: 'tool/result', seq: 3, data: { turn: 3, step: 1, ...timeoutResult('c9') } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 4, data: { turn: 3, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    const verdicts = rep.list(session.id)
    expect(verdicts.map(v => v.layer)).toEqual(['tool-timeout', 'auth'])
    expect(verdicts[0].verdict).toContain('web_fetch')
    expect(verdicts[1].terminal).toBe(true)
    expect(verdicts[1].evidence).toContain('retries exhausted (5)')
  })
  it('deduplicates the same event delivered twice', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const ev = { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } }
    col.onSessionEvent(session, ev)
    col.onSessionEvent(session, ev)
    expect(rep.list(session.id)).toHaveLength(1)
  })
  it('request-error and the matching retry event yield one verdict per attempt', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const failure = { code: 'AUTH', message: '401' }
    col.onRequestError({ agent: { session }, turn: 1, step: 2, provider: 'llamacpp', failure })
    col.onSessionEvent(session, { type: 'llm/retry', seq: 2, data: { retryId: 'r', turn: 1, step: 2, provider: 'llamacpp', retry: 1, maxRetries: 5, delayMs: 1, failure } })
    expect(rep.list(session.id)).toHaveLength(1)
  })
  it('a second attempt is a new verdict', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const failure = { code: 'AUTH', message: '401' }
    col.onSessionEvent(session, { type: 'llm/retry', seq: 2, data: { retryId: 'r', turn: 1, step: 2, provider: 'llamacpp', retry: 1, maxRetries: 5, delayMs: 1, failure } })
    session.events.push({ type: 'llm/retry', seq: 2, data: { turn: 1, step: 2, retry: 1, maxRetries: 5, provider: 'llamacpp', failure } })
    col.onRequestError({ agent: { session }, turn: 1, step: 2, provider: 'llamacpp', failure })
    expect(rep.list(session.id)).toHaveLength(2)
    expect(rep.list(session.id)[1].attempt).toBe(2)
  })
  it('compaction, tool timeout and max-tokens verdicts', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    session.events.push({ type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c9', name: 'web_fetch', arguments: '{}' } })
    col.onSessionEvent(session, { type: 'compaction/end', seq: 1, data: { compactionId: 'c', error: 'summarization truncated at the token cap (incomplete checkpoint)' } })
    col.onSessionEvent(session, { type: 'tool/result', seq: 3, data: { turn: 1, step: 1, ...timeoutResult('c9') } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'max-tokens' } } })
    const layers = rep.list(session.id).map(v => v.layer)
    expect(layers).toEqual(['compaction-token-cap', 'tool-timeout', 'max-tokens'])
    expect(rep.list(session.id)[1].verdict).toContain('web_fetch')
    expect(rep.list(session.id)[1].evidence).toBe('tool call timed out after 120000ms')
    expect(rep.list(session.id)[2].hint).toContain('dsh-output-room')
  })
  it('tool timeout on dsh 0.1.1 (tool-result wrapped in a user message)', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    session.events.push({ type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c9', name: 'web_fetch', arguments: '{}' } })
    col.onSessionEvent(session, { type: 'tool/result', seq: 3, data: { turn: 1, step: 1, ...timeoutResult011('c9') } })
    const [v] = rep.list(session.id)
    expect(v.verdict).toContain('web_fetch')
    expect(v.evidence).toBe('tool call timed out after 120000ms')
  })
  it('successful tool results and completed turns are ignored', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    col.onSessionEvent(session, { type: 'tool/result', seq: 1, data: { turn: 1, step: 1, callId: 'x' } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    col.onSessionEvent(session, { type: 'compaction/end', seq: 4, data: { compactionId: 'c', turn: 1 } })
    expect(rep.list(session.id)).toHaveLength(0)
  })
  it('subagent sessions are labelled', () => {
    const { rep, col } = setup()
    const child = fakeSession('abc123def')
    col.onSessionEvent(child, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    expect(rep.list(child.id)[0].origin).toBe('subagent')
  })
  it('knows a subagent by its header on dsh 0.2 and later, whatever its id looks like', () => {
    const { rep, col } = setup()
    const fail = (s) => col.onSessionEvent(s, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    const acp = fakeSession('0b5f6c1e-uuid', { isSeeded: false })                       // a main session opened over ACP
    const child = fakeSession('session-child', { isSeeded: false, origin: 'subagent' })
    fail(acp); fail(child)
    expect(rep.list(acp.id)[0].origin).toBeUndefined()
    expect(rep.list(child.id)[0].origin).toBe('subagent')
  })
  it('says nothing about a compaction that dsh-context-budget skipped on purpose', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    col.onSessionEvent(session, { type: 'compaction/end', seq: 1, data: { compactionId: 'c', error: 'context-budget paused compaction because it ran on 2 steps in a row without helping. Run /compact or start a new session' } })
    expect(rep.list(session.id)).toHaveLength(0)
  })
  it('does not call a turn unexplained that dsh-context-budget stopped on purpose', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    col.onSessionEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED',
      message: 'Cannot switch to room/b: context compaction failed: context-budget paused compaction because it ran on 2 steps in a row without helping. Run /compact or start a new session. The previous request model is preserved' } } } })
    expect(rep.list(session.id)).toHaveLength(0)
  })
  it('does not show the timing of a request that failed long before as evidence', () => {
    const clock = { t: 0 }
    const ctx = fakeCtx()
    const config = { providers: {}, keep: 10 }
    const sw = createStopwatch(() => clock.t)
    const rep = createReporter(ctx, config, () => clock.t)
    const col = createCollector({ stopwatch: sw, reporter: rep, config })
    const session = fakeSession()
    sw.store({ sessionId: session.id, startedAt: 0, endedAt: 300600, chunks: 0, longestGapMs: 300600, failed: true })
    clock.t = 304000   // a few seconds later it still belongs to what failed
    col.onSessionEvent(session, { type: 'turn/end', seq: 8, data: { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'Request timed out.' } } } })
    expect(rep.list(session.id)[0].evidence).toContain('no reply bytes in 300.6 s')
    rep.rings.clear()
    clock.t = 900000   // ten minutes later something else ends the next turn
    col.onSessionEvent(session, { type: 'turn/end', seq: 9, data: { turn: 2, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'tool registry is gone' } } } })
    expect(rep.list(session.id)[0].evidence).toBe('no timing recorded for this call')
    col.onSessionEvent(session, { type: 'compaction/end', seq: 10, data: { compactionId: 'c', error: 'no safe compaction range' } })
    sw.store({ sessionId: session.id, purpose: 'compaction', startedAt: 0, endedAt: 4000, chunks: 3, firstChunkAt: 900, longestGapMs: 900 })
    col.onSessionEvent(session, { type: 'compaction/end', seq: 11, data: { compactionId: 'd', error: 'no safe compaction range' } })
    expect(rep.list(session.id).slice(1).map((v) => v.evidence)).toEqual(['no timing recorded for this call', 'no timing recorded for this call'])
  })
  it('treats the retry event of an attempt it already explained on dsh 0.4 as the same failure', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const failure = { code: 'SERVER', message: '502' }
    col.onRequestError({ agent: { session }, turn: 1, step: 1, provider: 'llamacpp', failure, attemptId: 'a1' })
    const retry = { type: 'llm/retry', seq: 2, data: { retryId: 'r', turn: 1, step: 1, provider: 'llamacpp', retry: 1, maxRetries: 3, delayMs: 1, failure } }
    session.events.push(retry)
    col.onSessionEvent(session, retry)
    expect(rep.list(session.id)).toHaveLength(1)
  })
  it("uses the route's own timeouts for a failed compaction", () => {
    const { sw, rep, col } = setup({ providers: { llamacpp: { undiciTimeoutMs: 1800000 } }, keep: 10 })
    const session = fakeSession()
    sw.store({ sessionId: session.id, purpose: 'compaction', provider: 'llamacpp', startedAt: 0, endedAt: 1801000, chunks: 0, longestGapMs: 1801000, failed: true })
    col.onSessionEvent(session, { type: 'compaction/end', seq: 1, data: { compactionId: 'c', error: 'Request timed out.' } })
    expect(rep.list(session.id)[0].layer).toBe('undici-headers')
  })
  it('does not show the timing of an earlier, successful request as evidence', () => {
    const { sw, rep, col } = setup()
    const session = fakeSession()
    sw.store({ sessionId: session.id, startedAt: 0, firstChunkAt: 800, endedAt: 3200, chunks: 2, longestGapMs: 2400, failed: false })
    col.onSessionEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'tool registry is gone' } } } })
    expect(rep.list(session.id)[0].evidence).toBe('no timing recorded for this call')
  })
  it('reports two failures of one step that dsh retried without a retry event, on dsh 0.4', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const failure = { code: 'SERVER', message: '502' }
    col.onRequestError({ agent: { session }, turn: 1, step: 1, provider: 'llamacpp', failure, attemptId: 'a1' })
    col.onRequestError({ agent: { session }, turn: 1, step: 1, provider: 'llamacpp', failure, attemptId: 'a1' })
    col.onRequestError({ agent: { session }, turn: 1, step: 1, provider: 'llamacpp', failure, attemptId: 'a2' })
    expect(rep.list(session.id)).toHaveLength(2)
  })
  it('uses configured provider timeouts', () => {
    const { sw, rep, col } = setup({ providers: { llamacpp: { streamIdleTimeoutMs: 7200000, timeoutMs: 7200000, undiciTimeoutMs: 1800000 } }, keep: 10 })
    const session = fakeSession()
    sw.store({ sessionId: session.id, startedAt: 0, endedAt: 1801000, chunks: 0, longestGapMs: 1801000 })
    col.onSessionEvent(session, { type: 'llm/retry', seq: 1, data: { retryId: 'r', turn: 1, step: 1, provider: 'llamacpp',
      retry: 1, maxRetries: 5, delayMs: 1, failure: { code: 'TIMEOUT', message: 'Request timed out.' } } })
    expect(rep.list(session.id)[0].layer).toBe('undici-headers')
  })
  it('classifier errors are contained', () => {
    const { rep, col } = setup()
    rep.internalError = undefined
    const session = fakeSession()
    session.requestHeader = () => { throw new Error('nope') }
    expect(() => col.onSessionEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })).not.toThrow()
  })
})

describe('review fixes', () => {
  it('ABORTED is not a failure and produces no verdict', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    col.onRequestError({ agent: { session }, turn: 1, step: 1, provider: 'p', failure: { code: 'ABORTED', message: 'pi-ai request aborted by caller' } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'ABORTED', message: 'pi-ai request aborted by caller' } } } })
    expect(rep.list(session.id)).toHaveLength(0)
  })
  it('terminal turn/end merges into the matching attempt verdict', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const failure = { code: 'AUTH', message: '401' }
    col.onRequestError({ agent: { session }, turn: 1, step: 2, provider: 'llamacpp', failure })
    col.onSessionEvent(session, { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'error', error: failure } } })
    const list = rep.list(session.id)
    expect(list).toHaveLength(1)
    expect(list[0].terminal).toBe(true)
    expect(list[0].attempt).toBe(1)
  })
  it('terminal with a different failure still reports separately', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    col.onRequestError({ agent: { session }, turn: 1, step: 2, provider: 'llamacpp', failure: { code: 'TRANSPORT', message: 'Connection error.' } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    expect(rep.list(session.id)).toHaveLength(2)
  })
  it('a compaction call does not corrupt the turn failure evidence', () => {
    const { sw, rep, col } = setup()
    const session = fakeSession()
    sw.store({ sessionId: session.id, startedAt: 0, endedAt: 302000, chunks: 0, longestGapMs: 302000 })
    sw.store({ sessionId: session.id, purpose: 'compaction', startedAt: 0, endedAt: 4000, chunks: 2, firstChunkAt: 1000, longestGapMs: 3000 })
    col.onSessionEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'Request timed out.' } } } })
    expect(rep.list(session.id)[0].layer).toBe('undici-headers')
  })
  it('partial provider timeouts fall back to defaults, no NaN', () => {
    const { sw, rep, col } = setup({ providers: { llamacpp: { streamIdleTimeoutMs: 7200000 } }, keep: 10 })
    const session = fakeSession()
    sw.store({ sessionId: session.id, startedAt: 0, endedAt: 100000, chunks: 0, longestGapMs: 100000 })
    col.onSessionEvent(session, { type: 'llm/retry', seq: 1, data: { retryId: 'r', turn: 1, step: 1, provider: 'llamacpp',
      retry: 1, maxRetries: 5, delayMs: 1, failure: { code: 'TIMEOUT', message: 'Request timed out.' } } })
    expect(rep.list(session.id)[0].verdict).not.toContain('NaN')
  })
})

describe('live regressions from run C (context overflow)', () => {
  it('compaction overflow message classifies as context-overflow without a code', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    col.onSessionEvent(session, { type: 'compaction/end', seq: 1, data: { compactionId: 'c',
      error: '400: {"code":400,"message":"request (97985 tokens) exceeds the available context size (32768 tokens), try increasing it","type":"exceed_context_size_error"}' } })
    const [v] = rep.list(session.id)
    expect(v.layer).toBe('context-overflow')
    expect(v.evidence).toContain('97985')
  })
  it('terminal merges into the attempt even when a compaction verdict intervenes', () => {
    const { rep, col } = setup()
    const session = fakeSession()
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: '400: request (98875 tokens) exceeds the available context size (32768 tokens)' }
    col.onRequestError({ agent: { session }, turn: 1, step: 1, provider: 'llamacpp', failure })
    col.onSessionEvent(session, { type: 'compaction/end', seq: 2, data: { compactionId: 'c', error: 'summarization produced no text summary content' } })
    col.onSessionEvent(session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error', error: failure } } })
    const models = rep.list(session.id).filter(v => v.kind === 'model')
    expect(models).toHaveLength(1)
    expect(models[0].terminal).toBe(true)
  })
})
