#!/usr/bin/env bun
/**
 * Offline schema test: every tool schema compiles; create_portal accepts the fields the instance supports (app,
 * updateSet, generated theme tokens, a theme copy, chrome, access, include.menus, requestId, planHash) and refuses
 * unknown fields and bad shapes; the agent guides are listed for the MCP resources.
 *
 *   bun run test:schema
 */
import Ajv from 'ajv';
import { TOOLS, compactReport, docHeading, optionWords, rankDocHits } from '#src/tools.ts';
import { ALWAYS_LOAD_IN_FORGE, serverInstructions } from '#src/server.ts';
import { listGuides, readGuide } from '@quixomatic/rpf-core/guides.ts';

let failures = 0;
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail).slice(0, 600)}`);
}

const ajv = new Ajv({ allErrors: true, strict: false });
const compiled = new Map<string, (d: unknown) => boolean>();
for (const t of TOOLS) {
    try {
        compiled.set(t.name, ajv.compile(t.inputSchema) as (d: unknown) => boolean);
    } catch (e) {
        ok(`${t.name}: schema compiles`, false, String(e));
    }
}
ok(`every tool schema compiles (${TOOLS.length})`, compiled.size === TOOLS.length);

const cp = compiled.get('create_portal')!;
const valid = (label: string, args: unknown) => ok(`create_portal accepts ${label}`, cp(args), (cp as any).errors);
const invalid = (label: string, args: unknown) => ok(`create_portal refuses ${label}`, !cp(args));
const base = { name: 'HR Portal', slug: 'hr', dryRun: true };

valid('the basics', base);
valid('app + updateSet', { ...base, app: 'x_acme_hr', updateSet: 'HR Portal (React Portal)' });
valid('a theme key', { ...base, theme: 'ocean-breeze' });
valid('generated theme tokens', {
    ...base,
    theme: {
        tokens: { light: { primary: 'oklch(0.55 0.2 260)' }, dark: { primary: 'oklch(0.7 0.15 260)' } },
        name: 'HR theme',
        brand: '#2563eb',
    },
});
valid('a theme copy', { ...base, theme: { ref: 'ocean-breeze', copy: true, name: 'HR theme' } });
valid('themeCopy + themeName', { ...base, themeCopy: true, themeName: 'HR theme' });
valid('chrome', { ...base, chrome: { footer: { text: '© Acme' }, sidebar: { collapsed: false } } });
valid('access', {
    ...base,
    access: { roles: ['x_acme_hr.user'], can: ['Employees'], cannot: ['0123456789abcdef0123456789abcdef'] },
});
valid('include.menus edits', {
    ...base,
    source: { kind: 'template' },
    include: { menus: { footer: false, primary: { drop: ['Help'], rename: { Home: 'Start' } } } },
});
valid('requestId + planHash', { ...base, dryRun: false, requestId: 'a6c1-42', planHash: '0123456789abcdef' });
valid('an empty source', { ...base, source: { kind: 'empty' } });

invalid('an unknown field', { ...base, publish: true });
invalid('a bad slug', { ...base, slug: 'HR Portal' });
invalid('tokens without the tokens object', { ...base, theme: { name: 'x' } });
invalid('a copy without ref', { ...base, theme: { copy: true } });
invalid('include.menus set to true', { ...base, include: { menus: { footer: true } } });
invalid('an unknown include.menus key', { ...base, include: { menus: { primary: { hide: ['x'] } } } });
invalid('an unknown chrome part', { ...base, chrome: { header: {} } });
invalid('an unknown access field', { ...base, access: { everyone: true } });
invalid('a non-string updateSet', { ...base, updateSet: 42 });

const cpTool = TOOLS.find((t) => t.name === 'create_portal')!;
const appProp = (cpTool.inputSchema.properties as any).app;
ok(
    'create_portal keeps its own app description (switched for the request, picker restored)',
    appProp && /restores the user's picker/.test(appProp.description),
    appProp
);
ok(
    'other writes still get the generic app field',
    /wrong_scope/.test((TOOLS.find((t) => t.name === 'update_portal')!.inputSchema.properties as any).app.description)
);

// read_doc takes a heading as its own headings list prints it.
ok('read_doc: leading #s are stripped', docHeading('## Layout options') === 'Layout options');
ok('read_doc: plain headings pass through', docHeading('Layout options') === 'Layout options');
ok('read_doc: no heading stays none', docHeading(undefined) === undefined && docHeading('##') === undefined);

// search_docs: template docs drop out, the option-words search fills the last rows (real rows, 2026-11-28 review).
ok('search_docs: camelCase names spelled as words', optionWords('page subtitle layoutOptions') === 'layout options');
ok('search_docs: no option names, no second search', optionWords('page subtitle') === '');
{
    const row = (path: string, score: number, collection = 'react-portal') => ({
        path,
        score,
        collection,
        title: path,
    });
    const main = [
        row('tpl/getting-started/first-page', 16, 'template-docs'),
        row('ref/app/docs-page', 12, 'reference'),
        row('concepts/page-variants', 12),
        row('primitives/home-and-search', 12),
        row('concepts/pages-and-routes', 12),
        row('studio/page-designer', 10),
        row('runtime-api/page-tabs', 9),
        row('concepts/page-tabs', 9),
        row('api/app/docs-page', 8, 'api-manifest'),
    ];
    const extra = [
        row('ref/app/docs-layout', 16, 'reference'),
        row('concepts/layouts', 16),
        row('concepts/page-tabs', 9),
    ];
    const got = rankDocHits(main, extra, undefined, 8).map((r) => r.path);
    ok('search_docs: template docs dropped by default', !got.includes('tpl/getting-started/first-page'), got);
    ok('search_docs: the page owning the option is listed (guide first)', got[5] === 'concepts/layouts', got);
    ok('search_docs: the limit holds', got.length === 8, got);
    ok(
        'search_docs: a collection keeps template docs',
        rankDocHits(main, [], 'template-docs', 3)[0]!.path === 'tpl/getting-started/first-page'
    );
}

// dev_open / dev_act: counts and failures by default; dev_eval and dev_inspect name the shadow roots.
{
    const report = {
        url: 'u',
        serverLog: [
            { kind: 'initialize', status: 200 },
            { kind: 'execute', status: 200 },
            { kind: 'execute', status: 500, target: 'x' },
        ],
        amb: {
            state: { connection: 'open' },
            channels: [
                { channel: '/rw/a', status: 'subscribed' },
                { channel: '/rw/b', status: 'pending' },
            ],
        },
    };
    const c = compactReport(report);
    ok(
        'dev reports: server calls as counts plus failures',
        c.serverLog.calls === 3 &&
            c.serverLog.ok === 2 &&
            c.serverLog.failed.length === 1 &&
            c.serverLog.kinds.execute === 2,
        c
    );
    ok(
        'dev reports: record watch as a count plus odd channels',
        c.amb.channels === 2 && c.amb.connection === 'open' && c.amb.notSubscribed[0].channel === '/rw/b',
        c
    );
    ok('dev reports: summarizing twice changes nothing', JSON.stringify(compactReport(c)) === JSON.stringify(c));
    const props = (n: string) => (TOOLS.find((t) => t.name === n)!.inputSchema.properties as any) || {};
    ok('dev_open and dev_act take verbose', !!props('dev_open').verbose && !!props('dev_act').verbose);
    ok('dev_inspect takes find', props('dev_inspect').find?.type === 'string');
    ok(
        'dev_eval says the portal is in shadow roots',
        /shadow roots/.test(TOOLS.find((t) => t.name === 'dev_eval')!.description)
    );
}

// The Forge app's sessions get instructions without the remote-authoring workflow.
ok(
    'instructions: the default says "orientation first" (it replaced "get_context first")',
    /orientation first/.test(serverInstructions(false)) && !/get_context first/.test(serverInstructions(false))
);
ok(
    'instructions: Forge sessions drop it (the orientation is already in their system prompt)',
    !/orientation first/.test(serverInstructions(false, true)) &&
        /already holds the orientation/.test(serverInstructions(false, true)) &&
        serverInstructions(false, true).length < 700
);
ok(
    'the knowledge tools work offline; scaffold_component is a local write with a workspace',
    ['orientation', 'examples', 'scaffold_component'].every((n) => TOOLS.find((t) => t.name === n)?.offline) &&
        !!TOOLS.find((t) => t.name === 'scaffold_component')?.localWrite &&
        (TOOLS.find((t) => t.name === 'scaffold_component')!.inputSchema.required as string[]).includes('workspace')
);
ok(
    'the tools loaded up front in Forge sessions exist',
    ALWAYS_LOAD_IN_FORGE.every((n) => TOOLS.some((t) => t.name === n))
);
ok('instructions: FORGE_DRY_RUN is said in both', /FORGE_DRY_RUN/.test(serverInstructions(true, true)));

// B3 discovery tools: listed, read-only, instance tools (not offline), schemas accept and refuse the right shapes.
{
    const DISCOVERY = [
        'data_find_tables',
        'describe_table',
        'data_relations',
        'data_query',
        'data_sample',
        'data_stats',
        'data_graphql',
        'data_table_api',
        'find_pattern',
        'show_example',
        'search_catalog',
        'where_used',
        'lookup_api',
    ];
    const tool = (n: string) => TOOLS.find((t) => t.name === n);
    ok(
        'discovery tools: all listed',
        DISCOVERY.every((n) => tool(n)),
        DISCOVERY.filter((n) => !tool(n))
    );
    ok(
        'discovery tools: read effect class (no write, no local write, need the instance)',
        DISCOVERY.every((n) => tool(n) && !tool(n)!.write && !tool(n)!.localWrite && !tool(n)!.offline)
    );
    const v = (n: string) => compiled.get(n)!;
    const accepts = (n: string, label: string, args: unknown) =>
        ok(`${n} accepts ${label}`, v(n)(args), (v(n) as any).errors);
    const refuses = (n: string, label: string, args: unknown) => ok(`${n} refuses ${label}`, !v(n)(args));
    accepts('data_query', 'a full query', {
        table: 'incident',
        query: 'active=true',
        fields: ['number', 'caller_id.name'],
        orderBy: '-sys_updated_on',
        limit: 20,
        displayValue: 'all',
    });
    accepts('data_query', 'displayValue true', { table: 'incident', displayValue: true });
    refuses('data_query', 'more than 20 rows', { table: 'incident', limit: 21 });
    refuses('data_query', 'a bad table name', { table: 'Incident; drop' });
    refuses('data_query', 'displayValue "display"', { table: 'incident', displayValue: 'display' });
    refuses('data_query', 'an unknown field (script)', { table: 'incident', script: 'gs.info(1)' });
    refuses('data_sample', 'more than 5 rows', { table: 'incident', limit: 6 });
    accepts('data_find_tables', 'query + extends', { query: 'hr case', extends: 'task', limit: 25 });
    refuses('data_find_tables', 'no query', { scope: 'x' });
    refuses('data_find_tables', 'limit 26', { query: 'x', limit: 26 });
    accepts('describe_table', 'include', { table: 'incident', include: ['choices', 'hierarchy'] });
    refuses('describe_table', 'an unknown include', { table: 'incident', include: ['rows'] });
    accepts('data_stats', 'groupBy', { table: 'incident', query: 'active=true', groupBy: 'state' });
    refuses('data_stats', 'a bad groupBy', { table: 'incident', groupBy: 'state^ORpriority=1' });
    accepts('data_graphql', 'a query with variables', { query: '{ a }', variables: { x: 1 } });
    refuses('data_graphql', 'no query', { variables: {} });
    accepts('find_pattern', 'intent + area + workspace', { intent: 'my hr cases', area: 'lists', workspace: 'hr' });
    refuses('find_pattern', 'no intent', { area: 'lists' });
    refuses('find_pattern', 'limit 9', { intent: 'x y', limit: 9 });
    accepts('show_example', 'a pattern', { pattern: 'list-page' });
    accepts('show_example', 'a page', { page: 'sp:home' });
    accepts('search_catalog', 'kind host-kit + refresh', { query: 'modal', kind: 'host-kit', refresh: true });
    refuses('search_catalog', 'an unknown kind', { query: 'modal', kind: 'theme' });
    accepts('where_used', 'component + portal', { component: 'app/list-view', portal: 'sp', limit: 50 });
    refuses('where_used', 'no component', { portal: 'sp' });
    ok(
        'data_query says it validates terms; data_table_api says it does not',
        /invalidTerms/.test(tool('data_query')!.description) &&
            /No term validation/.test(tool('data_table_api')!.description)
    );
    ok(
        'data_graphql says mutations are refused',
        /Mutations and subscriptions are refused/.test(tool('data_graphql')!.description)
    );
    ok('find_pattern loads up front in Forge sessions', ALWAYS_LOAD_IN_FORGE.includes('find_pattern'));
    ok(
        'instructions: the default names find_pattern, show_example, search_catalog and the data tools',
        ['find_pattern', 'show_example', 'search_catalog', 'data_query'].every((n) =>
            serverInstructions(false).includes(n)
        )
    );
}

// B4 plans: plan_check_file is a read that works without the instance (pattern ids and queries become warnings).
{
    const t = TOOLS.find((x) => x.name === 'plan_check_file');
    ok('plan_check_file: listed, read-only, offline-capable', !!t && !t.write && !t.localWrite && !!t.offline);
    const v = compiled.get('plan_check_file')!;
    ok('plan_check_file accepts a path + workspace', v({ path: '.plans/hr-portal.md', workspace: 'hr' }));
    ok('plan_check_file refuses no path', !v({ workspace: 'hr' }));
    ok('plan_check_file states the plan format', !!t && t.description.includes('<!-- forge-plan -->'));
    ok('instructions: the default names plan_check_file', serverInstructions(false).includes('plan_check_file'));
}

// workspace_check only reports (Prettier and lint findings, compiles, the push dry run): read-only, so no client asks.
{
    const t = TOOLS.find((x) => x.name === 'workspace_check');
    ok('workspace_check: read-only (not a write, not a local write)', !!t && !t.write && !t.localWrite);
}

// B5 references: list / read / view are offline reads; add and capture write local files only (not instance writes).
{
    const t = (n: string) => TOOLS.find((x) => x.name === n);
    for (const n of ['ref_list', 'ref_read', 'ref_view'])
        ok(`${n}: listed, read-only, offline-capable`, !!t(n) && !t(n)!.write && !t(n)!.localWrite && !!t(n)!.offline);
    for (const n of ['ref_add', 'ref_capture'])
        ok(`${n}: a local write (not an instance write)`, !!t(n) && !t(n)!.write && !!t(n)!.localWrite);
    const cap = compiled.get('ref_capture')!;
    ok(
        'ref_capture accepts url + widths + modes + instance',
        cap({ url: '/esc', widths: [1440, 390], modes: ['dark'], instance: true })
    );
    ok('ref_capture refuses a width under 320', !cap({ url: 'https://x.test', widths: [100] }));
    ok('ref_capture refuses a third mode', !cap({ url: 'https://x.test', modes: ['sepia'] }));
    ok('ref_read refuses a bad id', !compiled.get('ref_read')!({ id: '../x' }));
    ok(
        'instructions name the reference tools',
        ['ref_list', 'ref_view', 'ref_capture'].every((n) => serverInstructions(false).includes(n))
    );
    ok('Forge instructions name the reference tools', serverInstructions(false, true).includes('ref_view'));

    // The tools run on a temp workspace (no instance).
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const ws = mkdtempSync(join(tmpdir(), 'mcp-refs-'));
    writeFileSync(join(ws, 'forge.workspace.json'), '{}');
    mkdirSync(join(ws, 'shots'));
    const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
    );
    writeFileSync(join(ws, 'shots', 'home.png'), png);
    const added: any = await t('ref_add')!.run(null as any, {
        files: ['shots/home.png'],
        title: 'Home',
        workspace: ws,
    });
    ok('ref_add keeps a workspace file', added.ref?.id === 'home' && added.ref.license === 'study-only', added);
    const listed: any = await t('ref_list')!.run(null as any, { workspace: ws });
    ok('ref_list lists it with the study-only rule', listed.refs[0]?.id === 'home' && /never paste/.test(listed.rule));
    const viewed: any = await t('ref_view')!.run(null as any, { id: 'home', workspace: ws });
    ok(
        'ref_view returns an image block',
        viewed.image?.mimeType === 'image/png' && viewed.image.data === png.toString('base64')
    );
    let err = '';
    try {
        await t('ref_read')!.run(null as any, { id: 'home', path: '../forge.workspace.json', workspace: ws });
    } catch (e: any) {
        err = e.code;
    }
    ok('ref_read refuses an escape', err === 'bad_path', err);
    rmSync(ws, { recursive: true, force: true });
}

// The re-pull (.plans/forge-repull.md): the cheap behind check and the pull's dry run.
{
    const tb = TOOLS.find((x) => x.name === 'workspace_behind');
    ok(
        'workspace_behind: read-only, needs the workspace',
        !!tb && !tb.write && !tb.localWrite && ((tb.inputSchema as any).required || []).includes('workspace'),
        tb && tb.inputSchema
    );
    const tp: any = TOOLS.find((x) => x.name === 'workspace_pull');
    ok('workspace_pull has check (the dry run)', tp?.inputSchema?.properties?.check?.type === 'boolean');
    ok('workspace_pull has git (the git upstream)', tp?.inputSchema?.properties?.git?.type === 'boolean');
    ok('workspace_behind names the git upstream', /git branch against its upstream/.test(tb?.description || ''));
    let err = '';
    try {
        await tb!.run(null as any, { workspace: 'C:/no-such-rpf-workspace-folder' });
    } catch (e: any) {
        err = String(e.message);
    }
    ok('workspace_behind outside a workspace says pull first', /workspace_pull first/.test(err), err);
    ok('the instructions name workspace_behind', /workspace_behind/.test(serverInstructions(false)));
}

// Editor types (rpf types parity): workspace_types, and the pull's types / deps switches.
{
    const { existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const tt: any = TOOLS.find((x) => x.name === 'workspace_types');
    const props = tt?.inputSchema?.properties || {};
    ok(
        'workspace_types: a local write (no instance write), needs the workspace',
        !!tt && !tt.write && tt.localWrite === true && (tt.inputSchema.required || []).includes('workspace'),
        tt && tt.inputSchema
    );
    ok(
        'workspace_types has deps, tsconfig and check',
        props.deps?.type === 'boolean' && props.tsconfig?.type === 'boolean' && props.check?.type === 'boolean',
        props
    );
    const tp: any = TOOLS.find((x) => x.name === 'workspace_pull');
    ok(
        'workspace_pull has types and deps',
        tp?.inputSchema?.properties?.types?.type === 'boolean' && tp?.inputSchema?.properties?.deps?.type === 'boolean'
    );
    // Offline: a folder with one component gets its local types (deps: false, no client), then checks as current.
    const ws = mkdtempSync(join(tmpdir(), 'rpf-mcp-types-'));
    try {
        mkdirSync(join(ws, 'components', '@acme', 'card'), { recursive: true });
        writeFileSync(join(ws, 'components', '@acme', 'card', 'component.json'), '{}\n');
        writeFileSync(
            join(ws, 'components', '@acme', 'card', 'main.tsx'),
            'export default function Card() {\n    return null;\n}\n'
        );
        const r: any = await tt.run(null, { workspace: ws, deps: false });
        ok(
            'workspace_types (deps: false): tsconfig.json and .forge/types written',
            r.tsconfig === 'written' &&
                existsSync(join(ws, 'tsconfig.json')) &&
                existsSync(join(ws, '.forge', 'types', 'host-kit.d.ts')),
            r
        );
        const c: any = await tt.run(null, { workspace: ws, check: true });
        ok('workspace_types check: linked, nothing stale', c.tsconfig === 'linked' && c.stale.length === 0, c);
    } finally {
        rmSync(ws, { recursive: true, force: true });
    }
}

const guides = listGuides();
ok(
    'the guides are there for the MCP resources (2 skills, SKILL.md each)',
    guides.filter((g) => g.path.endsWith('/SKILL.md')).length === 2 && guides.length >= 7,
    guides.map((g) => g.path)
);
ok('a guide reads back', (readGuide('react-portal/references/cli.md') || '').includes('rpforge'));

console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
