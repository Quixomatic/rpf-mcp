#!/usr/bin/env bun
/**
 * Offline: switch_app and create_portal into global applications and plain Global (a named update set required,
 * checked against the instance's authoring list), two global apps sharing the scope name `global`, a scope name
 * several apps share (ambiguous_app), and the app descriptions naming kinds, ids, the set rule and the switches.
 *
 *   bun run test/apps.ts
 */
import { TOOLS, requireSetForGlobalKinds } from '#src/tools.ts';
import { serverInstructions } from '#src/server.ts';

let failures = 0;

/**
 * Records one check.
 * @param label what is checked
 * @param cond the result
 * @param detail printed on failure
 */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(
        `${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + String(JSON.stringify(detail)).slice(0, 600)}`
    );
}

const A = '8d9f7aed18864795ab9cbc12c4e6de04';
const B = '7e0a5c29ad6945f2a02b738aad5ca0fb';
/** An older instance's rows (no kind): the tools derive it. */
const APPS = [
    { id: 'c'.repeat(32), scope: 'x_hr', name: 'HR' },
    { id: A, scope: 'global', name: 'HR Global' },
    { id: B, scope: 'global', name: 'Spike B' },
    { id: 'global', scope: 'global', name: 'Global' },
    { id: '1a'.repeat(16), scope: 'x_dup', name: 'Dup one' },
    { id: '2b'.repeat(16), scope: 'x_dup', name: 'Dup two' },
];

/**
 * A client stub: GET /apps answers the rows, /context the switched app, POSTs are recorded.
 * @returns the stub and its POSTs
 */
function stub(): { client: any; posts: { path: string; body: any }[] } {
    const posts: { path: string; body: any }[] = [];
    return {
        posts,
        client: {
            get: async (path: string) => {
                if (path === '/apps') return { apps: APPS };
                if (path === '/context') return { scope: { currentApp: { id: A }, updateSet: { id: 's1' } } };
                return {};
            },
            post: async (path: string, body: any) => {
                posts.push({ path, body });
                return path === '/write/switch_app'
                    ? { result: { app: { id: A }, updateSet: { id: 's1', name: 'HR work' } } }
                    : { dryRun: true, plan: { hash: 'h' } };
            },
        },
    };
}

/**
 * The error a promise rejects with, or null.
 * @param p the promise
 * @returns the error
 */
async function rejection(p: Promise<unknown>): Promise<any> {
    try {
        await p;
        return null;
    } catch (e) {
        return e;
    }
}

const switchApp = TOOLS.find((t) => t.name === 'switch_app')!;
const createPortal = TOOLS.find((t) => t.name === 'create_portal')!;

let s = stub();
let e = await rejection(requireSetForGlobalKinds(s.client, 'switch_app', A, undefined));
ok('global app without a set: needs_app_update_set', e && e.code === 'needs_app_update_set', e && e.message);
ok('the message names the app by label', e && /HR Global · Global app/.test(e.message), e && e.message);
e = await rejection(requireSetForGlobalKinds(s.client, 'switch_app', 'global', ''));
ok(
    'plain Global without a set: refused',
    e && e.code === 'needs_app_update_set' && /Global \(no application\)/.test(e.message)
);
ok('global app with a set: fine', (await rejection(requireSetForGlobalKinds(s.client, 'x', B, 'B work'))) === null);
ok(
    'scoped app without a set: fine',
    (await rejection(requireSetForGlobalKinds(s.client, 'x', 'x_hr', undefined))) === null
);
ok(
    'unknown app: left to the instance',
    (await rejection(requireSetForGlobalKinds(s.client, 'x', 'x_nope', ''))) === null
);
e = await rejection(requireSetForGlobalKinds(s.client, 'x', 'x_dup', 'S'));
ok(
    'a shared scope name: ambiguous_app with both candidates',
    e && e.code === 'ambiguous_app' && e.details.candidates.length === 2 && e.message.includes('2b'.repeat(16)),
    e && e.message
);

s = stub();
e = await rejection(switchApp.run(s.client, { app: A }));
ok('switch_app to a global app without updateSet: refused, nothing posted', e && !s.posts.length, e && e.message);
const switched: any = await switchApp.run(s.client, { app: A, updateSet: 'HR work' });
ok('switch_app to a global app with updateSet: posted by id', s.posts[0]?.body.app === A && switched.verified, s.posts);

s = stub();
e = await rejection(createPortal.run(s.client, { name: 'HR', slug: 'hr', app: B, dryRun: true }));
ok(
    'create_portal into a global app without updateSet: refused',
    e && e.code === 'needs_app_update_set' && !s.posts.length
);
await createPortal.run(s.client, { name: 'HR', slug: 'hr', app: B, updateSet: 'B work', dryRun: true });
ok('create_portal with updateSet: posted', s.posts[0]?.path === '/write/create_portal' && s.posts[0].body.app === B);
s = stub();
await createPortal.run(s.client, { name: 'HR', slug: 'hr', dryRun: true });
ok('create_portal without app: the current app (the instance guards it)', s.posts.length === 1);

/* ---- descriptions ---- */
const cpProps: any = createPortal.inputSchema.properties;
ok(
    'create_portal app: ids, global, ambiguity',
    /sys_id/.test(cpProps.app.description) && /ambiguous_app/.test(cpProps.app.description)
);
ok(
    'create_portal updateSet: required for Global kinds',
    /Required.*global application or plain Global/.test(cpProps.updateSet.description)
);
const swProps: any = switchApp.inputSchema.properties;
ok('switch_app updateSet: required for Global kinds', /required/.test(swProps.updateSet.description));
const generic: any = (TOOLS.find((t) => t.name === 'update_portal')!.inputSchema.properties as any).app;
ok('generic app: the set rule', /needs_app_update_set/.test(generic.description));
const instructions = serverInstructions(false, false);
ok(
    'server instructions: kinds, ES5, dependency, switches',
    /global application/.test(instructions) &&
        /ES5/.test(instructions) &&
        /dependency on React Portal/.test(instructions) &&
        /allow_plain_global/.test(instructions),
    instructions.slice(0, 300)
);

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
