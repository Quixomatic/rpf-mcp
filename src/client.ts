import type { Config } from './config.ts';
import { createAuth, tlsOptions, type AuthProvider } from './auth.ts';
import { ForgeError } from './errors.ts';

export { ForgeError };

/**
 * Thin client for the instance's Forge API (/api/x_312987_portal/rp_forge). Every request carries
 * X-RP-Client: forge-mcp, so the instance can switch the whole MCP channel off
 * (x_312987_portal.forge.mcp.enabled). Calls run as the user the configured sign-in resolves to (FORGE_AUTH,
 * auth.ts): their Studio roles apply. The MCP tools and the workspace engine both go through this client.
 */

export const API_BASE = '/api/x_312987_portal/rp_forge';

/** A 401, or a redirect to a login page (session / certificate sign-in that didn't take). */
function unauthenticated(res: Response): boolean {
    if (res.status === 401) return true;
    if (res.status >= 300 && res.status < 400) {
        const to = res.headers.get('location') || '';
        return /login|logout|auth|saml|sso/i.test(to) || !to;
    }
    return false;
}

/** The platform's own error message ({ error: { message, detail } }), when the body is JSON. */
function platformDetail(parsed: any): string {
    const e = parsed && (parsed.error || (parsed.result && parsed.result.error));
    if (!e) return '';
    const m = [e.message, e.detail].filter((x) => x && typeof x === 'string');
    return m.join(' – ').slice(0, 200);
}

export class ForgeClient {
    readonly auth: AuthProvider;

    constructor(private config: Config) {
        this.auth = createAuth(config);
    }

    /**
     * One authenticated request to the instance: the sign-in's headers, the forge-mcp header, the client
     * certificate when configured. After a 401 the provider gets a fresh credential (OAuth refresh / re-grant)
     * and the request is sent once more. `forge: false` leaves X-RP-Client off (kill switch tests).
     */
    async send(
        pathOrUrl: string | URL,
        init: { method?: string; body?: string; json?: boolean; forge?: boolean } = {}
    ): Promise<Response> {
        const url = pathOrUrl instanceof URL ? pathOrUrl : new URL(this.config.instance + pathOrUrl);
        const attempt = async (): Promise<Response> => {
            const h: Record<string, string> = { Accept: 'application/json', ...(await this.auth.headers()) };
            if (init.forge !== false) h['X-RP-Client'] = 'forge-mcp';
            if (init.json) h['Content-Type'] = 'application/json';
            return fetch(url, {
                method: init.method || 'GET',
                headers: h,
                body: init.body,
                redirect: 'manual',
                signal: AbortSignal.timeout(this.config.timeoutMs),
                tls: tlsOptions(this.config),
            } as RequestInit);
        };
        let res = await attempt();
        if (unauthenticated(res) && (await this.auth.recover())) {
            await res.body?.cancel().catch(() => {});
            res = await attempt();
        }
        return res;
    }

    /** A 401 (or login redirect) / platform 403 as a ForgeError naming the sign-in kind and the likely cause. */
    authError(res: Response, detail = ''): ForgeError {
        const status = unauthenticated(res) ? 401 : res.status;
        const what = status === 401 ? 'rejected the credentials' : 'refused the request';
        return new ForgeError(
            status,
            status === 401 ? 'unauthenticated' : 'forbidden',
            `The instance ${what} (FORGE_AUTH=${this.auth.kind}, HTTP ${res.status}${detail ? ': ' + detail : ''}). ${this.auth.hint(status)}`
        );
    }

    /**
     * Switch the user's current application (the platform's application picker), the same call Studio's
     * "Switch to <app>" button makes: PUT /api/now/ui/concoursepicker/application { app_id }.
     */
    async switchApp(appId: string): Promise<void> {
        const res = await this.send(new URL(this.config.instance + '/api/now/ui/concoursepicker/application'), {
            method: 'PUT',
            json: true,
            body: JSON.stringify({ app_id: appId }),
        });
        if (unauthenticated(res)) throw this.authError(res);
        if (!res.ok)
            throw new ForgeError(
                res.status,
                `http_${res.status}`,
                `Could not switch the application (HTTP ${res.status})`
            );
    }

    async request<T = any>(
        method: 'GET' | 'POST',
        path: string,
        query?: Record<string, unknown>,
        body?: unknown
    ): Promise<T> {
        const url = new URL(this.config.instance + API_BASE + path);
        for (const [k, v] of Object.entries(query || {})) {
            if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
        }
        const res = await this.send(url, {
            method,
            json: body !== undefined,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let parsed: any = null;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            // ServiceNow HTML error pages (wrong URL, login redirect) land here.
        }
        if (unauthenticated(res)) throw this.authError(res, platformDetail(parsed));
        // Scripted REST wraps the handler's body in { result }; platform errors are { error, status }.
        const envelope = parsed && typeof parsed === 'object' && 'result' in parsed ? parsed.result : parsed;
        if (!res.ok) {
            const e = (envelope && envelope.error) || (parsed && parsed.error) || null;
            if (res.status === 400 && e && /Requested URI does not represent any resource/.test(String(e.message)))
                throw path === '/status'
                    ? new ForgeError(404, 'forge_api_missing', 'The Forge API is not installed on this instance')
                    : new ForgeError(
                          404,
                          'forge_route_missing',
                          `The instance's Forge API has no ${path} route: update React Portal on the instance (this forge-mcp is newer)`
                      );
            // A 403 without Forge's own code is the platform's (the rp_forge ACL, an access policy, a token scope).
            if (res.status === 403 && !(e && e.code)) throw this.authError(res, platformDetail(parsed));
            throw new ForgeError(
                res.status,
                (e && e.code) || `http_${res.status}`,
                (e && (e.message || e.detail)) || `HTTP ${res.status}`,
                e && e.details
            );
        }
        if (!envelope) throw new ForgeError(502, 'bad_response', `Unexpected non-JSON response (HTTP ${res.status})`);
        return (envelope.data !== undefined ? envelope.data : envelope) as T;
    }

    /**
     * Read-only Table API rows (GET /api/now/table/<table>), paged, raw values. Only for diagnostics the Forge
     * API has no read for (workspace_check updateSet: sys_update_xml); the platform's ACLs apply (reading
     * update sets needs admin).
     */
    async tableRead(table: string, query: string, fields: string[], max = 20000): Promise<Record<string, string>[]> {
        const out: Record<string, string>[] = [];
        const page = 1000;
        for (let offset = 0; offset < max; offset += page) {
            const url = new URL(this.config.instance + '/api/now/table/' + table);
            url.searchParams.set('sysparm_query', query);
            url.searchParams.set('sysparm_fields', fields.join(','));
            url.searchParams.set('sysparm_limit', String(page));
            url.searchParams.set('sysparm_offset', String(offset));
            url.searchParams.set('sysparm_exclude_reference_link', 'true');
            const res = await this.send(url);
            if (unauthenticated(res)) throw this.authError(res);
            if (!res.ok)
                throw new ForgeError(
                    res.status,
                    `http_${res.status}`,
                    `Table API read of ${table} failed (HTTP ${res.status}${res.status === 403 ? ': the user may not read it' : ''})`
                );
            const body: any = await res.json().catch(() => null);
            const rows: Record<string, string>[] = (body && body.result) || [];
            out.push(...rows);
            if (rows.length < page) break;
        }
        return out;
    }

    get<T = any>(path: string, query?: Record<string, unknown>): Promise<T> {
        return this.request<T>('GET', path, query);
    }

    post<T = any>(path: string, body: unknown): Promise<T> {
        return this.request<T>('POST', path, undefined, body);
    }
}
