import { describe, it, expect } from 'vitest'
import { createStopwatch } from '../src/index.js'

function scripted(clock, steps) {
  return async function* () {
    for (const s of steps) {
      clock.t += s.advance
      if (s.throw) throw s.throw
      yield s.chunk
    }
  }()
}
const drain = async (gen) => { const out = []; for await (const c of gen) out.push(c); return out }

describe('stopwatch', () => {
  it('records first chunk, longest gap, count, finish, and passes chunks through', async () => {
    const clock = { t: 1000 }
    const sw = createStopwatch(() => clock.t)
    const finish = { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'terminated' } } }
    const gen = sw.wrap({ sessionId: 's1', provider: 'p', model: 'm' }, () => scripted(clock, [
      { advance: 2100, chunk: { type: 'block-start', index: 0 } },
      { advance: 500, chunk: { type: 'text-delta', index: 0, text: 'x' } },
      { advance: 300100, chunk: finish },
    ]))
    const chunks = await drain(gen)
    expect(chunks).toHaveLength(3)
    const r = sw.lastFor('s1')
    expect(r.firstChunkAt - r.startedAt).toBe(2100)
    expect(r.longestGapMs).toBe(300100)
    expect(r.finalGapMs).toBe(300100)   // from the last reply bytes to the failure
    expect(r.failed).toBe(true)
    expect(r.chunks).toBe(2)
    expect(r.finish).toEqual(finish.reason)
    expect(r.endedAt - r.startedAt).toBe(302700)
  })
  it('still records when downstream throws', async () => {
    const clock = { t: 0 }
    const sw = createStopwatch(() => clock.t)
    const gen = sw.wrap({ sessionId: 's2' }, () => scripted(clock, [{ advance: 50, throw: new Error('boom') }]))
    await expect(drain(gen)).rejects.toThrow('boom')
    expect(sw.lastFor('s2').endedAt).toBe(50)
    expect(sw.lastFor('s2').chunks).toBe(0)
  })
  it('keeps the record for calls without a sessionId out of the map', async () => {
    const sw = createStopwatch(() => 0)
    await drain(sw.wrap({}, () => scripted({ t: 0 }, [{ advance: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } }])))
    expect(sw.size()).toBe(0)
  })
  it('usage and finish alone are not reply bytes (live pi-ai error path)', async () => {
    const clock = { t: 0 }
    const sw = createStopwatch(() => clock.t)
    const gen = sw.wrap({ sessionId: 's3' }, () => scripted(clock, [
      { advance: 300700, chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } },
      { advance: 0, chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'Request timed out.' } } } },
    ]))
    await drain(gen)
    const r = sw.lastFor('s3')
    expect(r.chunks).toBe(0)
    expect(r.firstChunkAt).toBeUndefined()
    expect(r.longestGapMs).toBe(300700)
  })

  it('caps stored sessions at 200, oldest evicted', () => {
    const sw = createStopwatch(() => 0)
    for (let i = 0; i < 210; i++) sw.store({ sessionId: 'x' + i, startedAt: 0, endedAt: 0, chunks: 0, longestGapMs: 0 })
    expect(sw.size()).toBe(200)
    expect(sw.lastFor('x9')).toBeUndefined()
    expect(sw.lastFor('x10')).toBeDefined()
  })
})

describe('stopwatch, what ended the call', () => {
  it('marks a call that threw as failed and one that finished as not', async () => {
    const clock = { t: 0 }
    const sw = createStopwatch(() => clock.t)
    await drain(sw.wrap({ sessionId: 'ok' }, () => scripted(clock, [{ advance: 5, chunk: { type: 'text-delta' } }, { advance: 5, chunk: { type: 'finish', reason: { kind: 'stop' } } }])))
    expect(sw.lastFor('ok').failed).toBe(false)
    await expect(drain(sw.wrap({ sessionId: 'bad' }, () => scripted(clock, [{ advance: 5, chunk: { type: 'text-delta' } }, { advance: 5, throw: new Error('down') }])))).rejects.toThrow('down')
    expect(sw.lastFor('bad').failed).toBe(true)
  })
})

describe('stopwatch behind dsh-llm-gate', () => {
  it('starts the clock when the request left the queue, not when it joined it', async () => {
    const clock = { t: 0 }
    const sw = createStopwatch(() => clock.t)
    const options = { sessionId: 'q' }
    const finish = { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'Request timed out.' } } }
    // two minutes in the queue, then 300 s without an answer
    const gated = async function* () { clock.t += 120000; (globalThis[Symbol.for('dsh-llm-gate.dispatched')] ??= new WeakMap()).set(options, clock.t); clock.t += 300500; yield finish }
    await drain(sw.wrap(options, gated))
    const r = sw.lastFor('q')
    expect(r.endedAt - r.startedAt).toBe(300500)
    expect(r.longestGapMs).toBe(300500)
    expect(r.finalGapMs).toBe(300500)
  })
})

describe('stopwatch behind dsh-llm-gate, a call that throws', () => {
  it('still starts the clock when the request left the queue', async () => {
    const clock = { t: 0 }
    const sw = createStopwatch(() => clock.t)
    const options = { sessionId: 'qt' }
    const gated = async function* () { clock.t += 120000; (globalThis[Symbol.for('dsh-llm-gate.dispatched')] ??= new WeakMap()).set(options, clock.t); clock.t += 300500; throw new Error('terminated') }
    await expect(drain(sw.wrap(options, gated))).rejects.toThrow('terminated')
    const r = sw.lastFor('qt')
    expect([r.endedAt - r.startedAt, r.finalGapMs, r.failed]).toEqual([300500, 300500, true])
  })
})
