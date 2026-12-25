import { describe, it, expect } from 'vitest'
import { Config } from '../src/index.js'

describe('Config', () => {
  it('defaults', () => {
    const c = new Config({})
    expect(c.keep).toBe(10)
    expect(c.providers).toEqual({})
  })
  it('keeps only what the user set, so a verdict can tell their values from the defaults', () => {
    const c = new Config({ providers: { llamacpp: { streamIdleTimeoutMs: 7200000 } } })
    expect(c.providers.llamacpp.streamIdleTimeoutMs).toBe(7200000)
    expect(c.providers.llamacpp.undiciTimeoutMs).toBeUndefined()
    expect(c.providers.llamacpp.timeoutMs).toBeUndefined()
  })
  it('rejects non-positive values', () => {
    expect(() => new Config({ providers: { x: { timeoutMs: 0 } } })).toThrow()
    expect(() => new Config({ keep: 0 })).toThrow()
  })
})
