/**
 * Forge workspace suite (.plans/forge-local-workspace.md §10.3), against a scratch portal owned by an app other
 * than React Portal. Writes happen only with --real; without it the suite runs the read-only half (pull,
 * status, check, rename, lint, remote-write warnings) and stops before the first push.
 *
 *   bun run test/workspace.ts --dir <scratch folder> [--portal forge-ws-lab] [--set "<lab update set>"] [--real]
 *                             [--from <step>] [--deactivate]
 *
 * The scratch workspace is pulled fresh into <dir>/a (and a second clone into <dir>/b, which plays "someone
 * else on the instance"). The lab portal must be an inactive draft in its own update set. Everything the suite
 * creates is namespaced wslab / lab; every plan is checked to touch nothing else before it is pushed.
 *
 * Steps (with --real):
 *   1 creates       2 components (one with an extra file), a page with criteria, a variant, a panel, menu items,
 *                   placements, an image (db_image + attachment through REST); check first, then push
 *   2 criteria      a link removed (the list follows the file); a deactivation (active: false)
 *   3 removeFiles   an extra file removed locally: kept without removeFiles, deleted with it
 *   4 rename        page lab → lab2 through workspace_rename: the same record updated by sys_id
 *   5 image         the image changed: db_image updated with a new attachment
 *   6 instance      clone b pushes edits: a shows instance changes; a's edit of the same field is a conflict,
 *                   the default push is refused, a force dry run lists the overwrites (who, when), the force
 *                   push makes the instance match a and keeps the overwritten values in .forge/overwritten/
 *   7 stale         a dry run, then b moves a planned record, then a's real push is refused, nothing written
 *   8 mid-chunk     a push of 2 new components in 2 chunks whose 2nd request fails: chunk 1 is written, the
 *                   pending compile names its sys_id, the next push finishes and status is clean
 *   9 update set    workspace_check updateSet: everything the lab portal needs is in the lab set
 *   --deactivate    the end state: every lab page, item and placement and both components active: false
 */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { ForgeClient, ForgeError } from '@quixomatic/forge-core/client.ts';
import { pull } from '@quixomatic/forge-core/workspace/pull.ts';
import { status } from '@quixomatic/forge-core/workspace/status.ts';
import { push } from '@quixomatic/forge-core/workspace/push.ts';
import { check, lintText } from '@quixomatic/forge-core/workspace/check.ts';
import { rename } from '@quixomatic/forge-core/workspace/rename.ts';
import { resolveEntries } from '@quixomatic/forge-core/workspace/resolve.ts';
import { remoteWriteWarning } from '@quixomatic/forge-core/workspace/remote.ts';
import { formatFile, importPortal, writeText } from '@quixomatic/forge-core/workspace/layout.ts';
import { headerOf, writePortal } from '@quixomatic/forge-core/workspace/units.ts';

const argv = process.argv.slice(2);
const opt = (name: string, def = '') => {
    const i = argv.indexOf('--' + name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = (name: string) => argv.includes('--' + name);
const ROOT = opt('dir');
if (!ROOT) {
    console.error('Usage: bun run test/workspace.ts --dir <scratch folder> [--real] [--from N] [--deactivate]');
    process.exit(2);
}
const PORTAL = opt('portal', 'forge-ws-lab');
const SET = opt('set', 'Forge workspace lab (x_saw_crm)');
const REAL = has('real');
const FROM = parseInt(opt('from', '0'), 10) || 0;
const A = join(ROOT, 'a');
const B = join(ROOT, 'b');
const CRITERIA = 'Any User';
const config = loadConfig();
const client = new ForgeClient(config);

/* ---------------- Reporting ---------------- */

let failures = 0;
const results: { step: string; ok: boolean; detail?: unknown }[] = [];
function ok(step: string, cond: unknown, detail?: unknown): void {
    results.push({ step, ok: !!cond, detail: cond ? undefined : detail });
    if (!cond) failures++;
    console.log(
        `${cond ? 'PASS' : 'FAIL'}  ${step}${cond ? '' : '  ' + String(JSON.stringify(detail)).slice(0, 1500)}`
    );
}
function section(n: number, title: string): boolean {
    if (n < FROM) return false;
    console.log(`\n--- ${n} ${title}`);
    return true;
}

/* ---------------- Helpers ---------------- */

async function edit(dir: string, fn: (def: any) => void): Promise<void> {
    const file = join(dir, 'portal.mjs');
    const def = await importPortal(file);
    fn(def);
    await writePortal(dir, def, headerOf(file));
}

async function put(dir: string, rel: string, text: string): Promise<void> {
    writeText(dir, rel, /\.(tsx?|json|css)$/.test(rel) ? await formatFile(rel, text) : text);
}

const page = (def: any, route: string) => def.pages.find((p: any) => p.route === route);
const primary = (def: any) => def.menus.find((m: any) => m.key === 'primary');

/** Every key a dry run plans must be the lab's own: never a SalesWon component or another record. */
function labOnly(res: any): string[] {
    const bad: string[] = [];
    for (const c of res.chunks || [])
        for (const x of [...(c.creates || []), ...(c.updates || []), ...(c.deletes || [])]) {
            const d = String(x.display || '');
            const lab =
                /wslab/.test(d) ||
                /^(page|variant|panel|criteria):(page:)?(lab|lab2|home)\b/.test(d) ||
                /^(page|variant|panel):(lab|lab2|side)/.test(d) ||
                /^placement:(page|variant|panel):(lab|lab2|side)/.test(d) ||
                /^criteria:(page:lab|page:lab2)/.test(d) ||
                /^item:primary\/(Lab|Docs)/.test(d) ||
                /^image:wslab/.test(d);
            if (!lab) bad.push(d);
        }
    return bad;
}

/** A dry run, the lab-only guard, then the real push with its planHash. */
async function pushReal(dir: string, args: Record<string, unknown> = {}, c: ForgeClient = client): Promise<any> {
    const dry: any = await push(c, { workspace: dir, dryRun: true, ...args });
    if (dry.refused) return { dry, real: null };
    const bad = labOnly(dry);
    if (bad.length) throw new Error(`Refusing to push: the plan touches non-lab records ${bad.join(', ')}`);
    if (dry.nothingToPush) return { dry, real: null };
    const real: any = await push(c, { workspace: dir, planHash: dry.planHash, ...args, dryRun: false });
    return { dry, real };
}

const counts = (s: any) => s.counts as Record<string, number>;
const keysOf = (lines: any[]) => (lines || []).map((l: any) => l.key);

/* ---------------- Files the suite writes ---------------- */

const HELLO_MAIN = `import * as React from 'react';

export default function Hello(props: { options?: { text?: string } }) {
    const text = (props.options && props.options.text) || 'Hello from the workspace lab';
    return <div className="p-4">{text}</div>;
}
`;
const KIT_MAIN = `import * as React from 'react';

export function Kit(props: { label?: string }) {
    return <span className="text-sm">{props.label || 'kit'}</span>;
}

export default Kit;
`;
const SVG = (fill: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="${fill}"/></svg>\n`;

async function addLab(dir: string): Promise<void> {
    await put(
        dir,
        'components/@wslab/hello/component.json',
        JSON.stringify({ name: 'WS lab hello', kind: 'widget', description: 'Forge workspace lab', tailwind: false })
    );
    await put(dir, 'components/@wslab/hello/main.tsx', HELLO_MAIN);
    await put(dir, 'components/@wslab/hello/notes.ts', `export const NOTE = 'lab';\n`);
    await put(
        dir,
        'components/@wslab/kit/component.json',
        JSON.stringify({ name: 'WS lab kit', kind: 'primitive', description: 'Forge workspace lab', tailwind: false })
    );
    await put(dir, 'components/@wslab/kit/main.tsx', KIT_MAIN);
    writeText(dir, 'assets/wslab-test.svg', SVG('#2563eb'));
    // Rerunnable: a lab left by an earlier run (renamed to lab2 by step 4) is renamed back first, so the steps
    // below start from the same keys. Its records are reused (updated by sys_id), never recreated.
    const start = await importPortal(join(dir, 'portal.mjs'));
    if (!page(start, 'lab') && page(start, 'lab2')) await rename({ workspace: dir, from: 'page:lab2', to: 'page:lab' });
    await edit(dir, (def) => {
        const existing = page(def, 'lab');
        if (existing) {
            // Back to the start state of step 1 (later steps change these).
            existing.name = 'Lab';
            delete existing.title;
            existing.order = 200;
            existing.availableFor = [CRITERIA];
            const hello = (existing.widgets || []).find((w: any) => w.key === 'hello');
            if (hello) hello.options = { text: 'Lab', logo: 'wslab-test.svg' };
            const docs = primary(def).items.find((i: any) => i.label === 'Docs');
            if (docs) delete docs.active;
            return;
        }
        def.pages.push({
            route: 'lab',
            name: 'Lab',
            order: 200,
            availableFor: [CRITERIA],
            widgets: [{ key: 'hello', c: 'wslab/hello', order: 10, options: { text: 'Lab', logo: 'wslab-test.svg' } }],
            variants: [
                {
                    key: 'alt',
                    name: 'Alt',
                    order: 10,
                    condition: 'table=incident',
                    widgets: [{ key: 'hello-alt', c: 'wslab/hello', order: 10 }],
                },
            ],
        });
        def.panels.push({
            key: 'side',
            title: 'Side',
            pages: ['lab'],
            order: 10,
            widgets: [{ key: 'side-hello', c: 'wslab/hello', order: 10 }],
        });
        primary(def).items.push(
            { page: 'lab', label: 'Lab', order: 10 },
            { url: 'https://example.com', label: 'Docs', order: 20 }
        );
    });
}

/* ---------------- The suite ---------------- */

console.log(`Forge workspace suite: ${PORTAL} on ${config.instance}${REAL ? ' (REAL writes)' : ' (read-only)'}`);

if (section(0, 'pull, read-only checks')) {
    rmSync(A, { recursive: true, force: true });
    rmSync(B, { recursive: true, force: true });
    const pa: any = await pull(client, { portal: PORTAL, out: A, updateSet: SET } as any);
    ok('fresh pull a', pa.mode === 'fresh', pa);
    const pb: any = await pull(client, { portal: PORTAL, out: B, updateSet: SET } as any);
    ok('fresh pull b', pb.mode === 'fresh', pb);
    const s: any = await status(client, { workspace: A });
    ok('status after pull is clean', s.clean, s.counts);
    // Compiles an interrupted earlier run still owes (its .forge/push-pending.json), carried into the fresh pull.
    if (opt('pending'))
        writeFileSync(join(A, '.forge', 'push-pending.json'), readFileSync(opt('pending'), 'utf8'), 'utf8');

    // Lint (local).
    ok(
        'lint flags reserved names',
        lintText('x.tsx', 'function f(module) {}').some((h) => h.rule === 'reserved-name')
    );
    ok('lint leaves exports.x alone', !lintText('x.tsx', 'const a = exports.x;').length);
    ok('lint flags sm:block', lintText('x.tsx', '<div className="hidden sm:block" />').length === 1);
    ok('lint accepts sm:block!', !lintText('x.tsx', '<div className="hidden sm:block!" />').length);

    // Remote-write warnings (pure: the workspace is found through FORGE_WORKSPACE_ROOTS).
    process.env.FORGE_WORKSPACE_ROOTS = ROOT;
    const w1: any = remoteWriteWarning(config.instance, 'update_page', { page: `${PORTAL}:home`, title: 'x' }, {});
    ok('remote write on the portal warns', Array.isArray(w1) && w1.length >= 1, w1);
    const w2 = remoteWriteWarning(config.instance, 'update_page', { page: 'sp:home' }, {});
    ok('remote write elsewhere does not warn', !w2, w2);
    const w3 = remoteWriteWarning(config.instance, 'workspace_push', { workspace: A }, {});
    ok('workspace_push itself does not warn', !w3, w3);
}

if (!REAL) {
    // Read-only: a local edit, check, rename, all without pushing.
    await addLab(A);
    const c: any = await check(client, { workspace: A });
    ok(
        'check: the lab changes plan and compile (new components compile on push)',
        c.instance && !c.instance.push.refused,
        c
    );
    ok('check: prettier clean', !c.local.prettier.unformatted.length, c.local.prettier);
    console.log(`\n${results.length - failures}/${results.length} passed (read-only; --real for the write cycle)`);
    process.exit(failures ? 1 : 0);
}

if (section(1, 'creates (components, page, criteria, variant, panel, items, placements, image)')) {
    await addLab(A);
    // An interrupted earlier run can leave records whose instance copy differs from the files (e.g. an image row
    // without its attachment): keep the files' version, so the push writes it over the instance.
    const s0: any = await status(client, { workspace: A });
    if (s0.conflicts.length) {
        const r: any = await resolveEntries(client, {
            workspace: A,
            action: 'take-local',
            keys: s0.conflicts.map((x: any) => x.key),
        } as any);
        ok('leftovers of an interrupted run resolved take-local', !r.error, r);
    }
    const c: any = await check(client, { workspace: A });
    ok('check ok before the first push', c.ok, c.problems);
    const { dry, real } = await pushReal(A);
    const creates = (dry.chunks || []).flatMap((x: any) => x.creates.map((y: any) => y.display));
    const tracked = Object.keys(
        (Object.values(JSON.parse(readFileSync(join(A, 'forge.workspace.json'), 'utf8')).instances)[0] as any).records
    );
    ok(
        'every lab record is created (by this push or an earlier run) and tracked',
        [
            'component:wslab/hello',
            'component:wslab/kit',
            'file:wslab/hello:notes.ts',
            'page:lab',
            'variant:lab#alt',
            'panel:side',
            'placement:page:lab/hello',
            'placement:variant:lab#alt/hello-alt',
            'placement:panel:side/side-hello',
            'item:primary/Lab',
            'item:primary/Docs',
        ].every((k) => creates.includes(k) || tracked.includes(k)) &&
            (creates.includes('image:wslab-test.svg') || existsSync(join(A, '.forge/base/assets/wslab-test.svg'))),
        { creates, tracked }
    );
    ok('real push wrote', real && !real.failed && real.status && real.status.clean, real);
    const s: any = await status(client, { workspace: A });
    ok('status clean after the push (compile-only bumps stay clean)', s.clean, s);
    const after: any = await client.get('/portal', { ref: PORTAL });
    ok(
        'page lab exists on the instance',
        after.pages.some((p: any) => p.route === 'lab'),
        after.pages
    );
}

if (section(2, 'criteria removal and deactivation')) {
    await edit(A, (def) => {
        delete page(def, 'lab').availableFor;
        primary(def).items.find((i: any) => i.label === 'Docs').active = false;
    });
    const { dry, real } = await pushReal(A);
    const ups = (dry.chunks || []).flatMap((x: any) => x.updates);
    ok(
        'plan removes the criteria link',
        ups.some((u: any) => u.display === 'criteria:page:lab:can' && u.changes.links.to.length === 0),
        ups
    );
    const deacts = (dry.chunks || []).flatMap((x: any) => x.deactivates.map((d: any) => d.display));
    ok('plan deactivates the Docs item', deacts.includes('item:primary/Docs'), deacts);
    ok('push clean', real && real.status && real.status.clean, real);
}

if (section(3, 'removeFiles')) {
    rmSync(join(A, 'components/@wslab/hello/notes.ts'));
    const d1: any = await push(client, { workspace: A, dryRun: true });
    ok(
        'removed file is kept without removeFiles',
        (d1.kept || []).some((k: any) => k.id === 'components/@wslab/hello/notes.ts') &&
            (d1.chunks || []).every((c: any) => !(c.deletes || []).length),
        d1
    );
    const { dry, real } = await pushReal(A, { removeFiles: ['components/@wslab/hello/notes.ts'] });
    ok(
        'removeFiles plans exactly that deletion',
        (dry.chunks || [])
            .flatMap((c: any) => c.deletes || [])
            .map((d: any) => d.display)
            .join() === 'file:wslab/hello:notes.ts',
        dry
    );
    ok('push clean', real && real.status && real.status.clean, real);
}

if (section(4, 'rename (update by sys_id)')) {
    const before: any = await client.get('/portal', { ref: PORTAL });
    const id = (before.pages.find((p: any) => p.route === 'lab') || {}).id;
    const r: any = await rename({ workspace: A, from: 'page:lab', to: 'page:lab2' });
    ok('rename moved the children and references', r.keysMoved >= 4 && (r.references || []).length >= 2, r);
    const s: any = await status(client, { workspace: A });
    ok(
        'status: the rename is one local change',
        keysOf(s.local).join() === 'page:lab2' && s.local[0].renamedFrom === 'page:lab',
        s.local
    );
    const { dry, real } = await pushReal(A);
    const ups = (dry.chunks || []).flatMap((x: any) => x.updates);
    ok(
        'plan: one update of route_pattern on the same record',
        ups.length === 1 && ups[0].id === id && ups[0].changes.route_pattern.to === 'lab2',
        ups
    );
    ok('push clean', real && real.status && real.status.clean, real);
    const after: any = await client.get('/portal', { ref: PORTAL });
    ok('same sys_id, new route', (after.pages.find((p: any) => p.route === 'lab2') || {}).id === id, after.pages);
    const m = JSON.parse(readFileSync(join(A, 'forge.workspace.json'), 'utf8'));
    const inst: any = Object.values(m.instances)[0];
    ok('rename entry dropped once pushed', !inst.renames || !inst.renames.length, inst.renames);
}

if (section(5, 'image update')) {
    writeText(A, 'assets/wslab-test.svg', SVG('#16a34a'));
    const { dry, real } = await pushReal(A);
    ok(
        'plan updates the db_image',
        (dry.chunks || []).flatMap((x: any) => x.updates).some((u: any) => u.display === 'image:wslab-test.svg'),
        dry
    );
    ok('push clean', real && real.status && real.status.clean, real);
    const s: any = await status(client, { workspace: A });
    ok('status clean (image bytes match)', s.clean, s);
}

if (section(6, 'instance-side edits, conflict, force')) {
    // b catches up, then plays "someone else": two edits on the instance.
    const pb: any = await pull(client, { portal: PORTAL, out: B } as any);
    ok('b resyncs', !pb.error, pb);
    await edit(B, (def) => {
        page(def, 'lab2').title = 'Lab (edited by b)';
        page(def, 'lab2').widgets[0].options.text = 'b was here';
    });
    const rb = await pushReal(B);
    ok('b pushed', rb.real && rb.real.status && rb.real.status.clean, rb.real);
    const s1: any = await status(client, { workspace: A });
    ok(
        'a sees both as instance changes (who and when)',
        keysOf(s1.instance).includes('page:lab2') &&
            keysOf(s1.instance).includes('placement:page:lab2/hello') &&
            s1.instance.every((l: any) => l.updatedBy && l.updatedOn),
        s1.instance
    );
    // a edits the same placement field: a conflict.
    await edit(A, (def) => {
        page(def, 'lab2').widgets[0].options.text = 'a wins';
    });
    const s2: any = await status(client, { workspace: A });
    ok('conflict on the placement', keysOf(s2.conflicts).includes('placement:page:lab2/hello'), s2);
    const d1: any = await push(client, { workspace: A, dryRun: true });
    ok('default push refused on the conflict', d1.refused, d1);
    const { dry, real } = await pushReal(A, { force: true });
    const ow = (dry.overwrites || []).map((o: any) => o.id);
    ok(
        'force dry run lists every overwrite with who and when',
        ow.includes('placement:page:lab2/hello') &&
            ow.includes('page:lab2') &&
            dry.overwrites.every((o: any) => o.updatedBy && o.updatedOn),
        dry.overwrites
    );
    ok('force push clean', real && real.status && real.status.clean, real);
    ok('overwritten values kept', real && real.overwritten && existsSync(join(real.overwritten, 'units.json')), real);
    const after: any = await client.get('/portal', { ref: PORTAL });
    const p = after.pages.find((x: any) => x.route === 'lab2');
    ok('instance matches a (title back to the file)', p && p.title !== 'Lab (edited by b)', p);
}

if (section(7, 'stale between dry run and real run')) {
    await pull(client, { portal: PORTAL, out: B } as any);
    await edit(A, (def) => {
        page(def, 'lab2').name = 'Lab two';
    });
    const dry: any = await push(client, { workspace: A, dryRun: true });
    ok('a dry run', dry.planHash && !labOnly(dry).length, dry);
    await edit(B, (def) => {
        page(def, 'lab2').order = 210;
    });
    const rb = await pushReal(B);
    ok('b moved the record', rb.real && rb.real.status && rb.real.status.clean, rb.real);
    const real: any = await push(client, { workspace: A, planHash: dry.planHash, dryRun: false });
    ok('a real push refused, nothing written', real.refused && !real.chunks, real);
    // Recover: pull (the page is a conflict: a changed its name, b its order), merge it field by field (b's order,
    // a's name), then push the name.
    await pull(client, { portal: PORTAL, out: A } as any);
    const m: any = await resolveEntries(client, { workspace: A, action: 'merge', keys: ['page:lab2'] } as any);
    ok("the merge takes b's order and keeps a's name", !m.error && !(m.conflicts || []).length, m);
    const { real: r2 } = await pushReal(A);
    ok('after a pull the push goes through', r2 && r2.status && r2.status.clean, r2);
}

if (section(8, 'failure mid-chunk')) {
    // Fresh names per run: a rerun can't start from components an earlier run already created.
    const run = Date.now().toString(36);
    const ONE = `chunk-one-${run}`;
    const TWO = `chunk-two-${run}`;
    for (const k of [ONE, TWO])
        await put(
            A,
            `components/@wslab/${k}/component.json`,
            // tailwind spelled out: the instance writes its default back, and an omitted field would read as a
            // difference (no converge, so chunk 1 would become a conflict after the failed chunk 2).
            JSON.stringify({
                name: `WS lab ${k}`,
                kind: 'primitive',
                description: 'Forge workspace lab',
                tailwind: false,
            })
        );
    await put(A, `components/@wslab/${ONE}/main.tsx`, KIT_MAIN);
    await put(A, `components/@wslab/${TWO}/main.tsx`, KIT_MAIN);
    // The second real apply_workspace request fails before it reaches the instance.
    let realCalls = 0;
    const flaky: ForgeClient = Object.create(client);
    (flaky as any).post = async (path: string, body: any) => {
        if (path === '/write/apply_workspace' && body && body.dryRun === false && ++realCalls === 2)
            throw new ForgeError(503, 'http_503', 'injected: the connection dropped');
        return client.post(path, body);
    };
    const dry: any = await push(client, { workspace: A, dryRun: true, chunkComponents: 1 } as any);
    ok('two chunks', (dry.chunks || []).length === 2 && !labOnly(dry).length, dry.chunks);
    const real: any = await push(flaky, {
        workspace: A,
        planHash: dry.planHash,
        dryRun: false,
        chunkComponents: 1,
    } as any);
    ok('chunk 2 failed, chunk 1 written', real.failed && real.failed.chunk === 2 && real.results.length === 1, real);
    const pending = JSON.parse(readFileSync(join(A, '.forge', 'push-pending.json'), 'utf8'));
    const oneId = (real.results[0] && real.results[0].ids && real.results[0].ids[`component:wslab/${ONE}`]) || '';
    ok("pending names chunk 1's new component by sys_id", oneId && pending.compile.includes(oneId), {
        pending,
        oneId,
    });
    const s: any = await status(client, { workspace: A });
    ok('status: chunk-two still local', JSON.stringify(s.local).includes(TWO), s.local);
    const { dry: d2, real: r2 } = await pushReal(A);
    ok(
        'the next push finishes: chunk-two created, chunk-one compiled',
        (d2.chunks || []).some((c: any) => (c.compile.components || []).includes(oneId)),
        d2.chunks
    );
    ok(
        'push clean, pending cleared',
        r2 && r2.status && r2.status.clean && !existsSync(join(A, '.forge', 'push-pending.json')),
        r2
    );
}

if (section(9, 'update set coverage')) {
    const c: any = await check(client, { workspace: A, updateSet: true });
    // The workspace tracks every x_saw_crm component (SalesWon's too): those, their files and builds are
    // SalesWon's own records, captured in SalesWon's set. Everything else must be in the lab set.
    const gaps: any[] = (c.updateSet && c.updateSet.gaps) || [];
    const salesWon = (g: any) => g.status === 'other set' && (g.sets || []).includes('SalesWon portal (React Portal)');
    ok(
        'the lab set holds the lab records',
        c.updateSet && c.updateSet.counts && c.updateSet.counts.inSet > 0,
        c.updateSet
    );
    const labGaps = gaps.filter((g: any) => !salesWon(g));
    ok('no gaps among the lab records (the rest are SalesWon records, in its own set)', !labGaps.length, labGaps);
}

if (has('deactivate')) {
    console.log('\n--- deactivate (end state)');
    await pull(client, { portal: PORTAL, out: A } as any);
    await edit(A, (def) => {
        for (const p of def.pages) if (p.route !== 'home') p.active = false;
        for (const p of def.pages) for (const v of p.variants || []) v.active = false;
        for (const p of def.panels) p.active = false;
        for (const m of def.menus) for (const i of m.items) i.active = false;
        const off = (list: any[]) => {
            for (const w of list || []) {
                w.active = false;
                for (const r of Object.keys(w.children || {})) off(w.children[r]);
            }
        };
        for (const p of def.pages) {
            off(p.widgets);
            for (const v of p.variants || []) off(v.widgets);
        }
        for (const p of def.panels) off(p.widgets);
    });
    for (const k of readdirSync(join(A, 'components/@wslab'))) {
        const f = join(A, `components/@wslab/${k}/component.json`);
        if (!existsSync(f)) continue;
        const meta = JSON.parse(readFileSync(f, 'utf8'));
        meta.active = false;
        writeFileSync(f, await formatFile(`components/@wslab/${k}/component.json`, JSON.stringify(meta)), 'utf8');
    }
    const { real } = await pushReal(A);
    ok('everything deactivated', real && real.status && real.status.clean, real);
}

console.log(`\n${results.length - failures}/${results.length} passed`);
process.exit(failures ? 1 : 0);
