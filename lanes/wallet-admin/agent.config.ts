import type { LaneConfig } from '../../packages/agent/src/cli.ts';
import { openApp } from './app.ts';

// Everything the agent needs to know about this app, and nothing about any feature.
export default {
  sources: ['../../../wallet-admin/portal/lib', '../../../wallet-admin/server'],
  // high for judgement (plan, heal); medium for reading code into a slice: same facts, ~35% faster (measured 2026-12-01: 121s vs 184s).
  llm: { provider: 'claude-cli', model: 'claude-haiku-5-5', effort: 'high', effortFor: { slice: 'medium' } },
  // Other environments (a Claude-Code-like harness): { provider: 'claude-cli', cli: '<your-harness>', model: 'glm-5.3-flash', effort: 'high', effortFor: { slice: 'medium' } }
  // or straight to an endpoint:        { provider: 'openai', baseUrl: 'https://<gateway>/v1', model: 'glm-5.3-flash', apiKeyEnv: 'GLM_API_KEY' }
  baseUrl: 'http://localhost:8090/',
  bench: 'bench.ts', // driver regression check after the agent learns a fix
  keepAlive: 'GET /session/isvalid', // every authed call refreshes the app's 300s idle timer
  openApp,
} satisfies LaneConfig;
