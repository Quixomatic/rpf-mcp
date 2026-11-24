import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AuthMode, Config } from './config.ts';
import { ForgeError } from './errors.ts';

/**
 * Pluggable sign-in for forge-mcp (FORGE_AUTH, see config.ts). A provider adds its headers to every request
 * (Forge API, Table API reads, the picker call) and, after a 401, gets a fresh credential once (OAuth refresh /
 * re-grant). OAuth tokens are cached in the user's home (FORGE_TOKEN_STORE, default ~/.forge-mcp/tokens.json,
 * owner-only), never in the repo, and nothing here logs a secret: errors name settings and kinds, not values.
 */

export interface AuthProvider {
    readonly kind: AuthMode;
    /** The auth headers for one request (may fetch or refresh a token first). */
    headers(): Promise<Record<string, string>>;
    /** After a 401: drop the credential that failed and get a fresh one. true = worth retrying once. */
    recover(): Promise<boolean>;
    /** Why a 401 / 403 probably happened with this kind, and what to do (no secrets). */
    hint(status: number): string;
}

/* ---------------- TLS (mutual auth) ---------------- */

let tlsCache: { key: string; value: Record<string, unknown> | undefined } | null = null;

/**
 * Bun fetch `tls` options when a client certificate is configured (any kind may present one; FORGE_AUTH=mtls
 * sends nothing else). Read once per configuration.
 */
export function tlsOptions(c: Config): Record<string, unknown> | undefined {
    const key = [c.tls.certFile, c.tls.keyFile, c.tls.caFile].join('|');
    if (tlsCache && tlsCache.key === key) return tlsCache.value;
    let value: Record<string, unknown> | undefined;
    if (c.tls.certFile && c.tls.keyFile) {
        value = { cert: readFileSync(c.tls.certFile, 'utf8'), key: readFileSync(c.tls.keyFile, 'utf8') };
        if (c.tls.passphrase) value.passphrase = c.tls.passphrase;
        if (c.tls.caFile) value.ca = readFileSync(c.tls.caFile, 'utf8');
    } else if (c.tls.caFile) value = { ca: readFileSync(c.tls.caFile, 'utf8') };
    tlsCache = { key, value };
    return value;
}

/* ---------------- Token store ---------------- */

export interface StoredToken {
    accessToken: string;
    refreshToken?: string;
    /** Epoch ms. */
    expiresAt: number;
    savedAt: number;
    kind: AuthMode;
    scope?: string;
}

export function tokenKey(c: Config): string {
    const who = c.auth === 'oauth-password' ? c.user : c.auth === 'oauth-client' ? '(client)' : '(browser)';
    return `${c.instance}|${c.auth}|${c.oauth.clientId}|${who}`;
}

function readStore(file: string): Record<string, StoredToken> {
    if (!existsSync(file)) return {};
    try {
        const v = JSON.parse(readFileSync(file, 'utf8'));
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
}

export function loadToken(c: Config): StoredToken | null {
    return readStore(c.tokenStore)[tokenKey(c)] || null;
}

export function saveToken(c: Config, t: StoredToken | null): void {
    const all = readStore(c.tokenStore);
    if (t) all[tokenKey(c)] = t;
    else delete all[tokenKey(c)];
    const dir = dirname(c.tokenStore);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${c.tokenStore}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    renameSync(tmp, c.tokenStore);
    try {
        chmodSync(c.tokenStore, 0o600);
    } catch {
        // Windows: the file lives in the user's profile, which only they can read.
    }
}

/* ---------------- OAuth token endpoint ---------------- */

const GRANT_HINTS: Record<string, string> = {
    password:
        'Check RP_USER / RP_PASSWORD and RP_OAUTH_CLIENT_ID / RP_OAUTH_CLIENT_SECRET (an active Application Registry client of type "OAuth API endpoint for external clients"; confidential clients need the secret), and that glide.oauth.inbound.ropc.grant_type.disabled is not true. SSO-only users cannot use the password grant: use oauth-code.',
    client_credentials:
        'The client credentials grant needs the system property glide.oauth.inbound.client.credential.grant_type.enabled = true and an "OAuth Application User" on the Application Registry client (the user Forge then runs as; give it a Studio role). Check RP_OAUTH_CLIENT_ID / RP_OAUTH_CLIENT_SECRET.',
    authorization_code:
        "The code was refused: it expired (use it within a minute), the redirect URI differs from the client's Redirect URL, or the PKCE verifier did not match. Run `forge-mcp auth login` again.",
    refresh_token:
        "The refresh token expired or was revoked (the client's Refresh Token Lifespan). Sign in again: `forge-mcp auth login`.",
};

export interface TokenResponse {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
}

/** POST <instance>/oauth_token.do (form body; ServiceNow reads OAuth parameters from the body only). */
export async function tokenRequest(c: Config, params: Record<string, string>): Promise<TokenResponse> {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) body.set(k, v);
    body.set('client_id', c.oauth.clientId);
    if (c.oauth.clientSecret) body.set('client_secret', c.oauth.clientSecret);
    if (c.oauth.scope && !body.has('scope') && params.grant_type !== 'refresh_token') body.set('scope', c.oauth.scope);
    let res: Response;
    try {
        res = await fetch(c.oauth.tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(Math.min(c.timeoutMs, 60000)),
            tls: tlsOptions(c),
        } as RequestInit);
    } catch (e) {
        throw new ForgeError(0, 'oauth_unreachable', `Could not reach ${c.oauth.tokenUrl}: ${(e as Error).message}`);
    }
    const j: any = await res.json().catch(() => null);
    if (!res.ok || !j || !j.access_token) {
        const grant = params.grant_type;
        const why =
            j && (j.error || j.error_description)
                ? `${j.error || ''}${j.error_description ? ': ' + j.error_description : ''}`
                : 'no token in the response';
        throw new ForgeError(
            res.status === 200 ? 502 : res.status,
            'oauth_token_failed',
            `OAuth ${grant} grant failed at ${new URL(c.oauth.tokenUrl).pathname} (HTTP ${res.status}, ${why}). ${GRANT_HINTS[grant] || ''}`.trim()
        );
    }
    return j as TokenResponse;
}

export function storedFrom(c: Config, t: TokenResponse, previousRefresh?: string): StoredToken {
    const now = Date.now();
    return {
        accessToken: t.access_token,
        // ServiceNow may not rotate the refresh token on refresh: keep the old one then.
        refreshToken: t.refresh_token || previousRefresh,
        expiresAt: now + (Number(t.expires_in) > 0 ? Number(t.expires_in) : 1800) * 1000,
        savedAt: now,
        kind: c.auth,
        scope: t.scope,
    };
}

/* ---------------- PKCE ---------------- */

export function base64url(buf: Buffer): string {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function pkcePair(): { verifier: string; challenge: string } {
    const verifier = base64url(randomBytes(48)); // 64 chars, inside RFC 7636's 43–128
    return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

/* ---------------- Providers ---------------- */

class StaticProvider implements AuthProvider {
    constructor(
        readonly kind: AuthMode,
        private h: Record<string, string>,
        private why401: string
    ) {}
    async headers() {
        return { ...this.h };
    }
    async recover() {
        return false;
    }
    hint(status: number) {
        return status === 401 ? this.why401 : FORBIDDEN_HINT;
    }
}

const FORBIDDEN_HINT =
    'Signed in, but refused: the user needs a React Portal Studio role (developer, designer or publisher; admin inherits), and an OAuth token must not be limited by a REST API auth scope that leaves out rp_forge.';

/** The OAuth kinds: a cached access token, refreshed before expiry and once more after a 401. */
export class OAuthProvider implements AuthProvider {
    private token: StoredToken | null = null;
    private inflight: Promise<StoredToken> | null = null;

    constructor(
        readonly kind: AuthMode,
        private c: Config
    ) {
        this.token = loadToken(c);
    }

    async headers() {
        const t = await this.valid();
        return { Authorization: `Bearer ${t.accessToken}` };
    }

    async recover() {
        const failed = this.token && this.token.accessToken;
        if (this.token) this.token = { ...this.token, expiresAt: 0 };
        // A failed refresh / grant throws its own error (login_required, oauth_token_failed): it says more than
        // the 401 that led here.
        const t = await this.valid();
        return t.accessToken !== failed;
    }

    hint(status: number) {
        if (status !== 401) return FORBIDDEN_HINT;
        return this.kind === 'oauth-client'
            ? "A fresh client-credentials token was refused too: check the client's OAuth Application User (active, not locked out) and any API access policy on rp_forge (it must allow OAuth)."
            : 'A fresh OAuth token was refused too: the user may be locked out or inactive, or an API access policy on rp_forge does not allow OAuth.';
    }

    /** A token that is good for at least another minute; one refresh / grant at a time. */
    valid(): Promise<StoredToken> {
        const t = this.token;
        if (t && t.expiresAt - 60000 > Date.now()) return Promise.resolve(t);
        if (!this.inflight)
            this.inflight = this.renew().finally(() => {
                this.inflight = null;
            });
        return this.inflight;
    }

    private async renew(): Promise<StoredToken> {
        // Another process (the CLI, a second MCP) may have refreshed meanwhile.
        const disk = loadToken(this.c);
        if (disk && disk.expiresAt - 60000 > Date.now() && (!this.token || disk.accessToken !== this.token.accessToken))
            return (this.token = disk);
        const refresh = (this.token && this.token.refreshToken) || (disk && disk.refreshToken);
        if (refresh) {
            try {
                const r = await tokenRequest(this.c, { grant_type: 'refresh_token', refresh_token: refresh });
                return this.keep(storedFrom(this.c, r, refresh));
            } catch (e) {
                // Expired / revoked refresh token: fall through to a new grant (or a login prompt).
                if (this.kind === 'oauth-code') {
                    saveToken(this.c, null);
                    this.token = null;
                    throw new ForgeError(
                        401,
                        'login_required',
                        `The saved sign-in expired (${(e as ForgeError).message}). Run \`forge-mcp auth login\` (bun run auth login in packages/forge-mcp).`
                    );
                }
            }
        }
        if (this.kind === 'oauth-password') {
            const r = await tokenRequest(this.c, {
                grant_type: 'password',
                username: this.c.user,
                password: this.c.password,
            });
            return this.keep(storedFrom(this.c, r));
        }
        if (this.kind === 'oauth-client') {
            const r = await tokenRequest(this.c, { grant_type: 'client_credentials' });
            return this.keep(storedFrom(this.c, r));
        }
        throw new ForgeError(
            401,
            'login_required',
            `Not signed in for ${this.c.instance} (FORGE_AUTH=oauth-code). Run \`forge-mcp auth login\` (bun run auth login in packages/forge-mcp) once; the refresh token keeps it signed in.`
        );
    }

    keep(t: StoredToken): StoredToken {
        this.token = t;
        saveToken(this.c, t);
        return t;
    }
}

export function createAuth(c: Config): AuthProvider {
    switch (c.auth) {
        case 'oauth-password':
        case 'oauth-client':
        case 'oauth-code':
            return new OAuthProvider(c.auth, c);
        case 'bearer':
            return new StaticProvider(
                'bearer',
                { Authorization: `Bearer ${c.token}` },
                'RP_TOKEN was refused: it expired (ServiceNow access tokens last 30 minutes by default), was revoked, or belongs to another instance. Get a new one, or use FORGE_AUTH=oauth-code / oauth-password, which refresh themselves.'
            );
        case 'apikey':
            return new StaticProvider(
                'apikey',
                { [c.apiKeyHeader]: c.apiKey },
                `The API key (header ${c.apiKeyHeader}) was refused: the key is unknown, inactive or expired, or rp_forge has no REST API access policy with an API key authentication profile (docs/guide/studio/forge-mcp.md#authentication).`
            );
        case 'mtls':
            return new StaticProvider(
                'mtls',
                {},
                'The client certificate was not accepted: it is not mapped to an active user (Certificate Based Authentication > User to Certificate Mapping), its CA is not in the CA Certificate Chain, inbound certificate auth is not enabled for the instance, or an API access policy on rp_forge leaves certificates out.'
            );
        case 'session':
            return new StaticProvider(
                'session',
                { Cookie: c.cookie, 'X-UserToken': c.userToken },
                "The session was refused: it expired or signed out, or RP_USER_TOKEN (the page's g_ck) is not the token of RP_COOKIE's session. Copy both again from a signed-in browser tab."
            );
        default:
            return new StaticProvider(
                'basic',
                { Authorization: `Basic ${Buffer.from(`${c.user}:${c.password}`).toString('base64')}` },
                'RP_USER / RP_PASSWORD were refused: wrong password, a locked or inactive user, an SSO-only user without a local password (use oauth-code), or an API access policy on rp_forge without a basic auth profile.'
            );
    }
}

/** One line about the configured sign-in, for logs and `check` (never a secret). */
export function describeAuth(c: Config): string {
    const cert = c.tls.certFile ? ' + client certificate' : '';
    switch (c.auth) {
        case 'basic':
            return `basic (${c.user})${cert}`;
        case 'oauth-password':
            return `oauth-password (${c.user}, client ${c.oauth.clientId.slice(0, 6)}…)${cert}`;
        case 'oauth-client':
            return `oauth-client (client ${c.oauth.clientId.slice(0, 6)}…)${cert}`;
        case 'oauth-code':
            return `oauth-code (client ${c.oauth.clientId.slice(0, 6)}…)${cert}`;
        default:
            return c.auth + cert;
    }
}
