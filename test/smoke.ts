#!/usr/bin/env bun
/** Offline smoke test: the server starts, lists its tools with valid schemas, and refuses calls clearly when unconfigured. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const transport = new StdioClientTransport({
    command: 'bun',
    args: ['run', join(root, 'src', 'index.ts')],
    env: { PATH: process.env.PATH || '', RP_INSTANCE: 'https://unconfigured.invalid', FORGE_SMOKE: '1' },
    cwd: root,
    stderr: 'pipe',
});
const client = new Client({ name: 'forge-smoke', version: '0.1.0' });
await client.connect(transport);
const { tools } = await client.listTools();
// Instance writes (local-only workspace tools are neither read-only nor instance writes: idempotentHint stays true).
const writes = tools.filter((t) => t.annotations && t.annotations.idempotentHint === false);
const missingDry = writes.filter((t) => !(t.inputSchema as any).properties?.dryRun);
const res: any = await client.callTool({ name: 'get_context', arguments: {} });
console.log(`tools: ${tools.length} (writes: ${writes.length}, writes without dryRun: ${missingDry.length})`);
console.log(`unconfigured call → isError=${res.isError}: ${res.content[0].text.replace(/\s+/g, ' ').slice(0, 160)}`);
await client.close();
process.exit(tools.length >= 25 && missingDry.length === 0 && res.isError ? 0 : 1);
