---
name: configure-harness
description: Bind a model to an agent harness (Codex CLI, Claude Code, Kimi Code CLI), override the harness for one institute's route, add a new harness adapter, or debug a harness/provider wire mismatch. Use when a new model family arrives, when an institute wants a different CLI to drive a model, or when the sandbox image needs a CLI upgrade.
---

# Configure a harness

A **harness** is the agent CLI that runs inside the sandbox container and does
the actual work. A **provider** is the HTTP API the harness talks to through the
relay. A **model** binds to a default harness in `config/models.yaml`; an
institute route can override it.

| Harness | Wire API it speaks | Adapter | CLI in image |
| --- | --- | --- | --- |
| `codex` | `responses` (OpenAI Responses API only) | `apps/server/src/harness/codex.ts` | `@openai/codex` |
| `claude-code` | `anthropic` (Messages API) | `apps/server/src/harness/claude-code.ts` | `@anthropic-ai/claude-code` |
| `kimi` | `chat` by default; also `responses` or `anthropic` | `apps/server/src/harness/kimi.ts` | `@moonshot-ai/kimi-code` (npm; or `curl -fsSL https://code.kimi.com/kimi-code/install.sh \| bash`) |

## The compatibility rule

A route is valid only if the provider exposes the wire API of the harness:

| Want | Needs in `providers.yaml` |
| --- | --- |
| GPT model on Codex | `endpoints.responses` |
| Kimi model on Codex (Kimi driving Codex) | Kimi provider with `endpoints.responses` (Kimi's coding endpoint speaks Responses) |
| Kimi model on Claude Code | Kimi provider with `endpoints.anthropic` |
| Any model on Kimi CLI | `endpoints.chat` (default), or set `harnesses.kimi.wire` in `models.yaml` to `responses`/`anthropic` |
| GPT model on Claude Code | Not supported: no provider serves GPT over the Messages API |

The config loader enforces this at boot and names the offending route.

## Bind a model to a harness

```yaml
# config/models.yaml
models:
  kimi-k3:
    label: Kimi K3
    family: kimi
    harness: kimi            # default harness for this model
    contextWindow: 1048576
    efforts: [low, high]
    defaultEffort: high
    effortMap: { none: low, minimal: low, low: low, medium: high, high: high, xhigh: high }
```

`effortMap` translates course effort names into what the harness sends
upstream. Codex sends the mapped value as `model_reasoning_effort`; Claude Code
maps to its `--effort low|medium|high`; Kimi Code ignores it.

Kimi Code notes: the PyPI package `kimi-cli` is a deprecated stub that only prints
an install hint; the real CLI is the TypeScript `@moonshot-ai/kimi-code` (binary
`kimi`, Node 22.19+). Headless use is `kimi -p <prompt> --output-format stream-json`
with `default_permission_mode = "auto"` in `$KIMI_CODE_HOME/config.toml`; the prompt
is an argv string, so the adapter caps the replayed transcript to stay under Linux's
128 KiB per-argument limit.

Override per institute route:

```yaml
# config/institutes.yaml
routes:
  - { provider: kimi, model: kimi-k3, harness: codex }
```

EAST's `kimi-k3.1-pro` uses this existing Kimi adapter with `east-kimi`'s
Chat Completions endpoint. Its relay advertises only that wire; do not offer
Codex or Claude Code overrides without verifying the corresponding endpoints.
The relay catalogue does not publish a context limit, so this model leaves
`contextWindow` unset and uses the adapter's 262144-token default.

## Add a new harness

1. Implement `AgentHarness` from `apps/server/src/harness/types.ts`:
   `prepare(ctx)` returns argv, env, files for the attempt HOME (CLI config with the
   relay URL and grant token) and files for the workspace (its instruction file);
   `run(ctx, proc)` drives the process over stdio and yields `AgentEvent`s from
   `@coursedock/contracts`. Never yield raw paths or tokens: the runner folds
   workspace roots and redacts the grant token, but keep adapters clean anyway.
2. Register it in `apps/server/src/harness/index.ts` and add the id to
   `HarnessIdSchema` in `packages/contracts/src/agent-events.ts`.
3. Add its wire to `harnesses:` in `config/models.yaml`.
4. Install the CLI in `docker/sandbox.Dockerfile` and rebuild the image.
5. Add a test under `apps/server/test/` that feeds recorded CLI output to `run()`
   and asserts the normalised events.

## Debugging

- `LOG_LEVEL=debug` prints each harness's stderr and every relay call with its usage.
- A reply stuck on "answering" (the composer shows the grey Stop button, toasts say
  "Retrying: Reconnecting…") is the harness retrying a provider that refuses or
  never answers. The relay logs `upstream error` with the provider, status and the
  first 200 bytes of the body (a slug the provider does not serve, a dead key) or
  `upstream fetch failed` when the base URL is unreachable. Codex is told
  `request_max_retries = 2` and `stream_max_retries = 1` for the relay provider
  (`apps/server/src/harness/codex.ts`), so it gives up after at most six attempts
  and the student sees the provider's error under the reply; its defaults (4 x 5)
  meant about thirty attempts. A provider that accepts the request and then sends
  nothing still waits out Codex's 5-minute stream idle timeout per attempt, so
  `TURN_TIMEOUT_MS` (10 minutes) ends the turn.
- A `wrong_wire` error from the relay means the route's harness wire and the grant disagree; check `harnesses` in `models.yaml`.
- `provider_key_missing` means the provider's `apiKeyEnv` is unset on the host.
- Run a turn without Docker by setting `SANDBOX_MODE=none` (development only; the CLI must be on PATH).
