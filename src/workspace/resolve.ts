import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ForgeClient } from '../client.ts';
import { canonicalJson } from './normalize.ts';
import { fetchImage } from './snapshot.ts';
import type { ManifestRecord } from './serialize.ts';
import { ensureForgeDir, FORGE_DIR, importPortal, listFiles, LOCAL_ONLY, writeBytes, writeText } from './layout.ts';
import { writeManifest, type InstanceState } from './manifest.ts';
import { renameRefs } from './rename.ts';
import {
    analyze,
    componentDir,
    fileHash,
    isBinary,
    recordOfPath,
    report,
    type Analysis,
    type Entry,
    type SnapshotSource,
} from './status.ts';
import {
    decompose,
    headerOf,
    isUnitKey,
    ownFields,
    renderPortal,
    setUnits,
    unitHash,
    type Doc,
    type Unit,
} from './units.ts';

/**
 * Applying the instance side to the workspace (.plans/forge-local-workspace.md §4.3): workspace_resolve
 * (take-instance, take-local, merge) and the three-way resync of workspace_pull share one engine.
 *
 * Every op moves the base of an entry to the instance (B := R: the manifest record, its counters and
 * .forge/base/), and optionally the local copy too (L := R for take-instance, L := the merge for merge).
 * take-local moves only the base, so the local copy becomes a local change that a push writes over the instance
 * (still revision-checked against the R just read).
 */

export type LocalAction = 'keep' | 'instance' | { content: string } | { unit: Unit };

export interface Op {
    e: Entry;
    local: LocalAction;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function removeFile(root: string, rel: string): void {
    const full = join(root, rel);
    if (!existsSync(full)) return;
    rmSync(full);
    // Empty folders left behind (a component folder whose last file went) go too, up to root.
    let d = dirname(full);
    while (d.length > root.length && existsSync(d) && !readdirSync(d).length) {
        rmdirSync(d);
        d = dirname(d);
    }
}

/** Instance content of a file: text from the full snapshot, images fetched. */
async function instanceContent(
    a: Analysis,
    client: ForgeClient | null,
    p: string
): Promise<string | Uint8Array | null> {
    if (!a.rFileHashes.has(p)) return null;
    if (isBinary(p)) {
        if (!client) throw new Error(`Image ${p} needs the instance (no client)`);
        const got = await fetchImage(client, a.inst.portal.id, p.slice('assets/'.length));
        return Buffer.from(got.base64, 'base64');
    }
    if (!a.rFiles) throw new Error('internal: instance content not read (full read needed)');
    const c = a.rFiles.get(p);
    return c === undefined ? null : c;
}

/**
 * Write .forge/base/ when it's missing (a fresh clone): every file and unit whose base is known. Unknown ones
 * are listed in the manifest's unknownBase so status keeps treating them as "no known base".
 */
async function materializeBase(a: Analysis): Promise<{ doc: Doc; header: string }> {
    const baseDir = join(ensureForgeDir(a.dir), 'base');
    const aliases = a.renames.active.length ? a.renames.aliases : null;
    if (a.base.source === 'base') {
        const root = await importPortal(join(baseDir, 'portal.mjs'));
        renameRefs(root, a.renames.refs);
        return { doc: { root, aliases }, header: headerOf(join(baseDir, 'portal.mjs')) };
    }
    const unknown = new Set(a.inst.unknownBase || []);
    for (const [p, h] of a.base.files) {
        const c = h ? a.base.content(p) : null;
        if (c) writeBytes(baseDir, p, c);
        else unknown.add(p);
    }
    const doc: Doc = { root: clone(a.base.def || a.rDef), aliases };
    const changes: { key: string; src: Unit | null }[] = [];
    for (const [k, u] of a.base.units) {
        if (u && u.node) changes.push({ key: k, src: u });
        else unknown.add(k);
    }
    setUnits(doc, changes);
    a.inst.unknownBase = [...unknown].sort();
    const header = a.lHeader;
    writeText(baseDir, 'portal.mjs', await renderPortal(doc.root, header));
    return { doc, header };
}

export interface ApplyResult {
    local: Record<string, string>;
    base: Record<string, string>;
    orphans: string[];
}

/** Apply ops, then restamp the manifest from the base. Analysis must be a full read. */
export async function applyOps(
    a: Analysis,
    client: ForgeClient | null,
    ops: Op[],
    opts: { instState?: Partial<InstanceState> } = {}
): Promise<ApplyResult> {
    if (!a.full) throw new Error('internal: applyOps needs a full read');
    const baseDir = join(ensureForgeDir(a.dir), 'base');
    const { doc: bDoc, header: bHeader } = await materializeBase(a);
    const lDoc: Doc = { root: clone(a.lDef) };
    const out: ApplyResult = { local: {}, base: {}, orphans: [] };
    const bChanges: { key: string; src: Unit | null }[] = [];
    const lChanges: { key: string; src: Unit | null }[] = [];
    const unknown = new Set(a.inst.unknownBase || []);

    for (const op of ops) {
        const { e } = op;
        unknown.delete(e.id);
        if (e.unit) {
            const src = a.rUnits.get(e.id) || null;
            bChanges.push({ key: e.id, src });
            if (op.local === 'instance') lChanges.push({ key: e.id, src });
            else if (typeof op.local === 'object' && 'unit' in op.local)
                lChanges.push({ key: e.id, src: op.local.unit });
            continue;
        }
        const r = await instanceContent(a, client, e.id);
        if (r === null) removeFile(baseDir, e.id);
        else writeBytes(baseDir, e.id, typeof r === 'string' ? Buffer.from(r, 'utf8') : r);
        out.base[e.id] = r === null ? 'removed' : 'written';
        if (op.local === 'instance') {
            if (r === null) removeFile(a.dir, e.id);
            else writeBytes(a.dir, e.id, typeof r === 'string' ? Buffer.from(r, 'utf8') : r);
            out.local[e.id] = r === null ? 'removed' : 'written';
        } else if (typeof op.local === 'object' && 'content' in op.local) {
            writeText(a.dir, e.id, op.local.content);
            out.local[e.id] = 'merged';
        }
    }

    if (bChanges.length) {
        const res = setUnits(bDoc, bChanges);
        for (const [k, v] of Object.entries(res)) {
            out.base[k] = v;
            if (v === 'orphan') out.orphans.push('base ' + k);
        }
        writeText(baseDir, 'portal.mjs', await renderPortal(bDoc.root, bHeader || a.lHeader));
    }
    if (lChanges.length) {
        const res = setUnits(lDoc, lChanges);
        for (const [k, v] of Object.entries(res)) {
            out.local[k] = v;
            if (v === 'orphan') out.orphans.push('local ' + k);
        }
        if (Object.values(res).some((v) => v !== 'unchanged' && v !== 'orphan'))
            writeText(a.dir, 'portal.mjs', await renderPortal(lDoc.root, a.lHeader));
    }

    // Manifest: records of the ops (and, for a resync, every record) take the instance's identity and counters;
    // hashes are restamped from the base as written.
    const inst = a.inst;
    const records = inst.records;
    const unitOps = new Set(ops.filter((o) => o.e.unit).map((o) => o.e.id));
    const unitKeys = new Set([...Object.keys(records).filter(isUnitKey), ...a.rUnits.keys()]);
    const baseUnits = decompose(bDoc.root, bDoc.aliases).units;
    for (const k of unitKeys) {
        if (!unitOps.has(k)) continue;
        const rr = a.ser.records[k];
        if (!rr) delete records[k];
        else records[k] = { ...rr, unit: (baseUnits.get(k) || ({} as Unit)).hash };
    }
    restampFiles(a, baseDir);
    for (const [k, rec] of Object.entries(records)) {
        if (!isUnitKey(k) || unknown.has(k)) continue;
        const bu = baseUnits.get(k);
        if (bu) rec.unit = bu.hash;
    }
    // Images.
    for (const op of ops) {
        if (op.e.unit || !isBinary(op.e.id)) continue;
        const name = op.e.id.slice('assets/'.length);
        const im = a.snap.images.find((x) => x.name === name);
        if (!im || !a.rFileHashes.has(op.e.id)) delete inst.images[name];
        else
            inst.images[name] = { id: im.id, scope: im.scope, sha256: im.sha256, size: im.size, modCount: im.modCount };
    }
    inst.hashVersion = 2;
    inst.unknownBase = [...unknown].sort();
    if (!inst.unknownBase.length) delete inst.unknownBase;
    Object.assign(inst, opts.instState || {});
    a.manifest.instances[a.instKey] = inst;
    await writeManifest(a.dir, a.manifest);
    return out;
}

/**
 * Component and theme records from the base as written: a record whose base files all equal the instance's
 * now takes the instance record (hash, counters, revision); otherwise it keeps its old identity and counters
 * (so status keeps reading its content) with the per-file hashes of the base.
 */
function restampFiles(a: Analysis, baseDir: string): void {
    const records = a.inst.records;
    const baseFiles = new Map<string, string>();
    for (const p of listFiles(baseDir))
        if (p !== 'portal.mjs' && !LOCAL_ONLY.has(p)) baseFiles.set(p, fileHash(p, readFileSync(join(baseDir, p))));
    const groups = new Set<string>([
        ...Object.keys(records).filter((k) => k.startsWith('component:') || k.startsWith('theme:')),
        ...Object.keys(a.ser.records).filter((k) => k.startsWith('component:') || k.startsWith('theme:')),
    ]);
    for (const g of groups) {
        const prefix = g.startsWith('component:') ? componentDir(g.slice(10)) : `themes/${g.slice(6)}/`;
        const bf: Record<string, string> = {};
        for (const [p, h] of baseFiles) if (p.startsWith(prefix)) bf[p.slice(prefix.length)] = h;
        const rf: Record<string, string> = {};
        for (const [p, h] of a.rFileHashes) if (p.startsWith(prefix)) rf[p.slice(prefix.length)] = h;
        const rr = a.ser.records[g];
        const sameAsInstance = rr && canonicalJson(bf) === canonicalJson(rf);
        const uid = g.slice(10);
        const fileKeys = (recs: Record<string, ManifestRecord>) =>
            Object.keys(recs).filter((k) => g.startsWith('component:') && k.startsWith(`file:${uid}:`));
        if (sameAsInstance) {
            records[g] = { ...rr, files: bf };
            for (const k of fileKeys(records)) delete records[k];
            for (const k of fileKeys(a.ser.records)) records[k] = { ...a.ser.records[k] };
        } else if (!Object.keys(bf).length && !rr) {
            delete records[g];
            for (const k of fileKeys(records)) delete records[k];
        } else if (records[g]) {
            records[g] = { ...records[g], files: bf };
            // Source file rows: the instance's where the base took it, gone where the base dropped it.
            for (const k of fileKeys(records)) if (!(k.slice(`file:${uid}:`.length) in bf)) delete records[k];
            for (const k of fileKeys(a.ser.records)) {
                const name = k.slice(`file:${uid}:`.length);
                if (bf[name] && bf[name] === rf[name]) records[k] = { ...a.ser.records[k] };
            }
        }
    }
}

/* ---------------- Merge ---------------- */

interface FieldConflict {
    field: string;
    base: unknown;
    local: unknown;
    instance: unknown;
}

const eq = (x: unknown, y: unknown) => canonicalJson(x ?? null) === canonicalJson(y ?? null);

/** Criteria lists merge as sets: additions and removals of both sides. */
function mergeList(b: any[], l: any[], r: any[]): any[] {
    const k = (x: unknown) => canonicalJson(x);
    const bs = new Set(b.map(k));
    const ls = new Set(l.map(k));
    const rs = new Set(r.map(k));
    const out = new Map<string, unknown>();
    for (const x of [...b, ...l, ...r]) {
        const kx = k(x);
        const inB = bs.has(kx);
        const keep = inB ? ls.has(kx) && rs.has(kx) : ls.has(kx) || rs.has(kx);
        if (keep) out.set(kx, x);
    }
    return [...out.values()].sort((x: any, y: any) => String(x.name || x).localeCompare(String(y.name || y)));
}

/** Field-level merge of one unit: fields changed on one side combine; the same field changed on both conflicts. */
export function mergeUnit(b: Unit | null, l: Unit | null, r: Unit | null): { unit?: Unit; conflicts: FieldConflict[] } {
    if (!b || !b.node || !l || !r) return { conflicts: [{ field: '*', base: !!b, local: !!l, instance: !!r }] };
    if (l.kind === 'criteria') {
        const value = mergeList(b.value as any[], l.value as any[], r.value as any[]);
        return { unit: { ...r, value, hash: unitHash(value, r.parent, r.slot) }, conflicts: [] };
    }
    const bv = ownFields(b.kind, b.node);
    const lv = ownFields(l.kind, l.node);
    const rv = ownFields(r.kind, r.node);
    const conflicts: FieldConflict[] = [];
    const merged: Record<string, unknown> = {};
    const keys = [...new Set([...Object.keys(rv), ...Object.keys(lv), ...Object.keys(bv)])];
    for (const f of keys) {
        let v: unknown;
        if (eq(lv[f], bv[f])) v = rv[f];
        else if (eq(rv[f], bv[f]) || eq(lv[f], rv[f])) v = lv[f];
        else {
            conflicts.push({ field: f, base: bv[f], local: lv[f], instance: rv[f] });
            continue;
        }
        if (v !== undefined) merged[f] = clone(v);
    }
    let parent = r.parent;
    let slot = r.slot;
    const lMoved = l.parent !== b.parent || l.slot !== b.slot;
    const rMoved = r.parent !== b.parent || r.slot !== b.slot;
    if (lMoved && !rMoved) {
        parent = l.parent;
        slot = l.slot;
    } else if (lMoved && rMoved && (l.parent !== r.parent || l.slot !== r.slot))
        conflicts.push({
            field: '(position)',
            base: [b.parent, b.slot],
            local: [l.parent, l.slot],
            instance: [r.parent, r.slot],
        });
    if (conflicts.length) return { conflicts };
    return {
        unit: { ...r, parent, slot, node: merged, value: merged, hash: unitHash(merged, parent, slot) },
        conflicts,
    };
}

/** git merge-file over local, base and instance text: the merged text and the number of conflicting hunks. */
export function mergeText(
    dir: string,
    path: string,
    local: string,
    base: string,
    instance: string
): { text: string; conflicts: number } {
    const tmp = join(dir, FORGE_DIR, 'tmp');
    mkdirSync(tmp, { recursive: true });
    const files = ['local', 'base', 'instance'].map((n) => join(tmp, n));
    writeFileSync(files[0], local.replace(/\r\n/g, '\n'), 'utf8');
    writeFileSync(files[1], base.replace(/\r\n/g, '\n'), 'utf8');
    writeFileSync(files[2], instance.replace(/\r\n/g, '\n'), 'utf8');
    const r = spawnSync('git', ['merge-file', '-p', '-L', 'local', '-L', 'base', '-L', 'instance', ...files], {
        maxBuffer: 64 * 1024 * 1024,
    });
    rmSync(tmp, { recursive: true, force: true });
    if (r.status === null || r.status > 127) throw new Error(`git merge-file failed on ${path}: ${String(r.stderr)}`);
    return { text: String(r.stdout), conflicts: r.status };
}

/* ---------------- workspace_resolve ---------------- */

export type ResolveAction = 'take-instance' | 'take-local' | 'merge';

/** Entries a key names: a unit key, a file path, a component / theme / image key, or a folder path. */
export function select(a: Analysis, keys: string[], includeClean = false): { entries: Entry[]; unknown: string[] } {
    const entries: Entry[] = [];
    const unknown: string[] = [];
    for (const raw of keys) {
        const key = raw.replace(/\\/g, '/');
        let hits = a.entries.filter((e) => e.id === key);
        if (!hits.length)
            hits = a.entries.filter(
                (e) => !e.unit && (recordOfPath(e.id).group === key || e.id.startsWith(key.replace(/\/?$/, '/')))
            );
        if (!hits.length) unknown.push(raw);
        for (const h of hits) if ((includeClean || h.state !== 'clean') && !entries.includes(h)) entries.push(h);
    }
    return { entries, unknown };
}

export interface ResolveArgs {
    workspace: string;
    keys: string[];
    action: ResolveAction;
}

export async function resolveEntries(
    client: ForgeClient | null,
    args: ResolveArgs,
    source?: SnapshotSource
): Promise<Record<string, unknown>> {
    const started = Date.now();
    const a = await analyze(args.workspace, client, { full: true, source });
    const { entries, unknown } = select(a, args.keys);
    if (unknown.length && !entries.length)
        return {
            error: `Nothing matches ${unknown.join(', ')} (unit keys like page:home, file paths, component:ns/key, theme:key, image:name)`,
        };
    const ops: Op[] = [];
    const merged: Record<string, unknown>[] = [];
    const conflicts: Record<string, unknown>[] = [];
    const skipped: Record<string, unknown>[] = [];
    for (const e of entries) {
        const rn = e.unit ? a.renames.active.find((r) => r.to === e.id) : undefined;
        if (rn && args.action === 'take-instance') {
            skipped.push({
                id: e.id,
                reason: `an open rename of ${rn.from}: undo it with workspace_rename { from: "${rn.to}", to: "${rn.from}" }`,
            });
            continue;
        }
        if (args.action === 'take-instance') ops.push({ e, local: 'instance' });
        else if (args.action === 'take-local') ops.push({ e, local: 'keep' });
        else if (e.state === 'local' || e.state === 'converged')
            skipped.push({ id: e.id, reason: `${e.state}: nothing to merge` });
        else if (e.state === 'instance') ops.push({ e, local: 'instance' });
        else if (e.unit) {
            const bu = a.base.units.get(e.id) || null;
            const m = mergeUnit(bu, a.lUnits.get(e.id) || null, a.rUnits.get(e.id) || null);
            if (m.unit) {
                ops.push({ e, local: { unit: m.unit } });
                merged.push({ id: e.id, clean: true });
            } else conflicts.push({ id: e.id, fields: m.conflicts });
        } else {
            const pathB = a.base.content(e.id);
            const lPath = join(a.dir, e.id);
            if (isBinary(e.id) || !pathB || !existsSync(lPath) || !a.rFiles || !a.rFiles.has(e.id)) {
                skipped.push({
                    id: e.id,
                    reason: isBinary(e.id)
                        ? 'binary file: use take-local or take-instance'
                        : `${!pathB ? 'no base copy' : !existsSync(lPath) ? 'removed locally' : 'deleted on the instance'}: use take-local or take-instance`,
                });
                continue;
            }
            const m = mergeText(a.dir, e.id, readFileSync(lPath, 'utf8'), pathB.toString('utf8'), a.rFiles.get(e.id)!);
            ops.push({ e, local: { content: m.text } });
            if (m.conflicts) {
                const cdir = join(a.dir, FORGE_DIR, 'conflicts');
                writeText(cdir, e.id + '.base', pathB.toString('utf8'));
                writeText(cdir, e.id + '.instance', a.rFiles.get(e.id)!);
                conflicts.push({
                    id: e.id,
                    hunks: m.conflicts,
                    note: 'conflict markers left in the file; edit them out',
                });
            } else merged.push({ id: e.id, clean: true });
        }
    }
    const applied = ops.length ? await applyOps(a, client, ops) : null;
    const after = await analyze(a.dir, null, { snapshot: a.snap });
    const rep = report(after) as any;
    return {
        action: args.action,
        resolved: ops.map((o) => o.e.id),
        merged,
        conflicts,
        skipped,
        unknownKeys: unknown,
        orphans: applied ? applied.orphans : [],
        status: { clean: rep.clean, counts: rep.counts, markers: rep.markers },
        ms: Date.now() - started,
    };
}

/* ---------------- Resync (workspace_pull on a folder with a manifest) ---------------- */

/**
 * Take the instance's changes into a workspace with local changes: instance changes, instance-new and
 * instance-deleted records are applied locally; local changes stay; conflicts stay local and keep their base
 * (the instance copy goes to .forge/conflicts/); records removed locally are restored unless keepRemoved.
 */
export async function resync(
    client: ForgeClient,
    a: Analysis,
    opts: { keepRemoved?: boolean; instState?: Partial<InstanceState> }
): Promise<Record<string, unknown>> {
    const ops: Op[] = [];
    const conflicts: string[] = [];
    const taken: string[] = [];
    const restored: string[] = [];
    for (const e of a.entries) {
        if (e.state === 'conflict') {
            conflicts.push(e.id);
            if (!e.unit && a.rFiles && a.rFiles.has(e.id))
                writeText(join(a.dir, FORGE_DIR, 'conflicts'), e.id + '.instance', a.rFiles.get(e.id)!);
            continue;
        }
        if (e.state === 'instance') {
            ops.push({ e, local: 'instance' });
            taken.push(e.id);
        } else if (e.state === 'local' && e.change === 'removed' && !opts.keepRemoved) {
            ops.push({ e, local: 'instance' });
            restored.push(e.id);
        } else if (e.unit || e.state !== 'clean' || e.b === undefined) ops.push({ e, local: 'keep' });
    }
    const applied = await applyOps(a, client, ops, { instState: opts.instState });
    const after = await analyze(a.dir, null, { snapshot: a.snap });
    const rep = report(after) as any;
    return {
        taken,
        restored,
        conflicts,
        orphans: applied.orphans,
        status: {
            clean: rep.clean,
            counts: rep.counts,
            local: rep.local,
            conflicts: rep.conflicts,
            markers: rep.markers,
        },
    };
}
