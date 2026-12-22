import type { HarnessId } from '@coursedock/contracts';
import type { AgentHarness } from './types.ts';
import { codexHarness } from './codex.ts';
import { claudeCodeHarness } from './claude-code.ts';
import { kimiHarness } from './kimi.ts';

export const HARNESSES: Record<HarnessId, AgentHarness> = {
  codex: codexHarness,
  'claude-code': claudeCodeHarness,
  kimi: kimiHarness,
};

export function harnessFor(id: HarnessId): AgentHarness {
  const h = HARNESSES[id];
  if (!h) throw new Error(`unknown harness ${id}`);
  return h;
}
export type { AgentHarness, TurnContext, HarnessLaunch, McpServerSpec, TranscriptMessage } from './types.ts';
