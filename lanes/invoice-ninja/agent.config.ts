import type { LaneConfig } from '../../packages/agent/src/cli.ts';
import { openApp } from './app.ts';

// Everything the agent needs to know about this app, and nothing about any feature.
// Invoice Ninja v5: Flutter web app (frontend, ninja/app at the served release tag) + Laravel API (services), self-hosted via the official dockerfiles.
export default {
  sources: ['../../../ninja/app/lib', '../../../ninja/invoiceninja/app', '../../../ninja/invoiceninja/routes'],
  llm: { provider: 'claude-cli', model: 'claude-haiku-5-5', effort: 'high', effortFor: { slice: 'medium' } },
  baseUrl: 'http://localhost:8012/',
  openApp,
} satisfies LaneConfig;
