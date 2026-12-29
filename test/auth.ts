/**
 * Sign-in kinds against a mocked instance (no ServiceNow needed): basic, bearer, API key, session, the three
 * OAuth grants with caching, refresh and re-grant after a 401, authorization code + PKCE through the loopback
 * redirect, client-certificate TLS (when openssl is on PATH), and the 401 / 403 errors.
 *
 *   bun run test/auth.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { ForgeClient, ForgeError } from '@quixomatic/rpf-core/client.ts';
import { configProblem, type AuthMode, type Config } from '#src/config.ts';
import { base64url, loadToken } from '@quixomatic/rpf-core/auth.ts';
import { loginWithCode } from '#src/auth-cli.ts';

let failures = 0;
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(
        `${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + String(JSON.stringify(detail)).slice(0, 400)}`
    );
}
async function refusal(p: Promise<unknown>): Promise<ForgeError | null> {
    try {
        await p;
        return null;
    } catch (e) {
        return e as ForgeError;
    }
}

const SECRETS = ['s3cret-pass', 'client-s3cret', 'apikey-123', 'cookie-abc', 'g_ck-xyz', 'static-bearer'];

/* ---------------- The mock instance ---------------- */

const CLIENT_ID = 'forge-client';
const counts: Record<string, number> = {};
const access = new Map<string, string>(); // access token → user
const refresh = new Map<string, string>(); // refresh token → user
const codes = new Map<string, { user: string; challenge: string; redirect: string }>();
let seq = 0;
const bump = (k: string) => (counts[k] = (counts[k] || 0) + 1);

function issue(user: string, withRefresh = true) {
    const a = `at-${++seq}`;
    access.set(a, user);
    const body: Record<string, unknown> = {
        access_token: a,
        token_type: 'Bearer',
        expires_in: 1799,
        scope: 'useraccount',
    };
    if (withRefresh) {
        const r = `rt-${seq}`;
        refresh.set(r, user);
        body.refresh_token = r;
    }
    return Response.json(body);
}
const denied = () => Response.json({ error_description: 'access_denied', error: 'server_error' }, { status: 401 });

async function tokenEndpoint(req: Request): Promise<Response> {
    const f = new URLSearchParams(await req.text());
    const grant = f.get('grant_type') || '';
    bump(grant);
    if (f.get('client_id') !== CLIENT_ID) return denied();
    const secretOk = f.get('client_secret') === 'client-s3cret';
    if (grant === 'password')
        return secretOk && f.get('username') === 'dev' && f.get('password') === 's3cret-pass' ? issue('dev') : denied();
    if (grant === 'client_credentials') return secretOk ? issue('forge.app.user', false) : denied();
    if (grant === 'refresh_token') {
        const u = refresh.get(f.get('refresh_token') || '');
        return u ? issue(u) : denied();
    }
    if (grant === 'authorization_code') {
        const c = codes.get(f.get('code') || '');
        codes.delete(f.get('code') || '');
        if (!c || c.redirect !== f.get('redirect_uri')) return denied();
        const challenge = base64url(
            createHash('sha256')
                .update(f.get('code_verifier') || '')
                .digest()
        );
        return challenge === c.challenge ? issue(c.user) : denied();
    }
    return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
}

function userOf(req: Request): string {
    const a = req.headers.get('authorization') || '';
    if (a.startsWith('Basic ')) {
        const [u, p] = Buffer.from(a.slice(6), 'base64').toString().split(':');
        return u === 'dev' && p === 's3cret-pass' ? 'dev' : u === 'norole' && p === 's3cret-pass' ? 'norole' : '';
    }
    if (a.startsWith('Bearer ')) {
        const t = a.slice(7);
        return t === 'static-bearer' ? 'dev' : access.get(t) || '';
    }
    if (req.headers.get('x-sn-apikey') === 'apikey-123' || req.headers.get('x-custom-key') === 'apikey-123')
        return 'dev';
    if ((req.headers.get('cookie') || '').includes('JSESSIONID=cookie-abc'))
        return req.headers.get('x-usertoken') === 'g_ck-xyz' ? 'dev' : '';
    return '';
}

function api(req: Request): Response {
    const url = new URL(req.url);
    bump('api');
    if ((req.headers.get('cookie') || '').includes('expired'))
        return new Response('', { status: 302, headers: { Location: '/login.do' } });
    const user = userOf(req);
    if (!user)
        return Response.json(
            {
                error: { message: 'User Not Authenticated', detail: 'Required to provide Auth information' },
                status: 'failure',
            },
            { status: 401 }
        );
    if (user === 'norole')
        return Response.json(
            { error: { message: 'User Not Authorized', detail: 'ACL' }, status: 'failure' },
            { status: 403 }
        );
    if (req.headers.get('x-rp-client') !== 'forge-mcp' && url.pathname.includes('rp_forge'))
        return Response.json(
            { result: { error: { code: 'no_header', message: 'missing X-RP-Client' } } },
            { status: 400 }
        );
    if (url.pathname.endsWith('/status'))
        return Response.json({
            result: { data: { enabled: true, user, capabilities: { author: true, design: true } } },
        });
    if (url.pathname.startsWith('/api/now/table/')) return Response.json({ result: [{ sys_id: '1', user }] });
    return Response.json({ error: { message: 'Requested URI does not represent any resource' } }, { status: 400 });
}

function authorize(req: Request): Response {
    const u = new URL(req.url);
    const code = `code-${++seq}`;
    codes.set(code, {
        user: 'dev',
        challenge: u.searchParams.get('code_challenge') || '',
        redirect: u.searchParams.get('redirect_uri') || '',
    });
    const back = new URL(u.searchParams.get('redirect_uri') || '');
    back.searchParams.set('code', code);
    back.searchParams.set('state', u.searchParams.get('state') || '');
    return new Response('', { status: 302, headers: { Location: back.toString() } });
}

const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === '/oauth_token.do') return tokenEndpoint(req);
        if (p === '/oauth_auth.do') return authorize(req);
        return api(req);
    },
});
const INSTANCE = `http://127.0.0.1:${server.port}`;
const TMP = mkdtempSync(join(tmpdir(), 'forge-auth-'));
const STORE = join(TMP, 'tokens.json');

function cfg(auth: AuthMode, over: Partial<Config> = {}, oauth: Partial<Config['oauth']> = {}): Config {
    return {
        instance: INSTANCE,
        auth,
        authExplicit: true,
        user: 'dev',
        password: 's3cret-pass',
        token: '',
        cookie: '',
        userToken: '',
        oauth: {
            clientId: CLIENT_ID,
            clientSecret: 'client-s3cret',
            scope: '',
            redirectUri: 'http://localhost:18765/callback',
            tokenUrl: INSTANCE + '/oauth_token.do',
            authorizeUrl: INSTANCE + '/oauth_auth.do',
            ...oauth,
        },
        apiKey: '',
        apiKeyHeader: 'x-sn-apikey',
        tls: { certFile: '', keyFile: '', passphrase: '', caFile: '' },
        tokenStore: STORE,
        forceDryRun: false,
        timeoutMs: 20000,
        ...over,
    };
}
const status = (c: Config) => new ForgeClient(c).get('/status');
const clean = (e: ForgeError | null) => !!e && !SECRETS.some((s) => e.message.includes(s));

try {
    /* ---- basic ---- */
    ok('basic: signed in', (await status(cfg('basic'))).user === 'dev');
    let e = await refusal(status(cfg('basic', { password: 'wrong' })));
    ok(
        'basic: wrong password → 401 unauthenticated naming the kind',
        e &&
            e.status === 401 &&
            e.code === 'unauthenticated' &&
            /FORGE_AUTH=basic/.test(e.message) &&
            /User Not Authenticated/.test(e.message),
        e
    );
    e = await refusal(status(cfg('basic', { user: 'norole' })));
    ok(
        'basic: no Studio role → 403 forbidden with the role hint',
        e && e.status === 403 && e.code === 'forbidden' && /Studio role/.test(e.message),
        e
    );
    ok('basic: errors carry no secrets', clean(e));

    /* ---- bearer ---- */
    ok('bearer: signed in', (await status(cfg('bearer', { token: 'static-bearer' }))).user === 'dev');
    e = await refusal(status(cfg('bearer', { token: 'stale' })));
    ok(
        'bearer: stale token → 401 with the RP_TOKEN hint, no retry loop',
        e && e.status === 401 && /RP_TOKEN was refused/.test(e.message),
        e
    );

    /* ---- API key ---- */
    ok('apikey: x-sn-apikey', (await status(cfg('apikey', { apiKey: 'apikey-123' }))).user === 'dev');
    ok(
        'apikey: custom header',
        (await status(cfg('apikey', { apiKey: 'apikey-123', apiKeyHeader: 'x-custom-key' }))).user === 'dev'
    );
    e = await refusal(status(cfg('apikey', { apiKey: 'nope' })));
    ok(
        'apikey: unknown key → 401 naming the access policy',
        e && e.status === 401 && /API access policy/.test(e.message) && clean(e),
        e
    );

    /* ---- session ---- */
    ok(
        'session: cookie + X-UserToken',
        (await status(cfg('session', { cookie: 'JSESSIONID=cookie-abc', userToken: 'g_ck-xyz' }))).user === 'dev'
    );
    e = await refusal(status(cfg('session', { cookie: 'JSESSIONID=cookie-abc', userToken: 'other' })));
    ok(
        'session: wrong g_ck → 401 with the session hint',
        e && e.status === 401 && /g_ck/.test(e.message) && clean(e),
        e
    );
    e = await refusal(status(cfg('session', { cookie: 'JSESSIONID=expired', userToken: 'g_ck-xyz' })));
    ok('session: login redirect → 401 unauthenticated', e && e.status === 401 && e.code === 'unauthenticated', e);

    /* ---- oauth-password: grant once, cache, refresh after a 401, re-grant when the refresh token is gone ---- */
    const pw = cfg('oauth-password');
    const c1 = new ForgeClient(pw);
    ok('oauth-password: signed in', (await c1.get('/status')).user === 'dev');
    await c1.get('/status');
    ok('oauth-password: one grant for two calls', counts.password === 1, counts);
    ok('oauth-password: token cached in the store, outside the repo', !!loadToken(pw) && existsSync(STORE));
    await new ForgeClient(pw).get('/status');
    ok('oauth-password: a new client reuses the cached token', counts.password === 1, counts);
    access.clear(); // the instance revokes every access token
    ok(
        'oauth-password: a 401 → refresh → retried',
        (await c1.get('/status')).user === 'dev' && counts.refresh_token === 1,
        counts
    );
    access.clear();
    refresh.clear();
    ok(
        'oauth-password: refresh token gone → a new password grant',
        (await c1.get('/status')).user === 'dev' && counts.password === 2,
        counts
    );
    e = await refusal(status(cfg('oauth-password', { tokenStore: join(TMP, 'other.json') }, { clientSecret: 'bad' })));
    ok(
        'oauth-password: bad client secret → oauth_token_failed with the grant hint',
        e && e.code === 'oauth_token_failed' && /password grant failed/.test(e.message) && clean(e),
        e
    );
    const stored = readFileSync(STORE, 'utf8');
    ok(
        'token store: no client secret or password in it',
        !stored.includes('client-s3cret') && !stored.includes('s3cret-pass')
    );

    /* ---- oauth-client ---- */
    ok(
        'oauth-client: runs as the OAuth Application User',
        (await status(cfg('oauth-client'))).user === 'forge.app.user'
    );
    e = await refusal(status(cfg('oauth-client', { tokenStore: join(TMP, 'cc.json') }, { clientSecret: 'bad' })));
    ok(
        'oauth-client: refused → names glide.oauth.inbound.client.credential.grant_type.enabled',
        e && /client\.credential\.grant_type\.enabled/.test(e.message) && clean(e),
        e
    );

    /* ---- oauth-code: login_required, PKCE login through the loopback redirect, refresh ---- */
    const code = cfg('oauth-code', { tokenStore: join(TMP, 'code.json') });
    e = await refusal(status(code));
    ok(
        'oauth-code: not signed in → login_required naming `forge-mcp auth login`',
        e && e.code === 'login_required' && /auth login/.test(e.message),
        e
    );
    let authUrl = '';
    const login = loginWithCode(code, {
        browser: false,
        log: (s) => {
            const m = s.match(/https?:\/\/\S+oauth_auth\.do\S+/);
            if (m) authUrl = m[0];
        },
    });
    for (let i = 0; i < 50 && !authUrl; i++) await Bun.sleep(20);
    // "The browser": follow the authorize redirect back to the loopback server.
    const back = await fetch(authUrl, { redirect: 'follow' });
    ok('oauth-code: the loopback page says signed in', back.ok && /signed in/.test(await back.text()));
    await login;
    ok('oauth-code: PKCE exchange stored the tokens', counts.authorization_code === 1 && !!loadToken(code));
    ok('oauth-code: signed in', (await status(code)).user === 'dev');
    access.clear();
    ok('oauth-code: refresh after a 401', (await status(code)).user === 'dev');
    access.clear();
    refresh.clear();
    e = await refusal(status(code));
    ok(
        'oauth-code: refresh token gone → login_required, cache cleared',
        e && e.code === 'login_required' && !loadToken(code),
        e
    );
    // A forged redirect with the wrong state is refused (after the first login's server has let go of the port:
    // wait until the port can be bound, at most 10 s, rather than a fixed time).
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
        const free = await new Promise<boolean>((done) => {
            const probe = createServer();
            probe.once('error', () => done(false));
            probe.listen(18765, '127.0.0.1', () => probe.close(() => done(true)));
        });
        if (free) break;
        await Bun.sleep(50);
    }
    authUrl = '';
    const bad = refusal(
        loginWithCode(code, {
            browser: false,
            log: (s) => {
                const m = s.match(/https?:\/\/\S+oauth_auth\.do\S+/);
                if (m) authUrl = m[0];
            },
        })
    );
    for (let i = 0; i < 50 && !authUrl; i++) await Bun.sleep(20);
    const forged = await fetch('http://127.0.0.1:18765/callback?code=x&state=forged').catch(() => null);
    const foreignError = await fetch('http://127.0.0.1:18765/callback?error=access_denied').catch(() => null);
    let settled = false;
    bad.then(() => (settled = true));
    await Bun.sleep(50);
    ok(
        'oauth-code: a forged redirect (wrong state, or an error without the state) is ignored and the wait goes on',
        forged?.status === 400 && foreignError?.status === 400 && !settled,
        [forged?.status, foreignError?.status, settled]
    );
    // The instance's own error comes back with the sign-in's state and ends the wait.
    const realState = authUrl ? new URL(authUrl).searchParams.get('state') : '';
    await fetch(`http://127.0.0.1:18765/callback?error=access_denied&state=${realState}`).catch(() => {});
    e = await bad;
    ok('oauth-code: the instance error with the right state is reported', e && e.code === 'oauth_denied', e);

    /* ---- the workspace engine's extra reads use the same sign-in ---- */
    const rows = await new ForgeClient(cfg('apikey', { apiKey: 'apikey-123' })).tableRead('sys_update_xml', '', [
        'sys_id',
    ]);
    ok('tableRead (workspace_check) signs in the same way', rows.length === 1 && rows[0].user === 'dev');

    /* ---- config problems ---- */
    ok(
        'config: oauth-client without a secret',
        /RP_OAUTH_CLIENT_SECRET/.test(configProblem(cfg('oauth-client', {}, { clientSecret: '' })))
    );
    ok(
        'config: oauth-code without a client',
        /RP_OAUTH_CLIENT_ID/.test(configProblem(cfg('oauth-code', {}, { clientId: '' })))
    );
    ok('config: apikey without a key', /RP_API_KEY/.test(configProblem(cfg('apikey'))));
    ok('config: mtls without a cert', /RP_CLIENT_CERT/.test(configProblem(cfg('mtls'))));
    ok('config: session without g_ck', /RP_USER_TOKEN/.test(configProblem(cfg('session', { cookie: 'x' }))));
    ok(
        'config: cert without key',
        /both RP_CLIENT_CERT and RP_CLIENT_KEY/.test(
            configProblem(cfg('basic', { tls: { certFile: 'a', keyFile: '', passphrase: '', caFile: '' } }))
        )
    );

    /* ---- mTLS: a TLS server that requires a client certificate from its CA ---- */
    await mtls();
} finally {
    server.stop(true);
    rmSync(TMP, { recursive: true, force: true });
}

async function mtls(): Promise<void> {
    const ssl = (args: string[]) => spawnSync('openssl', args, { cwd: TMP, encoding: 'utf8' });
    if (ssl(['version']).status !== 0) {
        console.log('SKIP  mtls: openssl not on PATH');
        return;
    }
    const subj = (cn: string) => `/CN=${cn}`;
    writeFileSync(join(TMP, 'san.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
    const steps = [
        [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-keyout',
            'ca.key',
            '-out',
            'ca.pem',
            '-days',
            '2',
            '-subj',
            subj('Forge Test CA'),
        ],
        ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', subj('localhost')],
        [
            'x509',
            '-req',
            '-in',
            'srv.csr',
            '-CA',
            'ca.pem',
            '-CAkey',
            'ca.key',
            '-CAcreateserial',
            '-out',
            'srv.pem',
            '-days',
            '2',
            '-extfile',
            'san.cnf',
        ],
        ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'cli.key', '-out', 'cli.csr', '-subj', subj('dev')],
        [
            'x509',
            '-req',
            '-in',
            'cli.csr',
            '-CA',
            'ca.pem',
            '-CAkey',
            'ca.key',
            '-CAcreateserial',
            '-out',
            'cli.pem',
            '-days',
            '2',
        ],
    ];
    for (const s of steps) {
        const r = ssl(s);
        if (r.status !== 0) {
            console.log(`SKIP  mtls: openssl ${s[0]} failed: ${(r.stderr || '').slice(0, 200)}`);
            return;
        }
    }
    const f = (n: string) => readFileSync(join(TMP, n), 'utf8');
    const tlsServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        tls: {
            cert: f('srv.pem'),
            key: f('srv.key'),
            ca: f('ca.pem'),
            requestCert: true,
            rejectUnauthorized: true,
        } as any,
        fetch: () => Response.json({ result: { data: { enabled: true, user: 'cert-user', capabilities: {} } } }),
    });
    try {
        const base = `https://localhost:${tlsServer.port}`;
        const tls = {
            certFile: join(TMP, 'cli.pem'),
            keyFile: join(TMP, 'cli.key'),
            passphrase: '',
            caFile: join(TMP, 'ca.pem'),
        };
        const s: any = await status(cfg('mtls', { instance: base, tls }));
        ok('mtls: client certificate accepted, nothing else sent', s.user === 'cert-user', s);
        const e = await refusal(status(cfg('mtls', { instance: base, tls: { ...tls, certFile: '', keyFile: '' } })));
        ok('mtls: without the certificate the handshake fails', !!e, e);
    } finally {
        tlsServer.stop(true);
    }
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
