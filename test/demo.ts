#!/usr/bin/env bun
/**
 * End-to-end demo build over stdio (basic auth from .env), the way Claude Code drives Forge:
 * draft portal "forge-demo" + widget "forgedemo/open-incidents" (the signed-in user's open incidents) on its
 * home page + a primary menu, every write dry-run first. Re-runnable: existing records are reused.
 * Leaves everything in place (the portal stays an inactive draft).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'forge-demo';
const UID = 'forgedemo/open-incidents';
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
const transport = new StdioClientTransport({
    command: 'bun',
    args: ['run', join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts')],
    env,
    stderr: 'inherit',
});
const client = new Client({ name: 'forge-demo', version: '0.1.0' });
await client.connect(transport);

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; data: any }> {
    const res: any = await client.callTool({ name, arguments: args });
    const text = String(res.content?.[0]?.text ?? '');
    let data: any = text;
    try {
        data = JSON.parse(text);
    } catch {
        // keep text
    }
    const brief = JSON.stringify(data).slice(0, 220);
    console.log(`${res.isError ? '✗' : '✓'} ${name}${args.dryRun ? ' (dry run)' : ''}  ${brief}`);
    return { ok: !res.isError, data };
}

/** Dry run, show the plan, then the real write. */
async function write(name: string, args: Record<string, unknown>) {
    const dry = await call(name, { ...args, dryRun: true });
    if (!dry.ok) return dry;
    const plan = dry.data.plan;
    console.log(`    plan: ${plan.summary}`);
    if (plan.compile)
        console.log(`    compile: ${plan.compile.ok ? 'ok' : JSON.stringify(plan.compile.diagnostics.errors)}`);
    for (const w of plan.warnings || []) console.log(`    ! ${w}`);
    return call(name, args);
}

const MAIN = `import { useTableQuery, useUser, Link } from '@portal/runtime';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from 'components:card';
import { Badge } from 'components:badge';
import { Skeleton } from 'components:skeleton';
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from 'components:empty';

type Options = { title?: string; limit?: number; recordRoute?: string };
type Props = { options?: Options };
type Row = Record<string, string>;

const PRIORITY: Record<string, 'destructive' | 'default' | 'secondary' | 'outline'> = {
    '1': 'destructive',
    '2': 'default',
    '3': 'secondary',
};

/** The signed-in user's open incidents (caller = me, active), newest first, live-updating. */
export default function OpenIncidents({ options = {} }: Props) {
    const user = useUser();
    const limit = options.limit || 10;
    const { data, isLoading, error } = useTableQuery('incident', {
        query: \`active=true^caller_id=\${user.sysId}\`,
        fields: ['sys_id', 'number', 'short_description', 'priority', 'state', 'sys_updated_on'],
        orderBy: '-sys_updated_on',
        limit,
        displayValue: true,
        live: true,
    });
    const rows = (data || []) as Row[];

    return (
        <Card>
            <CardHeader>
                <CardTitle>{options.title || 'My open incidents'}</CardTitle>
                <CardDescription>{isLoading ? 'Loading…' : \`\${rows.length} open\`}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
                {error ? <p className="text-sm text-destructive">{String((error as Error).message || error)}</p> : null}
                {isLoading ? (
                    [0, 1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)
                ) : rows.length === 0 ? (
                    <Empty>
                        <EmptyHeader>
                            <EmptyTitle>No open incidents</EmptyTitle>
                            <EmptyDescription>Incidents you raise show up here.</EmptyDescription>
                        </EmptyHeader>
                    </Empty>
                ) : (
                    <ul className="divide-y divide-border">
                        {rows.map((row) => {
                            const body = (
                                <div className="flex items-start justify-between gap-3 py-2">
                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-medium">{row.short_description || row.number}</p>
                                        <p className="text-xs text-muted-foreground">
                                            {row.number} · {row.state}
                                        </p>
                                    </div>
                                    <Badge variant={PRIORITY[String(row.priority).charAt(0)] || 'outline'}>{row.priority}</Badge>
                                </div>
                            );
                            return (
                                <li key={row.sys_id}>
                                    {options.recordRoute ? (
                                        <Link to={options.recordRoute.replace(':id', row.sys_id)} recordId={row.sys_id}>
                                            {body}
                                        </Link>
                                    ) : (
                                        body
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                )}
            </CardContent>
        </Card>
    );
}
`;

const SCHEMA = JSON.stringify(
    {
        type: 'object',
        properties: {
            title: { type: 'string', title: 'Title' },
            limit: { type: 'integer', title: 'Rows', minimum: 1, maximum: 50 },
            recordRoute: { type: 'string', title: 'Record page route', description: 'e.g. incident/:id (optional)' },
        },
    },
    null,
    4
);
const DEFAULTS = JSON.stringify({ title: 'My open incidents', limit: 10 }, null, 4);

console.log('== explore ==');
await call('get_context');
await call('list_components', { query: 'incident', limit: 5 });
await call('describe_table', { table: 'incident' });
await call('lookup_api', { symbol: 'useTableQuery' });
await call('lookup_api', { symbol: 'components:empty' });
await call('list_portals');

console.log('\n== build ==');
const portal = await call('get_portal', { portal: SLUG });
if (!portal.ok) await write('create_portal', { name: 'Forge Demo', slug: SLUG });
const comp = await call('describe_component', { component: UID });
if (!comp.ok)
    await write('create_component', {
        name: 'Open Incidents',
        kind: 'widget',
        key: 'open-incidents',
        namespace: 'forgedemo',
        description: "The signed-in user's open incidents, live-updating.",
    });
const files = await write('write_component_files', {
    component: UID,
    files: [
        { path: 'main.tsx', content: MAIN },
        { path: 'options.schema.json', content: SCHEMA },
        { path: 'options.defaults.json', content: DEFAULTS },
    ],
});
if (files.ok && files.data.result && !files.data.result.ok)
    console.log('    compile errors:', JSON.stringify(files.data.result.diagnostics));
const page = await call('get_page', { page: `${SLUG}:home` });
if (!page.ok) await write('create_page', { portal: SLUG, route: 'home', name: 'Home', contentWidth: '5xl' });
await write('update_portal', { portal: SLUG, homePage: 'home' });
const placed = page.ok
    ? Object.values(page.data.placements || {})
          .flat()
          .some((p: any) => p.active && p.component.uniqueId === UID)
    : false;
if (!placed)
    await write('place_component', {
        portal: SLUG,
        page: `${SLUG}:home`,
        region: 'main',
        component: UID,
        options: { title: 'My open incidents', limit: 8 },
    });
await write('set_menu', {
    portal: SLUG,
    key: 'primary',
    name: 'Primary',
    items: [{ label: 'Home', page: 'home', icon: 'house' }],
});
const preview = await call('get_preview', { page: `${SLUG}:home` });
console.log('\n' + JSON.stringify(preview.data, null, 2));
await client.close();
