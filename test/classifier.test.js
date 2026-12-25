import { describe, it, expect } from 'vitest'
import { classify, classifyCompaction, classifyToolTimeout, evidenceOf, DEFAULT_TIMEOUTS } from '../src/index.js'

const rec = (over = {}) => ({ sessionId: 's', provider: 'llamacpp', model: 'm', purpose: undefined,
  startedAt: 0, firstChunkAt: undefined, endedAt: 300100, longestGapMs: 300100, chunks: 0, finish: undefined, ...over })

describe('classify', () => {
  it('rule 1: watchdog names itself, queue note when no chunks', () => {
    const v = classify({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms', record: rec(), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('dsh-watchdog')
    expect(v.confidence).toBe('exact')
    expect(v.hint).toContain('streamIdleTimeoutMs')
    expect(v.hint).toContain('queued')
  })
  it('rule 1: no queue note after chunks arrived', () => {
    const v = classify({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 1800000ms', record: rec({ chunks: 50, firstChunkAt: 900 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('dsh-watchdog')
    expect(v.hint).not.toContain('queued')
  })
  it('rule 2: undici headers timer', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 302000, longestGapMs: 302000 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('undici-headers')
    expect(v.hint).toContain('dsh-fetch-timeouts')
  })
  it('rule 3: sdk timer when values differ', () => {
    const t = { ...DEFAULT_TIMEOUTS, timeoutMs: 60000 }
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 61000, longestGapMs: 61000 }), timeouts: t, configured: true })
    expect(v.layer).toBe('sdk-timer')
  })
  it('rule 4: ambiguous timeout hedges and invites config', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 100000 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('undici-or-sdk')
    expect(v.confidence).toBe('guess')
    expect(v.hint).toContain('my config')
  })
  it('rule 5: undici body timer after chunks', () => {
    const v = classify({ code: 'TRANSPORT', message: 'terminated', record: rec({ chunks: 812, firstChunkAt: 2100, endedAt: 310000, longestGapMs: 300100 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('undici-body')
    expect(v.hint).toContain('keepalive')
  })
  it('rule 6: server closed on short gap', () => {
    const v = classify({ code: 'TRANSPORT', message: 'terminated', record: rec({ chunks: 40, firstChunkAt: 900, endedAt: 5000, longestGapMs: 1200 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('server-closed')
  })
  it('rule 7: unreachable fails fast', () => {
    const v = classify({ code: 'TRANSPORT', message: 'Connection error.', record: rec({ endedAt: 40, longestGapMs: 40 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('server-unreachable')
  })
  it('rule 8: transport fallback is a guess', () => {
    const v = classify({ code: 'TRANSPORT', message: 'Connection error.', record: rec({ endedAt: 60000, longestGapMs: 60000 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('transport')
    expect(v.confidence).toBe('guess')
  })
  it('rule 9: context overflow extracts numbers', () => {
    const v = classify({ code: 'CONTEXT_WINDOW_EXCEEDED', message: '400: {"code":400,"message":"request (35138 tokens) exceeds the available context size (32768 tokens), try increasing it","type":"exceed_context_size_error"}', record: rec(), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('context-overflow')
    expect(v.evidence).toContain('35138')
    expect(v.evidence).toContain('32768')
  })
  it('rule 10: empty response', () => {
    const v = classify({ code: 'EMPTY_RESPONSE', message: 'model "m" returned a completed response with no content', timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('empty-response')
    expect(v.hint).toContain('maxTokens')
  })
  it('rule 11: gate codes', () => {
    for (const code of ['QUEUE_TIMEOUT', 'QUEUE_FULL', 'GATE_DISPOSED'])
      expect(classify({ code, message: 'llm-gate', timeouts: DEFAULT_TIMEOUTS }).layer).toBe('llm-gate')
  })
  it('rule 12: gpu fault beats PI_AI_ERROR', () => {
    const v = classify({ code: 'PI_AI_ERROR', message: 'decode() failed: vk::Queue::submit: ErrorDeviceLost', record: rec({ chunks: 12, firstChunkAt: 5 }), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('gpu-fault')
  })
  it('rule 13: router proxy error', () => {
    expect(classify({ code: 'SERVER', message: '500 proxy error: Failed to read connection', timeouts: DEFAULT_TIMEOUTS }).layer).toBe('router-lost-child')
  })
  it('rule 14: model not found restated', () => {
    const v = classify({ code: 'INVALID_REQUEST', message: `400: {"code":400,"message":"model 'qwen3.8-q4' not found","type":"invalid_request_error"}`, timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('invalid-request')
    expect(v.hint).toContain('qwen3.8-q4')
  })
  it('rule 14: auth and rate limit pass-through', () => {
    expect(classify({ code: 'AUTH', message: '401', timeouts: DEFAULT_TIMEOUTS }).layer).toBe('auth')
    expect(classify({ code: 'RATE_LIMIT', message: '429', timeouts: DEFAULT_TIMEOUTS }).layer).toBe('rate-limit')
    expect(classify({ code: 'SERVER', message: '502', timeouts: DEFAULT_TIMEOUTS }).layer).toBe('server-error')
  })
  it('rule 15: unknown passes raw data through', () => {
    const v = classify({ code: 'WEIRD', message: 'zorp', record: rec(), timeouts: DEFAULT_TIMEOUTS })
    expect(v.layer).toBe('unknown')
    expect(v.hint).toContain('zorp')
    expect(v.evidence).toBe(evidenceOf(rec()))
  })
  it('missing record and defaults never throw', () => {
    expect(() => classify({ code: 'TIMEOUT', message: 'Request timed out.' })).not.toThrow()
    expect(classify({ code: 'TIMEOUT', message: 'Request timed out.' }).layer).toBe('undici-or-sdk')
  })
})

describe('dsh 0.2.2 and later, where the error text names its cause', () => {
  const streaming = { chunks: 3, firstChunkAt: 2000, endedAt: 302000, longestGapMs: 300000 }
  it("Node's body timer, which dsh now files under TIMEOUT", () => {
    const v = classify({ code: 'TIMEOUT', message: 'terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)', record: rec(streaming) })
    expect(v).toMatchObject({ layer: 'undici-body', confidence: 'exact' })
    expect(v.hint).toContain('dsh-fetch-timeouts')
  })
  it("Node's headers timer, also after it was raised", () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)', record: rec({ endedAt: 1800400, longestGapMs: 1800400 }) })
    expect(v).toMatchObject({ layer: 'undici-headers', confidence: 'exact' })
    expect(v.verdict).toContain('1800.4 s')
  })
  it('the SDK request timer', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.: This operation was aborted (20)', record: rec({ endedAt: 1800100, longestGapMs: 1800100 }), timeouts: { timeoutMs: 1800000, undiciTimeoutMs: 1800000 } })
    expect(v).toMatchObject({ layer: 'sdk-timer', confidence: 'exact' })
    expect(v.hint).toContain('timeoutMs')
    expect(v.hint).not.toContain('dsh-fetch-timeouts')
  })
  it('a server that cannot be reached', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.: Connect Timeout Error (attempted address: 192.168.1.50:8080, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)', record: rec({ endedAt: 10100, longestGapMs: 10100 }) })
    expect(v.layer).toBe('server-unreachable')
    expect(v.hint).not.toContain('dsh-fetch-timeouts')
  })
})

describe('texts that only look like a local failure', () => {
  it('leaves an HTTP error alone whose body quotes a failure further up the line', () => {
    const quoted = classify({ code: 'SERVER', message: '502: {"message":"upstream connect error: connect ECONNREFUSED 127.0.0.1:8081"}', record: rec({ endedAt: 100, longestGapMs: 100 }) })
    expect(quoted.layer).toBe('server-error')
    expect(classify({ code: 'SERVER', message: '504: {"error":"Headers Timeout Error"}', record: rec({ endedAt: 60000 }) }).layer).toBe('server-error')
  })
  it('knows an HTTP error by its status alone, and by its code alone', () => {
    expect(classify({ code: 'UNKNOWN', message: '502: upstream connect error: connect ECONNREFUSED 127.0.0.1:8081', record: rec({ endedAt: 100 }) }).layer).not.toBe('server-unreachable')
    expect(classify({ code: 'SERVER', message: 'upstream said: connect ECONNREFUSED 127.0.0.1:8081', record: rec({ endedAt: 100 }) }).layer).toBe('server-error')
    // the responses protocol words it differently
    const responses = classify({ code: 'TRANSPORT', message: 'llamacpp API error (404): {"message":"upstream connect error: connect ECONNREFUSED 127.0.0.1:8081"}', record: rec({ endedAt: 100, longestGapMs: 100 }) })
    expect(responses.layer).toBe('http-error')
    expect(responses.verdict).toContain('404')
    // a gateway that answers 408 is not the SDK timer of this machine
    expect(classify({ code: 'TIMEOUT', message: '408: {"error":"Request timed out"}', record: rec({ endedAt: 600100, longestGapMs: 600100 }) }).layer).toBe('http-error')
  })
  it('does not say that the server never answered when the connection broke in the middle of a reply', () => {
    const v = classify({ code: 'TRANSPORT', message: 'terminated: read ETIMEDOUT', record: rec({ chunks: 200, firstChunkAt: 900, endedAt: 95000, longestGapMs: 4000, finalGapMs: 4000 }) })
    expect(v.layer).toBe('server-closed')
  })
  it("does not tell someone to install dsh-fetch-timeouts who has raised Node's timers already", () => {
    const raised = { timeouts: { undiciTimeoutMs: 1800000, streamIdleTimeoutMs: 1800000 }, configured: { undiciTimeoutMs: 1800000, streamIdleTimeoutMs: 1800000 } }
    const body = classify({ code: 'TRANSPORT', message: 'terminated', record: rec({ chunks: 9, firstChunkAt: 900, endedAt: 1801000, longestGapMs: 1800100, finalGapMs: 1800100 }), ...raised })
    expect(body.layer).toBe('undici-body')
    expect(body.hint).toContain('further')
    expect(body.hint).not.toContain('install')
    const watchdog = classify({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 1800000ms', record: rec({ endedAt: 1800000 }), ...raised })
    expect(watchdog.hint).toContain('dsh-fetch-timeouts')
    expect(watchdog.hint).not.toContain('install')
    // set, but not above the default: nothing was raised
    const notRaised = classify({ code: 'TIMEOUT', message: 'Request timed out.: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)', record: rec(), timeouts: { undiciTimeoutMs: 300000 }, configured: { undiciTimeoutMs: 300000 } })
    expect(notRaised.hint).toContain('install dsh-fetch-timeouts')
    expect(notRaised.hint).toContain('or raise its limits if it is installed')
  })
  it('knows a server that hung up by the code of the reset, too', () => {
    expect(classify({ code: 'TRANSPORT', message: 'Connection error.: read ECONNRESET', record: rec({ endedAt: 40000, longestGapMs: 40000 }) }).layer).toBe('server-closed')
  })
  it("does not take a user's stop for the SDK timer", () => {
    expect(classify({ code: 'UNKNOWN', message: 'This operation was aborted' }).layer).toBe('unknown')
  })
  it('does not say "further" to someone who never raised Node\'s timers', () => {
    // 120 s in another plugin's queue, then the 300 s headers timer
    const queued = classify({ code: 'TIMEOUT', message: 'Request timed out.: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)', record: rec({ endedAt: 420000, longestGapMs: 420000 }) })
    expect(queued.hint).toContain('install dsh-fetch-timeouts')
    expect(queued.hint).not.toContain('further')
    const raised = classify({ code: 'TIMEOUT', message: 'Request timed out.: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)', record: rec({ endedAt: 1800400, longestGapMs: 1800400 }), timeouts: { undiciTimeoutMs: 1800000 }, configured: { undiciTimeoutMs: 1800000 } })
    expect(raised.hint).toContain('further')
  })
  it('reads a timeout that the settings file leaves empty as not set', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 100000 }), timeouts: { undiciTimeoutMs: null, timeoutMs: null }, configured: { undiciTimeoutMs: null, timeoutMs: null } })
    expect(v.verdict).toContain('the default undici timer (300.0 s)')
    expect(v.verdict).toContain('the default timeoutMs (600.0 s)')
  })
  it('knows a server that hung up before it answered, and more ways of not reaching one', () => {
    const hungUp = classify({ code: 'TRANSPORT', message: 'Connection error.: other side closed (UND_ERR_SOCKET)', record: rec({ endedAt: 40000, longestGapMs: 40000 }) })
    expect(hungUp.layer).toBe('server-closed')
    expect(hungUp.hint).not.toContain('dsh-fetch-timeouts')
    expect(classify({ code: 'TRANSPORT', message: 'Connection error.: connect ETIMEDOUT 10.0.0.9:8080', record: rec({ endedAt: 130000, longestGapMs: 130000 }) }).layer).toBe('server-unreachable')
    expect(classify({ code: 'TRANSPORT', message: 'Connection error.: getaddrinfo EAI_AGAIN gpu-box', record: rec({ endedAt: 20000, longestGapMs: 20000 }) }).layer).toBe('server-unreachable')
  })
  it('blames the body timer for a long silence only when the text does not say the server hung up', () => {
    const silent = { chunks: 9, firstChunkAt: 900, endedAt: 301000, longestGapMs: 300100, finalGapMs: 300100 }
    expect(classify({ code: 'TRANSPORT', message: 'terminated', record: rec(silent) }).layer).toBe('undici-body')
    expect(classify({ code: 'TRANSPORT', message: 'terminated: other side closed (UND_ERR_SOCKET)', record: rec(silent) }).layer).toBe('server-closed')
  })
})

describe('timers', () => {
  it('knows the SDK gives up after 600 s when timeoutMs is not set', () => {
    expect(DEFAULT_TIMEOUTS.timeoutMs).toBe(600000)
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 600300, longestGapMs: 600300 }) })
    expect(v.layer).toBe('sdk-timer')
    expect(v.hint).toContain('timeoutMs')
  })
  it('a timeout within seconds is the connection, on dsh 0.1 too', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 10100, longestGapMs: 10100 }) })
    expect(v.layer).toBe('server-unreachable')
  })
  it('picks the SDK timer when both timers are set to the same value: it fires first', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 1800300, longestGapMs: 1800300 }), timeouts: { timeoutMs: 1800000, undiciTimeoutMs: 1800000 }, configured: { timeoutMs: 1800000, undiciTimeoutMs: 1800000 } })
    expect(v.layer).toBe('sdk-timer')
  })
  it('picks the closer timer when two values are near', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 300400, longestGapMs: 300400 }), timeouts: { timeoutMs: 330000, undiciTimeoutMs: 300000 } })
    expect(v.layer).toBe('undici-headers')
  })
  it('calls a value configured only when the user set that one', () => {
    const v = classify({ code: 'TIMEOUT', message: 'Request timed out.', record: rec({ endedAt: 100000 }), timeouts: { undiciTimeoutMs: 1800000 }, configured: { undiciTimeoutMs: 1800000 } })
    expect(v.verdict).toContain('your configured undici timer (1800.0 s)')
    expect(v.verdict).toContain('the default timeoutMs (600.0 s)')
  })
  it('blames the body timer only for the silence that ended in the failure', () => {
    // a slow prompt read, a normal reply, then the server went away
    const slowStart = { chunks: 51, firstChunkAt: 280000, endedAt: 285300, longestGapMs: 280000, finalGapMs: 300 }
    expect(classify({ code: 'TRANSPORT', message: 'terminated', record: rec(slowStart) }).layer).toBe('server-closed')
    expect(classify({ code: 'TRANSPORT', message: 'terminated: other side closed (UND_ERR_SOCKET)', record: rec(slowStart) }).layer).toBe('server-closed')
    expect(classify({ code: 'TRANSPORT', message: 'terminated', record: rec({ ...slowStart, endedAt: 585000, finalGapMs: 300100 }) }).layer).toBe('undici-body')
  })
  it("says that Node's timers come next when the watchdog fired at its default", () => {
    expect(classify({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms', record: rec() }).hint).toContain('dsh-fetch-timeouts')
    expect(classify({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 60000ms', record: rec({ endedAt: 60000 }) }).hint).not.toContain('dsh-fetch-timeouts')
    // a watchdog that waited 30 minutes shows that Node's timers did not end the request at 5
    expect(classify({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 1800000ms', record: rec({ endedAt: 1800000 }) }).hint).not.toContain('dsh-fetch-timeouts')
  })
})

describe('classifyCompaction', () => {
  it('explains a summary request that timed out or lost its connection, from the text alone', () => {
    const waited = rec({ purpose: 'compaction', endedAt: 300600, longestGapMs: 300600 })
    expect(classifyCompaction('Request timed out.', waited).layer).toBe('undici-headers')
    expect(classifyCompaction('terminated', rec({ chunks: 9, firstChunkAt: 900, endedAt: 301000, longestGapMs: 300100, finalGapMs: 300100 })).layer).toBe('undici-body')
    expect(classifyCompaction('Connection error.', rec({ endedAt: 40, longestGapMs: 40 })).layer).toBe('server-unreachable')
    expect(classifyCompaction('503: {"error":"loading model"}', rec({ endedAt: 900, longestGapMs: 900 })).layer).toBe('server-error')
    expect(classifyCompaction('401: bad key').layer).toBe('auth')
  })
  it('token cap', () => {
    const v = classifyCompaction('summarization truncated at the token cap (incomplete checkpoint)')
    expect(v.layer).toBe('compaction-token-cap')
    expect(v.hint).toContain('token')
  })
  it('no summary content', () => {
    expect(classifyCompaction('summarization produced no text summary content').layer).toBe('compaction-empty')
  })
  it('falls back to the main classifier', () => {
    expect(classifyCompaction('pi-ai stream idle timeout after 300000ms').layer).toBe('dsh-watchdog')
  })
})

describe('classifyToolTimeout', () => {
  it('names the tool', () => {
    const v = classifyToolTimeout('web_fetch', 'tool call timed out after 120000ms')
    expect(v.layer).toBe('tool-timeout')
    expect(v.verdict).toContain('web_fetch')
    expect(v.hint).toContain('timeoutMs')
    // the web tools call theirs fetchTimeoutMs and searchTimeoutMs
    expect(v.hint).toContain('fetchTimeoutMs')
  })
})
