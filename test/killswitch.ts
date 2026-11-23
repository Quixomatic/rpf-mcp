#!/usr/bin/env bun
/**
 * Kill-switch check (.plans/studio-ai-builder.md §15.7): `bun run test/killswitch.ts off|on`.
 *   off: x_312987_portal.forge.mcp.enabled must be false. Every rp_forge route (except /status, which reports
 *        enabled:false) and a Studio API call carrying X-RP-Client: forge-mcp must answer 403; the same Studio
 *        call without the header must still work; forge-mcp must say "disabled" at startup and on every call.
 *   on:  the same calls must succeed.
 * Read-only: the one write route is called with dryRun:true.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { ForgeClient } from '../src/client.ts';

const mode = process.argv[2] === 'on' ? 'on' : 'off';
const config = loadConfig();
const rest = new ForgeClient(config);
const headers = (forge: boolean): Record<string, string> => {
    const h: Record<string, string> = (rest as any).headers(true);
    if (!forge) delete h['X-RP-Client'];
    return h;
};
let failures = 0;
const check = (label: string, ok: boolean, detail: string) => {
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  ${detail}`);
};

async function hit(method: string, path: string, body?: unknown, forge = true) {
    const res = await fetch(config.instance + path, {
        method,
        headers: headers(forge),
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let code = '';
    try {
        const j = JSON.parse(text);
        const e = (j.result && j.result.error) || j.error;
        code = e ? String(e.code || e.message || '') : '';
        if (path.endsWith('/status')) code = `enabled=${(j.result && j.result.data && j.result.data.enabled) ?? '?'}`;
    } catch {
        code = text.slice(0, 80);
    }
    return { status: res.status, code };
}

const F = '/api/x_312987_portal/rp_forge';
const routes: [string, string, unknown?][] = [
    ['GET', `${F}/context`],
    ['GET', `${F}/resolve?kind=portal&ref=sp`],
    ['GET', `${F}/components?q=card&limit=2`],
    ['GET', `${F}/component?ref=app/hello-card`],
    ['GET', `${F}/component/source?ref=app/hello-card`],
    ['GET', `${F}/portals`],
    ['GET', `${F}/portal?ref=sp`],
    ['GET', `${F}/page?ref=sp:home`],
    ['GET', `${F}/themes`],
    ['GET', `${F}/docs/search?q=options`],
    ['GET', `${F}/doc?path=authoring/options`],
    ['GET', `${F}/icons?q=house&limit=2`],
    ['GET', `${F}/table?name=incident`],
    ['GET', `${F}/preview?portal=sp`],
    ['POST', `${F}/write/create_page`, { dryRun: true, portal: 'sp', route: 'forge-killswitch-probe', name: 'Probe' }],
];

console.log(`== kill switch: expecting ${mode.toUpperCase()} ==`);
const status = await hit('GET', `${F}/status`);
check(
    'rp_forge /status',
    status.status === 200 && status.code === `enabled=${mode === 'on'}`,
    `${status.status} ${status.code}`
);
for (const [method, path, body] of routes) {
    const r = await hit(method, path, body);
    const ok = mode === 'off' ? r.status === 403 && r.code === 'forge_mcp_disabled' : r.status === 200;
    check(`rp_forge ${method} ${path.replace(F, '')}`, ok, `${r.status} ${r.code}`);
}
const sForge = await hit('GET', '/api/x_312987_portal/rp_studio/context', undefined, true);
check(
    'Studio /context WITH X-RP-Client: forge-mcp',
    mode === 'off' ? sForge.status === 403 && sForge.code === 'forge_mcp_disabled' : sForge.status === 200,
    `${sForge.status} ${sForge.code}`
);
const sPlain = await hit('GET', '/api/x_312987_portal/rp_studio/context', undefined, false);
check(
    'Studio /context without the header (Studio itself unaffected)',
    sPlain.status === 200,
    `${sPlain.status} ${sPlain.code}`
);

// The MCP server: startup message and per-call answer.
let stderr = '';
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
const transport = new StdioClientTransport({
    command: 'bun',
    args: ['run', join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts')],
    env,
    stderr: 'pipe',
});
transport.stderr?.on('data', (d) => (stderr += String(d)));
const client = new Client({ name: 'forge-killswitch', version: '0.1.0' });
await client.connect(transport);
for (const tool of ['get_context', 'list_portals']) {
    const res: any = await client.callTool({ name: tool, arguments: {} });
    const text = res.content[0].text as string;
    check(
        `forge-mcp call ${tool}`,
        mode === 'off' ? res.isError && /disabled on this instance/.test(text) : !res.isError,
        text.replace(/\s+/g, ' ').slice(0, 140)
    );
}
await client.close();
const startup = stderr.split('\n').find((l) => /disabled|connected/.test(l)) || '';
check(
    'forge-mcp startup message',
    mode === 'off' ? /disabled on this instance/.test(startup) : /connected to/.test(startup),
    startup.trim()
);
console.log(failures ? `${failures} FAILURE(S)` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
