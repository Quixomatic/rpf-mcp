import { readFileSync } from 'node:fs';
import { canonicalJson, sha256 } from './normalize.ts';
import { formatFile, writeText } from './layout.ts';

/**
 * portal.mjs as units (.plans/forge-local-workspace.md §4.2 "structure per record; criteria per (record, list)"):
 * one unit per record the file describes, keyed by the same natural keys serialize.ts writes into the manifest
 * (page:<route>, variant:<route>#<key>, placement:<owner>/<key>, item:<menu>/<label>/…, criteria:<owner>:can, …).
 *
 * A unit's value is the record's own fields as written in the file (child collections left out), and its hash
 * also covers where it sits (parent unit and slot), so a move is a change. Status compares unit hashes of the
 * local file, the base and the instance rendering; resolve and resync edit the tree unit by unit (setUnit) and
 * write it back as pure data (Q-B: portal.mjs has no logic or comments to lose).
 */

export type Kind =
    | 'portal'
    | 'page'
    | 'variant'
    | 'panel'
    | 'menu'
    | 'item'
    | 'placement'
    | 'viewRule'
    | 'recordField'
    | 'formatter'
    | 'criteria';

export interface Unit {
    key: string;
    kind: Kind;
    /** Parent unit key (null for the portal). Criteria: the owner record. */
    parent: string | null;
    /** Where it sits in the parent: pages, widgets, children.<region>, items, availableFor, … */
    slot: string;
    /** The object in the tree (criteria: the owner object). */
    node: any;
    /** The array holding node (null for the portal and criteria). */
    container: any[] | null;
    /** Own fields (criteria: the list). */
    value: unknown;
    hash: string;
}

const CRIT = ['availableFor', 'notAvailableFor'];
export const CHILD_SLOTS: Record<string, string[]> = {
    portal: ['portalWidgets', 'pages', 'panels', 'menus', 'viewRules', 'recordFields', 'formatters', ...CRIT],
    page: ['widgets', 'variants', ...CRIT],
    variant: ['widgets', ...CRIT],
    panel: ['widgets', ...CRIT],
    menu: ['items'],
    item: ['children', ...CRIT],
    placement: ['children', ...CRIT],
    viewRule: [...CRIT],
    recordField: [],
    formatter: [],
};

/** Fields that make up a unit's key: a local rename changes these (used for rename hints). */
export const IDENTITY: Record<string, string[]> = {
    portal: ['slug'],
    page: ['route'],
    variant: ['key'],
    panel: ['key'],
    menu: ['key'],
    item: ['label'],
    placement: ['key'],
    viewRule: ['name'],
    recordField: ['table', 'slot', 'field'],
    formatter: ['table', 'formatter'],
    criteria: [],
};

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function ownFields(kind: Kind, node: any): Record<string, unknown> {
    const slots = CHILD_SLOTS[kind] || [];
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(node || {})) if (!slots.includes(k)) out[k] = node[k];
    return out;
}

export const unitHash = (value: unknown, parent: string | null, slot: string) =>
    sha256(canonicalJson({ v: value, p: parent, s: slot }));

export interface Decomposed {
    units: Map<string, Unit>;
    /** Keys that appear more than once (the first one wins). */
    duplicates: string[];
}

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/**
 * Every unit of a portal definition (what portal.mjs exports).
 *
 * aliases (workspace_rename, rename.ts): natural key → the key it goes by. A record renamed locally but not
 * pushed yet still has its old identity on the instance and in the base; decomposing those trees with the
 * aliases keys the record (and everything keyed under it: variants, placements, items, criteria) by its new
 * key, while its own value keeps the old identity, so status shows exactly the rename as a local change.
 */
export function decompose(def: any, aliases?: Map<string, string> | null): Decomposed {
    const units = new Map<string, Unit>();
    const duplicates: string[] = [];
    const al = (k: string) => (aliases && aliases.get(k)) || k;
    const add = (u: Omit<Unit, 'hash'>) => {
        if (units.has(u.key)) {
            duplicates.push(u.key);
            return;
        }
        units.set(u.key, { ...u, hash: unitHash(u.value, u.parent, u.slot) });
    };
    const node = (kind: Kind, key: string, parent: string | null, slot: string, n: any, container: any[] | null) =>
        add({ key, kind, parent, slot, node: n, container, value: ownFields(kind, n) });
    const crit = (n: any, owner: string, critKey: string) => {
        for (const [field, side] of [
            ['availableFor', 'can'],
            ['notAvailableFor', 'cannot'],
        ]) {
            if (!Array.isArray(n[field]) || !n[field].length) continue;
            add({
                key: `criteria:${critKey}:${side}`,
                kind: 'criteria',
                parent: owner,
                slot: field,
                node: n,
                container: null,
                value: n[field],
            });
        }
    };
    // Placements: the same keys as serialize.ts (keyless legacy ones: <parent>/<region>/<component>#n per owner).
    const placements = (
        list: any[],
        owner: string,
        parent: string,
        slot: string,
        region: string | null,
        parentKey: string,
        counts: Record<string, number>
    ) => {
        for (const w of list) {
            if (!w || typeof w !== 'object') continue;
            const rg = region !== null ? region : w.region || 'main';
            let k = typeof w.key === 'string' && w.key ? w.key : '';
            if (!k) {
                const base = `${parentKey || '-'}/${rg}/${w.c}`;
                counts[base] = (counts[base] || 0) + 1;
                k = `${base}#${counts[base]}`;
            }
            const key = al(`placement:${owner}/${k}`);
            k = key.slice(`placement:${owner}/`.length) || k;
            node('placement', key, parent, slot, w, list);
            crit(w, key, key.slice('placement:'.length));
            if (w.children && typeof w.children === 'object' && !Array.isArray(w.children))
                for (const r of Object.keys(w.children))
                    placements(arr(w.children[r]), owner, key, 'children.' + r, r, k, counts);
        }
    };
    const items = (list: any[], path: string, parent: string, slot: string) => {
        for (const it of list) {
            if (!it || typeof it !== 'object') continue;
            const label = it.type === 'separator' ? `~separator@${it.order}` : (it.label ?? '');
            const key = al(`item:${path}/${label}`);
            node('item', key, parent, slot, it, list);
            crit(it, key, key);
            items(arr(it.children), key.slice('item:'.length), key, 'children');
        }
    };

    const root = `portal:${def.slug}`;
    node('portal', root, null, '', def, null);
    crit(def, root, 'portal');
    placements(arr(def.portalWidgets), 'portal', root, 'portalWidgets', null, '', {});
    const pages = arr(def.pages);
    for (const p of pages) {
        const pk = al(`page:${p.route}`);
        const route = pk.slice('page:'.length);
        node('page', pk, root, 'pages', p, pages);
        crit(p, pk, pk);
        placements(arr(p.widgets), pk, pk, 'widgets', null, '', {});
        const variants = arr(p.variants);
        for (const v of variants) {
            const vk = al(`variant:${route}#${v.key}`);
            node('variant', vk, pk, 'variants', v, variants);
            crit(v, vk, vk);
            placements(arr(v.widgets), vk, vk, 'widgets', null, '', {});
        }
    }
    const panels = arr(def.panels);
    for (const p of panels) {
        const k = al(`panel:${p.key}`);
        node('panel', k, root, 'panels', p, panels);
        crit(p, k, k);
        placements(arr(p.widgets), k, k, 'widgets', null, '', {});
    }
    const menus = arr(def.menus);
    for (const m of menus) {
        const k = al(`menu:${m.key}`);
        node('menu', k, root, 'menus', m, menus);
        items(arr(m.items), k.slice('menu:'.length), k, 'items');
    }
    const rules = arr(def.viewRules);
    for (const r of rules) {
        const k = `viewRule:${r.name}`;
        node('viewRule', k, root, 'viewRules', r, rules);
        crit(r, k, k);
    }
    const fields = arr(def.recordFields);
    for (const r of fields)
        node('recordField', `recordField:${r.table}/${r.slot}/${r.field}`, root, 'recordFields', r, fields);
    const fmts = arr(def.formatters);
    for (const r of fmts) node('formatter', `formatter:${r.table}/${r.formatter}`, root, 'formatters', r, fmts);
    return { units, duplicates };
}

/** Structure record kinds (manifest keys with these prefixes are units). */
export const UNIT_PREFIXES = [
    'portal:',
    'page:',
    'variant:',
    'panel:',
    'menu:',
    'item:',
    'placement:',
    'viewRule:',
    'recordField:',
    'formatter:',
    'criteria:',
];
export const isUnitKey = (k: string) => UNIT_PREFIXES.some((p) => k.startsWith(p));

/** True when a key is on the manifest's ignore list (an ignored item takes its children and criteria along). */
export function isIgnored(key: string, ignore: string[]): boolean {
    for (const ig of ignore) {
        if (key === ig || key.startsWith(ig + '/')) return true;
        if (key.startsWith('criteria:' + ig + ':') || key.startsWith('criteria:' + ig + '/')) return true;
    }
    return false;
}

/* ---------------- Editing the tree ---------------- */

export interface Doc {
    root: any;
    /** Key aliases of renames not pushed yet (decompose): base and instance trees only. */
    aliases?: Map<string, string> | null;
}

function containerFor(parentNode: any, slot: string, create: boolean): any[] | null {
    if (slot.startsWith('children.') && !Array.isArray(parentNode.children)) {
        const region = slot.slice('children.'.length);
        if (!parentNode.children || typeof parentNode.children !== 'object') {
            if (!create) return null;
            parentNode.children = {};
        }
        if (!Array.isArray(parentNode.children[region])) {
            if (!create) return null;
            parentNode.children[region] = [];
        }
        return parentNode.children[region];
    }
    if (!Array.isArray(parentNode[slot])) {
        if (!create) return null;
        parentNode[slot] = [];
    }
    return parentNode[slot];
}

function insertSorted(list: any[], n: any, slot: string): void {
    const o = typeof n.order === 'number' ? n.order : null;
    let at = list.length;
    if (o !== null) {
        const i = list.findIndex((x) => typeof x.order === 'number' && x.order > o);
        if (i >= 0) at = i;
    } else if (slot === 'menus' && typeof n.key === 'string') {
        const i = list.findIndex((x) => typeof x.key === 'string' && x.key.localeCompare(n.key) > 0);
        if (i >= 0) at = i;
    }
    list.splice(at, 0, n);
}

/** Drop empty containers the serializer never writes (empty variants, empty placement children, empty criteria). */
function tidy(def: any): void {
    const placements = (list: any[]) => {
        for (const w of list) {
            if (!w || typeof w !== 'object') continue;
            for (const f of CRIT) if (Array.isArray(w[f]) && !w[f].length) delete w[f];
            if (w.children && typeof w.children === 'object' && !Array.isArray(w.children)) {
                for (const r of Object.keys(w.children)) {
                    if (!Array.isArray(w.children[r]) || !w.children[r].length) delete w.children[r];
                    else placements(w.children[r]);
                }
                if (!Object.keys(w.children).length) delete w.children;
            }
        }
    };
    const items = (list: any[]) => {
        for (const it of list) {
            for (const f of CRIT) if (Array.isArray(it[f]) && !it[f].length) delete it[f];
            items(arr(it.children));
        }
    };
    for (const f of CRIT) if (Array.isArray(def[f]) && !def[f].length) delete def[f];
    placements(arr(def.portalWidgets));
    for (const p of arr(def.pages)) {
        for (const f of CRIT) if (Array.isArray(p[f]) && !p[f].length) delete p[f];
        placements(arr(p.widgets));
        if (Array.isArray(p.variants) && !p.variants.length) delete p.variants;
        for (const v of arr(p.variants)) {
            for (const f of CRIT) if (Array.isArray(v[f]) && !v[f].length) delete v[f];
            placements(arr(v.widgets));
        }
    }
    for (const p of arr(def.panels)) {
        for (const f of CRIT) if (Array.isArray(p[f]) && !p[f].length) delete p[f];
        placements(arr(p.widgets));
    }
    for (const m of arr(def.menus)) items(arr(m.items));
}

function removeFromContainer(u: Unit): void {
    if (u.kind === 'criteria') {
        delete u.node[u.slot];
        return;
    }
    if (!u.container) return;
    const i = u.container.indexOf(u.node);
    if (i >= 0) u.container.splice(i, 1);
}

export type SetResult = 'unchanged' | 'replaced' | 'moved' | 'inserted' | 'removed' | 'orphan';

/**
 * Make the unit `key` in doc equal to `src` (a unit of another tree), or remove it (src null). Children of an
 * existing node stay with it (they're units of their own); a new node gets empty child collections, filled when
 * its children are set. Returns 'orphan' when the parent isn't in doc yet (set parents first).
 */
export function setUnit(doc: Doc, key: string, src: Unit | null): SetResult {
    const t = decompose(doc.root, doc.aliases).units.get(key) || null;
    if (!src) {
        if (!t) return 'unchanged';
        if (t.kind === 'portal') throw new Error('The portal itself cannot be removed');
        removeFromContainer(t);
        tidy(doc.root);
        return 'removed';
    }
    if (t && t.hash === src.hash) return 'unchanged';
    if (src.kind === 'criteria') {
        const owner = decompose(doc.root, doc.aliases).units.get(src.parent!);
        if (!owner) return 'orphan';
        owner.node[src.slot] = clone(src.value);
        return t ? 'replaced' : 'inserted';
    }
    // The new node: the source's own fields in the source's key order, child collections from the target node.
    const slots = CHILD_SLOTS[src.kind] || [];
    const n: Record<string, unknown> = {};
    for (const k of Object.keys(src.node)) {
        if (slots.includes(k)) {
            if (t && k in t.node) n[k] = t.node[k];
            else if (!t && !CRIT.includes(k)) {
                const v = src.node[k];
                n[k] = Array.isArray(v) ? [] : v && typeof v === 'object' ? {} : v;
            }
        } else n[k] = clone(src.node[k]);
    }
    if (t) for (const k of slots) if (k in t.node && !(k in n)) n[k] = t.node[k];
    if (src.kind === 'portal') {
        doc.root = n;
        return 'replaced';
    }
    if (t && t.parent === src.parent && t.slot === src.slot && t.container) {
        t.container[t.container.indexOf(t.node)] = n;
        return 'replaced';
    }
    const parent = decompose(doc.root, doc.aliases).units.get(src.parent!);
    if (!parent) return 'orphan';
    if (t) removeFromContainer(t);
    insertSorted(containerFor(parent.node, src.slot, true)!, n, src.slot);
    tidy(doc.root);
    return t ? 'moved' : 'inserted';
}

/** Apply many unit changes: parents before children, removals children first; repeats until nothing moves. */
export function setUnits(doc: Doc, changes: { key: string; src: Unit | null }[]): Record<string, SetResult> {
    const out: Record<string, SetResult> = {};
    const depth = (c: { key: string; src: Unit | null }) =>
        c.src ? c.key.split('/').length : -c.key.split('/').length;
    let pending = changes.slice().sort((a, b) => depth(a) - depth(b));
    for (let pass = 0; pass < 10 && pending.length; pass++) {
        const next: typeof pending = [];
        for (const c of pending) {
            const r = setUnit(doc, c.key, c.src);
            if (r === 'orphan') next.push(c);
            else out[c.key] = r;
        }
        if (next.length === pending.length) break;
        pending = next;
    }
    for (const c of pending) out[c.key] = 'orphan';
    return out;
}

/* ---------------- Reading and writing portal.mjs ---------------- */

/** The leading comment lines of a portal.mjs (kept when it's rewritten). */
export function headerOf(file: string): string {
    let text = '';
    try {
        text = readFileSync(file, 'utf8');
    } catch {
        return '';
    }
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const head: string[] = [];
    for (const l of lines) {
        if (!l.startsWith('//')) break;
        head.push(l);
    }
    return head.length ? head.join('\n') + '\n' : '';
}

export async function renderPortal(def: unknown, header: string): Promise<string> {
    return formatFile('portal.mjs', header + 'export default ' + JSON.stringify(def, null, 4) + ';\n');
}

export async function writePortal(dir: string, def: unknown, header: string): Promise<void> {
    writeText(dir, 'portal.mjs', await renderPortal(def, header));
}
