#!/usr/bin/env bun
/**
 * forge-mcp's entry: `forge-mcp` starts the MCP server (stdio) with settings from the environment and
 * FORGE_ENV_FILE or .forge-mcp.env in the project folder; `forge-mcp auth <login|status|logout>` runs the sign-in CLI (auth-cli.ts) instead.
 */
import { loadConfig } from './config.ts';

if (process.argv[2] === 'auth') {
    const { runAuthCli } = await import('./auth-cli.ts');
    process.exit(await runAuthCli(process.argv.slice(3)));
}

const { startServer } = await import('./server.ts');
await startServer(loadConfig());
