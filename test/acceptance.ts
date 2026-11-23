#!/usr/bin/env bun
/**
 * Forge MCP acceptance test: drives the real MCP server over stdio, as an MCP client would, against the
 * configured instance (env / .env, same as the server).
 *
 *   Phase 1 (dry run): the independent first writes (portal, component, theme) are dry-run only, and the
 *            plans are printed. Nothing is written.
 *   Phase 2 (real):   each write is dry-run immediately before it runs for real, and the real result is
 *            checked against the plan (same records, same compile outcome).
 *   Phase 3:         FORGE_DRY_RUN=1 forces a dry run even when a write asks for a real one.
 *   Cleanup:         placements, pages and menu items are deactivated through MCP; the test component is
 *            deactivated through the Studio API. The draft portal stays inactive.
 *
 * Records it creates: portal "forge-test" (inactive), component "forgetest/forge-test-card", page
 * forge-test:home, one placement, menu forge-test:primary with one item. Re-runs reuse them where they exist.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { ForgeClient } from '../src/client.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = 'forge-test';
const COMPONENT = 'forgetest/forge-test-card';
let failures = 0;

function check(label: string, ok: boolean, detail?: unknown): void {
    if (!ok) failures++;
    console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== undefined ? `\n      ${JSON.stringify(detail).slice(0, 600)}` : ''}`
    );
}

async function connect(extraEnv: Record<string, string> = {}): Promise<Client> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    const transport = new StdioClientTransport({
        command: 'bun',
        args: ['run', join(root, 'src', 'index.ts')],
        env: { ...env, ...extraEnv },
        stderr: 'inherit',
    });
    const client = new Client({ name: 'forge-acceptance', version: '0.1.0' });
    await client.connect(transport);
    return client;
}

async function call(
    client: Client,
    name: string,
    args: Record<string, unknown> = {}
): Promise<{ ok: boolean; data: any }> {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content && res.content[0] && res.content[0].text;
    let data: any = text;
    try {
        data = JSON.parse(text);
    } catch {
        // keep the text
    }
    return { ok: !res.isError, data };
}

function summarizePlan(label: string, plan: any): void {
    console.log(`  plan ${label}: ${plan.summary}`);
    for (const c of plan.creates || [])
        console.log(`    + create ${c.table.replace('x_312987_portal_', '')} ${c.display}`);
    for (const u of plan.updates || [])
        console.log(
            `    ~ update ${u.table.replace('x_312987_portal_', '')} ${u.display}: ${Object.keys(u.changes).join(', ') || '(no change)'}`
        );
    for (const d of plan.deactivates || [])
        console.log(`    - deactivate ${d.table.replace('x_312987_portal_', '')} ${d.display}`);
    for (const f of plan.files || [])
        if (f.change !== 'unchanged') console.log(`    ± ${f.path} ${f.change} +${f.linesAdded} -${f.linesRemoved}`);
    if (plan.compile)
        console.log(
            `    compile: ${plan.compile.ok ? 'ok' : `${plan.compile.diagnostics.errors.length} error(s): ${plan.compile.diagnostics.errors.map((e: any) => e.message).join(' | ')}`}`
        );
    for (const w of plan.warnings || []) console.log(`    ! ${w}`);
}

/** Dry run, then the real write; returns both. */
async function dryThenReal(client: Client, tool: string, args: Record<string, unknown>) {
    const dry = await call(client, tool, { ...args, dryRun: true });
    check(`${tool}: dry run accepted`, dry.ok && dry.data.dryRun === true, dry.data);
    if (dry.ok) summarizePlan(tool, dry.data.plan);
    const real = await call(client, tool, args);
    check(`${tool}: real run accepted`, real.ok && real.data.dryRun === false, real.data);
    if (dry.ok && real.ok) {
        const a = dry.data.plan;
        const b = real.data.plan;
        check(
            `${tool}: real plan matches the dry-run plan`,
            JSON.stringify([
                a.creates,
                a.updates,
                a.deactivates,
                (a.files || []).map((f: any) => [f.path, f.change, f.linesAdded, f.linesRemoved]),
            ]) ===
                JSON.stringify([
                    b.creates,
                    b.updates,
                    b.deactivates,
                    (b.files || []).map((f: any) => [f.path, f.change, f.linesAdded, f.linesRemoved]),
                ]),
            { dry: a, real: b }
        );
    }
    return { dry, real };
}

const BAD_MAIN = `import { Card, CardHeader, CardTitle, CardContent } from 'components:card';
import { Icon } from 'components:icon';

type Props = { options?: { title?: string; body?: string } };

/** Forge acceptance test card. */
export default function ForgeTestCard({ options = {} }: Props) {
    return (
        <Card>
            <CardHeader>
                <CardTitle>{options.title || 'Forge test'}</CardTitle>
            </CardHeader>
            <CardContent>
                <Icon name="sparkles" />
                <p className="text-sm text-muted-foreground">{options.body || }</p>
            </CardContent>
        </Card>
    );
}
`;

const SCHEMA = JSON.stringify(
    {
        type: 'object',
        properties: { title: { type: 'string', title: 'Title' }, body: { type: 'string', title: 'Body' } },
    },
    null,
    4
);

/** The Studio API's save (no Forge tool deactivates a component); sends the forge-mcp header too. */
function studioSave(id: string, revision: number, meta: Record<string, unknown>): Promise<Response> {
    const rest = new ForgeClient(loadConfig());
    return fetch(`${loadConfig().instance}/api/x_312987_portal/rp_studio/components/${id}/save`, {
        method: 'POST',
        headers: (rest as any).headers(true),
        body: JSON.stringify({ expectedRevision: revision, files: [], meta }),
    });
}

async function main(): Promise<void> {
    const client = await connect();
    const tools = await client.listTools();
    check('tools listed', tools.tools.length >= 25, tools.tools.length);
    const ctx = await call(client, 'get_context');
    check('get_context', ctx.ok && !!ctx.data.user, ctx.data);
    console.log(
        `  user ${ctx.data.user} · author=${ctx.data.capabilities?.author} design=${ctx.data.capabilities?.design} · inScope=${ctx.data.scope?.inScope}`
    );

    // Reads
    const comps = await call(client, 'list_components', { query: 'card', limit: 5 });
    check('list_components', comps.ok && Array.isArray(comps.data), comps.data);
    const docs = await call(client, 'search_docs', { query: 'useTableQuery', limit: 3 });
    check('search_docs', docs.ok && docs.data.length > 0, docs.data);
    const api = await call(client, 'lookup_api', { symbol: 'components:card' });
    check('lookup_api', api.ok && api.data.matches.length > 0, api.data);
    const table = await call(client, 'describe_table', { table: 'incident' });
    check('describe_table incident', table.ok && table.data.fields.length > 10, table.data);
    const icons = await call(client, 'search_icons', { query: 'house', limit: 3 });
    check('search_icons', icons.ok, icons.data);

    // Phase 1: dry runs of the independent first writes
    console.log('\n== Phase 1: dry run only ==');
    const existingPortal = await call(client, 'get_portal', { portal: SLUG });
    const existingComponent = await call(client, 'describe_component', { component: COMPONENT });
    if (!existingPortal.ok) {
        const p = await call(client, 'create_portal', { name: 'Forge Test', slug: SLUG, dryRun: true });
        check(
            'create_portal dry run: draft (inactive)',
            p.ok && p.data.plan.creates[0].fields.active === false,
            p.data
        );
        if (p.ok) summarizePlan('create_portal', p.data.plan);
    }
    // starter 'basic' (dry run only; never written): the plan copies the template's chrome, menus, panels and
    // pages; starterPages false leaves pages (and the page-scoped panels and page menu items) out.
    {
        const s = await call(client, 'create_portal', {
            name: 'Forge Starter Dry',
            slug: 'forge-starter-dry',
            starter: 'basic',
            dryRun: true,
        });
        const tables = (s.ok ? s.data.plan.creates : []).map((c: any) => c.table);
        const n = (t: string) => tables.filter((x: string) => x === 'x_312987_portal_' + t).length;
        check(
            "create_portal starter 'basic' dry run: pages, panels, menus, items, placements",
            s.ok && s.data.dryRun === true && n('page') > 0 && n('panel') > 0 && n('menu') > 0 && n('placement') > 0,
            s.data
        );
        if (s.ok) summarizePlan('create_portal starter', s.data.plan);
        const bare = await call(client, 'create_portal', {
            name: 'Forge Starter Dry',
            slug: 'forge-starter-dry',
            starter: 'basic',
            starterPages: false,
            dryRun: true,
        });
        const bareCreates = bare.ok ? bare.data.plan.creates : [];
        const barePages = bareCreates.filter((c: any) => c.table === 'x_312987_portal_page');
        check(
            'create_portal starterPages false: only an empty Home page, chrome still copied',
            bare.ok &&
                barePages.length === 1 &&
                /empty, home page/.test(barePages[0].display) &&
                bareCreates.some((c: any) => c.table === 'x_312987_portal_placement'),
            bare.data
        );
    }
    // The New portal wizard's sources (.plans/new-portal-wizard.md, P6 Forge parity). Dry runs only.
    {
        const tablesOf = (r: any) => (r.ok ? r.data.plan.creates : []).map((c: any) => c.table);
        const count = (r: any, t: string) => tablesOf(r).filter((x: string) => x === 'x_312987_portal_' + t).length;
        const copy = await call(client, 'create_portal', {
            name: 'Forge Copy Dry',
            slug: 'forge-copy-dry',
            source: { kind: 'portal', portal: 'app' },
            dryRun: true,
        });
        check(
            "create_portal source 'portal' (app), pages off: one empty Home page, chrome and menus copied",
            copy.ok &&
                count(copy, 'page') === 1 &&
                count(copy, 'placement') > 0 &&
                count(copy, 'menu') > 0 &&
                copy.data.plan.creates[0].fields.active === false,
            copy.data
        );
        const picked = await call(client, 'create_portal', {
            name: 'Forge Pick Dry',
            slug: 'forge-pick-dry',
            source: { kind: 'template', portal: 'starter' },
            include: { pages: ['home', 'list'], menusOff: ['footer'] },
            homePage: 'list',
            roles: ['itil'],
            dryRun: true,
        });
        const pickedMenus = (picked.ok ? picked.data.plan.creates : [])
            .filter((c: any) => c.table === 'x_312987_portal_menu')
            .map((c: any) => c.display);
        check(
            'create_portal include: 2 of the template pages, footer menu left out, roles set',
            picked.ok &&
                count(picked, 'page') === 2 &&
                !pickedMenus.some((d: string) => / footer$/.test(d)) &&
                picked.data.plan.creates[0].fields.roles === 'itil',
            picked.data
        );
        if (picked.ok) summarizePlan('create_portal include', picked.data.plan);
        const empty = await call(client, 'create_portal', {
            name: 'Forge Empty Dry',
            slug: 'forge-empty-dry',
            source: { kind: 'empty' },
            dryRun: true,
        });
        check(
            "create_portal source 'empty': one Home page and three menus, no widgets",
            empty.ok && count(empty, 'page') === 1 && count(empty, 'menu') === 3 && count(empty, 'placement') === 0,
            empty.data
        );
        const notTemplate = await call(client, 'create_portal', {
            name: 'Forge Bad Dry',
            slug: 'forge-bad-dry',
            source: { kind: 'template', portal: 'crm' },
            dryRun: true,
        });
        check(
            "create_portal source 'template' with a non-template portal is refused",
            !notTemplate.ok,
            notTemplate.data
        );
        const badRoute = await call(client, 'create_portal', {
            name: 'Forge Bad Dry',
            slug: 'forge-bad-dry',
            source: { kind: 'template' },
            include: { pages: ['no-such-page'] },
            dryRun: true,
        });
        check('create_portal include.pages with an unknown route is refused', !badRoute.ok, badRoute.data);
    }
    if (!existingComponent.ok) {
        const c = await call(client, 'create_component', {
            name: 'Forge Test Card',
            kind: 'widget',
            key: 'forge-test-card',
            namespace: 'forgetest',
            dryRun: true,
        });
        check('create_component dry run', c.ok && c.data.plan.creates[0].display === COMPONENT, c.data);
        if (c.ok) summarizePlan('create_component', c.data.plan);
    }
    const themes = await call(client, 'list_themes');
    const someTheme = themes.ok && themes.data[0];
    if (someTheme) {
        const t = await call(client, 'update_theme', {
            theme: someTheme.key,
            stylesheet: '/* forge dry run */',
            dryRun: true,
        });
        check(
            'update_theme dry run (never written)',
            t.ok && t.data.dryRun === true && t.data.plan.files.length === 1,
            t.data
        );
    }

    // Phase 2: real, each write dry-run first
    console.log('\n== Phase 2: dry run, then real ==');
    if (!existingPortal.ok) {
        const { real } = await dryThenReal(client, 'create_portal', { name: 'Forge Test', slug: SLUG });
        check('portal created inactive', real.ok && real.data.result.active === false, real.data);
    }
    if (existingComponent.ok && existingComponent.data.active === false) {
        const r = await studioSave(existingComponent.data.id, existingComponent.data.revision, { active: true });
        check('re-run: test component reactivated (Studio API)', r.ok, r.status);
    }
    if (!existingComponent.ok) {
        await dryThenReal(client, 'create_component', {
            name: 'Forge Test Card',
            kind: 'widget',
            key: 'forge-test-card',
            namespace: 'forgetest',
            description: 'Forge MCP acceptance test card',
        });
    }
    // A write with a compile error: the dry run must predict the failure, the real run must match it.
    const bad = await dryThenReal(client, 'write_component_files', {
        component: COMPONENT,
        files: [
            { path: 'main.tsx', content: BAD_MAIN },
            { path: 'options.schema.json', content: SCHEMA },
        ],
    });
    check(
        'dry run predicted the compile error',
        bad.dry.ok && bad.dry.data.plan.compile && bad.dry.data.plan.compile.ok === false,
        bad.dry.data.plan?.compile
    );
    check('real run reports the compile error', bad.real.ok && bad.real.data.result.ok === false, bad.real.data.result);
    // The fix.
    const fix = await dryThenReal(client, 'edit_component_file', {
        component: COMPONENT,
        path: 'main.tsx',
        edits: [{ oldText: '{options.body || }', newText: "{options.body || 'Built through Forge MCP.'}" }],
    });
    check(
        'dry run predicted a clean compile',
        fix.dry.ok && fix.dry.data.plan.compile && fix.dry.data.plan.compile.ok === true,
        fix.dry.data.plan?.compile
    );
    check('real compile ok', fix.real.ok && fix.real.data.result.ok === true, fix.real.data.result);

    const page = await call(client, 'get_page', { page: `${SLUG}:home` });
    if (!page.ok) await dryThenReal(client, 'create_page', { portal: SLUG, route: 'home', name: 'Home' });
    else await dryThenReal(client, 'update_page', { page: `${SLUG}:home`, active: true });
    await dryThenReal(client, 'update_portal', { portal: SLUG, homePage: 'home' });
    const placed = await dryThenReal(client, 'place_component', {
        portal: SLUG,
        page: `${SLUG}:home`,
        region: 'main',
        component: COMPONENT,
        options: { title: 'Hello from Forge', body: 'Placed by the acceptance test.' },
        index: 0,
    });
    const placementId = placed.real.ok ? placed.real.data.result.id : '';
    check('placement created', !!placementId, placed.real.data);
    await dryThenReal(client, 'set_menu', {
        portal: SLUG,
        key: 'primary',
        name: 'Primary',
        items: [{ label: 'Home', page: 'home', icon: 'house' }],
    });
    const preview = await call(client, 'get_preview', { page: `${SLUG}:home` });
    check(
        'get_preview: draft portal, placed component built',
        preview.ok &&
            preview.data.active === false &&
            preview.data.placements.some((p: any) => p.component === COMPONENT && p.build && p.build.state === 'ready'),
        preview.data
    );
    console.log(`  studio: ${preview.data.studioUrl}`);
    await client.close();

    // Phase 3: forced dry run
    console.log('\n== Phase 3: FORGE_DRY_RUN=1 ==');
    const forced = await connect({ FORGE_DRY_RUN: '1' });
    const before = await call(forced, 'get_page', { page: `${SLUG}:home` });
    const f = await call(forced, 'update_page', { page: `${SLUG}:home`, title: 'Should not be saved' });
    const after = await call(forced, 'get_page', { page: `${SLUG}:home` });
    check(
        'forced dry run: flagged and not written',
        f.ok &&
            f.data.forcedDryRun === true &&
            f.data.dryRun === true &&
            JSON.stringify(before.data.page) === JSON.stringify(after.data.page),
        { f: f.data, before: before.data.page, after: after.data.page }
    );

    // Cleanup through MCP (deactivate only)
    console.log('\n== Cleanup ==');
    if (placementId) {
        const d = await call(forced, 'remove_placement', { placement: placementId });
        check('forced dry run: remove_placement only planned', d.ok && d.data.forcedDryRun === true, d.data);
    }
    await forced.close();
    const cleaner = await connect();
    const allPlacements = await call(cleaner, 'get_page', { page: `${SLUG}:home` });
    for (const region of Object.keys((allPlacements.data && allPlacements.data.placements) || {})) {
        for (const pl of allPlacements.data.placements[region]) {
            if (pl.active)
                check(`remove_placement ${pl.id}`, (await call(cleaner, 'remove_placement', { placement: pl.id })).ok);
        }
    }
    check(
        'set_menu [] deactivates the items',
        (await call(cleaner, 'set_menu', { portal: SLUG, key: 'primary', items: [] })).ok
    );
    check('update_page active:false', (await call(cleaner, 'update_page', { page: `${SLUG}:home`, active: false })).ok);
    await cleaner.close();
    // The component: deactivated through the Studio API (no MCP tool deactivates components).
    const comp: any = await new ForgeClient(loadConfig()).get('/component', { ref: COMPONENT });
    const res = await studioSave(comp.id, comp.revision, { active: false });
    check('component deactivated (Studio API, with the forge-mcp header)', res.ok, res.status);

    console.log(`\n${failures ? `${failures} FAILURE(S)` : 'ALL PASSED'}`);
    process.exit(failures ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
