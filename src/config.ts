import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig as loadCoreConfig, type Config } from '@quixomatic/forge-core/config.ts';
import { configureWorkspace } from '@quixomatic/forge-core/workspace/layout.ts';

/**
 * forge-mcp's settings, run from the React Portal repo: the environment (Claude Code passes it from .mcp.json's
 * `env`), with the gitignored packages/forge-mcp/.env as the fallback for anything empty or unset. Importing this
 * module also points the workspace engine at the repo: apps/<name> workspaces, the repo's .prettierrc.json, its
 * TypeScript and the host's types (forge-core's defaults are for rpforge, which works from any folder).
 */

export * from '@quixomatic/forge-core/config.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const ENV_FILE = join(here, '..', '.env');
export const REPO_ROOT = resolve(here, '..', '..', '..');

configureWorkspace({
    repo: REPO_ROOT,
    apps: join(REPO_ROOT, 'apps'),
    prettierConfigFrom: join(REPO_ROOT, 'apps', 'x.mjs'),
    tsc: join(REPO_ROOT, 'node_modules', 'typescript', 'lib', 'tsc.js'),
    hostTypes: join(REPO_ROOT, 'packages', 'portal-host', 'types'),
    typesFrom: join(REPO_ROOT, 'node_modules'),
});

export function loadConfig(): Config {
    return loadCoreConfig(ENV_FILE);
}
