import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatFile, MANIFEST, writeText } from './layout.ts';
import type { ManifestRecord } from './serialize.ts';

/**
 * forge.workspace.json (.plans/forge-local-workspace.md §4.1): committed with the files. Per instance, the base
 * state of every record the workspace tracks (natural key → sys_id, owning app, counters, revision, hash, and
 * per-file hashes for components and themes), so status can tell local changes from instance changes.
 */

export interface InstanceState {
    url: string;
    app: { scope: string; id: string; name: string };
    updateSet: { name: string; id: string };
    portal: { slug: string; id: string };
    reactPortal: string;
    syncedAt: string;
    syncedBy: string;
    user: string;
    schemaHash: string;
    /** 2: file hashes are file-space hashes (status.ts fileHash: JSON canonical, text LF) and units carry `unit`. */
    hashVersion?: number;
    /** Files and units whose base content is unknown (.forge/base/ rebuilt without them): status can't tell sides. */
    unknownBase?: string[];
    records: Record<string, ManifestRecord>;
    /** workspace_rename: local renames not pushed yet (rename.ts); dropped once the instance has the new key. */
    renames?: Rename[];
    images: Record<string, { id: string; scope: string; sha256: string; size: number; modCount: number }>;
    dependencies: Record<string, { id: string; scope: string; revision: number; build: string }>;
}

/** A local rename of a structure record (rename.ts): push updates the record by sys_id. */
export interface Rename {
    /** Natural keys, old and new (the old one as the instance and the base still have it). */
    from: string;
    to: string;
    /** The record's sys_id and table. */
    id: string;
    table: string;
    /** The identity field on the instance and the value it gets (done when the instance has it). */
    field: string;
    value: string;
    at: string;
}

export interface Manifest {
    format: 1;
    /** Natural keys the workspace never pulls or reports (Q-F), e.g. "item:primary/More". */
    ignore: string[];
    /** Images pulled even when nothing in the files names them. */
    images: string[];
    instances: Record<string, InstanceState>;
}

export function instanceKey(url: string): string {
    try {
        return new URL(url).hostname.split('.')[0];
    } catch {
        return url;
    }
}

export function readManifest(dir: string): Manifest | null {
    const f = join(dir, MANIFEST);
    if (!existsSync(f)) return null;
    const m = JSON.parse(readFileSync(f, 'utf8'));
    if (m.format !== 1) throw new Error(`${MANIFEST}: unsupported format ${m.format}`);
    return { format: 1, ignore: m.ignore || [], images: m.images || [], instances: m.instances || {} };
}

/** Sorted keys everywhere, then Prettier: the file diffs cleanly in git. */
function sorted(v: any): any {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') {
        const out: any = {};
        for (const k of Object.keys(v).sort()) out[k] = sorted(v[k]);
        return out;
    }
    return v;
}

export async function writeManifest(dir: string, m: Manifest): Promise<void> {
    const body = {
        format: m.format,
        ignore: m.ignore.slice().sort(),
        images: m.images.slice().sort(),
        instances: sorted(m.instances),
    };
    writeText(dir, MANIFEST, await formatFile(MANIFEST, JSON.stringify(body, null, 4) + '\n'));
}
