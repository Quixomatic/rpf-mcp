#!/usr/bin/env bun
/**
 * `bun run check`: verify the configuration and the instance without starting the MCP server.
 * Prints the auth mode (never the credentials), the Forge status and the signed-in user's capabilities.
 */
import { loadConfig, configProblem } from './config.ts';
import { ForgeClient, ForgeError } from '@quixomatic/forge-core/client.ts';
import { describeAuth } from '@quixomatic/forge-core/auth.ts';

const config = loadConfig();
const problem = configProblem(config);
console.log(
    `instance: ${config.instance || '(unset)'}  auth: ${describeAuth(config)}  dry-run forced: ${config.forceDryRun}`
);
if (problem) {
    console.error(`config: ${problem}`);
    process.exit(1);
}
try {
    const status: any = await new ForgeClient(config).get('/status');
    console.log(JSON.stringify(status, null, 2));
    process.exit(status.enabled ? 0 : 2);
} catch (e) {
    const err = e as ForgeError;
    console.error(`error: ${err.status || ''} ${err.code || ''} ${err.message}`);
    process.exit(1);
}
