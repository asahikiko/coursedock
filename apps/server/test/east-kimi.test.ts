import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { loadCourseConfig, pricingFor, routeAvailable } from '../src/config/load.ts';
import { costMicroUsd, snapshotPricing } from '../src/db/usage.ts';
import { createUsageScanner } from '../src/relay/usage-parsers.ts';

const configDir = path.resolve(import.meta.dirname, 'fixtures/catalog');
const route = { provider: 'east-kimi', model: 'kimi-k3.1-pro' };

describe('EAST Kimi billing and credentials', () => {
  it('requires EAST credentials independently of DEMO Kimi', () => {
    for (const env of [{}, { EAST_KIMI_API_KEY: 'fake' },
      { EAST_KIMI_BASE_URL: 'https://east.invalid/v1' },
      { KIMI_API_KEY: 'fake', KIMI_BASE_URL: 'https://kimi.invalid/v1' }]) {
      expect(routeAvailable(loadCourseConfig(configDir, env), route)).toBe(false);
    }
    expect(routeAvailable(loadCourseConfig(configDir, {
      EAST_KIMI_API_KEY: 'fake-east-key', EAST_KIMI_BASE_URL: 'https://east.invalid/v1',
    }), route)).toBe(true);
  });

  it('counts cumulative usage and reasoning only once', () => {
    const usage = {
      prompt_tokens: 90, prompt_tokens_details: { cached_tokens: 0 },
      prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 90,
      completion_tokens: 36, completion_tokens_details: { reasoning_tokens: 20 }, total_tokens: 126,
    };
    const scanner = createUsageScanner('chat');
    scanner.feedSse(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage })}\n\n`);
    scanner.feedSse(`data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
    const config = loadCourseConfig(configDir, {});
    const pricing = snapshotPricing(pricingFor(config, route.provider, route.model), 'east-probe');
    expect(scanner.usage()).toEqual({
      inputTokens: 90, cachedInputTokens: 0, outputTokens: 36, reasoningOutputTokens: 20, totalTokens: 126,
    });
    expect(costMicroUsd(scanner.usage()!, pricing)).toBe(936);
    expect(costMicroUsd({ inputTokens: 2_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing))
      .toBe(21_000_000);
    expect(config.providers['east-kimi']!.pricing.default).toEqual(pricingFor(config, route.provider, route.model));
  });
});
