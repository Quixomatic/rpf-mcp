import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ForgeClient } from '../client.ts';
import { canonicalJson, lf, sha256 } from './normalize.ts';
import { fetchSnapshot, type Snapshot, type SnapRecord } from './snapshot.ts';
import { serialize, type ManifestRecord, type Serialized } from './serialize.ts';
import {
    APPS_ROOT,
    FORGE_DIR,
    formatFile,
    importPortal,
    importPortalSource,
    listFiles,
    LOCAL_ONLY,
    MANIFEST,
} from './layout.ts';
import { instanceKey, readManifest, type InstanceState, type Manifest } from './manifest.ts';
import { decompose, headerOf, IDENTITY, isIgnored, isUnitKey, ownFields, type Unit } from './units.ts';
import { aliasedUnits, renameView, type RenameView } from './rename.ts';

/**
 * Three-way status (.plans/forge-local-workspace.md §4.2). For every unit of portal.mjs (one per record, keyed
 * by natural key) and every file (components, themes, assets):
 *
 *   L = the local files, B = the base (the instance at the last sync: .forge/base/, else rebuilt from git or
 *   from the instance where its hash still equals the manifest's), R = the instance now.
 *
 * Hashes are compared in file space: portal.mjs units as written (units.ts), text files with LF line endings,
 * JSON files as canonical JSON (formatting is not a change), images as bytes. The instance is read with
 * content=false first (structure and server hashes only); component and theme content is fetched only when
 * the server hash of one of them moved, so a compile-only bump (instance_css, builds) never reads as a change.
 */

export type SnapshotSource = (content: boolean) => Promise<Snapshot>;

export type State = 'clean' | 'local' | 'instance' | 'converged' | 'conflict';
export type Change = 'changed' | 'new' | 'removed' | 'deleted';

export interface Entry {
    /** Unit key (page:home) or file path (components/@ns/key/main.tsx). */
    id: string;
    unit: boolean;
    state: State;
    change?: Change;
    l: string | null;
    /** null = absent in the base, undefined = the base is unknown (no .forge/base, git or instance copy). */
    b: string | null | undefined;
    r: string | null;
}

export interface Analysis {
    dir: string;
    manifest: Manifest;
    instKey: string;
    inst: InstanceState;
    snap: Snapshot;
    full: boolean;
    ser: Serialized;
    /** Instance file contents (full reads only; images are fetched when needed). */
    rFiles: Map<string, string> | null;
    rFileHashes: Map<string, string>;
    rUnits: Map<string, Unit>;
    rDef: any;
    lFileHashes: Map<string, string>;
    lUnits: Map<string, Unit>;
    lDef: any;
    lHeader: string;
    base: BaseView;
    entries: Entry[];
    untracked: string[];
    notes: string[];
    /** Local renames not pushed yet (workspace_rename): the instance and base trees are read through them. */
    renames: RenameView;
}

/* ---------------- Paths, hashes, records ---------------- */

export function workspaceDir(arg: string): string {
    if (isAbsolute(arg)) return arg;
    if (/^[a-z][a-z0-9-]*$/.test(arg)) return join(APPS_ROOT, arg);
    return resolve(arg);
}

export const isBinary = (p: string) => p.startsWith('assets/');

/** File-space hash: images as bytes, JSON as canonical JSON, other text with LF line endings. */
export function fileHash(path: string, data: string | Uint8Array): string {
    if (isBinary(path)) return sha256(data);
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    if (path.endsWith('.json')) {
        try {
            return sha256(canonicalJson(JSON.parse(text)));
        } catch {
            // Not JSON: hashed as text.
        }
    }
    return sha256(lf(text));
}

const VIRTUAL = new Set(['main.tsx', 'main.jsx', 'styles.css', 'server.js', 'options.schema.json', 'component.json']);

export interface PathRecord {
    kind: 'component' | 'sourceFile' | 'theme' | 'image' | 'other';
    /** Manifest key of the record holding the file. */
    key: string;
    /** The owning record that groups files in reports (component:ns/key, theme:key, image:name). */
    group: string;
    /** File name inside the group (components: relative to the component folder). */
    name: string;
}

export function recordOfPath(p: string): PathRecord {
    let m = /^components\/@([a-z0-9-]+)\/([a-z0-9-]+)\/(.+)$/.exec(p);
    if (m) {
        const uid = `${m[1]}/${m[2]}`;
        const name = m[3];
        if (VIRTUAL.has(name)) return { kind: 'component', key: `component:${uid}`, group: `component:${uid}`, name };
        return { kind: 'sourceFile', key: `file:${uid}:${name}`, group: `component:${uid}`, name };
    }
    m = /^themes\/([^/]+)\/(.+)$/.exec(p);
    if (m) return { kind: 'theme', key: `theme:${m[1]}`, group: `theme:${m[1]}`, name: m[2] };
    m = /^assets\/(.+)$/.exec(p);
    if (m) return { kind: 'image', key: `image:${m[1]}`, group: `image:${m[1]}`, name: m[1] };
    return { kind: 'other', key: '', group: p, name: p };
}

export const componentDir = (uid: string) => {
    const [ns, key] = uid.split('/');
    return `components/@${ns}/${key}/`;
};

/** Generated files that go through Prettier (as pull writes them). */
export const FORMATTED =
    /(^portal\.mjs$|\/component\.json$|\/options\.schema\.json$|^themes\/[^/]+\/(theme|tokens)\.json$)/;

/** Refuse a portal.mjs that isn't plain data (functions, getters, class instances). */
export function assertPlainData(v: unknown, path = 'portal'): void {
    if (typeof v === 'function') throw new Error(`portal.mjs: ${path} is a function (portal.mjs must be plain data)`);
    if (!v || typeof v !== 'object') return;
    const proto = Object.getPrototypeOf(v);
    if (!Array.isArray(v) && proto !== Object.prototype && proto !== null)
        throw new Error(`portal.mjs: ${path} is not a plain object`);
    for (const k of Object.keys(v)) {
        const d = Object.getOwnPropertyDescriptor(v, k)!;
        if (d.get || d.set) throw new Error(`portal.mjs: ${path}.${k} is a getter (portal.mjs must be plain data)`);
        assertPlainData((v as any)[k], `${path}.${k}`);
    }
}

/* ---------------- Git ---------------- */

export interface GitBase {
    commit: string;
    show(rel: string): Buffer | null;
}

/** The commit the manifest was last written in, and the workspace files as they were in it. */
export function gitBase(dir: string): GitBase | null {
    const run = (args: string[]) => spawnSync('git', args, { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
    const top = run(['rev-parse', '--show-toplevel']);
    if (top.status !== 0) return null;
    const root = String(top.stdout).trim();
    const log = run(['log', '-1', '--format=%H', '--', MANIFEST]);
    const commit = log.status === 0 ? String(log.stdout).trim() : '';
    if (!commit) return null;
    const prefix = relative(resolve(root), resolve(dir)).split(sep).join('/');
    return {
        commit,
        show(rel: string) {
            const r = run(['show', `${commit}:${prefix ? prefix + '/' : ''}${rel}`]);
            return r.status === 0 ? (r.stdout as Buffer) : null;
        },
    };
}

/* ---------------- The base ---------------- */

export interface BaseView {
    source: 'base' | 'rebuilt';
    files: Map<string, string | undefined>;
    units: Map<string, Unit | undefined>;
    def: any | null;
    /** Base file content (text or bytes), or null when it can't be found. */
    content(path: string): Buffer | null;
    git: GitBase | null;
    notes: string[];
}

/**
 * The base: .forge/base/ when it exists (pull and resolve keep it current). Otherwise it's rebuilt per record:
 * the files of the manifest's commit when their hash matches the manifest (or the manifest has no hash to check
 * against JSON files written before hashVersion 2), else the instance's copy where the instance still equals the
 * manifest (server hash). Anything else is unknown, and status treats it as a conflict unless L = R.
 */
async function loadBase(dir: string, inst: InstanceState, r: RView, rv: RenameView): Promise<BaseView> {
    const baseDir = join(dir, FORGE_DIR, 'base');
    const notes: string[] = [];
    if (existsSync(join(baseDir, 'portal.mjs'))) {
        const files = new Map<string, string | undefined>();
        for (const p of listFiles(baseDir)) {
            if (p === 'portal.mjs' || LOCAL_ONLY.has(p)) continue;
            files.set(p, fileHash(p, readFileSync(join(baseDir, p))));
        }
        const def = await importPortal(join(baseDir, 'portal.mjs'));
        const units = new Map<string, Unit | undefined>(aliasedUnits(def, rv).units);
        for (const id of inst.unknownBase || []) {
            if (isUnitKey(id)) units.set(id, undefined);
            else files.set(id, undefined);
        }
        return {
            source: 'base',
            files,
            units,
            def,
            content: (p) => (existsSync(join(baseDir, p)) ? readFileSync(join(baseDir, p)) : null),
            git: null,
            notes,
        };
    }

    // Rebuild from the manifest's commit and the instance.
    const git = gitBase(dir);
    if (!git)
        notes.push(
            `${FORGE_DIR}/base/ is missing and the manifest isn't in git: the base is rebuilt from the instance where it's unchanged`
        );
    const v2 = inst.hashVersion === 2;
    const files = new Map<string, string | undefined>();
    const fromGit = new Map<string, Buffer>();
    const expected = (p: string): string | undefined => {
        const pr = recordOfPath(p);
        if (pr.kind === 'image') return inst.images[pr.name] ? inst.images[pr.name].sha256 : undefined;
        const rec = inst.records[pr.group];
        const h = rec && rec.files ? rec.files[pr.name] : undefined;
        if (!h) return undefined;
        return v2 || !p.endsWith('.json') ? h : undefined;
    };
    const basePaths: string[] = [];
    for (const [k, rec] of Object.entries(inst.records)) {
        if (!rec.files) continue;
        const prefix = k.startsWith('component:') ? componentDir(k.slice(10)) : `themes/${k.slice(6)}/`;
        for (const name of Object.keys(rec.files)) basePaths.push(prefix + name);
    }
    for (const name of Object.keys(inst.images)) basePaths.push('assets/' + name);
    for (const p of basePaths) {
        const want = expected(p);
        const g = git ? git.show(p) : null;
        if (g && want && fileHash(p, g) === want) {
            fromGit.set(p, g);
            files.set(p, want);
            continue;
        }
        // The instance copy, when the record hasn't moved since the sync.
        const pr = recordOfPath(p);
        const rec = inst.records[pr.kind === 'sourceFile' ? pr.key : pr.group];
        const now = r.recordHash.get(pr.kind === 'sourceFile' ? pr.key : pr.group);
        if (pr.kind === 'image') {
            const im = inst.images[pr.name];
            files.set(p, im && r.fileHashes.get(p) === im.sha256 ? im.sha256 : undefined);
        } else if (rec && now && rec.hash === now && r.fileHashes.has(p)) files.set(p, r.fileHashes.get(p));
        else files.set(p, undefined);
    }

    // Units: the manifest's unit hashes (hashVersion 2), the git portal.mjs, or the instance where unchanged.
    let gitDef: any = null;
    const gp = git ? git.show('portal.mjs') : null;
    if (gp) {
        try {
            gitDef = await importPortalSource(gp);
        } catch {
            gitDef = null;
        }
    }
    const gitUnits = gitDef ? aliasedUnits(gitDef, rv).units : new Map<string, Unit>();
    const units = new Map<string, Unit | undefined>();
    for (const [k, rec] of Object.entries(inst.records)) {
        if (!isUnitKey(k)) continue;
        const gu = gitUnits.get(k);
        if (gu && rec.unit && gu.hash === rec.unit) units.set(k, gu);
        else if (r.recordHash.get(k) === rec.hash && r.units.get(k)) units.set(k, r.units.get(k));
        else if (rec.unit) units.set(k, { hash: rec.unit } as Unit);
        else units.set(k, undefined);
    }
    const unknown = [...files.values(), ...units.values()].filter((v) => v === undefined).length;
    if (unknown) notes.push(`base rebuilt without ${FORGE_DIR}/base/: ${unknown} record(s) have no known base`);
    return {
        source: 'rebuilt',
        files,
        units,
        def: gitDef,
        content(p: string) {
            if (fromGit.has(p)) return fromGit.get(p)!;
            if (r.files && r.files.has(p) && files.get(p) && files.get(p) === r.fileHashes.get(p))
                return Buffer.from(r.files.get(p)!, 'utf8');
            return null;
        },
        git,
        notes,
    };
}

/* ---------------- The instance rendering ---------------- */

interface RView {
    ser: Serialized;
    def: any;
    units: Map<string, Unit>;
    files: Map<string, string> | null;
    fileHashes: Map<string, string>;
    /** Manifest key → the instance's server hash now (structure, components, source files, theme). */
    recordHash: Map<string, string>;
}

async function renderInstance(
    snap: Snapshot,
    inst: InstanceState,
    manifest: Manifest,
    full: boolean,
    baseFiles: Map<string, string> | null,
    localAssets: string[]
): Promise<{ view: RView; needFull: string[] }> {
    const ser = serialize(snap, { updateSet: inst.updateSet.name, ignore: manifest.ignore });
    const recordHash = new Map<string, string>();
    for (const [k, rec] of Object.entries(ser.records)) recordHash.set(k, rec.hash);
    const fileHashes = new Map<string, string>();
    const needFull: string[] = [];
    let files: Map<string, string> | null = null;
    if (full) {
        files = new Map();
        for (const [p, c] of ser.files) {
            if (p === 'portal.mjs') continue;
            const content = FORMATTED.test(p) ? await formatFile(p, c) : c;
            files.set(p, content);
            fileHashes.set(p, fileHash(p, content));
        }
    } else {
        // content=false: a component or theme whose server hash (and source file set) equals the manifest's
        // renders exactly as the base did; anything else needs a full read.
        for (const c of snap.components) {
            const rec = inst.records[`component:${c.uniqueId}`];
            const sfKeys = Object.keys(inst.records).filter((k) => k.startsWith(`file:${c.uniqueId}:`));
            const same =
                rec &&
                rec.hash === c.hash &&
                sfKeys.length === c.files.filter((f) => !VIRTUAL.has(f.fields.path)).length &&
                c.files.every(
                    (f) =>
                        VIRTUAL.has(f.fields.path) ||
                        (inst.records[`file:${c.uniqueId}:${f.fields.path}`] || ({} as ManifestRecord)).hash === f.hash
                );
            if (!same || !baseFiles) {
                needFull.push(`component:${c.uniqueId}`);
                continue;
            }
            const prefix = componentDir(c.uniqueId);
            for (const [p, h] of baseFiles) if (p.startsWith(prefix)) fileHashes.set(p, h);
        }
        const theme = snap.records.find((r) => r.table === 'x_312987_portal_theme');
        if (theme) {
            const rec = inst.records[`theme:${theme.fields.key}`];
            if (!rec || rec.hash !== theme.hash || !baseFiles) needFull.push(`theme:${theme.fields.key}`);
            else {
                const prefix = `themes/${theme.fields.key}/`;
                for (const [p, h] of baseFiles) if (p.startsWith(prefix)) fileHashes.set(p, h);
            }
        }
    }
    // Images: the ones the base tracks, the local assets, the manifest's includes, and (full reads) the ones
    // the instance's files name, as pull picks them.
    const text = files ? [...ser.files.values()].join('\n') : '';
    for (const im of snap.images) {
        const tracked =
            !!inst.images[im.name] ||
            localAssets.includes(im.name) ||
            manifest.images.includes(im.name) ||
            (!!text && text.includes(im.name));
        if (tracked) fileHashes.set('assets/' + im.name, im.sha256);
    }
    const def = ser.portal;
    return { view: { ser, def, units: decompose(def).units, files, fileHashes, recordHash }, needFull };
}

/* ---------------- Analysis ---------------- */

export interface AnalyzeOptions {
    /** Always read component and theme content (resolve, resync). */
    full?: boolean;
    source?: SnapshotSource;
    /** A snapshot already read (pull passes its own). */
    snapshot?: Snapshot;
}

export function snapshotSource(client: ForgeClient, portal: string): SnapshotSource {
    return (content: boolean) => fetchSnapshot(client, portal, { content });
}

export async function analyze(
    dirArg: string,
    client: ForgeClient | null,
    opts: AnalyzeOptions = {}
): Promise<Analysis> {
    const dir = workspaceDir(dirArg);
    const manifest = readManifest(dir);
    if (!manifest) throw new Error(`${dir} has no ${MANIFEST}: run workspace_pull first`);
    const keys = Object.keys(manifest.instances);
    if (!keys.length) throw new Error(`${MANIFEST} tracks no instance`);
    // The portal of the first instance entry is only used to ask the instance; the answer names the instance.
    const first = manifest.instances[keys[0]];
    const source = opts.source || snapshotSource(client!, first.portal.id);
    let snap = opts.snapshot || (await source(!!opts.full));
    let full =
        !!opts.full || (opts.snapshot ? opts.snapshot.components.every((c) => 'client_script' in c.fields) : false);
    const instKey = instanceKey(snap.instance);
    const inst = manifest.instances[instKey];
    if (!inst) throw new Error(`${MANIFEST} has no base for ${instKey} (it tracks ${keys.join(', ')}): pull first`);
    if (inst.portal.id !== snap.portal.id)
        throw new Error(`${dir} tracks portal ${inst.portal.slug} (${inst.portal.id}), not ${snap.portal.slug}`);
    const notes: string[] = [];
    const schemaHash = sha256(canonicalJson(snap.schema));
    if (inst.schemaHash && inst.schemaHash !== schemaHash)
        notes.push(
            'The snapshot field lists changed since the sync (React Portal upgrade?): unchanged records may show as instance changes'
        );

    // Local files.
    const lFileHashes = new Map<string, string>();
    const untracked: string[] = [];
    for (const p of listFiles(dir)) {
        if (p === 'portal.mjs' || LOCAL_ONLY.has(p)) continue;
        if (recordOfPath(p).kind === 'other') {
            untracked.push(p);
            continue;
        }
        lFileHashes.set(p, fileHash(p, readFileSync(join(dir, p))));
    }
    const portalFile = join(dir, 'portal.mjs');
    if (!existsSync(portalFile)) throw new Error(`${dir}/portal.mjs is missing`);
    let lDef: any;
    try {
        lDef = await importPortal(portalFile);
    } catch (e) {
        throw new Error(`portal.mjs doesn't load: ${(e as Error).message}`);
    }
    assertPlainData(lDef);
    const ld = decompose(lDef);
    if (ld.duplicates.length)
        notes.push(`portal.mjs: duplicate keys (the first one counts): ${ld.duplicates.join(', ')}`);
    const localAssets = [...lFileHashes.keys()].filter((p) => p.startsWith('assets/')).map((p) => p.slice(7));

    // The base files as hashes, needed by the content=false shortcut.
    const baseDir = join(dir, FORGE_DIR, 'base');
    let baseFiles: Map<string, string> | null = null;
    if (existsSync(join(baseDir, 'portal.mjs'))) {
        baseFiles = new Map();
        for (const p of listFiles(baseDir))
            if (p !== 'portal.mjs' && !LOCAL_ONLY.has(p)) baseFiles.set(p, fileHash(p, readFileSync(join(baseDir, p))));
    }
    let rendered = await renderInstance(snap, inst, manifest, full, baseFiles, localAssets);
    if (rendered.needFull.length) {
        snap = await source(true);
        full = true;
        rendered = await renderInstance(snap, inst, manifest, true, baseFiles, localAssets);
    }
    const r = rendered.view;
    // Open renames: the instance tree keyed (and referenced) as the local files have it.
    const rv = renameView(inst, snap);
    notes.push(...rv.notes);
    inst.renames = rv.active.length ? rv.active : undefined;
    if (rv.active.length) {
        const { units, map } = aliasedUnits(r.def, rv);
        r.units = units;
        for (const [from, to] of map) {
            if (r.ser.records[from]) {
                r.ser.records[to] = r.ser.records[from];
                delete r.ser.records[from];
            }
            if (r.recordHash.has(from)) {
                r.recordHash.set(to, r.recordHash.get(from)!);
                r.recordHash.delete(from);
            }
        }
    }
    const base = await loadBase(dir, inst, r, rv);
    notes.push(...base.notes);

    // Every unit and file.
    const ignore = manifest.ignore;
    const entries: Entry[] = [];
    const unitKeys = new Set<string>([...ld.units.keys(), ...base.units.keys(), ...r.units.keys()]);
    for (const k of [...unitKeys].sort()) {
        if (isIgnored(k, ignore)) continue;
        const l = ld.units.get(k);
        const b = base.units.has(k) ? base.units.get(k) : null;
        const rr = r.units.get(k);
        entries.push(
            classify(k, true, l ? l.hash : null, b === undefined ? undefined : b ? b.hash : null, rr ? rr.hash : null)
        );
    }
    const paths = new Set<string>([...lFileHashes.keys(), ...base.files.keys(), ...r.fileHashes.keys()]);
    for (const p of [...paths].sort()) {
        const b = base.files.has(p) ? base.files.get(p) : null;
        entries.push(classify(p, false, lFileHashes.get(p) || null, b, r.fileHashes.get(p) || null));
    }

    return {
        dir,
        manifest,
        instKey,
        inst,
        snap,
        full,
        ser: r.ser,
        rFiles: r.files,
        rFileHashes: r.fileHashes,
        rUnits: r.units,
        rDef: r.def,
        lFileHashes,
        lUnits: ld.units,
        lDef,
        lHeader: headerOf(portalFile),
        base,
        entries,
        untracked,
        notes,
        renames: rv,
    };
}

function classify(id: string, unit: boolean, l: string | null, b: string | null | undefined, r: string | null): Entry {
    const e: Entry = { id, unit, state: 'clean', l, b, r };
    if (b === undefined) {
        // No known base: only L = R is certain.
        if (l !== r) {
            e.state = 'conflict';
            e.change = l === null ? 'removed' : r === null ? 'deleted' : 'changed';
        }
        return e;
    }
    if (l === b && r === b) return e;
    if (r === b) {
        e.state = 'local';
        e.change = b === null ? 'new' : l === null ? 'removed' : 'changed';
    } else if (l === b) {
        e.state = 'instance';
        e.change = b === null ? 'new' : r === null ? 'deleted' : 'changed';
    } else if (l === r) e.state = 'converged';
    else {
        e.state = 'conflict';
        e.change = 'changed';
    }
    return e;
}

/* ---------------- The status report ---------------- */

const MARKERS = /^(<{7} |>{7} |={7}$)/m;

/** Instance record behind a unit or file now (who changed it and when), from the snapshot. */
export function snapRecordFor(a: Analysis, id: string, unit: boolean): SnapRecord | null {
    const key = unit ? id : recordOfPath(id).kind === 'sourceFile' ? recordOfPath(id).key : recordOfPath(id).group;
    const rec = a.ser.records[key] || a.inst.records[key];
    if (!rec) return null;
    const all: SnapRecord[] = [...a.snap.records, ...a.snap.components, ...a.snap.components.flatMap((c) => c.files)];
    return all.find((x) => x.id === rec.id.split(',')[0]) || null;
}

/** Table, sys_id and app of a manifest key (unit, component:, theme:, image:) as the instance has it now. */
function recordInfo(a: Analysis, key: string): Record<string, unknown> {
    if (key.startsWith('image:')) {
        const name = key.slice(6);
        const im = a.snap.images.find((x) => x.name === name) || a.inst.images[name];
        return im ? { table: 'db_image', sysId: im.id, scope: im.scope } : {};
    }
    const rec = a.ser.records[key] || a.inst.records[key];
    if (!rec) return {};
    return { table: rec.table, sysId: rec.id, scope: rec.scope };
}

interface Line {
    key: string;
    change?: Change;
    files?: Record<string, string>;
    table?: string;
    sysId?: string;
    scope?: string;
    updatedBy?: string;
    updatedOn?: string;
    renamedFrom?: string;
    renamedTo?: string;
    note?: string;
}

/** Group file entries by component / theme / image; units are one line each. */
function lines(a: Analysis, entries: Entry[], who: boolean): Line[] {
    const out: Line[] = [];
    const groups = new Map<string, Line>();
    for (const e of entries) {
        if (e.unit) {
            const ln: Line = { key: e.id, change: e.change, ...recordInfo(a, e.id) };
            if (who) {
                const s = snapRecordFor(a, e.id, true);
                if (s) Object.assign(ln, { updatedBy: s.updatedBy, updatedOn: s.updatedOn });
            }
            if (e.b === undefined) ln.note = 'no known base';
            out.push(ln);
            continue;
        }
        const pr = recordOfPath(e.id);
        let g = groups.get(pr.group);
        if (!g) {
            g = { key: pr.group, files: {}, ...recordInfo(a, pr.group) };
            groups.set(pr.group, g);
            out.push(g);
        }
        if (pr.kind !== 'image') g.files![pr.name] = e.change || e.state;
        else g.change = e.change;
        if (who) {
            const s = snapRecordFor(a, e.id, false);
            if (s && (!g.updatedOn || s.updatedOn > g.updatedOn))
                Object.assign(g, { updatedBy: s.updatedBy, updatedOn: s.updatedOn });
        }
        if (e.b === undefined) g.note = 'no known base';
    }
    // A component whose every file is new / removed / deleted reads as that change.
    for (const g of out) {
        if (!g.files) continue;
        const kinds = new Set(Object.values(g.files));
        if (kinds.size === 1) {
            const only = [...kinds][0];
            if (only === 'new' || only === 'removed' || only === 'deleted') {
                const pr = g.key.startsWith('component:') ? componentDir(g.key.slice(10)) : '';
                const all = pr
                    ? [...new Set([...a.lFileHashes.keys(), ...a.rFileHashes.keys(), ...a.base.files.keys()])].filter(
                          (p) => p.startsWith(pr)
                      )
                    : [];
                if (!pr || all.length === Object.keys(g.files).length) {
                    g.change = only as Change;
                    g.files = undefined;
                }
            }
        }
    }
    return out;
}

export function report(a: Analysis): Record<string, unknown> {
    const by = (s: State) => a.entries.filter((e) => e.state === s);
    const local = by('local');
    const instance = by('instance');
    const conflicts = by('conflict');
    const converged = by('converged');

    // Renames on the instance: a record gone from its base key and present under a new key, same sys_id.
    const renames: { from: string; to: string; sysId: string }[] = [];
    const gone = instance.filter((e) => e.change === 'deleted' && e.unit);
    const fresh = instance.filter((e) => e.change === 'new' && e.unit);
    for (const g of gone) {
        const id = a.inst.records[g.id] ? a.inst.records[g.id].id : '';
        const n = id && fresh.find((f) => a.ser.records[f.id] && a.ser.records[f.id].id === id);
        if (n) renames.push({ from: g.id, to: n.id, sysId: id });
    }
    const compRenames: { from: string; to: string; sysId: string }[] = [];
    for (const [k, rec] of Object.entries(a.inst.records)) {
        if (!k.startsWith('component:') || a.ser.records[k]) continue;
        const to = Object.entries(a.ser.records).find(([k2, r2]) => k2.startsWith('component:') && r2.id === rec.id);
        if (to) compRenames.push({ from: k, to: to[0], sysId: rec.id });
    }

    // Local renames can't be told apart from new + removed; hint when the content matches.
    const hints: string[] = [];
    const removed = local.filter((e) => e.unit && e.change === 'removed');
    const added = local.filter((e) => e.unit && e.change === 'new');
    for (const rm of removed) {
        const bu = a.base.units.get(rm.id);
        if (!bu || !bu.node) continue;
        const strip = (u: Unit) => {
            const v: Record<string, unknown> = { ...ownFields(u.kind, u.node) };
            for (const f of IDENTITY[u.kind] || []) delete v[f];
            return canonicalJson(v);
        };
        for (const ad of added) {
            const lu = a.lUnits.get(ad.id);
            if (lu && lu.kind === bu.kind && lu.parent === bu.parent && strip(lu) === strip(bu))
                hints.push(
                    `${rm.id} → ${ad.id} looks like a rename: undo it and run workspace_rename { from: "${rm.id}", to: "${ad.id}" } to keep the sys_id (as it stands a push would create ${ad.id} and leave ${rm.id} on the instance)`
                );
        }
    }
    const removedDirs = groupDirs(local.filter((e) => !e.unit && e.change === 'removed'));
    const addedDirs = groupDirs(local.filter((e) => !e.unit && e.change === 'new'));
    for (const [rd, rmain] of removedDirs)
        for (const [ad, amain] of addedDirs)
            if (rmain && rmain === amain)
                hints.push(
                    `${rd} → ${ad} looks like a renamed component folder (same main.tsx): workspace_rename (component:<ns>/<old> → component:<ns>/<new>) creates the new one and deactivates the old one instead of leaving it active`
                );

    // Conflict markers left in local files (a merge to finish).
    const markers: string[] = [];
    for (const e of a.entries) {
        if (e.unit || e.l === null || e.l === e.b || isBinary(e.id)) continue;
        const text = readFileSync(join(a.dir, e.id), 'utf8');
        if (MARKERS.test(text)) markers.push(e.id);
    }

    const counts: Record<string, number> = {
        clean: by('clean').length,
        local: local.length,
        instance: instance.length,
        conflicts: conflicts.length,
        converged: converged.length,
    };
    const instLines = lines(a, instance, true).map((ln) => {
        const rn = [...renames, ...compRenames].find((x) => x.from === ln.key || x.to === ln.key);
        if (rn && ln.key === rn.from) ln.renamedTo = rn.to;
        if (rn && ln.key === rn.to) ln.renamedFrom = rn.from;
        return ln;
    });
    return {
        dir: a.dir,
        on: a.instKey,
        portal: a.inst.portal,
        app: a.inst.app.scope,
        updateSet: a.inst.updateSet.name,
        syncedAt: a.inst.syncedAt,
        base:
            a.base.source === 'base'
                ? `${FORGE_DIR}/base`
                : `rebuilt (${a.base.git ? 'git ' + a.base.git.commit.slice(0, 8) + ' + ' : ''}instance)`,
        read: a.full ? 'content' : 'metadata',
        clean: !local.length && !instance.length && !conflicts.length && !markers.length,
        counts,
        conflicts: lines(a, conflicts, true),
        local: lines(a, local, false).map((ln) => {
            const rn = a.renames.active.find((x) => x.to === ln.key);
            if (rn) ln.renamedFrom = rn.from;
            return ln;
        }),
        instance: instLines,
        converged: lines(a, converged, false),
        renames: [...renames, ...compRenames],
        localRenames: a.renames.active.length
            ? a.renames.active.map((x) => ({ from: x.from, to: x.to, sysId: x.id }))
            : undefined,
        hints,
        markers,
        untracked: a.untracked,
        notes: a.notes,
    };
}

function groupDirs(entries: Entry[]): Map<string, string | null> {
    const out = new Map<string, string | null>();
    for (const e of entries) {
        const m = /^(components\/@[^/]+\/[^/]+\/)(.+)$/.exec(e.id);
        if (!m) continue;
        if (!out.has(m[1])) out.set(m[1], null);
        if (m[2] === 'main.tsx') out.set(m[1], e.l || e.b || null);
    }
    return out;
}

export async function status(client: ForgeClient, args: { workspace: string }): Promise<Record<string, unknown>> {
    const started = Date.now();
    const a = await analyze(args.workspace, client);
    return { ...report(a), ms: Date.now() - started };
}
