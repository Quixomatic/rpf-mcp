import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatFile, importPortal, listFiles, writeText } from './layout.ts';
import { readManifest, writeManifest, type InstanceState, type Rename } from './manifest.ts';
import type { Snapshot } from './snapshot.ts';
import { componentDir, workspaceDir } from './status.ts';
import { decompose, headerOf, writePortal, type Unit } from './units.ts';

/**
 * workspace_rename (.plans/forge-local-workspace.md §4.4). Identity in a workspace is the natural key, so a
 * hand-made rename reads as "new record + old one removed" (status hints at it). This tool renames properly:
 *
 * Structure records (page route, variant key, panel key, menu key, menu item label, placement key; a keyless
 * legacy placement can be given a key): the key changes in portal.mjs, references to it follow (home, menu
 * items, panel pages and view rules for a page; menu items and default panels for a panel), and the manifest
 * records the rename with the record's sys_id. Until the push, status and push read the instance and the base
 * through key aliases (units.ts decompose), so the rename is one local change on that record and nothing
 * else; the push updates the existing record by sys_id (route_pattern, key, label, seed_slot). Once the
 * instance has the new value, the rename entry is dropped.
 *
 * Components: namespace and key (unique_id) are fixed on the instance after insert, so a component can't be
 * renamed in place. The tool copies the folder to the new key (a create on push), points the workspace at it
 * (portal.mjs component references and import specifiers in the workspace's files) and sets "active": false in
 * the old component.json (a deactivation on push). Components outside the workspace that import the old one are
 * not visible locally: the result says so.
 */

export interface RenameArgs {
    workspace: string;
    from: string;
    to: string;
}

interface KindRule {
    /** Identity field in portal.mjs and on the instance. */
    prop: string;
    field: string;
    /** The new identity value from the new key (null: the key change isn't allowed). */
    value(from: string, to: string): string | null;
    /** Stored value on the instance. */
    stored(v: string): string;
}

const lastSeg = (k: string) => k.slice(k.lastIndexOf('/') + 1);
const parentOf = (k: string) => k.slice(0, k.lastIndexOf('/'));
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

const RULES: Record<string, KindRule> = {
    page: {
        prop: 'route',
        field: 'route_pattern',
        value: (_f, t) => {
            const r = t.slice('page:'.length);
            return r && !/[#\s]/.test(r) ? r : null;
        },
        stored: (v) => v,
    },
    variant: {
        prop: 'key',
        field: 'key',
        value: (f, t) => {
            const [fr] = f.slice(8).split('#');
            const [tr, tk] = t.slice(8).split('#');
            return fr === tr && tk && SAFE_KEY.test(tk) ? tk : null;
        },
        stored: (v) => v,
    },
    panel: {
        prop: 'key',
        field: 'key',
        value: (_f, t) => {
            const k = t.slice('panel:'.length);
            return k && k !== 'none' && SAFE_KEY.test(k) ? k : null;
        },
        stored: (v) => v,
    },
    menu: {
        prop: 'key',
        field: 'key',
        value: (_f, t) => {
            const k = t.slice('menu:'.length);
            return k && SAFE_KEY.test(k) ? k : null;
        },
        stored: (v) => v,
    },
    item: {
        prop: 'label',
        field: 'label',
        value: (f, t) => {
            const l = lastSeg(t);
            return parentOf(f) === parentOf(t) && l && !l.startsWith('~separator@') ? l : null;
        },
        stored: (v) => v,
    },
    placement: {
        prop: 'key',
        field: 'seed_slot',
        value: (f, t) => {
            const owner = (k: string) => {
                const m = /^placement:((?:portal|page:[^/]+|variant:[^/]+|panel:[^/]+))\//.exec(k);
                return m ? m[1] : null;
            };
            const o = owner(f);
            if (!o || o !== owner(t)) return null;
            const k = t.slice(`placement:${o}/`.length);
            return SAFE_KEY.test(k) ? k : null;
        },
        stored: (v) => 'spec:' + v,
    },
};

/* ---------------- References ---------------- */

export interface RefRenames {
    pages: Map<string, string>;
    panels: Map<string, string>;
}

/** Point references at renamed pages and panels (in place). Idempotent: values already renamed are left. */
export function renameRefs(def: any, refs: RefRenames): string[] {
    const changed: string[] = [];
    if (!def || (!refs.pages.size && !refs.panels.size)) return changed;
    const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
    const page = (v: unknown) => (typeof v === 'string' && refs.pages.has(v) ? refs.pages.get(v)! : null);
    const panel = (v: unknown) => (typeof v === 'string' && refs.panels.has(v) ? refs.panels.get(v)! : null);
    if (page(def.home)) {
        def.home = page(def.home);
        changed.push('home');
    }
    const dp = (o: any, where: string) => {
        if (!o || o.defaultPanel === undefined) return;
        if (typeof o.defaultPanel === 'string' && panel(o.defaultPanel)) {
            o.defaultPanel = panel(o.defaultPanel);
            changed.push(where + '.defaultPanel');
        } else if (o.defaultPanel && typeof o.defaultPanel === 'object' && panel(o.defaultPanel.key)) {
            o.defaultPanel.key = panel(o.defaultPanel.key);
            changed.push(where + '.defaultPanel');
        }
    };
    for (const p of arr(def.pages)) {
        dp(p, `page:${p.route}`);
        for (const v of arr(p.variants)) dp(v, `variant:${p.route}#${v.key}`);
    }
    for (const p of arr(def.panels))
        if (Array.isArray(p.pages) && p.pages.some((r: unknown) => page(r))) {
            p.pages = p.pages.map((r: unknown) => page(r) || r);
            changed.push(`panel:${p.key}.pages`);
        }
    const items = (list: any[], path: string) => {
        for (const it of list) {
            if (!it || typeof it !== 'object') continue;
            const key = `${path}/${it.label ?? ''}`;
            if (page(it.page)) {
                it.page = page(it.page);
                changed.push(`item:${key}.page`);
            }
            if (panel(it.panel)) {
                it.panel = panel(it.panel);
                changed.push(`item:${key}.panel`);
            }
            items(arr(it.children), key);
        }
    };
    for (const m of arr(def.menus)) items(arr(m.items), m.key);
    for (const r of arr(def.viewRules))
        if (page(r.page)) {
            r.page = page(r.page);
            changed.push(`viewRule:${r.name}.page`);
        }
    return changed;
}

/** Old key → new key for every unit whose key differs between two decompositions of the same nodes. */
function keyMap(before: Map<string, Unit>, after: Map<string, Unit>): Map<string, string> {
    const id = (u: Unit) => u.kind + '|' + u.slot;
    const byNode = new Map<any, Map<string, string>>();
    for (const [k, u] of after) {
        if (!byNode.has(u.node)) byNode.set(u.node, new Map());
        byNode.get(u.node)!.set(id(u), k);
    }
    const out = new Map<string, string>();
    for (const [k, u] of before) {
        const nk = byNode.get(u.node) && byNode.get(u.node)!.get(id(u));
        if (nk && nk !== k) out.set(k, nk);
    }
    return out;
}

/** Keys under a renamed record (variants, placements, items, criteria) with the new parent key. */
function descendantKeys(from: string, to: string): (k: string) => string {
    const pairs: [string, string][] = [[from, to]];
    const f = from.slice(from.indexOf(':') + 1);
    const t = to.slice(to.indexOf(':') + 1);
    if (from.startsWith('page:'))
        pairs.push(
            [`variant:${f}#`, `variant:${t}#`],
            [`placement:page:${f}/`, `placement:page:${t}/`],
            [`placement:variant:${f}#`, `placement:variant:${t}#`]
        );
    if (from.startsWith('variant:')) pairs.push([`placement:variant:${f}/`, `placement:variant:${t}/`]);
    if (from.startsWith('panel:')) pairs.push([`placement:panel:${f}/`, `placement:panel:${t}/`]);
    if (from.startsWith('menu:')) pairs.push([`item:${f}/`, `item:${t}/`]);
    if (from.startsWith('item:')) pairs.push([`item:${f}/`, `item:${t}/`]);
    const one = (k: string): string => {
        for (const [a, b] of pairs) {
            if (k === a) return b;
            if (a.endsWith('/') || a.endsWith('#')) {
                if (k.startsWith(a)) return b + k.slice(a.length);
            }
        }
        return k;
    };
    return (k: string) => {
        if (k.startsWith('criteria:')) {
            const m = /^criteria:(.*):(can|cannot)$/.exec(k);
            if (m) {
                const direct = one(m[1]);
                const mapped = direct !== m[1] ? direct : one('placement:' + m[1]).slice('placement:'.length);
                return `criteria:${mapped}:${m[2]}`;
            }
        }
        return one(k);
    };
}

/* ---------------- Analysis side: the instance and the base through the renames ---------------- */

export interface RenameView {
    /** Renames still to push. */
    active: Rename[];
    aliases: Map<string, string>;
    refs: RefRenames;
    notes: string[];
}

/** Which recorded renames are still open, judged by the instance's record (by sys_id) now. */
export function renameView(inst: InstanceState, snap: Snapshot): RenameView {
    const active: Rename[] = [];
    const notes: string[] = [];
    const byId = new Map(snap.records.map((r) => [r.id, r]));
    for (const rn of inst.renames || []) {
        const r = byId.get(rn.id);
        if (!r) notes.push(`rename ${rn.from} → ${rn.to}: the record is gone from the instance (rename dropped)`);
        else if (r.fields[rn.field] !== rn.value) active.push(rn);
    }
    const aliases = new Map(active.map((r) => [r.from, r.to]));
    const refs: RefRenames = { pages: new Map(), panels: new Map() };
    for (const r of active) {
        if (r.from.startsWith('page:')) refs.pages.set(r.from.slice(5), r.to.slice(5));
        if (r.from.startsWith('panel:')) refs.panels.set(r.from.slice(6), r.to.slice(6));
    }
    return { active, aliases, refs, notes };
}

/** A tree of the instance or the base, as the local files see it after the open renames (in place). */
export function aliasedUnits(def: any, view: RenameView): { units: Map<string, Unit>; map: Map<string, string> } {
    if (!view.active.length) {
        const units = decompose(def).units;
        return { units, map: new Map() };
    }
    renameRefs(def, view.refs);
    const plain = decompose(def).units;
    const units = decompose(def, view.aliases).units;
    return { units, map: keyMap(plain, units) };
}

/* ---------------- The tool ---------------- */

export async function rename(args: RenameArgs): Promise<Record<string, unknown>> {
    const dir = workspaceDir(args.workspace);
    const manifest = readManifest(dir);
    if (!manifest) throw new Error(`${dir} has no forge.workspace.json: run workspace_pull first`);
    const from = String(args.from || '').trim();
    const to = String(args.to || '').trim();
    if (!from || !to || from === to) throw new Error('from and to must be two different keys');
    const kind = from.split(':')[0];
    if (to.split(':')[0] !== kind) throw new Error(`${from} and ${to} are not the same kind of record`);
    if (kind === 'component') return renameComponent(dir, manifest, from, to);
    const rule = RULES[kind];
    if (!rule)
        throw new Error(
            `${kind} records can't be renamed (renamable: page, variant, panel, menu, item, placement, component)`
        );
    const value = rule.value(from, to);
    if (value === null)
        throw new Error(
            kind === 'variant' || kind === 'item' || kind === 'placement'
                ? `${to}: only the last part of the key may change (same ${kind === 'variant' ? 'page' : 'parent'}), with letters, digits, - _ .`
                : `${to} is not a valid ${kind} key`
        );

    const file = join(dir, 'portal.mjs');
    const def = await importPortal(file);
    const before = decompose(def).units;
    const u = before.get(from);
    if (!u) throw new Error(`portal.mjs has no ${from}${manifest.ignore.includes(from) ? ' (it is ignored)' : ''}`);
    if (before.has(to)) throw new Error(`portal.mjs already has ${to}`);
    if (kind === 'placement' && !u.node.key) {
        // A keyless legacy placement: its siblings' generated keys count it, so only the only one of its kind.
        const base = from.slice(0, from.lastIndexOf('#'));
        if ([...before.keys()].some((k) => k !== from && k.startsWith(base + '#')))
            throw new Error(
                `${from} has keyless siblings of the same component in the same region: their generated keys would shift. Pull, give them keys in Studio or rename the last one first.`
            );
    }
    const oldValue = String(u.node[rule.prop] ?? '');
    u.node[rule.prop] = value;
    const refs: RefRenames = { pages: new Map(), panels: new Map() };
    if (kind === 'page') refs.pages.set(oldValue, value);
    if (kind === 'panel') refs.panels.set(oldValue, value);
    const references = renameRefs(def, refs);
    const after = decompose(def).units;
    if (!after.has(to))
        throw new Error(
            `internal: the renamed record is keyed ${[...after.keys()].find((k) => !before.has(k))}, not ${to}`
        );
    const map = keyMap(before, after);
    const subst = descendantKeys(from, to);

    // Manifest: the rename (by sys_id) per tracked instance; base records follow the new keys.
    const recorded: string[] = [];
    for (const [key, inst] of Object.entries(manifest.instances)) {
        const list = inst.renames || [];
        const chained = list.find((r) => r.to === from);
        const rec = inst.records[from];
        if (chained) {
            if (chained.from === to) list.splice(list.indexOf(chained), 1);
            else Object.assign(chained, { to, value: rule.stored(value), at: new Date().toISOString() });
            recorded.push(key);
        } else if (rec && !rec.id.includes(',')) {
            list.push({
                from,
                to,
                id: rec.id,
                table: rec.table,
                field: rule.field,
                value: rule.stored(value),
                at: new Date().toISOString(),
            });
            recorded.push(key);
        }
        // Renames recorded earlier under this record (a variant of a renamed page) move with it: both keys are
        // read through the parent's new key from now on.
        for (const r of list) {
            if (r === chained || r.from === from) continue;
            r.from = subst(r.from);
            r.to = map.get(r.to) || subst(r.to);
        }
        inst.renames = list;
        if (!inst.renames.length) delete inst.renames;
        const records: typeof inst.records = {};
        for (const [k, v] of Object.entries(inst.records)) records[map.get(k) || subst(k)] = v;
        inst.records = records;
        if (inst.unknownBase) inst.unknownBase = inst.unknownBase.map((k) => map.get(k) || subst(k));
    }
    for (let i = 0; i < manifest.ignore.length; i++)
        manifest.ignore[i] = map.get(manifest.ignore[i]) || subst(manifest.ignore[i]);

    await writePortal(dir, def, headerOf(file));
    await writeManifest(dir, manifest);
    return {
        renamed: { from, to, [rule.prop]: { from: oldValue, to: value } },
        keysMoved: map.size,
        references: references.length ? references : undefined,
        tracked: recorded.length
            ? `the instance record keeps its sys_id: workspace_push updates its ${rule.field}`
            : `not on the instance yet (no base record): it stays a create under the new key`,
        next: 'workspace_status shows the rename as one local change; workspace_push { dryRun: true } plans the update.',
    };
}

/* ---------------- Components ---------------- */

const UID = /^component:([a-z][a-z0-9-]{0,39})\/([a-z][a-z0-9-]{1,60})$/;
const mapKey = (uid: string) => (uid.startsWith('app/') ? uid.slice(4) : uid);

async function renameComponent(dir: string, manifest: any, from: string, to: string): Promise<Record<string, unknown>> {
    const m1 = UID.exec(from);
    const m2 = UID.exec(to);
    if (!m1 || !m2) throw new Error('component keys look like component:<namespace>/<key> (lowercase, digits, -)');
    const oldUid = `${m1[1]}/${m1[2]}`;
    const newUid = `${m2[1]}/${m2[2]}`;
    const oldDir = componentDir(oldUid);
    const newDir = componentDir(newUid);
    if (!existsSync(join(dir, oldDir, 'component.json'))) throw new Error(`${oldDir} has no component.json`);
    if (existsSync(join(dir, newDir))) throw new Error(`${newDir} already exists`);
    const onInstance = Object.values(manifest.instances).some((inst: any) => !!inst.records[`component:${oldUid}`]);

    cpSync(join(dir, oldDir), join(dir, newDir), { recursive: true });
    const changed: string[] = [newDir + ' (copy)'];

    // References: portal.mjs component fields, then import specifiers in the workspace's code.
    const file = join(dir, 'portal.mjs');
    const def = await importPortal(file);
    const oldRef = mapKey(oldUid);
    const newRef = mapKey(newUid);
    const refFields: string[] = [];
    const walk = (v: any, path: string) => {
        if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`));
        if (!v || typeof v !== 'object') return;
        for (const k of Object.keys(v)) {
            if ((k === 'c' || k === 'layout') && v[k] === oldRef) {
                v[k] = newRef;
                refFields.push(`${path}.${k}`);
            } else walk(v[k], `${path}.${k}`);
        }
    };
    walk(def, 'portal');
    if (refFields.length) {
        await writePortal(dir, def, headerOf(file));
        changed.push(`portal.mjs (${refFields.length} reference(s))`);
    }
    const spec = new RegExp(`(['"\`])(components|utilities):${oldUid.replace(/[-/]/g, '\\$&')}\\1`, 'g');
    for (const p of listFiles(dir)) {
        if (!p.startsWith('components/') || !/\.(tsx?|jsx?|mjs)$/.test(p) || p.startsWith(oldDir)) continue;
        const text = readFileSync(join(dir, p), 'utf8');
        const next = text.replace(spec, (_m, q, ns) => `${q}${ns}:${newUid}${q}`);
        if (next !== text) {
            writeText(dir, p, next);
            changed.push(p);
        }
    }

    // The old component: deactivated on push (it stays on the instance), or simply gone when it never was there.
    if (onInstance) {
        const cj = join(dir, oldDir, 'component.json');
        const meta = JSON.parse(readFileSync(cj, 'utf8'));
        meta.active = false;
        writeText(
            dir,
            oldDir + 'component.json',
            await formatFile(oldDir + 'component.json', JSON.stringify(meta, null, 4) + '\n')
        );
        changed.push(oldDir + 'component.json (active: false)');
    } else {
        const { rmSync } = await import('node:fs');
        rmSync(join(dir, oldDir), { recursive: true, force: true });
        changed.push(oldDir + ' (moved: it was never pushed)');
    }
    return {
        renamed: { from, to },
        how: onInstance
            ? `The instance fixes a component's namespace and key after insert, so ${newUid} is a new component (a create on push) and ${oldUid} is deactivated (kept; never deleted).`
            : `${oldUid} was never pushed: the folder moved.`,
        changed,
        warning: onInstance
            ? `Code outside this workspace that imports ${oldUid} (other apps' components) isn't visible here and keeps the deactivated component: check Studio's Dependencies panel for ${oldUid} before pushing.`
            : undefined,
        next: 'workspace_check, then workspace_push { dryRun: true }.',
    };
}
