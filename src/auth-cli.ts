#!/usr/bin/env bun
/**
 * `forge-mcp auth <login|status|logout>` (also `bun run auth …` in packages/forge-mcp).
 *
 *   login   FORGE_AUTH=oauth-code: authorization code + PKCE in the browser, through a one-shot loopback server
 *           on RP_OAUTH_REDIRECT_URI (default http://localhost:8765/callback, which must be the Application
 *           Registry client's Redirect URL). --no-browser prints the URL instead of opening it; --paste skips
 *           the loopback server: paste the URL the browser ended on (or just its code).
 *           oauth-password / oauth-client: gets and caches a token now. Every kind: then checks /status.
 *   status  The sign-in kind, the cached token's state (never the token) and who Forge runs as.
 *   logout  Revokes the cached refresh token (best effort) and forgets it.
 *
 * Tokens go to FORGE_TOKEN_STORE (default ~/.forge-mcp/tokens.json), never the repo.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { loadConfig, configProblem, type Config } from './config.ts';
import { ForgeClient, ForgeError } from './client.ts';
import {
    OAuthProvider,
    base64url,
    describeAuth,
    loadToken,
    pkcePair,
    saveToken,
    storedFrom,
    tlsOptions,
    tokenRequest,
} from './auth.ts';

function openBrowser(url: string): void {
    const [cmd, args] =
        process.platform === 'win32'
            ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
            : process.platform === 'darwin'
              ? ['open', [url]]
              : ['xdg-open', [url]];
    try {
        spawn(cmd, args as string[], { detached: true, stdio: 'ignore' }).unref();
    } catch {
        // The URL is printed too.
    }
}

function ask(question: string): Promise<string> {
    const rl = createInterface({ input: process.stdin as any, output: process.stderr as any });
    return new Promise((done) =>
        rl.question(question, (a) => {
            rl.close();
            done(a.trim());
        })
    );
}

/** The authorize URL for a PKCE login. */
export function authorizeUrl(c: Config, state: string, challenge: string): string {
    const u = new URL(c.oauth.authorizeUrl);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', c.oauth.clientId);
    u.searchParams.set('redirect_uri', c.oauth.redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
    if (c.oauth.scope) u.searchParams.set('scope', c.oauth.scope);
    return u.toString();
}

const PAGE = (title: string, body: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:3rem"><h1>${title}</h1><p>${body}</p></body>`;

/**
 * Wait for the browser to come back to the loopback redirect with ?code&state. One request is answered, then
 * the server stops. Listens on 127.0.0.1 (and ::1 when the redirect says localhost).
 */
export function waitForCode(
    redirectUri: string,
    state: string,
    timeoutMs = 300000
): { done: Promise<string>; stop: () => void } {
    const r = new URL(redirectUri);
    if (r.protocol !== 'http:' || !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(r.hostname))
        throw new ForgeError(
            0,
            'bad_redirect',
            `RP_OAUTH_REDIRECT_URI must be a loopback http URL (http://localhost:<port>/<path>) for the browser login, or use --paste`
        );
    const port = Number(r.port) || 80;
    const servers: { stop: (force?: boolean) => void }[] = [];
    let settle: (v: string) => void = () => {};
    let fail: (e: Error) => void = () => {};
    const done = new Promise<string>((res, rej) => {
        settle = res;
        fail = rej;
    });
    const handler = (req: Request): Response => {
        const u = new URL(req.url);
        if (u.pathname !== r.pathname) return new Response('Not found', { status: 404 });
        const err = u.searchParams.get('error');
        if (err) {
            fail(
                new ForgeError(
                    401,
                    'oauth_denied',
                    `The instance returned ${err}${u.searchParams.get('error_description') ? ': ' + u.searchParams.get('error_description') : ''}`
                )
            );
            return new Response(PAGE('Sign-in failed', 'Forge MCP was not signed in. See the terminal.'), {
                status: 400,
                headers: { 'Content-Type': 'text/html' },
            });
        }
        if (u.searchParams.get('state') !== state) {
            fail(new ForgeError(400, 'oauth_state', 'The state parameter did not match (a stale or foreign redirect)'));
            return new Response(PAGE('Sign-in failed', 'State mismatch. Run the login again.'), {
                status: 400,
                headers: { 'Content-Type': 'text/html' },
            });
        }
        settle(u.searchParams.get('code') || '');
        return new Response(PAGE('Forge MCP is signed in', 'You can close this tab.'), {
            headers: { 'Content-Type': 'text/html' },
        });
    };
    const hosts = r.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [r.hostname.replace(/^\[|\]$/g, '')];
    let why = '';
    for (const hostname of hosts) {
        try {
            servers.push(Bun.serve({ hostname, port, fetch: handler }));
        } catch (e) {
            why = (e as Error).message;
        }
    }
    if (!servers.length)
        throw new ForgeError(0, 'port_busy', `Can't listen on port ${port} for the sign-in redirect: ${why}`);
    const timer = setTimeout(
        () => fail(new ForgeError(408, 'oauth_timeout', 'No sign-in within 5 minutes')),
        timeoutMs
    );
    const stop = () => {
        clearTimeout(timer);
        // Graceful, after the answer page went out (a forced stop resets the browser's connection).
        setTimeout(() => {
            for (const s of servers) s.stop();
        }, 250);
    };
    done.then(stop, stop);
    return { done, stop };
}

/** Authorization code + PKCE; stores the tokens. */
export async function loginWithCode(
    c: Config,
    opts: { browser?: boolean; paste?: boolean; log?: (s: string) => void } = {}
): Promise<void> {
    const log = opts.log || ((s: string) => process.stderr.write(s + '\n'));
    const { verifier, challenge } = pkcePair();
    const state = base64url(randomBytes(24));
    const url = authorizeUrl(c, state, challenge);
    let code: string;
    if (opts.paste) {
        log(`Open this URL, sign in, and paste the address the browser ends on (or its code):\n\n  ${url}\n`);
        if (opts.browser !== false) openBrowser(url);
        const answer = await ask('Redirected URL or code: ');
        if (/^https?:\/\//.test(answer)) {
            const u = new URL(answer);
            if (u.searchParams.get('state') && u.searchParams.get('state') !== state)
                throw new ForgeError(400, 'oauth_state', 'The state parameter did not match');
            code = u.searchParams.get('code') || '';
        } else code = answer;
    } else {
        const wait = waitForCode(c.oauth.redirectUri, state);
        log(`Signing in to ${c.instance} in your browser (waiting on ${c.oauth.redirectUri})…`);
        if (opts.browser === false) log(`Open:\n\n  ${url}\n`);
        else {
            openBrowser(url);
            log(`If no browser opened, open:\n\n  ${url}\n`);
        }
        code = await wait.done;
    }
    if (!code) throw new ForgeError(400, 'oauth_no_code', 'No authorization code came back');
    const t = await tokenRequest(c, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: c.oauth.redirectUri,
        code_verifier: verifier,
    });
    saveToken(c, storedFrom(c, t));
    if (!t.refresh_token)
        log(
            "Note: no refresh token came back (the client's Refresh Token Lifespan may be 0); you will need to log in again when this token expires."
        );
}

async function whoami(c: Config): Promise<string> {
    const s: any = await new ForgeClient(c).get('/status');
    return s.enabled
        ? `Forge runs as ${s.user} (author=${s.capabilities && s.capabilities.author}, design=${s.capabilities && s.capabilities.design})`
        : `Signed in, but Forge is disabled on this instance (${s.property})`;
}

async function revoke(c: Config, token: string): Promise<void> {
    const body = new URLSearchParams({ token, client_id: c.oauth.clientId });
    if (c.oauth.clientSecret) body.set('client_secret', c.oauth.clientSecret);
    await fetch(c.instance + '/oauth_revoke_token.do', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(30000),
        tls: tlsOptions(c),
    } as RequestInit).catch(() => {});
}

export async function runAuthCli(argv: string[]): Promise<number> {
    const [cmd = 'status'] = argv;
    const flag = (n: string) => argv.includes('--' + n);
    const c = loadConfig();
    const problem = configProblem(c);
    console.log(`instance: ${c.instance || '(unset)'}  sign-in: ${describeAuth(c)}`);
    if (problem) {
        console.error(`config: ${problem}`);
        return 2;
    }
    const oauth = c.auth.startsWith('oauth-');
    try {
        if (cmd === 'login') {
            if (c.auth === 'oauth-code') await loginWithCode(c, { browser: !flag('no-browser'), paste: flag('paste') });
            else if (oauth) {
                saveToken(c, null);
                await new OAuthProvider(c.auth, c).valid();
            } else console.log(`FORGE_AUTH=${c.auth} has no login step; checking the connection.`);
            if (oauth) console.log(`token cached in ${c.tokenStore}`);
            console.log(await whoami(c));
            return 0;
        }
        if (cmd === 'status') {
            if (oauth) {
                const t = loadToken(c);
                console.log(
                    t
                        ? `cached token: expires ${new Date(t.expiresAt).toISOString()}${t.expiresAt < Date.now() ? ' (expired)' : ''}, refresh token: ${t.refreshToken ? 'yes' : 'no'}${t.scope ? ', scope ' + t.scope : ''}`
                        : 'cached token: none'
                );
            }
            console.log(await whoami(c));
            return 0;
        }
        if (cmd === 'logout') {
            const t = oauth ? loadToken(c) : null;
            if (t) {
                await revoke(c, t.refreshToken || t.accessToken);
                saveToken(c, null);
                console.log('signed out: token revoked (best effort) and removed from the cache');
            } else console.log(oauth ? 'nothing cached' : `FORGE_AUTH=${c.auth} keeps no tokens`);
            return 0;
        }
        console.error('Usage: forge-mcp auth <login [--no-browser] [--paste] | status | logout>');
        return 2;
    } catch (e) {
        const err = e as ForgeError;
        console.error(`error: ${err.status || ''} ${err.code || ''} ${err.message}`.replace(/\s+/g, ' ').trim());
        return 1;
    }
}

if (import.meta.main) process.exit(await runAuthCli(process.argv.slice(2)));
