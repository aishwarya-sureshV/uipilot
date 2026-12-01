import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type Persona = { key: string; username: string; password: string };

export type Config = {
  persona: Persona;
  baseUrl: string;
  authUrl?: string;
  headless: boolean;
  actionTimeoutMs: number;
  probeMs: number;
  actionRetries: number;
  navTimeoutMs: number;
  captchaRetries: number;
  keepaliveMs: number;
  sessionProbeUrl?: string;
  sessionMaxAgeMs: number;
  artifactsDir: string;
  stateDir: string;
  keepBrowserOnFail: boolean;
  vision: boolean;
  visionCli: string;
  visionModel: string;
  visionEffort: string;
  visionTimeoutMs: number;
};

export class ConfigError extends Error {}

/** Credentials for any persona key (the active one is resolved inside loadConfig). */
export function resolvePersona(key: string, env: NodeJS.ProcessEnv = process.env): Persona {
  const K = key.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const u = `OMNIQA_USER_${K}_USERNAME`, p = `OMNIQA_USER_${K}_PASSWORD`;
  const missing = [u, p].filter((k) => !env[k]);
  if (missing.length) throw new ConfigError(`OmniQA refused persona "${key}" — missing:\n${missing.map((m) => `  • ${m}`).join('\n')}`);
  return { key, username: env[u]!, password: env[p]! };
}

/** Load `<root>/.env` (if present) then read the contract. Collects every problem before refusing. */
export function loadConfig(root = process.cwd(), env: NodeJS.ProcessEnv = process.env): Config {
  const envFile = resolve(root, '.env');
  // loadEnvFile never overrides vars already set, so real env wins over .env.
  if (env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);

  const problems: string[] = [];
  const req = (k: string, why = '') => {
    const v = env[k];
    if (!v) problems.push(`${k}${why ? `  (${why})` : ''}`);
    return v ?? '';
  };
  const num = (k: string, d: number) => {
    const raw = env[k];
    if (raw === undefined || raw === '') return d;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) problems.push(`${k}  (must be a non-negative number, got "${raw}")`);
    return n;
  };
  const bool = (k: string, d: boolean) => {
    const raw = env[k]?.toLowerCase();
    if (raw === undefined || raw === '') return d;
    if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
    if (['0', 'false', 'off', 'no'].includes(raw)) return false;
    problems.push(`${k}  (must be true/false, got "${env[k]}")`);
    return d;
  };

  const key = req('OMNIQA_PERSONA', 'selects the active persona, e.g. admin');
  const K = key.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const persona: Persona = {
    key,
    username: key ? req(`OMNIQA_USER_${K}_USERNAME`, `persona "${key}" selected via OMNIQA_PERSONA`) : '',
    password: key ? req(`OMNIQA_USER_${K}_PASSWORD`, `persona "${key}"`) : '',
  };

  const cfg: Config = {
    persona,
    baseUrl: req('OMNIQA_BASE_URL', 'the app under test'),
    authUrl: env.OMNIQA_AUTH_URL || undefined,
    headless: bool('HEADLESS', true),
    actionTimeoutMs: num('OMNIQA_ACTION_TIMEOUT_MS', 10_000),
    probeMs: num('OMNIQA_PROBE_MS', 1_500),
    actionRetries: num('OMNIQA_ACTION_RETRIES', 2),
    navTimeoutMs: num('OMNIQA_NAV_TIMEOUT_MS', 30_000),
    captchaRetries: num('OMNIQA_CAPTCHA_RETRIES', 3),
    keepaliveMs: num('OMNIQA_KEEPALIVE_MS', 60_000),
    sessionProbeUrl: env.OMNIQA_SESSION_PROBE_URL || undefined,
    sessionMaxAgeMs: num('OMNIQA_SESSION_MAX_AGE_MS', 8 * 3600_000),
    artifactsDir: resolve(root, env.OMNIQA_ARTIFACTS_DIR || 'artifacts'),
    stateDir: resolve(root, env.OMNIQA_STATE_DIR || '.omniqa'),
    keepBrowserOnFail: bool('OMNIQA_KEEP_BROWSER_ON_FAIL', false),
    vision: bool('OMNIQA_VISION', true),
    visionCli: env.OMNIQA_VISION_CLI || 'claude',
    visionModel: env.OMNIQA_VISION_MODEL || 'claude-haiku-5-5',
    visionEffort: env.OMNIQA_VISION_EFFORT || 'medium',
    visionTimeoutMs: num('OMNIQA_VISION_TIMEOUT_MS', 60_000),
  };
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(cfg.visionEffort)) problems.push(`OMNIQA_VISION_EFFORT  (must be low|medium|high|xhigh|max, got "${cfg.visionEffort}")`);
  if (cfg.keepBrowserOnFail) cfg.headless = false; // keeping a headless browser open is useless

  if (problems.length) {
    throw new ConfigError(
      `OmniQA refused to start — missing or invalid configuration:\n` +
        problems.map((p) => `  • ${p}`).join('\n') +
        `\nSet them in ${envFile} or the environment.`,
    );
  }
  return cfg;
}
