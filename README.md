# dsh-turn-doctor

A diagnostic plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that tells you why a turn failed and which timeout or setting is actually responsible.

## Why this exists

A dsh request can time out in several different places:

* dsh's idle watchdog (`streamIdleTimeoutMs`)
* the SDK request timeout (`timeoutMs`)
* Node/undici HTTP timers
* the model server
* individual tool calls

The problem is that the UI usually only shows the final error message, and those messages aren't very specific.

For example, `Request timed out.` might be the SDK timeout or undici's 300-second headers timeout. `terminated` might mean undici gave up waiting for the response body, or the model server died.

That makes it easy to change the wrong setting and then watch the request fail at exactly 5:00 again. This has come up in discussions like #3157 and #4518.

`dsh-turn-doctor` measures each model request itself (time to first byte, longest gap between bytes, and total request time) and uses that timing to identify the most likely failure point.

Example:

```text
turn-doctor: session=session-ccc41e50 turn 1 attempt 1
  verdict: Node's HTTP headers timer (undici) gave up waiting for the server's first response after 300.6 s.
  evidence: no reply bytes in 300.6 s
  fix: install dsh-fetch-timeouts to raise Node's HTTP timers, or raise its limits if it is installed; on llama.cpp this usually means the request was deferred behind a busy slot
```

It also catches a couple of failures that are otherwise easy to miss, including failed compactions and tool timeouts.

## What it detects

| Layer                       | Typical message                                         | Suggested fix                                                                          |
| --------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| dsh idle watchdog           | `pi-ai stream idle timeout after Nms`                   | Raise `streamIdleTimeoutMs`; if the request was queued, check the gate or `--parallel` |
| Node headers timer (undici) | `Request timed out.` with no bytes at ~300 s            | Install/configure `dsh-fetch-timeouts`                                                 |
| SDK request timer           | `Request timed out.` at around `timeoutMs` (10 minutes if not set) | Raise `timeoutMs` on the route                                              |
| Node body timer (undici)    | `terminated` after ~300 s without data mid-response (`Body Timeout Error` on dsh 0.2.2 and later) | `dsh-fetch-timeouts`, or configure the server to send data/pings |
| Server closed/crashed       | `terminated` or `Connection error.` after a short gap   | Check the model server logs                                                            |
| Server unreachable          | `Connection error.` almost immediately, or a timeout after about 10 s | Check that the server is running and the URL/port are correct            |
| Context overflow            | `request (N tokens) exceeds the available context size` | Compact, increase context, or lower the compaction threshold                           |
| Empty response              | Request completes with no content                       | Check `maxTokens` / reasoning effort                                                   |
| dsh-llm-gate queue          | `QUEUE_TIMEOUT`, `QUEUE_FULL`                           | Raise `queueTimeoutMs` or reduce subagent concurrency                                  |
| GPU fault                   | `ErrorDeviceLost`, `decode() failed`                    | Restart the server; try a smaller context                                              |
| llama.cpp router reload     | `500 proxy error`                                       | Check `--models-max`                                                                   |
| Failed compaction           | `summarization truncated at the token cap`              | Raise the compaction preset's summary cap                                              |
| Tool timeout                | `tool call timed out after Nms`                         | Raise that tool's timeout (`timeoutMs`; `fetchTimeoutMs` or `searchTimeoutMs` for the web tools) |

Each retry attempt is diagnosed separately. dsh already shows retry countdowns, so turn-doctor doesn't duplicate them.

If the timing isn't enough to distinguish two possible causes, it says that rather than pretending to know.

## Install

```bash
dsh plugin --profile web add dsh-turn-doctor
```

In the desktop app, install `dsh-turn-doctor` from the Plugins page instead.

That's it.

Verdicts are printed in the dsh terminal (on stderr). You can also run `/why` in chat to see recent verdicts for the current session, including subagents. The desktop app has no terminal, so use `/why` there.

If you've changed your route timeouts from the defaults, add them to `~/.dsh/profiles/web/cordis.patch.yml` (`profiles/desktop` for the desktop app) so turn-doctor can classify failures correctly. A new file ends with a line that is only `[]`. Replace that line, because dsh won't start if there is anything after it.

```yaml
- id: turn-doctor
  config:
    providers:
      llamacpp:
        streamIdleTimeoutMs: 7200000
        timeoutMs: 7200000
        undiciTimeoutMs: 1800000   # if dsh-fetch-timeouts is installed
    keep: 10                       # verdicts kept per session for /why
```

Set only the ones you changed. For the rest turn-doctor assumes the defaults: 300 seconds for dsh's idle limit and for Node's timers, and 10 minutes for `timeoutMs`.

## Notes

* turn-doctor only diagnoses failures. It doesn't retry requests, change settings, or inject anything into the model context.
* On dsh 0.2.2 and later, routes that speak the OpenAI protocols say in the error text which timer fired, so the verdict is exact. On Anthropic-style routes and on dsh 0.1 turn-doctor goes by the timing: it picks the timer whose value is closest, and the SDK timer when both are set to the same value, because that one fires first.
* When dsh-context-budget pauses compaction, the skipped attempts are not reported here. context-budget prints its own line for that.
* Verdicts live in memory for the life of the dsh process (the last few per session, for `/why`). They are not written to the session log: dsh refuses to load a log containing event types it does not know, so a plugin event there would make the session unresumable.
* [dsh-error-lens](https://github.com/Wanbinyu/dsh-error-lens) is related, but solves a different problem: it shows recent failures in a web panel grouped by HTTP status. turn-doctor uses request timing to distinguish the different timeout layers, and also covers compactions and tool calls.

## License

MIT

