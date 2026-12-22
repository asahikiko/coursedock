import type { TokenUsage, WireApi } from '@coursedock/contracts';

/** OpenAI Responses API `response.usage`. */
export function fromResponsesUsage(u: any): TokenUsage | null {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.input_tokens ?? 0);
  const cached = Number(u.input_tokens_details?.cached_tokens ?? 0);
  const output = Number(u.output_tokens ?? 0);
  return {
    inputTokens: input,
    cachedInputTokens: Math.min(cached, input),
    outputTokens: output,
    reasoningOutputTokens: Number(u.output_tokens_details?.reasoning_tokens ?? 0),
    totalTokens: Number(u.total_tokens ?? input + output),
  };
}

/** OpenAI Chat Completions `usage` (needs stream_options.include_usage when streaming). */
export function fromChatUsage(u: any): TokenUsage | null {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.prompt_tokens ?? 0);
  const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0);
  const output = Number(u.completion_tokens ?? 0);
  return {
    inputTokens: input,
    cachedInputTokens: Math.min(cached, input),
    outputTokens: output,
    reasoningOutputTokens: Number(u.completion_tokens_details?.reasoning_tokens ?? 0),
    totalTokens: Number(u.total_tokens ?? input + output),
  };
}

/**
 * Anthropic Messages `usage`. `input_tokens` excludes cache reads/writes, so the
 * course's "input" is the sum of all three, with cache reads priced as cached.
 */
export function fromAnthropicUsage(u: any): TokenUsage | null {
  if (!u || typeof u !== 'object') return null;
  const uncached = Number(u.input_tokens ?? 0);
  const cacheRead = Number(u.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(u.cache_creation_input_tokens ?? 0);
  const output = Number(u.output_tokens ?? 0);
  return {
    inputTokens: uncached + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: output,
    totalTokens: uncached + cacheRead + cacheWrite + output,
  };
}

/**
 * Incremental SSE scanner: feed raw upstream bytes, get the call's usage when
 * the stream reveals it. Each wire announces usage differently, so the scanner
 * keeps the last complete usage object per wire and lets the caller commit once.
 */
export function createUsageScanner(wire: WireApi) {
  let buffer = '';
  let usage: TokenUsage | null = null;
  // Anthropic reports input on message_start and cumulative output on message_delta.
  let anthropicStart: any = null;

  const consider = (json: any) => {
    if (wire === 'responses') {
      if (json?.type === 'response.completed' || json?.type === 'response.incomplete' || json?.type === 'response.failed') {
        usage = fromResponsesUsage(json.response?.usage) ?? usage;
      } else if (json?.object === 'response' && json.usage) {
        usage = fromResponsesUsage(json.usage) ?? usage;
      }
    } else if (wire === 'chat') {
      if (json?.usage) usage = fromChatUsage(json.usage) ?? usage;
    } else if (wire === 'anthropic') {
      if (json?.type === 'message_start') anthropicStart = json.message?.usage ?? null;
      else if (json?.type === 'message_delta' && json.usage) {
        const merged = { ...(anthropicStart ?? {}), ...json.usage };
        usage = fromAnthropicUsage(merged) ?? usage;
      } else if (json?.type === 'message' && json.usage) {
        usage = fromAnthropicUsage(json.usage) ?? usage;
      }
    }
  };

  return {
    feedSse(chunk: string) {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try { consider(JSON.parse(payload)); } catch { /* partial or non-JSON data line */ }
      }
    },
    feedJson(text: string) {
      try { consider(JSON.parse(text)); } catch { /* not JSON */ }
    },
    usage: () => usage,
  };
}
