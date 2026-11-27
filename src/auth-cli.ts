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
 * Tokens go to FORGE_TOKEN_STORE (default ~/.forge-mcp/tokens.json), never the repo. The sign-in flows themselves
 * live in forge-core (login.ts), shared with rpforge.
 */
import { loadConfig, configProblem } from './config.ts';
import { ForgeError } from '@quixomatic/forge-core/client.ts';
import { OAuthProvider, describeAuth, loadToken, saveToken } from '@quixomatic/forge-core/auth.ts';
import { loginWithCode, revoke, whoami } from '@quixomatic/forge-core/login.ts';

export { authorizeUrl, loginWithCode, waitForCode } from '@quixomatic/forge-core/login.ts';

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
