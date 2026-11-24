import { createHash } from 'node:crypto';

/**
 * The workspace normalization, mirrored from the instance (src/server/forge/workspace.ts normalizeFields): both
 * sides hash the same owned fields the same way, so a record hash from the snapshot can be checked and, later,
 * compared with a hash of the local files (.plans/forge-local-workspace.md §4).
 *
 * - every value a string ('' for null);
 * - CRLF → LF;
 * - booleans 'true' / 'false';
 * - a *_json field that's empty, '{}' or 'null' is '', otherwise canonical JSON (keys sorted) when it parses.
 */

export interface TableSchema {
    fields: string[];
    booleans: string[];
}

export function sha256(data: string | Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
}

function sortKeys(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v as object).sort()) out[k] = sortKeys((v as Record<string, unknown>)[k]);
        return out;
    }
    return v;
}

/** Canonical JSON: object keys sorted (the instance's canonicalJson). */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

export const lf = (s: string) => s.replace(/\r\n/g, '\n');

export function normalizeFields(schema: TableSchema, raw: Record<string, string | undefined>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const f of schema.fields) {
        let v = raw[f] === null || raw[f] === undefined ? '' : String(raw[f]);
        v = lf(v);
        if (schema.booleans.includes(f)) v = v === '1' || v === 'true' ? 'true' : 'false';
        else if (/_json$/.test(f)) {
            const t = v.trim();
            if (t === '' || t === '{}' || t === 'null') v = '';
            else {
                try {
                    v = canonicalJson(JSON.parse(t));
                } catch {
                    // Not JSON: hashed as stored.
                }
            }
        }
        out[f] = v;
    }
    return out;
}

export function recordHash(schema: TableSchema, raw: Record<string, string | undefined>): string {
    return sha256(canonicalJson(normalizeFields(schema, raw)));
}

/** Parse a stored JSON field: null when empty, '{}' or not JSON. */
export function parseJsonField(s: string | undefined): any {
    const t = (s || '').trim();
    if (!t || t === 'null') return null;
    try {
        return JSON.parse(t);
    } catch {
        return null;
    }
}

export const isTrue = (s: string | undefined) => s === 'true' || s === '1';
