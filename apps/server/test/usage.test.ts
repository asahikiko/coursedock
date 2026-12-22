import { describe, it, expect } from 'vitest';
import { costMicroUsd, snapshotPricing, addUsage, periodStartUtc } from '../src/db/usage.ts';
import { createUsageScanner, fromAnthropicUsage } from '../src/relay/usage-parsers.ts';

describe('costMicroUsd', () => {
  const pricing = snapshotPricing({ input: 5, cachedInput: 0.5, output: 30, multiplier: 0.7 }, 'test');
  it('prices uncached input, cached input and output with the multiplier', () => {
    // 1M uncached ($5) + 1M cached ($0.5) + 1M output ($30) = $35.5 * 0.7 = $24.85
    expect(costMicroUsd({ inputTokens: 2_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing)).toBe(24_850_000);
  });
  it('rounds half up at micro-USD', () => {
    expect(costMicroUsd({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 }, pricing)).toBe(4); // 3.5 micro -> 4
  });
});

describe('addUsage', () => {
  it('sums every category', () => {
    const a = { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5 };
    const b = { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, cacheWriteInputTokens: 3 };
    expect(addUsage(a, b)).toMatchObject({ inputTokens: 11, cachedInputTokens: 3, outputTokens: 6, cacheWriteInputTokens: 3, totalTokens: 17 });
  });
});

describe('periodStartUtc', () => {
  it('returns the Hong Kong month start in UTC SQLite format', () => {
    expect(periodStartUtc(new Date('2026-09-22T10:00:00Z'))).toBe('2026-08-31 16:00:00');
  });
});

describe('createUsageScanner', () => {
  it('reads Responses API usage from response.completed', () => {
    const s = createUsageScanner('responses');
    s.feedSse('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n');
    s.feedSse('data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":40},"output_tokens":20,"output_tokens_details":{"reasoning_tokens":5},"total_tokens":120}}}\n\n');
    expect(s.usage()).toEqual({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 });
  });
  it('reads chat completions usage from the final chunk', () => {
    const s = createUsageScanner('chat');
    s.feedSse('data: {"choices":[{"delta":{"content":"x"}}],"usage":null}\n\ndata: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":7,"total_tokens":57,"prompt_tokens_details":{"cached_tokens":10}}}\n\ndata: [DONE]\n\n');
    expect(s.usage()).toEqual({ inputTokens: 50, cachedInputTokens: 10, outputTokens: 7, reasoningOutputTokens: 0, totalTokens: 57 });
  });
  it('combines Anthropic message_start and message_delta usage', () => {
    const s = createUsageScanner('anthropic');
    s.feedSse('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":30,"cache_read_input_tokens":100,"cache_creation_input_tokens":20,"output_tokens":1}}}\n\n');
    s.feedSse('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":45}}\n\n');
    expect(s.usage()).toEqual({ inputTokens: 150, cachedInputTokens: 100, cacheWriteInputTokens: 20, outputTokens: 45, totalTokens: 195 });
  });
  it('handles a split data line', () => {
    const s = createUsageScanner('anthropic');
    s.feedSse('data: {"type":"message","usage":{"input_tok');
    s.feedSse('ens":5,"output_tokens":2}}\n');
    expect(fromAnthropicUsage({ input_tokens: 5, output_tokens: 2 })).toMatchObject({ inputTokens: 5 });
    expect(s.usage()).toMatchObject({ inputTokens: 5, outputTokens: 2 });
  });
});
