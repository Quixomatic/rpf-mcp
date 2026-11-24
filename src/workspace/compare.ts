import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, sha256 } from './normalize.ts';
import { importPortal, listFiles, LOCAL_ONLY, samePrettier } from './layout.ts';

/**
 * Two-way comparison of two workspace folders (e.g. the local files and the instance rendering in .forge/base/,
 * or the parity test's reference and pull). Files byte for byte; when they differ, whether the repo's Prettier
 * makes them equal (format only); JSON files as canonical JSON; portal.mjs as data, record by record.
 */

export interface FileDiff {
    path: string;
    kind: 'format-only' | 'json-format-only' | 'content';
}

export interface FieldDiff {
    path: string;
    a: unknown;
    b: unknown;
}

export interface Comparison {
    same: number;
    onlyA: string[];
    onlyB: string[];
    differ: FileDiff[];
    portal: FieldDiff[] | null;
}

const TEXT = /\.(mjs|js|jsx|ts|tsx|css|json|md|txt|html|svg)$/i;

export async function compareDirs(a: string, b: string, opts: { skip?: Set<string> } = {}): Promise<Comparison> {
    const skip = opts.skip || LOCAL_ONLY;
    const fa = listFiles(a).filter((p) => !skip.has(p));
    const fb = listFiles(b).filter((p) => !skip.has(p));
    const sb = new Set(fb);
    const sa = new Set(fa);
    const out: Comparison = {
        same: 0,
        onlyA: fa.filter((p) => !sb.has(p)),
        onlyB: fb.filter((p) => !sa.has(p)),
        differ: [],
        portal: null,
    };
    for (const p of fa.filter((x) => sb.has(x))) {
        const ba = readFileSync(join(a, p));
        const bb = readFileSync(join(b, p));
        if (sha256(ba) === sha256(bb)) {
            out.same++;
            continue;
        }
        if (!TEXT.test(p)) {
            out.differ.push({ path: p, kind: 'content' });
            continue;
        }
        const ta = ba.toString('utf8');
        const tb = bb.toString('utf8');
        if (p.endsWith('.json')) {
            try {
                if (canonicalJson(JSON.parse(ta)) === canonicalJson(JSON.parse(tb))) {
                    out.differ.push({ path: p, kind: 'json-format-only' });
                    continue;
                }
            } catch {
                // Not JSON: compared as text below.
            }
        }
        out.differ.push({ path: p, kind: (await samePrettier(p, ta, tb)) ? 'format-only' : 'content' });
    }
    if (sa.has('portal.mjs') && sb.has('portal.mjs'))
        out.portal = diffData(await importPortal(join(a, 'portal.mjs')), await importPortal(join(b, 'portal.mjs')));
    return out;
}

/** The identity of an array element: route, key, label, or component + position. */
function idOf(v: any, i: number): string {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (typeof v.route === 'string') return 'route=' + v.route;
        if (typeof v.key === 'string') return 'key=' + v.key;
        if (typeof v.label === 'string') return 'label=' + v.label;
        if (typeof v.c === 'string') return 'c=' + v.c + '@' + (v.region || '') + '#' + i;
    }
    return '#' + i;
}

/** Structural differences between two plain-data values, with paths like pages[route=home].widgets[key=x]. */
export function diffData(a: unknown, b: unknown, path = ''): FieldDiff[] {
    if (canonicalJson(a) === canonicalJson(b)) return [];
    const isObj = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v);
    if (Array.isArray(a) && Array.isArray(b)) {
        const objects = a.concat(b).every((x) => isObj(x));
        if (!objects) return [{ path, a, b }];
        const ma = new Map(a.map((x, i) => [idOf(x, i), x]));
        const mb = new Map(b.map((x, i) => [idOf(x, i), x]));
        const out: FieldDiff[] = [];
        for (const [k, v] of ma) {
            if (!mb.has(k)) out.push({ path: `${path}[${k}]`, a: summary(v), b: undefined });
            else out.push(...diffData(v, mb.get(k), `${path}[${k}]`));
        }
        for (const [k, v] of mb) if (!ma.has(k)) out.push({ path: `${path}[${k}]`, a: undefined, b: summary(v) });
        const orderA = [...ma.keys()].filter((k) => mb.has(k));
        const orderB = [...mb.keys()].filter((k) => ma.has(k));
        if (canonicalJson(orderA) !== canonicalJson(orderB))
            out.push({ path: `${path} (order)`, a: orderA, b: orderB });
        return out;
    }
    if (isObj(a) && isObj(b)) {
        const out: FieldDiff[] = [];
        const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
        for (const k of keys) out.push(...diffData((a as any)[k], (b as any)[k], path ? `${path}.${k}` : k));
        return out;
    }
    return [{ path, a, b }];
}

function summary(v: any): unknown {
    if (!v || typeof v !== 'object') return v;
    const s = JSON.stringify(v);
    return s.length > 300 ? s.slice(0, 300) + '…' : v;
}
