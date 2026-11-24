#!/usr/bin/env bun
/**
 * Forge F3–F7 acceptance test (.plans/saleswon/plan.md §9.3): side panels, page variants, audiences, the
 * execution log and apply_spec, driven through the real MCP server over stdio like acceptance.ts.
 *
 *   bun run test/acceptance-f.ts          Dry runs of every new tool against sp (writes nothing), plus the
 *                                         read-only get_execution_log and the refusals (409 exists, bad
 *                                         condition, unknown region, unknown criteria).
 *   bun run test/acceptance-f.ts --real   One real write cycle on the draft portal forge-f-test (created
 *                                         from source "empty" when missing): a side panel, a page variant
 *                                         with a placement, criteria, apply_spec twice (the second run must
 *                                         be a no-op) and the execution log. Each write is dry-run first and
 *                                         the real plan is checked against it.
 *
 * Optional: FORGE_TEST_CRITERIA=<user criteria name or sys_id> adds a can/cannot step to the real cycle.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REAL = process.argv.includes('--real');
const SLUG = 'forge-f-test';
const CARD = 'app/hello-card';
const BLOCK = 'app/split';
let failures = 0;

function check(label: string, ok: boolean, detail?: unknown): void {
    if (!ok) failures++;
    console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== undefined ? `\n      ${JSON.stringify(detail).slice(0, 900)}` : ''}`
    );
}

async function connect(): Promise<Client> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    const transport = new StdioClientTransport({
        command: 'bun',
        args: ['run', join(root, 'src', 'index.ts')],
        env,
        stderr: 'inherit',
    });
    const client = new Client({ name: 'forge-acceptance-f', version: '0.2.0' });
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

function short(table: string): string {
    return String(table || '').replace('x_312987_portal_', '');
}

function summarizePlan(label: string, plan: any): void {
    console.log(`  plan ${label}: ${plan.summary}`);
    for (const c of plan.creates || []) console.log(`    + create ${short(c.table)} ${c.display}`);
    for (const u of plan.updates || [])
        console.log(
            `    ~ update ${short(u.table)} ${u.display}: ${Object.keys(u.changes || {}).join(', ') || '(none)'}`
        );
    for (const d of plan.deactivates || []) console.log(`    - deactivate ${short(d.table)} ${d.display}`);
    const unlisted = plan.unlisted || [];
    if (unlisted.length) console.log(`    · ${unlisted.length} unlisted (kept), e.g. ${unlisted[0].display}`);
    for (const w of plan.warnings || []) console.log(`    ! ${w}`);
}

function writes(plan: any): number {
    return (plan.creates || []).length + (plan.updates || []).length + (plan.deactivates || []).length;
}

/** Dry run, then the real write; checks the real plan equals the dry-run plan. */
async function dryThenReal(client: Client, tool: string, args: Record<string, unknown>) {
    const dry = await call(client, tool, { ...args, dryRun: true });
    check(`${tool}: dry run accepted`, dry.ok && dry.data.dryRun === true, dry.data);
    if (dry.ok) summarizePlan(tool, dry.data.plan);
    const real = await call(client, tool, args);
    check(`${tool}: real run accepted`, real.ok && real.data.dryRun === false, real.data);
    if (dry.ok && real.ok) {
        const pick = (p: any) => JSON.stringify([p.creates, p.updates, p.deactivates]);
        check(`${tool}: real plan matches the dry run`, pick(dry.data.plan) === pick(real.data.plan), {
            dry: dry.data.plan,
            real: real.data.plan,
        });
    }
    return { dry, real };
}

function expectError(label: string, r: { ok: boolean; data: any }, status: number | string, text?: RegExp): void {
    const e = (r.data && r.data.error) || {};
    const matches = typeof status === 'number' ? e.status === status : e.code === status;
    check(label, !r.ok && matches && (!text || text.test(String(e.message || ''))), r.data);
}

/* ---------------- Dry runs against sp ---------------- */

async function dryPhase(client: Client): Promise<void> {
    console.log('\n== Dry runs against sp (nothing is written) ==');
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const t of [
        'get_execution_log',
        'create_panel',
        'update_panel',
        'create_variant',
        'update_variant',
        'set_criteria',
        'apply_spec',
    ])
        check(`tool listed: ${t}`, tools.indexOf(t) >= 0);

    const log = await call(client, 'get_execution_log', { limit: 3 });
    check('get_execution_log: own rows', log.ok && Array.isArray(log.data.rows) && !!log.data.user, log.data);
    if (log.ok)
        console.log(
            `  ${log.data.rows.length} row(s) for ${log.data.user}; successes logged: ${log.data.successesLogged}`
        );
    const logSince = await call(client, 'get_execution_log', { since: '1d', level: 'all', limit: 2 });
    check('get_execution_log: since 1d, level all', logSince.ok, logSince.data);
    const badSince = await call(client, 'get_execution_log', { since: 'yesterday' });
    expectError('get_execution_log: bad since refused', badSince, 400);
    const badLevel = await call(client, 'get_execution_log', { level: 'warn' });
    expectError('get_execution_log: unknown level refused by the schema', badLevel, 'invalid_input');

    const portal = await call(client, 'get_portal', { portal: 'sp' });
    check('get_portal sp', portal.ok, portal.data);
    const panels: any[] = portal.ok ? portal.data.panels || [] : [];
    const variants: any[] = portal.ok ? portal.data.variants || [] : [];

    // F3 side panels
    const cp = await call(client, 'create_panel', {
        portal: 'sp',
        key: 'forge-f-dry',
        title: 'Forge F dry',
        icon: 'wrench',
        pages: ['home'],
        body: 'full',
        roles: ['itil', 'no_such_role_forge'],
        dryRun: true,
    });
    check(
        'create_panel dry: one panel create on home',
        cp.ok &&
            cp.data.dryRun === true &&
            cp.data.plan.creates.length === 1 &&
            short(cp.data.plan.creates[0].table) === 'panel' &&
            JSON.stringify(cp.data.plan.creates[0].fields.pages) === '["home"]',
        cp.data
    );
    check(
        'create_panel dry: unknown role warns',
        cp.ok && cp.data.plan.warnings.some((w: string) => /no_such_role_forge/.test(w)),
        cp.data
    );
    if (cp.ok) summarizePlan('create_panel', cp.data.plan);
    if (panels.length) {
        const dup = await call(client, 'create_panel', { portal: 'sp', key: panels[0].key, dryRun: true });
        expectError(`create_panel dry: existing key "${panels[0].key}" refused (409)`, dup, 409);
        const up = await call(client, 'update_panel', {
            panel: `sp:${panels[0].key}`,
            title: `${panels[0].title} (dry)`,
            dryRun: true,
        });
        check(
            'update_panel dry: title change planned',
            up.ok && up.data.plan.updates.length === 1 && !!up.data.plan.updates[0].changes.title,
            up.data
        );
    }

    // F4 page variants
    const cv = await call(client, 'create_variant', {
        page: 'sp:home',
        key: 'forge-f-dry',
        name: 'Forge F dry',
        condition: 'table=incident^sys_id!=-1',
        roles: ['itil'],
        active: true,
        dryRun: true,
    });
    check(
        'create_variant dry: variant create (+ cloned placements)',
        cv.ok && short(cv.data.plan.creates[0].table) === 'page_variant',
        cv.data
    );
    if (cv.ok) summarizePlan('create_variant', cv.data.plan);
    const shadow = await call(client, 'create_variant', {
        page: 'sp:home',
        key: 'forge-f-dry2',
        active: true,
        clone: false,
        dryRun: true,
    });
    check(
        'create_variant dry: a live variant without condition or roles warns (shadows the page)',
        shadow.ok && shadow.data.plan.warnings.some((w: string) => /matches every visitor/.test(w)),
        shadow.data
    );
    const badCond = await call(client, 'create_variant', {
        page: 'sp:home',
        key: 'forge-f-dry3',
        condition: 'table=incident^ORDERBYnumber',
        dryRun: true,
    });
    expectError('create_variant dry: invalid condition refused (shared parser)', badCond, 400, /condition/);
    if (variants.length) {
        const v = variants[0];
        const uv = await call(client, 'update_variant', {
            variant: v.id,
            title: `${v.title || 'x'} (dry)`,
            dryRun: true,
        });
        check('update_variant dry: title change planned', uv.ok && uv.data.plan.updates.length === 1, uv.data);
        const pv = await call(client, 'place_component', {
            portal: 'sp',
            variant: v.id,
            region: 'main',
            component: CARD,
            options: { title: 'Forge F dry' },
            dryRun: true,
        });
        check(
            'place_component dry: into a page variant',
            pv.ok && /page variant/.test(pv.data.plan.summary) && pv.data.plan.creates[0].fields.variant === v.id,
            pv.data
        );
        const both = await call(client, 'place_component', {
            portal: 'sp',
            page: 'sp:home',
            variant: v.id,
            region: 'main',
            component: CARD,
            dryRun: true,
        });
        expectError('place_component dry: page and variant together refused', both, 400);
    } else console.log('  (sp has no page variants: update_variant / place_component { variant } skipped)');

    // F5 audiences
    const sc = await call(client, 'set_criteria', {
        kind: 'page',
        id: 'sp:home',
        roles: ['itil'],
        dryRun: true,
    });
    check(
        'set_criteria dry: page roles change planned',
        sc.ok && sc.data.plan.updates.length === 1 && !!sc.data.plan.updates[0].changes.roles,
        sc.data
    );
    const scBad = await call(client, 'set_criteria', {
        kind: 'page',
        id: 'sp:home',
        can: ['No Such Criteria For Forge'],
        dryRun: true,
    });
    expectError('set_criteria dry: unknown user criteria refused (404)', scBad, 404);
    if (panels.length) {
        const scp = await call(client, 'set_criteria', {
            kind: 'panel',
            id: `sp:${panels[0].key}`,
            roles: [],
            dryRun: true,
        });
        check('set_criteria dry: panel accepted', scp.ok, scp.data);
    }
    const menus: any[] = portal.ok ? portal.data.menus || [] : [];
    const item = menus.length && menus[0].items && menus[0].items[0];
    if (item) {
        const sci = await call(client, 'set_criteria', { kind: 'item', id: item.id, roles: ['itil'], dryRun: true });
        check('set_criteria dry: menu item accepted', sci.ok && sci.data.plan.updates.length <= 1, sci.data);
    }

    // F7 apply_spec
    const spec = {
        portal: 'sp',
        pages: [
            {
                route: 'forge-f-dry',
                name: 'Forge F dry',
                placements: [
                    {
                        key: 'split',
                        component: BLOCK,
                        children: [
                            { key: 'left', component: CARD, region: 'start', options: { title: 'Left' } },
                            { key: 'right', component: CARD, region: 'end', options: { title: 'Right' } },
                        ],
                    },
                ],
                variants: [
                    {
                        key: 'alt',
                        condition: 'mode=alt',
                        placements: [{ key: 'hello', component: CARD, options: { title: 'Alt' } }],
                    },
                ],
            },
        ],
        panels: [
            {
                key: 'forge-f-dry',
                title: 'Forge F dry',
                pages: ['forge-f-dry'],
                placements: [{ key: 'p1', component: CARD }],
            },
        ],
        menus: [
            {
                key: 'forge-f-dry',
                name: 'Forge F dry',
                items: [
                    { label: 'Dry page', page: 'forge-f-dry', icon: 'file' },
                    { label: 'Dry panel', panel: 'forge-f-dry', roles: ['itil'] },
                ],
            },
        ],
    };
    const as = await call(client, 'apply_spec', { spec, dryRun: true });
    const tables = as.ok ? as.data.plan.creates.map((c: any) => short(c.table)) : [];
    const n = (t: string) => tables.filter((x: string) => x === t).length;
    check(
        'apply_spec dry: page, variant, panel, menu, 2 items, 5 placements created',
        as.ok &&
            n('page') === 1 &&
            n('page_variant') === 1 &&
            n('panel') === 1 &&
            n('menu') === 1 &&
            n('menu_item') === 2 &&
            n('placement') === 5,
        as.ok ? tables : as.data
    );
    check(
        'apply_spec dry: the rest of sp is reported as unlisted, never deactivated',
        as.ok && as.data.plan.unlisted.length > 0 && as.data.plan.deactivates.length === 0,
        as.data
    );
    if (as.ok) summarizePlan('apply_spec', as.data.plan);
    const badRegion = await call(client, 'apply_spec', {
        spec: {
            portal: 'sp',
            pages: [{ route: 'forge-f-dry', placements: [{ key: 'x', component: CARD, region: 'nope' }] }],
        },
        dryRun: true,
    });
    expectError('apply_spec dry: unknown region refused', badRegion, 400, /region/);
    const badZone = await call(client, 'apply_spec', {
        spec: {
            portal: 'sp',
            pages: [
                {
                    route: 'forge-f-dry',
                    placements: [
                        { key: 's', component: BLOCK, children: [{ key: 'c', component: CARD, region: 'middle' }] },
                    ],
                },
            ],
        },
        dryRun: true,
    });
    expectError('apply_spec dry: unknown block zone refused', badZone, 400, /zone/);
    const dupKey = await call(client, 'apply_spec', {
        spec: {
            portal: 'sp',
            pages: [
                {
                    route: 'forge-f-dry',
                    placements: [
                        { key: 'a', component: CARD },
                        { key: 'a', component: CARD },
                    ],
                },
            ],
        },
        dryRun: true,
    });
    expectError('apply_spec dry: duplicate placement key refused', dupKey, 400, /twice/);
    const badPage = await call(client, 'apply_spec', {
        spec: { portal: 'sp', panels: [{ key: 'forge-f-dry', pages: ['no-such-page-forge'] }] },
        dryRun: true,
    });
    expectError('apply_spec dry: panel on an unknown page refused', badPage, 400, /no page/);
}

/* ---------------- The real cycle on forge-f-test ---------------- */

async function realPhase(client: Client): Promise<void> {
    console.log(`\n== Real write cycle on the draft portal ${SLUG} ==`);
    let portal = await call(client, 'get_portal', { portal: SLUG });
    if (!portal.ok) {
        await dryThenReal(client, 'create_portal', { name: 'Forge F Test', slug: SLUG, source: { kind: 'empty' } });
        portal = await call(client, 'get_portal', { portal: SLUG });
    }
    check(`${SLUG} exists and is a draft`, portal.ok && portal.data.portal.active === false, portal.data);
    if (!portal.ok) return;
    const routes = (portal.data.pages || []).map((p: any) => p.route);
    console.log(`  pages: ${routes.join(', ') || '(none)'}`);
    const home = routes.indexOf('home') >= 0 ? 'home' : routes[0];
    if (home === undefined) {
        check(`${SLUG} has a page`, false, portal.data.pages);
        return;
    }

    // F3: a side panel
    const hasPanel = (portal.data.panels || []).some((p: any) => p.key === 'tools');
    if (!hasPanel)
        await dryThenReal(client, 'create_panel', {
            portal: SLUG,
            key: 'tools',
            title: 'Tools',
            icon: 'wrench',
            pages: [home],
            body: 'full',
        });
    const up = await dryThenReal(client, 'update_panel', {
        panel: `${SLUG}:tools`,
        title: `Tools ${Date.now() % 1000}`,
    });
    check('update_panel: title updated', up.real.ok && /^Tools /.test(up.real.data.result.title), up.real.data);

    // F4: a page variant with a placement
    const hasVariant = (portal.data.variants || []).some((v: any) => v.key === 'alt');
    if (!hasVariant) {
        const cv = await dryThenReal(client, 'create_variant', {
            page: `${SLUG}:${home}`,
            key: 'alt',
            name: 'Alternative',
            condition: 'view=alt',
            active: true,
        });
        check(
            'create_variant: active with its condition',
            cv.real.ok && cv.real.data.result.active === true && cv.real.data.result.condition === 'view=alt',
            cv.real.data
        );
    }
    await dryThenReal(client, 'update_variant', { variant: `${SLUG}:${home}#alt`, order: 100 + (Date.now() % 50) });
    const pv = await dryThenReal(client, 'place_component', {
        portal: SLUG,
        variant: `${SLUG}:${home}#alt`,
        region: 'main',
        component: CARD,
        options: { title: 'Variant hello', body: 'Placed by acceptance-f' },
    });
    check(
        'place_component: the placement belongs to the variant',
        pv.real.ok && pv.real.data.result.scope === 'variant',
        pv.real.data
    );

    // F5: criteria and roles
    const sc = await dryThenReal(client, 'set_criteria', {
        kind: 'variant',
        id: `${SLUG}:${home}#alt`,
        roles: ['itil'],
    });
    check(
        'set_criteria: variant roles written',
        sc.real.ok && JSON.stringify(sc.real.data.result.roles) === '["itil"]',
        sc.real.data
    );
    await dryThenReal(client, 'set_criteria', { kind: 'variant', id: `${SLUG}:${home}#alt`, roles: [] });
    const crit = process.env.FORGE_TEST_CRITERIA;
    if (crit) {
        const c1 = await dryThenReal(client, 'set_criteria', { kind: 'panel', id: `${SLUG}:tools`, can: [crit] });
        check(
            'set_criteria: panel can list written',
            c1.real.ok && c1.real.data.result.criteria.can.length === 1,
            c1.real.data
        );
        await dryThenReal(client, 'set_criteria', { kind: 'panel', id: `${SLUG}:tools`, can: [] });
    } else console.log('  (FORGE_TEST_CRITERIA not set: can / cannot step skipped)');

    // F7: apply_spec twice; the second run must be a no-op
    const spec = {
        portal: SLUG,
        pages: [
            {
                route: home,
                placements: [
                    {
                        key: 'intro',
                        component: BLOCK,
                        children: [
                            { key: 'intro-left', component: CARD, region: 'start', options: { title: 'Left' } },
                            { key: 'intro-right', component: CARD, region: 'end', options: { title: 'Right' } },
                        ],
                    },
                ],
            },
            {
                route: 'spec-page',
                name: 'Spec page',
                title: 'Spec page',
                placements: [{ key: 'hello', component: CARD, options: { title: 'From a spec' } }],
                variants: [
                    {
                        key: 'v1',
                        name: 'Spec variant',
                        condition: 'mode=v1',
                        placements: [{ key: 'hello', component: CARD, options: { title: 'Spec variant' } }],
                    },
                ],
            },
        ],
        panels: [
            {
                key: 'tools',
                placements: [{ key: 'tool-hello', component: CARD, options: { title: 'Tool' } }],
            },
        ],
        menus: [
            {
                key: 'primary',
                items: [
                    { label: 'Home', page: home, icon: 'house' },
                    { label: 'Spec page', page: 'spec-page', icon: 'file-text' },
                    { label: 'Tools', panel: 'tools', icon: 'wrench' },
                ],
            },
        ],
    };
    const first = await dryThenReal(client, 'apply_spec', { spec });
    check(
        'apply_spec #1: wrote in one run',
        first.real.ok && first.real.data.result && typeof first.real.data.result.changed === 'number',
        first.real.data
    );
    const again = await call(client, 'apply_spec', { spec, dryRun: true });
    check(
        'apply_spec #2 dry: nothing to change',
        again.ok && writes(again.data.plan) === 0,
        again.ok ? again.data.plan : again.data
    );
    if (again.ok) summarizePlan('apply_spec #2', again.data.plan);
    const second = await call(client, 'apply_spec', { spec });
    check(
        'apply_spec #2 real: no-op (changed 0)',
        second.ok && writes(second.data.plan) === 0 && second.data.result.changed === 0,
        second.data
    );

    // F6: the execution log
    const log = await call(client, 'get_execution_log', { portal: SLUG, level: 'all', since: '1d', limit: 5 });
    check('get_execution_log: portal filter', log.ok && Array.isArray(log.data.rows), log.data);
    if (log.ok) console.log(`  ${log.data.rows.length} row(s) for ${SLUG} today; ${log.data.note || ''}`);

    const after = await call(client, 'get_portal', { portal: SLUG });
    if (after.ok)
        console.log(
            `  ${SLUG}: ${after.data.pages.length} page(s), ${after.data.panels.length} panel(s), ${after.data.variants.length} variant(s), ${after.data.menus.length} menu(s)`
        );
}

async function main(): Promise<void> {
    const client = await connect();
    const ctx = await call(client, 'get_context');
    check('get_context', ctx.ok && !!ctx.data.user, ctx.data);
    if (ctx.ok)
        console.log(
            `  user ${ctx.data.user} · design=${ctx.data.capabilities?.design} · current app ${ctx.data.scope?.currentApp?.scope || '?'}`
        );
    try {
        if (REAL) await realPhase(client);
        else await dryPhase(client);
    } finally {
        await client.close();
    }
    console.log(`\n${failures ? `${failures} FAILED` : 'All checks passed'}`);
    process.exit(failures ? 1 : 0);
}

await main();
