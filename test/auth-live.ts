/**
 * Sign-in kinds against the configured instance, READ-ONLY: for each kind that can sign in here, the Forge
 * reads `get_context` (/context) and `list_portals` (/portals), then a scratch workspace pull of a portal and
 * its status (the pull writes only into a temp folder; nothing is pushed). Refusals are checked for the
 * kinds whose instance records aren't set up (they must fail with the kind's own hint, never a secret).
 *
 *   bun run test/auth-live.ts [--portal saleswon] [--set "SalesWon portal (React Portal)"] [--kinds basic,session,…]
 *
 * Kinds:
 * - basic: RP_USER / RP_PASSWORD from the environment or packages/forge-mcp/.env;
 * - session: a browser-style session made for the test (form sign-in at /login.do with the same user, then
 *   the page's g_ck), sent as RP_COOKIE + RP_USER_TOKEN would be;
 * - each further kind whose settings are present (RP_OAUTH_*, RP_TOKEN, RP_API_KEY, RP_CLIENT_CERT), as set in
 *   the environment: FORGE_AUTH chooses which one `loadConfig()` builds, this script tries every one it can.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, configProblem, type AuthMode, type Config } from '../src/config.ts';
import { ForgeClient, ForgeError } from '@quixomatic/forge-core/client.ts';
import { describeAuth } from '@quixomatic/forge-core/auth.ts';
import { pull } from '@quixomatic/forge-core/workspace/pull.ts';
import { status } from '@quixomatic/forge-core/workspace/status.ts';

const argv = process.argv.slice(2);
const opt = (name: string, def = '') => {
    const i = argv.indexOf('--' + name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const PORTAL = opt('portal', 'saleswon');
const SET = opt('set', 'SalesWon portal (React Portal)');
const ONLY = opt('kinds')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const base = loadConfig();
const secrets = [base.password, base.token, base.apiKey, base.oauth.clientSecret, base.cookie, base.userToken].filter(
    (s) => s && s.length > 3
);
let failures = 0;
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    let d = cond ? '' : '  ' + String(JSON.stringify(detail)).slice(0, 500);
    for (const s of secrets) d = d.split(s).join('***');
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${d}`);
}
const noSecret = (e: unknown) => {
    const m = String((e as Error)?.message || '');
    return !secrets.some((s) => m.includes(s));
};

/** A real browser-style session: form sign-in, then the g_ck of a UI page. Values never printed. */
async function makeSession(c: Config): Promise<{ cookie: string; userToken: string }> {
    const jar = new Map<string, string>();
    const take = (r: Response) => {
        for (const sc of r.headers.getSetCookie()) {
            const [p] = sc.split(';');
            const i = p.indexOf('=');
            jar.set(p.slice(0, i).trim(), p.slice(i + 1));
        }
    };
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let r = await fetch(c.instance + '/login.do', { redirect: 'manual' });
    take(r);
    await r.text();
    r = await fetch(c.instance + '/login.do', {
        method: 'POST',
        redirect: 'manual',
        headers: { Cookie: cookie(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            user_name: c.user,
            user_password: c.password,
            sys_action: 'sysverb_login',
            sysparm_login_url: 'welcome.do',
        }),
    });
    take(r);
    await r.text();
    for (const path of [r.headers.get('location') || 'login_redirect.do', '/navpage.do']) {
        r = await fetch(new URL(path, c.instance + '/'), { headers: { Cookie: cookie() }, redirect: 'manual' });
        take(r);
        const m = (await r.text()).match(/g_ck\s*=\s*['"]([a-f0-9]{20,})['"]/);
        if (m) return { cookie: cookie(), userToken: m[1] };
    }
    throw new Error('Could not open a session (form sign-in gave no g_ck; SSO / MFA users need a browser)');
}

async function signedIn(kind: AuthMode, c: Config): Promise<void> {
    const client = new ForgeClient(c);
    const label = `${kind} [${describeAuth(c)}]`;
    try {
        const ctx: any = await client.get('/context');
        ok(`${label}: get_context`, ctx && ctx.user, ctx);
        console.log(`      runs as ${ctx.user && (ctx.user.name || ctx.user.userName || JSON.stringify(ctx.user))}`);
        const portals: any = await client.get('/portals');
        const list = Array.isArray(portals) ? portals : portals && portals.portals;
        ok(`${label}: list_portals`, Array.isArray(list) && list.some((p: any) => p.slug === PORTAL), {
            count: list && list.length,
        });
        const dir = mkdtempSync(join(tmpdir(), `forge-auth-${kind}-`));
        try {
            const p: any = await pull(client, { portal: PORTAL, out: join(dir, PORTAL), updateSet: SET } as any);
            ok(`${label}: workspace pull (scratch)`, p && !p.error && !p.refused, p);
            const s: any = await status(client, { workspace: join(dir, PORTAL) });
            ok(`${label}: workspace status`, s && s.counts && !s.error, s && (s.error || s.counts));
            console.log(`      status counts ${JSON.stringify(s && s.counts)}`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    } catch (e) {
        ok(`${label}: signed in`, false, { code: (e as ForgeError).code, message: (e as Error).message });
    }
}

async function refused(label: string, c: Config, expect: RegExp): Promise<void> {
    try {
        await new ForgeClient(c).get('/status');
        ok(label, false, 'signed in, expected a refusal');
    } catch (e) {
        const err = e as ForgeError;
        ok(label, expect.test(err.message) && noSecret(err), { code: err.code, message: err.message });
        console.log(`      ${err.code}: ${err.message.slice(0, 220)}`);
    }
}

const want = (k: string) => !ONLY.length || ONLY.includes(k);
const as = (auth: AuthMode, over: Partial<Config> = {}): Config => ({ ...base, auth, ...over });

if (!base.instance || !base.user || !base.password) {
    console.error('Needs RP_INSTANCE, RP_USER and RP_PASSWORD (basic, and the session test signs in with them)');
    process.exit(2);
}

if (want('basic')) await signedIn('basic', as('basic'));
if (want('session')) {
    try {
        const s = await makeSession(base);
        await signedIn('session', as('session', s));
        await refused(
            'session: g_ck of another session → 401 with the session hint',
            as('session', { ...s, userToken: '0'.repeat(s.userToken.length) }),
            /FORGE_AUTH=session.*g_ck/
        );
    } catch (e) {
        ok('session: opened', false, (e as Error).message);
    }
}
for (const k of ['oauth-password', 'oauth-client', 'oauth-code', 'bearer', 'apikey', 'mtls'] as AuthMode[]) {
    if (!want(k)) continue;
    const c = as(k);
    const problem = configProblem(c);
    if (problem) console.log(`SKIP  ${k}: ${problem}`);
    else await signedIn(k, c);
}

// The refusal paths of kinds this instance hasn't been set up for (no records needed for these).
if (want('errors')) {
    await refused(
        'basic: unknown user → 401 naming the kind (no failed sign-in on a real account)',
        as('basic', { user: 'forge-mcp-no-such-user', password: 'not-the-password' }),
        /FORGE_AUTH=basic/
    );
    await refused(
        'bearer: unknown token → 401 with the RP_TOKEN hint',
        as('bearer', { token: 'not-a-token' }),
        /RP_TOKEN was refused/
    );
    await refused(
        'apikey: unknown key → 401 naming the access policy',
        as('apikey', { apiKey: 'not-a-key' }),
        /API access policy/
    );
    await refused(
        'oauth-password: unknown client → oauth_token_failed',
        as('oauth-password', {
            user: 'forge-mcp-no-such-user',
            password: 'not-the-password',
            tokenStore: join(tmpdir(), 'forge-auth-live-none.json'),
            oauth: { ...base.oauth, clientId: 'forge-mcp-no-such-client', clientSecret: '' },
        }),
        /password grant failed/
    );
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
