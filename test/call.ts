#!/usr/bin/env bun
/**
 * One-off MCP tool call over stdio, exactly as an MCP client makes it (dev helper):
 *   bun run test/call.ts <tool> '<json args>' [maxChars]
 * Uses the same configuration as the server (env, then packages/forge-mcp/.env).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const [tool, json = '{}', max = '4000'] = process.argv.slice(2);
if (!tool) {
    console.error("usage: bun run test/call.ts <tool> '<json args>' [maxChars]");
    process.exit(2);
}
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
const transport = new StdioClientTransport({
    command: 'bun',
    args: ['run', join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts')],
    env,
    stderr: 'pipe',
});
const client = new Client({ name: 'forge-call', version: '0.1.0' });
await client.connect(transport);
const res: any = await client.callTool({ name: tool, arguments: JSON.parse(json) });
const text = String(res.content?.[0]?.text ?? '');
console.log(
    `${res.isError ? 'ERROR ' : ''}${text.length > +max ? text.slice(0, +max) + `\n… (${text.length} chars)` : text}`
);
await client.close();
