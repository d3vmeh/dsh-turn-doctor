import { describe, it, expect, vi } from 'vitest'
import { apply } from '../src/index.js'
import { fakeCtx, fakeSession } from './helpers.js'

describe('apply', () => {
  it('registers llm/stream, session/event, agent/request-error, /why and an exporter', () => {
    const ctx = fakeCtx()
    apply(ctx, { providers: {}, keep: 10 })
    expect(Object.keys(ctx._.listeners)).toEqual(expect.arrayContaining(['llm/stream', 'session/event', 'agent/request-error']))
    expect(ctx._.commands[0].name).toBe('why')
    expect(ctx._.exporter).toBeDefined()
  })
  it('works with a raw config missing defaults', () => {
    const ctx = fakeCtx()
    expect(() => apply(ctx, undefined)).not.toThrow()
  })
  it('request-error listener always delegates to next unchanged', async () => {
    const ctx = fakeCtx()
    apply(ctx, { providers: {}, keep: 10 })
    const listener = ctx._.listeners['agent/request-error'][0]
    const session = fakeSession()
    const out = await listener({ agent: { session }, turn: 1, step: 1, provider: 'p',
      failure: { code: 'AUTH', message: '401' } }, () => Promise.resolve({ kind: 'retry' }))
    expect(out).toEqual({ kind: 'retry' })
  })
  it('request-error listener delegates even when its own handling throws', async () => {
    const ctx = fakeCtx()
    apply(ctx, { providers: {}, keep: 10 })
    const listener = ctx._.listeners['agent/request-error'][0]
    const out = await listener({ agent: null, turn: 1, step: 1, provider: 'p',
      failure: { code: 'AUTH', message: '401' } }, () => Promise.resolve(undefined))
    expect(out).toBeUndefined()
    expect(ctx._.logs.some(l => String(l[1]).includes('internal error'))).toBe(true)
  })
  it('llm/stream listener times calls end to end', async () => {
    const ctx = fakeCtx()
    apply(ctx, { providers: {}, keep: 10 }, { now: () => 0 })
    const listener = ctx._.listeners['llm/stream'][0]
    async function* fake() { yield { type: 'finish', reason: { kind: 'stop' } } }
    const out = []
    for await (const c of listener({ sessionId: 's', provider: 'p' }, fake)) out.push(c)
    expect(out).toHaveLength(1)
  })
  it('/why prints newest first and a friendly empty message', async () => {
    const ctx = fakeCtx()
    apply(ctx, { providers: {}, keep: 10 })
    const session = fakeSession()
    const why = ctx._.commands[0]
    expect((await why.handler({ agent: { session } })).text).toContain('No failures')
    const onEvent = ctx._.listeners['session/event'][0]
    onEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    const res = await why.handler({ agent: { session } })
    expect(res.kind).toBe('success')
    expect(res.text).toContain('rejected the API key')
  })
  it('/why includes own subagent verdicts and hides other parents\' children', async () => {
    const ctx = fakeCtx()
    apply(ctx, { providers: {}, keep: 10 })
    const onEvent = ctx._.listeners['session/event'][0]
    const mine = fakeSession('deadbeef01', { parentSession: 'session-1' })
    const other = fakeSession('cafebabe02', { parentSession: 'session-9' })
    const fail = (s, turn) => onEvent(s, { type: 'turn/end', seq: turn, data: { turn, reason: { kind: 'error', error: { code: 'AUTH', message: '401' } } } })
    fail(mine, 1); fail(other, 1)
    const res = await ctx._.commands[0].handler({ agent: { session: fakeSession() } })
    expect(res.text).toContain('subagent deadbeef')
    expect(res.text).not.toContain('cafebabe')
  })
  it('prints only its own log lines, on stderr and never on stdout', () => {
    const ctx = fakeCtx(); apply(ctx, { providers: {}, keep: 10 })
    const exporter = ctx._.exporter
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((_line, done) => { done?.(); return true })
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      exporter.export({ args: ['turn-doctor: hello'] })
      exporter.export({ args: ['other-plugin: hello'] })
      exporter.export({ args: [new Error('not a string')] })
      expect(err.mock.calls.map(([line]) => line)).toEqual(['turn-doctor: hello\n'])
      expect(out).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
    } finally { err.mockRestore(); out.mockRestore(); log.mockRestore(); for (const d of ctx._.disposers.splice(0)) d?.() }
  })

  it('survives a closed stderr pipe, and listens for its error only while a line of its own is on its way', async () => {
    await new Promise((resolve) => setImmediate(resolve))   // lines of earlier tests have settled
    const before = process.stderr.listenerCount('error')
    const ctx = fakeCtx(); apply(ctx, { providers: {}, keep: 10 })
    const exporter = ctx._.exporter
    const callbacks = []
    const finish = (error) => callbacks.shift()(error)
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((_line, done) => { callbacks.push(done); return true })
    try {
      exporter.export({ args: ['turn-doctor: hello'] })
      exporter.export({ args: ['turn-doctor: hello'] })
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      finish(new Error('write EPIPE'))
      // Node emits the error one tick after it has called back, so the listener has to outlive the callback.
      await new Promise((resolve) => process.nextTick(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      expect(() => process.stderr.emit('error', new Error('write EPIPE'))).not.toThrow()
      // The second line is still on its way, so the listener stays after the first one is done.
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      const last = callbacks.shift()
      last(new Error('write EPIPE')); last(new Error('write EPIPE'))   // a wrapper around stderr may call back twice
      await new Promise((resolve) => setImmediate(resolve))
      // dsh's own stderr writes fail as they do without the plugin.
      expect(process.stderr.listenerCount('error')).toBe(before)
      exporter.export({ args: ['turn-doctor: hello'] })   // and the next line of the plugin is covered again
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      callbacks.shift()(null)
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before)
      err.mockImplementation(() => { throw new Error('closed') })
      expect(() => exporter.export({ args: ['turn-doctor: hello'] })).not.toThrow()
      expect(process.stderr.listenerCount('error')).toBe(before)
    } finally { err.mockRestore(); for (const d of ctx._.disposers.splice(0)) d?.() }
  })
  it('still listens one tick after the write of a single line has called back, which is when Node reports the error', async () => {
    await new Promise((resolve) => setImmediate(resolve))
    const before = process.stderr.listenerCount('error')
    const ctx = fakeCtx(); apply(ctx, { providers: {}, keep: 10 })
    const exporter = ctx._.exporter
    let done
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((_line, callback) => { done = callback; return true })
    try {
      exporter.export({ args: ['turn-doctor: hello'] })
      done(new Error('write EPIPE'))
      await new Promise((resolve) => process.nextTick(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before + 1)
      await new Promise((resolve) => setImmediate(resolve))
      expect(process.stderr.listenerCount('error')).toBe(before)
    } finally { err.mockRestore(); for (const d of ctx._.disposers.splice(0)) d?.() }
  })

  describe('dsh 0.4, which reports every finished attempt', () => {
    const listen = () => {
      const ctx = fakeCtx(); apply(ctx, {})
      return { ctx, finish: ctx._.listeners['agent/request-finish'][0] }
    }
    const payload = (reason) => ({ agent: { session: fakeSession() }, turn: 1, step: 1, config: { provider: 'p', model: 'm' }, reason })
    const failure = { code: 'SERVER', message: '500: boom', status: 500 }
    it('explains a failed attempt and always leaves the decision to dsh', async () => {
      const { ctx, finish } = listen()
      expect(await finish(payload({ kind: 'error', failure }), async () => 'theirs')).toBe('theirs')
      const lines = ctx._.logs.map((l) => l[1]).join('\n')
      expect(lines).toMatch(/turn 1 attempt 1/)
      expect(lines).toMatch(/5xx/)
    })
    it('stays silent about attempts that worked', async () => {
      const { ctx, finish } = listen()
      for (const kind of ['stop', 'tool-calls', 'max-tokens']) expect(await finish(payload({ kind }), async () => undefined)).toBeUndefined()
      expect(ctx._.logs).toEqual([])
    })
  })
})
