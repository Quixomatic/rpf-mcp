import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Settings come from the environment (Claude Code passes them from .mcp.json's `env`), with the gitignored
 * packages/forge-mcp/.env as the fallback for anything empty or unset. Nothing here is ever logged.
 */

const here = dirname(fileURLToPath(import.meta.url));
const ENV_FILE = join(here, '..', '.env');

function loadEnvFile(): Record<string, string> {
    if (!existsSync(ENV_FILE)) return {};
    const out: Record<string, string> = {};
    for (const raw of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq < 1) continue;
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
            value = value.slice(1, -1);
        out[line.slice(0, eq).trim()] = value;
    }
    return out;
}

const fileEnv = loadEnvFile();

function setting(name: string): string {
    const v = process.env[name];
    return v !== undefined && v !== '' ? v : fileEnv[name] || '';
}

export type AuthMode = 'basic' | 'bearer' | 'session';

export interface Config {
    instance: string;
    auth: AuthMode;
    user: string;
    password: string;
    token: string;
    cookie: string;
    userToken: string;
    forceDryRun: boolean;
    timeoutMs: number;
}

export function loadConfig(): Config {
    const instance = setting('RP_INSTANCE').replace(/\/+$/, '');
    const token = setting('RP_TOKEN');
    const cookie = setting('RP_COOKIE');
    const auth: AuthMode = token ? 'bearer' : cookie ? 'session' : 'basic';
    return {
        instance: instance && !/^https?:\/\//.test(instance) ? `https://${instance}` : instance,
        auth,
        user: setting('RP_USER'),
        password: setting('RP_PASSWORD'),
        token,
        cookie,
        userToken: setting('RP_USER_TOKEN'),
        forceDryRun: /^(1|true|yes)$/i.test(setting('FORGE_DRY_RUN')),
        timeoutMs: parseInt(setting('FORGE_TIMEOUT_MS'), 10) || 280000,
    };
}

/** What's missing for the chosen auth mode ('' = ready). */
export function configProblem(c: Config): string {
    if (!c.instance) return 'RP_INSTANCE is not set (e.g. https://dev189813.service-now.com)';
    if (c.auth === 'basic' && (!c.user || !c.password))
        return 'Set RP_USER and RP_PASSWORD (basic auth), or RP_TOKEN (OAuth bearer token)';
    if (c.auth === 'session' && !c.userToken) return 'RP_COOKIE needs RP_USER_TOKEN (the session g_ck)';
    return '';
}
