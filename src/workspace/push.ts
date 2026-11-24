import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeClient } from '../client.ts';
import { ForgeError } from '../client.ts';
import { canonicalJson, normalizeFields, sha256 } from './normalize.ts';
import { fetchImage, type SnapRecord } from './snapshot.ts';
import { ensureForgeDir, listFiles, LOCAL_ONLY, writeBytes, writeText } from './layout.ts';
import {
    analyze,
    componentDir,
    isBinary,
    recordOfPath,
    report,
    snapRecordFor,
    workspaceDir,
    type Analysis,
    type Entry,
} from './status.ts';
import { applyOps, type Op } from './resolve.ts';
import { diffData } from './compare.ts';
import { unifiedDiff } from './diff.ts';
import { ownFields, type Unit } from './units.ts';
import {
    componentRecord,
    CONTENT_TYPES,
    criteriaColumn,
    criteriaRefs,
    criteriaTable,
    FILE_FIELDS,
    sourceFileRecord,
    themeRecord,
    THEME_FILE_FIELDS,
    unitRecord,
    type RawRecord,
    type RefContext,
} from './records.ts';

/**
 * workspace_push (.plans/forge-local-workspace.md §6): local changes → the instance, through
 * POST /write/apply_workspace (src/server/forge/workspace-push.ts), chunked.
 *
 * 1. A full three-way analysis (status.ts). Default push: conflicts, conflict markers and entries without a
 *    known base stop it; instance changes are left alone (pull takes them). force: every entry where the
 *    local files differ from the instance is written to match the files (instance changes and conflicts
 *    included); the dry run lists every instance change it overwrites, with who and when.
 * 2. Records: units of portal.mjs and component / theme / image files → raw fields (records.ts). An update
 *    sends only the fields where the local record differs from the instance's (both through records.ts), and
 *    carries the counters the analysis read (sys_mod_count, source_revision): anything that moved since is a
 *    409 on the instance and nothing in that chunk runs.
 * 3. Chunks: components (≈ 900 KB / 15 per request), then structure, theme, criteria and images in the last
 *    chunk, which also refreshes instance CSS and reprocesses once.
 * 4. dryRun: every chunk's plan from the instance's own prepare(), and one planHash (saved with the payload
 *    in .forge/last-plan.json). The real run needs that planHash, refuses if the local files changed since,
 *    re-checks every chunk's plan, then writes, in the portal's app and update set (switched, verified and
 *    restored by the instance per request).
 * 5. After the writes: the base moves to the instance for every pushed record (as resolve's applyOps does),
 *    and the status must be clean for them.
 *
 * Never deletes: records removed from the files are reported (active: false deactivates); source files only
 * from removeFiles; criteria links follow the file.
 */

export interface PushArgs {
    workspace: string;
    dryRun?: boolean;
    force?: boolean;
    planHash?: string;
    /** Source files to delete on the instance (paths or file:<uid>:<path> keys), after a dry run. */
    removeFiles?: string[];
    /** Finish an interrupted push: compile what it left and reprocess, even with nothing to write. */
    reprocess?: boolean;
    chunkKb?: number;
    chunkComponents?: number;
}

const DEFAULT_CHUNK_KB = 900;
const DEFAULT_CHUNK_COMPONENTS = 15;
const LOCK_MS = 15 * 60 * 1000;

interface RecordOp {
    key: string;
    table: string;
    id?: string;
    expect?: { modCount: number; revision?: number };
    fields: Record<string, string>;
}
interface CriteriaOp {
    key: string;
    table: string;
    owner: string;
    criteria: { id?: string; name?: string }[];
    expect: string[];
}
interface ImageOp {
    key: string;
    name: string;
    id?: string;
    expect?: { modCount: number };
    contentType: string;
    base64: string;
}
interface RemoveFileOp {
    key: string;
    id: string;
    expect?: { modCount: number };
}

interface ComponentGroup {
    uid: string;
    isNew: boolean;
    records: RecordOp[];
    removeFiles: RemoveFileOp[];
    bytes: number;
}

export interface ChunkBody {
    portal: string;
    targetApp: string;
    updateSet: string;
    chunk: { index: number; count: number };
    records: RecordOp[];
    criteria: CriteriaOp[];
    images: ImageOp[];
    removeFiles: RemoveFileOp[];
    compile: string[];
    compileTheme?: string;
    finalize: { css: string[]; reprocess: boolean } | null;
    pending: string[];
    force: boolean;
}

interface Pending {
    compile: string[];
    css: string[];
    since: string;
}

/* ---------------- Local fingerprint, lock, pending ---------------- */

/** Every workspace file's bytes (except .forge/): the real run refuses if anything changed since the dry run. */
function fingerprint(dir: string): string {
    const parts: string[] = [];
    for (const p of listFiles(dir))
        if (!LOCAL_ONLY.has(p) || p === 'forge.workspace.json')
            parts.push(p + ':' + sha256(readFileSync(join(dir, p))));
    return sha256(parts.join('\n'));
}

function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const forge = ensureForgeDir(dir);
    const lock = join(forge, 'push.lock');
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < LOCK_MS)
        throw new Error(
            `Another workspace_push holds ${lock} (started ${statSync(lock).mtime.toISOString()}); wait for it, or delete the lock if it died`
        );
    writeFileSync(lock, String(process.pid), 'utf8');
    return fn().finally(() => rmSync(lock, { force: true }));
}

function readPending(dir: string): Pending | null {
    const f = join(dir, '.forge', 'push-pending.json');
    if (!existsSync(f)) return null;
    try {
        return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
        return null;
    }
}

function writePending(dir: string, p: Pending | null): void {
    const f = join(ensureForgeDir(dir), 'push-pending.json');
    if (!p) rmSync(f, { force: true });
    else writeFileSync(f, JSON.stringify(p, null, 2), 'utf8');
}

/**
 * What a push still owes if it stops part way: every chunk's compiles and the last chunk's instance CSS, with
 * components created by this push resolved to the sys_ids the chunks returned so far (ids: op key → sys_id).
 * A new component no chunk has returned yet wasn't created, so nothing is owed for it.
 */
export function pendingAfter(bodies: ChunkBody[], ids: Record<string, string>, since: string): Pending {
    const resolve = (c: string): string | null => {
        if (c.startsWith('@')) return ids[c.slice(1)] || null;
        if (c.startsWith('component:')) return ids[c] || null;
        return c;
    };
    const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))];
    const last = bodies[bodies.length - 1];
    return {
        compile: uniq(bodies.flatMap((b) => b.compile).map(resolve)),
        css: uniq(((last && last.finalize) || { css: [] as string[] }).css.map(resolve)),
        since,
    };
}

/* ---------------- Building the payload ---------------- */

interface Build {
    groups: Map<string, ComponentGroup>;
    structure: RecordOp[];
    theme: RecordOp | null;
    criteria: CriteriaOp[];
    images: ImageOp[];
    /** Entries pushed (status ids). */
    pushed: string[];
    /** Records removed from the files (kept on the instance). */
    kept: { id: string; note: string }[];
    /** Instance changes the push overwrites (force). */
    overwrites: Record<string, unknown>[];
    /** Instance changes left alone (default push). */
    skipped: { id: string; state: string; note: string }[];
    problems: string[];
}

const KIND_ORDER = [
    'portal',
    'page',
    'panel',
    'variant',
    'menu',
    'item',
    'placement',
    'viewRule',
    'recordField',
    'formatter',
];

function depth(units: Map<string, Unit>, key: string): number {
    let d = 0;
    let u = units.get(key);
    while (u && u.parent && d < 50) {
        d++;
        u = units.get(u.parent);
    }
    return d;
}

function snapIndex(a: Analysis): Map<string, SnapRecord & { revision?: number }> {
    const m = new Map<string, SnapRecord & { revision?: number }>();
    for (const r of a.snap.records) m.set(r.id, r);
    for (const c of a.snap.components) {
        m.set(c.id, c);
        for (const f of c.files) m.set(f.id, f);
    }
    return m;
}

function refContext(a: Analysis, units: Map<string, Unit>): RefContext {
    const comps = new Map<string, string>();
    for (const r of Object.values(a.snap.refs)) comps.set(r.uniqueId, r.id);
    for (const c of a.snap.components) comps.set(c.uniqueId, c.id);
    return {
        pid: a.snap.portal.id,
        idOf: (key) => {
            const rec = a.ser.records[key];
            return rec && rec.id && !rec.id.includes(',') ? rec.id : null;
        },
        componentId: (uid) => comps.get(uid) || null,
        themeId: (key) => (a.snap.theme && a.snap.theme.key === key ? a.snap.theme.id : null),
        units,
    };
}

/** Normalized field equality (the snapshot's normalization), field by field. */
function changedFields(
    a: Analysis,
    table: string,
    local: Record<string, string>,
    remote: Record<string, string>,
    only?: string[]
): string[] {
    const schema = a.snap.schema[table];
    const nl = normalizeFields(schema, local);
    const nr = normalizeFields(schema, remote);
    return schema.fields.filter((f) => (!only || only.includes(f)) && f in local && nl[f] !== nr[f]);
}

const readLocal = (a: Analysis, p: string): string | null =>
    existsSync(join(a.dir, p)) ? readFileSync(join(a.dir, p), 'utf8').replace(/\r\n/g, '\n') : null;

/** The virtual files of a component / theme folder, local or instance side. */
function folderFiles(a: Analysis, side: 'local' | 'instance', prefix: string, names: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const n of names) {
        const v =
            side === 'local'
                ? readLocal(a, prefix + n)
                : a.rFiles && a.rFiles.has(prefix + n)
                  ? a.rFiles.get(prefix + n)!
                  : null;
        if (v !== null) out[n] = v;
    }
    return out;
}

function expectOf(idx: Map<string, SnapRecord & { revision?: number }>, id: string, revision?: number) {
    const r = idx.get(id);
    if (!r) return undefined;
    return revision === undefined ? { modCount: r.modCount } : { modCount: r.modCount, revision };
}

function buildPayload(a: Analysis, selected: Entry[], args: PushArgs, force: boolean): Build {
    const out: Build = {
        groups: new Map(),
        structure: [],
        theme: null,
        criteria: [],
        images: [],
        pushed: [],
        kept: [],
        overwrites: [],
        skipped: [],
        problems: [],
    };
    const idx = snapIndex(a);
    const lctx = refContext(a, a.lUnits);
    const rctx = refContext(a, a.rUnits);
    const idByName = new Map<string, string>();
    for (const c of a.snap.criteria) if (c.unique) idByName.set(c.name, c.id);
    const removeWanted = new Set((args.removeFiles || []).map((x) => x.replace(/\\/g, '/')));

    const group = (uid: string): ComponentGroup => {
        let g = out.groups.get(uid);
        if (!g) {
            g = { uid, isNew: !a.ser.records[`component:${uid}`], records: [], removeFiles: [], bytes: 0 };
            out.groups.set(uid, g);
        }
        return g;
    };

    // Units (portal.mjs records and criteria lists).
    const unitEntries = selected.filter((e) => e.unit);
    for (const e of unitEntries) {
        const l = a.lUnits.get(e.id) || null;
        const r = a.rUnits.get(e.id) || null;
        if (l && l.kind === 'criteria') {
            const owner = l.parent!;
            const side = e.id.endsWith(':cannot') ? 'cannot' : 'can';
            const table = criteriaTable(owner, side);
            out.criteria.push(criteriaOp(a, e.id, table, owner, criteriaRefs(l.value, idByName)));
            out.pushed.push(e.id);
            continue;
        }
        if (!l) {
            if (r && r.kind === 'criteria') {
                // The list was removed from the file: the links go (Q-D), the criteria records stay.
                const owner = r.parent!;
                const side = e.id.endsWith(':cannot') ? 'cannot' : 'can';
                out.criteria.push(criteriaOp(a, e.id, criteriaTable(owner, side), owner, []));
                out.pushed.push(e.id);
            } else if (r)
                out.kept.push({
                    id: e.id,
                    note: 'removed from portal.mjs: never deleted (set active: false to deactivate)',
                });
            continue;
        }
        const want = unitRecord(lctx, l);
        if (!want) continue;
        const rec = a.ser.records[e.id];
        if (!r || !rec) {
            out.structure.push({ key: e.id, table: want.table, fields: want.fields });
            out.pushed.push(e.id);
            continue;
        }
        const have = unitRecord(rctx, r)!;
        const fields = changedFields(a, want.table, want.fields, have.fields);
        if (!fields.length) {
            out.problems.push(
                `${e.id}: differs in the file but not in any field the instance stores (nothing to write)`
            );
            continue;
        }
        const w: Record<string, string> = {};
        for (const f of fields) w[f] = want.fields[f];
        out.structure.push({ key: e.id, table: want.table, id: rec.id, expect: expectOf(idx, rec.id), fields: w });
        out.pushed.push(e.id);
    }

    // Files, grouped by their record.
    const fileEntries = selected.filter((e) => !e.unit);
    const byGroup = new Map<string, Entry[]>();
    for (const e of fileEntries) {
        const g = recordOfPath(e.id).group;
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g)!.push(e);
    }
    for (const [g, entries] of byGroup) {
        if (g.startsWith('component:'))
            componentOps(a, g.slice('component:'.length), entries, group, idx, removeWanted, out);
        else if (g.startsWith('theme:')) themeOps(a, g.slice('theme:'.length), entries, idx, out);
        else if (g.startsWith('image:')) {
            const e = entries[0];
            const name = g.slice('image:'.length);
            if (e.l === null) {
                out.kept.push({ id: e.id, note: 'image removed locally: never deleted' });
                continue;
            }
            const bytes = readFileSync(join(a.dir, e.id));
            const unsafe = svgProblem(name, bytes);
            if (unsafe) {
                out.problems.push(`${e.id}: ${unsafe}`);
                continue;
            }
            const im = a.snap.images.find((x) => x.name === name);
            const ext = (name.split('.').pop() || '').toLowerCase();
            if (!CONTENT_TYPES[ext]) {
                out.problems.push(`${e.id}: unknown image type .${ext}`);
                continue;
            }
            out.images.push({
                key: `image:${name}`,
                name,
                id: im ? im.id : undefined,
                expect: im ? { modCount: im.modCount } : undefined,
                contentType: CONTENT_TYPES[ext],
                base64: Buffer.from(bytes).toString('base64'),
            });
            out.pushed.push(e.id);
        } else out.problems.push(`${g}: not part of any record (left alone)`);
    }

    // Structure order: parents first (the instance defers references to records created later in the request).
    const kindOf = (k: string) => k.split(':')[0];
    out.structure.sort(
        (x, y) =>
            KIND_ORDER.indexOf(kindOf(x.key)) - KIND_ORDER.indexOf(kindOf(y.key)) ||
            depth(a.lUnits, x.key) - depth(a.lUnits, y.key) ||
            x.key.localeCompare(y.key)
    );

    // Force: every instance change the push overwrites, with who and when.
    if (force)
        for (const e of selected) {
            if (e.r === null || (e.b !== undefined && e.r === e.b)) continue;
            const s = snapRecordFor(a, e.id, e.unit);
            const o: Record<string, unknown> = {
                id: e.id,
                state: e.state,
                updatedBy: s ? s.updatedBy : undefined,
                updatedOn: s ? s.updatedOn : undefined,
            };
            if (e.unit) {
                const r = a.rUnits.get(e.id);
                const l = a.lUnits.get(e.id);
                const v = (u: Unit | undefined) =>
                    u ? (u.kind === 'criteria' ? u.value : ownFields(u.kind, u.node)) : null;
                o.fields = diffData(v(r), v(l)).map((d) => ({ path: d.path, instance: d.a, file: d.b }));
            } else if (isBinary(e.id)) o.binary = { instance: e.r, file: e.l };
            else
                o.diff = unifiedDiff(
                    a.dir,
                    e.id,
                    'instance',
                    a.rFiles ? (a.rFiles.get(e.id) ?? null) : null,
                    'local',
                    readLocal(a, e.id)
                );
            out.overwrites.push(o);
        }
    return out;
}

function criteriaOp(
    a: Analysis,
    key: string,
    table: string,
    ownerKey: string,
    criteria: { id?: string; name?: string }[]
): CriteriaOp {
    const ownerRec = a.ser.records[ownerKey];
    const ownerId = ownerRec ? ownerRec.id : '';
    const col = criteriaColumn(table);
    const expect = ownerId
        ? a.snap.records
              .filter((r) => r.table === table && r.fields[col] === ownerId)
              .map((r) => r.fields.user_criteria)
              .filter((v, i, arr) => arr.indexOf(v) === i)
              .sort()
        : [];
    return { key, table, owner: ownerId || '@' + ownerKey, criteria, expect };
}

function componentOps(
    a: Analysis,
    uid: string,
    entries: Entry[],
    group: (uid: string) => ComponentGroup,
    idx: Map<string, SnapRecord & { revision?: number }>,
    removeWanted: Set<string>,
    out: Build
): void {
    const prefix = componentDir(uid);
    const g = group(uid);
    const compRec = a.ser.records[`component:${uid}`];
    const virtualNames = Object.keys(FILE_FIELDS);
    const virtualEntries = entries.filter((e) => recordOfPath(e.id).kind === 'component');
    const fileEntries = entries.filter((e) => recordOfPath(e.id).kind === 'sourceFile');
    const lFiles = folderFiles(a, 'local', prefix, virtualNames);
    const compRef = compRec ? compRec.id : `@component:${uid}`;

    if (!compRec) {
        // A new component (or one deleted on the instance): created whole, with every extra file.
        if (!lFiles['component.json'] || !(lFiles['main.tsx'] ?? lFiles['main.jsx'])) {
            if (!Object.keys(lFiles).length)
                out.kept.push({ id: `component:${uid}`, note: 'removed locally: never deleted' });
            else out.problems.push(`component:${uid}: a new component needs component.json and main.tsx`);
            return;
        }
        let rec: RawRecord;
        try {
            rec = componentRecord(uid, lFiles);
        } catch (e) {
            out.problems.push((e as Error).message);
            return;
        }
        g.records.push({ key: `component:${uid}`, table: rec.table, fields: rec.fields });
        g.bytes += size(rec.fields);
        for (const p of a.lFileHashes.keys()) {
            if (!p.startsWith(prefix) || recordOfPath(p).kind !== 'sourceFile') continue;
            const name = p.slice(prefix.length);
            const sf = sourceFileRecord(compRef, name, readLocal(a, p)!);
            g.records.push({ key: `file:${uid}:${name}`, table: sf.table, fields: sf.fields });
            g.bytes += size(sf.fields);
        }
        out.pushed.push(...entries.map((e) => e.id));
        return;
    }

    // Component record: the fields of the virtual files that changed locally (and differ from the instance).
    if (virtualEntries.length) {
        const removedCore = virtualEntries.filter(
            (e) => e.l === null && ['component.json', 'main.tsx'].includes(recordOfPath(e.id).name)
        );
        if (removedCore.length && !lFiles['component.json'] && !(lFiles['main.tsx'] ?? lFiles['main.jsx'])) {
            out.kept.push({
                id: `component:${uid}`,
                note: 'removed locally: never deleted (set "active": false in component.json to deactivate)',
            });
            return;
        }
        if (removedCore.length) {
            out.problems.push(
                `component:${uid}: ${removedCore.map((e) => recordOfPath(e.id).name).join(', ')} removed locally; a component needs them`
            );
            return;
        }
        const rFiles = folderFiles(a, 'instance', prefix, virtualNames);
        let want: RawRecord;
        let have: RawRecord;
        try {
            want = componentRecord(uid, lFiles);
            have = componentRecord(uid, rFiles);
        } catch (e) {
            out.problems.push((e as Error).message);
            return;
        }
        const only = new Set<string>();
        for (const e of virtualEntries) for (const f of FILE_FIELDS[recordOfPath(e.id).name] || []) only.add(f);
        const fields = changedFields(a, want.table, want.fields, have.fields, [...only]);
        if (fields.length) {
            const w: Record<string, string> = {};
            for (const f of fields) w[f] = want.fields[f];
            g.records.push({
                key: `component:${uid}`,
                table: want.table,
                id: compRec.id,
                expect: expectOf(idx, compRec.id, (idx.get(compRec.id) as any)?.revision),
                fields: w,
            });
            g.bytes += size(w);
        } else
            out.problems.push(
                `component:${uid}: the changed files hold the same field values as the instance (nothing to write)`
            );
        out.pushed.push(...virtualEntries.map((e) => e.id));
    }

    // Extra source files.
    for (const e of fileEntries) {
        const name = recordOfPath(e.id).name;
        const key = `file:${uid}:${name}`;
        const rec = a.ser.records[key];
        if (e.l === null) {
            if (!rec) continue;
            if (removeWanted.has(e.id) || removeWanted.has(key)) {
                g.removeFiles.push({ key, id: rec.id, expect: expectOf(idx, rec.id) });
                out.pushed.push(e.id);
            } else
                out.kept.push({
                    id: e.id,
                    note: 'removed locally: kept on the instance (list it in removeFiles to delete it)',
                });
            continue;
        }
        const content = readLocal(a, e.id)!;
        const want = sourceFileRecord(compRef, name, content);
        if (!rec) {
            g.records.push({ key, table: want.table, fields: want.fields });
            g.bytes += size(want.fields);
        } else {
            const fields = changedFields(
                a,
                want.table,
                want.fields,
                sourceFileRecord(compRef, name, a.rFiles!.get(e.id) ?? '').fields
            );
            if (!fields.length) continue;
            const w: Record<string, string> = {};
            for (const f of fields) w[f] = want.fields[f];
            g.records.push({ key, table: want.table, id: rec.id, expect: expectOf(idx, rec.id), fields: w });
            g.bytes += size(w);
        }
        out.pushed.push(e.id);
    }
    if (!g.records.length && !g.removeFiles.length) out.groups.delete(uid);
}

function themeOps(
    a: Analysis,
    key: string,
    entries: Entry[],
    idx: Map<string, SnapRecord & { revision?: number }>,
    out: Build
): void {
    const prefix = `themes/${key}/`;
    const names = Object.keys(THEME_FILE_FIELDS);
    const lFiles = folderFiles(a, 'local', prefix, names);
    const rec = a.ser.records[`theme:${key}`];
    if (!lFiles['theme.json']) {
        out.kept.push({ id: `theme:${key}`, note: 'theme.json removed locally: never deleted' });
        return;
    }
    let want: RawRecord;
    try {
        want = themeRecord(key, lFiles);
    } catch (e) {
        out.problems.push((e as Error).message);
        return;
    }
    if (!rec) {
        out.theme = { key: `theme:${key}`, table: want.table, fields: want.fields };
        out.pushed.push(...entries.map((e) => e.id));
        return;
    }
    const have = themeRecord(key, folderFiles(a, 'instance', prefix, names));
    const only = new Set<string>();
    for (const e of entries) for (const f of THEME_FILE_FIELDS[recordOfPath(e.id).name] || []) only.add(f);
    const fields = changedFields(a, want.table, want.fields, have.fields, [...only]);
    if (!fields.length) return;
    const w: Record<string, string> = {};
    for (const f of fields) w[f] = want.fields[f];
    out.theme = {
        key: `theme:${key}`,
        table: want.table,
        id: rec.id,
        expect: expectOf(idx, rec.id, a.snap.theme ? a.snap.theme.revision : undefined),
        fields: w,
    };
    out.pushed.push(...entries.map((e) => e.id));
}

/**
 * SVGs that can run script or fetch something are refused (the instance's global helper refuses them too; this
 * says so before the push): script, event handlers, javascript: / data:text URLs, foreignObject, embeds,
 * external references, @import, DOCTYPE / ENTITY.
 */
const SVG_DANGER: [RegExp, string][] = [
    [/<\s*script/i, '<script>'],
    [/\son[a-z]+\s*=/i, 'an on* event attribute'],
    [/javascript\s*:/i, 'a javascript: URL'],
    [/data\s*:\s*text/i, 'a data:text URL'],
    [/<\s*foreignObject/i, '<foreignObject>'],
    [/<\s*(iframe|embed|object)\b/i, 'an embedded frame or object'],
    [/(xlink:)?href\s*=\s*["']?\s*(https?:|\/\/|file:)/i, 'an external href'],
    [/url\(\s*["']?\s*(https?:|\/\/|file:)/i, 'an external url()'],
    [/@import/i, '@import'],
    [/<!\s*(DOCTYPE|ENTITY)/i, 'a DOCTYPE / ENTITY declaration'],
];

export function svgProblem(name: string, bytes: Uint8Array): string {
    if (!/\.svg$/i.test(name)) return '';
    const text = Buffer.from(bytes).toString('utf8');
    for (const [re, what] of SVG_DANGER)
        if (re.test(text)) return `SVG holds ${what}: the instance refuses SVGs that can run script or fetch`;
    return '';
}

const size = (f: Record<string, string>) => Object.values(f).reduce((n, v) => n + v.length, 0);

/* ---------------- Chunks ---------------- */

function chunks(a: Analysis, b: Build, args: PushArgs, pending: Pending | null): ChunkBody[] {
    const budget = (args.chunkKb || DEFAULT_CHUNK_KB) * 1024;
    const maxComps = args.chunkComponents || DEFAULT_CHUNK_COMPONENTS;
    const base = {
        portal: a.snap.portal.id,
        targetApp: a.inst.app.id,
        updateSet: a.inst.updateSet.id,
        force: !!args.force,
    };
    const empty = (): ChunkBody => ({
        ...base,
        chunk: { index: 0, count: 0 },
        records: [],
        criteria: [],
        images: [],
        removeFiles: [],
        compile: [],
        finalize: null,
        pending: [],
    });
    const groups = [...b.groups.values()].sort((x, y) => x.uid.localeCompare(y.uid));
    const out: ChunkBody[] = [];
    let cur = empty();
    let curBytes = 0;
    let curComps = 0;
    for (const g of groups) {
        if (curComps && (curComps >= maxComps || curBytes + g.bytes > budget)) {
            out.push(cur);
            cur = empty();
            curBytes = 0;
            curComps = 0;
        }
        cur.records.push(...g.records);
        cur.removeFiles.push(...g.removeFiles);
        if (
            g.removeFiles.length ||
            g.records.some((r) => r.table.endsWith('_component') || r.table.endsWith('_source_file'))
        )
            cur.compile.push(g.isNew ? `@component:${g.uid}` : a.ser.records[`component:${g.uid}`].id);
        curBytes += g.bytes;
        curComps++;
    }
    // Structure, theme, criteria and images go last (in the last component chunk when it fits).
    const structureBytes = b.structure.reduce((n, r) => n + size(r.fields), 0) + (b.theme ? size(b.theme.fields) : 0);
    const imageBytes = b.images.reduce((n, i) => n + i.base64.length, 0);
    if (curComps && curBytes + structureBytes + imageBytes > budget) {
        out.push(cur);
        cur = empty();
    }
    if (b.theme) {
        cur.records.push(b.theme);
        cur.compileTheme = b.theme.id || '@' + b.theme.key;
    }
    cur.records.push(...b.structure);
    cur.criteria.push(...b.criteria);
    cur.images.push(...b.images);
    out.push(cur);

    // The last chunk finalizes: instance CSS of every changed component's placements, one reprocess.
    const anything = out.some((c) => c.records.length || c.criteria.length || c.images.length || c.removeFiles.length);
    const css = new Set<string>();
    for (const g of groups) css.add(g.isNew ? `component:${g.uid}` : a.ser.records[`component:${g.uid}`].id);
    const last = out[out.length - 1];
    if (pending) {
        for (const c of pending.compile) if (!out.some((x) => x.compile.includes(c))) last.compile.push(c);
        for (const c of pending.css) css.add(c);
    }
    if (anything || pending || args.reprocess) last.finalize = { css: [...css].sort(), reprocess: true };
    // New components created by an earlier chunk: later dry runs accept references to them.
    const created: string[] = [];
    for (let i = 0; i < out.length; i++) {
        out[i].pending = created.slice();
        for (const r of out[i].records) if (r.table.endsWith('_component') && !r.id) created.push(r.fields.unique_id);
        out[i].chunk = { index: i, count: out.length };
    }
    return out.filter((c, i) => i === out.length - 1 || c.records.length || c.removeFiles.length);
}

/* ---------------- The tool ---------------- */

interface SavedPlan {
    planHash: string;
    force: boolean;
    createdAt: string;
    fingerprint: string;
    chunks: { body: ChunkBody; hash: string }[];
    pushed: string[];
}

function planFile(dir: string): string {
    return join(ensureForgeDir(dir), 'last-plan.json');
}

function chunkSummary(p: any): Record<string, unknown> {
    return {
        summary: p.summary,
        hash: p.hash,
        creates: p.creates,
        updates: p.updates,
        deactivates: p.deactivates,
        deletes: p.deletes,
        compile: p.compile,
        checks: p.checks,
        warnings: p.warnings,
    };
}

async function dryRunChunks(client: ForgeClient, bodies: ChunkBody[], check = false): Promise<any[]> {
    const plans: any[] = [];
    for (const body of bodies) {
        const res: any = await client.post('/write/apply_workspace', {
            ...body,
            dryRun: true,
            ...(check ? { check: true } : {}),
        });
        plans.push(res.plan);
    }
    return plans;
}

const overallHash = (hashes: string[], fp: string, force: boolean) =>
    sha256(canonicalJson({ hashes, fp, force })).slice(0, 16);

export async function push(client: ForgeClient, args: PushArgs): Promise<Record<string, unknown>> {
    const started = Date.now();
    const a0dir = workspaceDir(args.workspace);
    return withLock(a0dir, async () => {
        if (args.dryRun === false || (args.dryRun === undefined && args.planHash))
            return realPush(client, args, a0dir, started);
        return dryPush(client, args, started);
    });
}

export interface DryOptions {
    /** An analysis already made (workspace_check). */
    analysis?: Analysis;
    /** Also compile every updated component on the instance (apply_workspace check: true; nothing saved). */
    check?: boolean;
}

/** The dry run alone, under the push lock (workspace_check): saves .forge/last-plan.json like any dry run. */
export function dryRunPush(
    client: ForgeClient,
    args: PushArgs,
    opts: DryOptions = {}
): Promise<Record<string, unknown>> {
    const dir = opts.analysis ? opts.analysis.dir : workspaceDir(args.workspace);
    return withLock(dir, () => dryPush(client, args, Date.now(), opts));
}

async function dryPush(
    client: ForgeClient,
    args: PushArgs,
    started: number,
    opts: DryOptions = {}
): Promise<Record<string, unknown>> {
    const a = opts.analysis || (await analyze(args.workspace, client, { full: true }));
    const rep: any = report(a);
    const force = !!args.force;
    if (!a.snap.updateSets.some((s) => s.id === a.inst.updateSet.id))
        return {
            refused: true,
            reason: `Update set "${a.inst.updateSet.name}" (${a.inst.updateSet.id}) is no longer an in-progress set of ${a.inst.app.scope}: pull with updateSet: one of ${a.snap.updateSets.map((s) => `"${s.name}"`).join(', ') || '(none)'}`,
        };
    if (a.inst.app.id !== a.snap.portal.app.id)
        return {
            refused: true,
            reason: `The portal now belongs to ${a.snap.portal.app.scope}, not ${a.inst.app.scope}: pull first`,
        };
    if (rep.markers.length)
        return { refused: true, reason: 'Files still have merge conflict markers', markers: rep.markers };
    const unknownBase = a.entries.filter((e) => e.b === undefined && e.l !== e.r);
    if (!force && (rep.conflicts.length || unknownBase.length))
        return {
            refused: true,
            reason: 'Conflicts (or records without a known base) are open: workspace_diff, then workspace_resolve, or push with force: true to make the instance match the files',
            conflicts: rep.conflicts,
        };

    const selected = a.entries.filter((e) =>
        force
            ? e.state !== 'clean' && e.state !== 'converged' && e.l !== e.r && !(e.l === null && e.b === null)
            : e.state === 'local'
    );
    const b = buildPayload(a, selected, args, force);
    if (!force)
        for (const e of a.entries)
            if (e.state === 'instance')
                b.skipped.push({
                    id: e.id,
                    state: e.state,
                    note: 'instance change: left alone (workspace_pull takes it)',
                });
    const pending = readPending(a.dir);
    const bodies = chunks(a, b, args, pending);
    const plans = await dryRunChunks(client, bodies, !!opts.check);
    const fp = fingerprint(a.dir);
    const hashes = plans.map((p) => p.hash);
    const planHash = overallHash(hashes, fp, force);
    const nothing =
        plans.every((p) => !p.creates.length && !p.updates.length && !(p.deletes || []).length) &&
        !pending &&
        !args.reprocess;

    // Save the payload (the real run sends exactly this) and the instance values a force push overwrites.
    const forge = ensureForgeDir(a.dir);
    const ow = join(forge, 'last-plan-overwrite');
    rmSync(ow, { recursive: true, force: true });
    if (force && b.overwrites.length) {
        const units: Record<string, unknown> = {};
        for (const o of b.overwrites) {
            const id = String(o.id);
            const e = a.entries.find((x) => x.id === id)!;
            if (e.unit) {
                const u = a.rUnits.get(id);
                units[id] = u ? (u.kind === 'criteria' ? u.value : ownFields(u.kind, u.node)) : null;
            } else if (isBinary(id)) {
                const got = await fetchImage(client, a.inst.portal.id, id.slice('assets/'.length));
                writeBytes(ow, id, Buffer.from(got.base64, 'base64'));
            } else if (a.rFiles && a.rFiles.has(id)) writeText(ow, id, a.rFiles.get(id)!);
        }
        writeText(ow, 'units.json', JSON.stringify(units, null, 2) + '\n');
    }
    const saved: SavedPlan = {
        planHash,
        force,
        createdAt: new Date().toISOString(),
        fingerprint: fp,
        chunks: bodies.map((body, i) => ({ body, hash: hashes[i] })),
        pushed: b.pushed,
    };
    writeFileSync(planFile(a.dir), JSON.stringify(saved), 'utf8');

    return {
        dryRun: true,
        dir: a.dir,
        portal: a.inst.portal,
        app: a.inst.app.scope,
        updateSet: a.inst.updateSet.name,
        force,
        nothingToPush: nothing,
        planHash: nothing ? undefined : planHash,
        next: nothing
            ? 'Nothing to push.'
            : `Review the plan, then workspace_push { workspace, planHash: "${planHash}"${force ? ', force: true' : ''} } to write it.`,
        chunks: plans.map(chunkSummary),
        pushed: b.pushed,
        overwrites: force ? b.overwrites : undefined,
        instanceChangesLeftAlone: b.skipped.length ? b.skipped : undefined,
        kept: b.kept.length ? b.kept : undefined,
        problems: b.problems.length ? b.problems : undefined,
        pending: pending || undefined,
        status: { counts: rep.counts },
        ms: Date.now() - started,
    };
}

async function realPush(
    client: ForgeClient,
    args: PushArgs,
    dir: string,
    started: number
): Promise<Record<string, unknown>> {
    if (!args.planHash)
        return {
            refused: true,
            reason: 'A real push needs the planHash of its dry run (workspace_push { dryRun: true } first)',
        };
    const f = planFile(dir);
    if (!existsSync(f))
        return {
            refused: true,
            reason: 'No dry run saved for this workspace: run workspace_push { dryRun: true } first',
        };
    const saved: SavedPlan = JSON.parse(readFileSync(f, 'utf8'));
    if (saved.planHash !== args.planHash)
        return {
            refused: true,
            reason: `planHash ${args.planHash} is not the last dry run's (${saved.planHash}): run the dry run again`,
        };
    if (saved.force !== !!args.force)
        return {
            refused: true,
            reason: `The dry run was ${saved.force ? 'a force push' : 'a default push'}: pass the same force flag`,
        };
    if (fingerprint(dir) !== saved.fingerprint)
        return { refused: true, reason: 'The workspace files changed since the dry run: run the dry run again' };

    // Every chunk's plan again, before anything is written: a record that moved stops the push here.
    const bodies = saved.chunks.map((c) => c.body);
    let plans: any[];
    try {
        plans = await dryRunChunks(client, bodies);
    } catch (e) {
        return {
            refused: true,
            reason: `The instance refused the plan now: ${(e as Error).message}`,
            details: (e as ForgeError).details,
        };
    }
    const changed = plans.map((p, i) => (p.hash !== saved.chunks[i].hash ? i : -1)).filter((i) => i >= 0);
    if (changed.length)
        return {
            refused: true,
            reason: `The plan of chunk(s) ${changed.map((i) => i + 1).join(', ')} changed since the dry run: run the dry run again`,
        };

    // Instance values a force push overwrites, kept for recovery.
    const forge = ensureForgeDir(dir);
    const ow = join(forge, 'last-plan-overwrite');
    let overwritten: string | undefined;
    if (existsSync(ow)) {
        overwritten = join(forge, 'overwritten', new Date().toISOString().replace(/[:.]/g, '-'));
        mkdirSync(overwritten, { recursive: true });
        cpSync(ow, overwritten, { recursive: true });
    }

    // Compiles and CSS still owed if a later chunk fails (the next push finishes them). Components this push
    // creates are named '@component:<uid>' / 'component:<uid>' until a chunk returns their sys_ids.
    const owed = { since: new Date().toISOString(), ids: {} as Record<string, string> };
    const savePending = () => writePending(dir, pendingAfter(bodies, owed.ids, owed.since));
    savePending();

    const results: unknown[] = [];
    for (let i = 0; i < bodies.length; i++) {
        try {
            const res: any = await client.post('/write/apply_workspace', {
                ...bodies[i],
                dryRun: false,
                planHash: saved.chunks[i].hash,
            });
            results.push(res.result);
            Object.assign(owed.ids, (res.result && res.result.ids) || {});
            savePending();
        } catch (e) {
            const err = e as ForgeError;
            // A chunk that failed after some writes names what it wrote (details.ids): owed too.
            const d: any = err.details;
            if (d && d.ids && typeof d.ids === 'object') {
                Object.assign(owed.ids, d.ids);
                savePending();
            }
            // What did get written now equals the files: its base moves to the instance, so later local edits
            // of it read as local changes (not conflicts against an unknown base).
            let rebased = 0;
            try {
                const a = await analyze(dir, client, { full: true });
                const ops: Op[] = a.entries
                    .filter((e) => e.state === 'converged')
                    .map((e) => ({ e, local: 'keep' as const }));
                if (ops.length)
                    await applyOps(a, client, ops, {
                        instState: { syncedAt: new Date().toISOString(), syncedBy: 'push', user: a.snap.user },
                    });
                rebased = ops.length;
            } catch {
                // The next status shows them as converged; the next push rebases them.
            }
            return {
                dryRun: false,
                failed: { chunk: i + 1, of: bodies.length, code: err.code, message: err.message, details: err.details },
                results,
                rebased,
                note:
                    i === 0
                        ? 'Nothing was written by the failed chunk (prepare refused) unless details.written lists keys.'
                        : 'Earlier chunks were written. Run workspace_status: what is still local is what is left; the next push also compiles and reprocesses what this one left (.forge/push-pending.json).',
                overwritten,
                ms: Date.now() - started,
            };
        }
    }
    writePending(dir, null);
    rmSync(ow, { recursive: true, force: true });
    rmSync(f, { force: true });

    // The base moves to the instance for everything the push wrote (and anything else that converged).
    const a = await analyze(dir, client, { full: true });
    const ops: Op[] = a.entries.filter((e) => e.state === 'converged').map((e) => ({ e, local: 'keep' as const }));
    if (ops.length)
        await applyOps(a, client, ops, {
            instState: { syncedAt: new Date().toISOString(), syncedBy: 'push', user: a.snap.user },
        });
    const after = await analyze(dir, null, { snapshot: a.snap });
    const rep: any = report(after);
    const notConverged = after.entries
        .filter((e) => saved.pushed.includes(e.id) && e.state !== 'clean')
        .map((e) => ({ id: e.id, state: e.state }));
    return {
        dryRun: false,
        dir,
        planHash: saved.planHash,
        force: saved.force,
        chunks: results,
        pushed: saved.pushed.length,
        rebased: ops.length,
        notConverged: notConverged.length ? notConverged : undefined,
        overwritten,
        status: {
            clean: rep.clean,
            counts: rep.counts,
            local: rep.local.length ? rep.local : undefined,
            instance: rep.instance.length ? rep.instance : undefined,
        },
        ms: Date.now() - started,
    };
}

/**
 * workspace_check's compile pass when the push itself is refused (conflicts, markers): the components that
 * differ locally (local changes and conflicts) as apply_workspace dry runs with check: true. Nothing is saved,
 * not even .forge/last-plan.json; the plans are ignored, only plan.checks counts.
 */
export async function checkComponents(
    client: ForgeClient,
    a: Analysis
): Promise<{ checks: unknown[]; problems: string[] }> {
    const selected = a.entries.filter(
        (e) =>
            !e.unit && e.id.startsWith('components/') && (e.state === 'local' || e.state === 'conflict') && e.l !== null
    );
    if (!selected.length) return { checks: [], problems: [] };
    const b = buildPayload(a, selected, { workspace: a.dir }, false);
    b.structure = [];
    b.theme = null;
    b.criteria = [];
    b.images = [];
    const bodies = chunks(a, b, { workspace: a.dir }, null).filter((c) => c.records.length);
    const checks: unknown[] = [];
    const problems = b.problems.slice();
    for (const body of bodies) {
        try {
            const res: any = await client.post('/write/apply_workspace', {
                ...body,
                finalize: null,
                dryRun: true,
                check: true,
            });
            checks.push(...((res.plan && res.plan.checks) || []));
        } catch (e) {
            problems.push(`compile check refused: ${(e as Error).message}`);
        }
    }
    return { checks, problems };
}
