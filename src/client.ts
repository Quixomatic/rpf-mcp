import type { Config } from './config.ts';

/**
 * Thin client for the instance's Forge API (/api/x_312987_portal/rp_forge). Every request carries
 * X-RP-Client: forge-mcp, so the instance can switch the whole MCP channel off
 * (x_312987_portal.forge.mcp.enabled). Calls run as the configured user: their Studio roles apply.
 */

export const API_BASE = '/api/x_312987_portal/rp_forge';

export class ForgeError extends Error {
    status: number;
    code: string;
    details: unknown;
    constructor(status: number, code: string, message: string, details?: unknown) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

export class ForgeClient {
    constructor(private config: Config) {}

    private headers(json: boolean): Record<string, string> {
        const h: Record<string, string> = { Accept: 'application/json', 'X-RP-Client': 'forge-mcp' };
        if (json) h['Content-Type'] = 'application/json';
        const c = this.config;
        if (c.auth === 'bearer') h.Authorization = `Bearer ${c.token}`;
        else if (c.auth === 'session') {
            h.Cookie = c.cookie;
            h['X-UserToken'] = c.userToken;
        } else h.Authorization = `Basic ${Buffer.from(`${c.user}:${c.password}`).toString('base64')}`;
        return h;
    }

    /**
     * Switch the user's current application (the platform's application picker), the same call Studio's
     * "Switch to <app>" button makes: PUT /api/now/ui/concoursepicker/application { app_id }.
     */
    async switchApp(appId: string): Promise<void> {
        const res = await fetch(new URL(this.config.instance + '/api/now/ui/concoursepicker/application'), {
            method: 'PUT',
            headers: this.headers(true),
            body: JSON.stringify({ app_id: appId }),
            redirect: 'manual',
            signal: AbortSignal.timeout(this.config.timeoutMs),
        });
        if (res.status === 401)
            throw new ForgeError(401, 'unauthenticated', 'The instance rejected the credentials (401)');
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
        const res = await fetch(url, {
            method,
            headers: this.headers(body !== undefined),
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: 'manual',
            signal: AbortSignal.timeout(this.config.timeoutMs),
        });
        const text = await res.text();
        let parsed: any = null;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            // ServiceNow HTML error pages (wrong URL, login redirect) land here.
        }
        // Scripted REST wraps the handler's body in { result }; platform errors are { error, status }.
        const envelope = parsed && typeof parsed === 'object' && 'result' in parsed ? parsed.result : parsed;
        if (!res.ok) {
            const e = (envelope && envelope.error) || (parsed && parsed.error) || null;
            if (res.status === 401)
                throw new ForgeError(401, 'unauthenticated', 'The instance rejected the credentials (401)');
            if (res.status === 400 && e && /Requested URI does not represent any resource/.test(String(e.message)))
                throw path === '/status'
                    ? new ForgeError(404, 'forge_api_missing', 'The Forge API is not installed on this instance')
                    : new ForgeError(
                          404,
                          'forge_route_missing',
                          `The instance's Forge API has no ${path} route: update React Portal on the instance (this forge-mcp is newer)`
                      );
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
            const res = await fetch(url, {
                method: 'GET',
                headers: this.headers(false),
                redirect: 'manual',
                signal: AbortSignal.timeout(this.config.timeoutMs),
            });
            if (res.status === 401)
                throw new ForgeError(401, 'unauthenticated', 'The instance rejected the credentials (401)');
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
