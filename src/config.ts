import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig as loadCoreConfig, type Config } from '@quixomatic/rpf-core/config.ts';
import { configureWorkspace } from '@quixomatic/rpf-core/workspace/layout.ts';

/**
 * rpf-mcp's settings when it runs on its own (`rpf-mcp`, or `bun run src/index.ts` from a checkout): the environment
 * (Claude Code passes it from .mcp.json's `env`), with an env file as the fallback for anything empty or unset.
 * Importing this module also points the workspace engine at the project folder: apps/<name> workspaces, the
 * project's .prettierrc.json, its TypeScript and, in a React Portal checkout, the host's types (rpf-core's defaults
 * are for the rpf CLI, which works from any folder).
 *
 * The project folder is RP_REPO, else the current directory (Claude Code starts MCP servers in the project). The env
 * file is FORGE_ENV_FILE, else `.forge-mcp.env` in the project folder (keep it gitignored).
 */

export * from '@quixomatic/rpf-core/config.ts';

export const REPO_ROOT = resolve(process.env.RP_REPO || process.cwd());
export const ENV_FILE = resolve(process.env.FORGE_ENV_FILE || join(REPO_ROOT, '.forge-mcp.env'));

/** The host's type declarations, when the project is a React Portal checkout. */
const HOST_TYPES = join(REPO_ROOT, 'packages', 'portal-host', 'types');

configureWorkspace({
    repo: REPO_ROOT,
    apps: join(REPO_ROOT, 'apps'),
    prettierConfigFrom: join(REPO_ROOT, 'apps', 'x.mjs'),
    tsc: join(REPO_ROOT, 'node_modules', 'typescript', 'lib', 'tsc.js'),
    hostTypes: existsSync(HOST_TYPES) ? HOST_TYPES : '',
    typesFrom: join(REPO_ROOT, 'node_modules'),
});

/**
 * The Forge settings: environment first, then the env file.
 * @returns the resolved config
 */
export function loadConfig(): Config {
    return loadCoreConfig(ENV_FILE);
}
