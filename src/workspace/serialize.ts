import { canonicalJson, isTrue, lf, parseJsonField, recordHash, sha256 } from './normalize.ts';
import type { Snapshot, SnapComponent, SnapRecord } from './snapshot.ts';

/**
 * Snapshot → the apps/<name>/ file layout (apps/saleswon/README.md, .plans/forge-local-workspace.md §3):
 * portal.mjs (seedPortal shape, pure data), components/@<ns>/<key>/…, themes/<key>/…, plus the manifest's
 * records keyed by natural key. This is the MCP's own engine: it shares only the folder format with the seed
 * runner (scripts/seed/app-lib.mjs), never its code.
 *
 * Determinism: records sorted by order, then natural key, then sys_id; object keys in a fixed field order.
 * Prettier runs afterwards (layout.ts).
 */

const P = 'x_312987_portal_';
export const TB = {
    portal: P + 'portal',
    page: P + 'page',
    variant: P + 'page_variant',
    panel: P + 'panel',
    menu: P + 'menu',
    item: P + 'menu_item',
    placement: P + 'placement',
    viewRule: P + 'view_rule',
    recordField: P + 'record_field',
    formatter: P + 'formatter',
    theme: P + 'theme',
    component: P + 'component',
    sourceFile: P + 'source_file',
};

/** Criteria m2m tables: owner column (mirrors the server's CRITERIA). */
const CRITERIA_OWNER: Record<string, string> = {
    portal_uc: 'portal',
    page_uc: 'page',
    variant_uc: 'variant',
    panel_uc: 'panel',
    item_uc: 'menu_item',
    placement_uc: 'placement',
    vrule_uc: 'rule',
};

export interface ManifestRecord {
    table: string;
    id: string;
    scope: string;
    modCount?: number;
    updatedOn?: string;
    revision?: number;
    hash: string;
    files?: Record<string, string>;
    links?: string[];
    /** Structure records: the hash of the unit as portal.mjs writes it (units.ts unitHash). */
    unit?: string;
}

export interface Serialized {
    /** Relative path → content (text files as strings). */
    files: Map<string, string>;
    /** The portal definition object (what portal.mjs exports). */
    portal: Record<string, unknown>;
    records: Record<string, ManifestRecord>;
    dependencies: Record<string, { id: string; scope: string; revision: number; build: string }>;
    ignored: string[];
    notes: string[];
    /** Hash checks: records whose local hash of the raw fields differs from the server's. */
    hashMismatches: string[];
}

export interface SerializeOptions {
    updateSet: string;
    ignore?: string[];
    header?: string;
}

const byOrder = (a: SnapRecord, b: SnapRecord, key: (r: SnapRecord) => string) =>
    (parseInt(a.fields.order, 10) || 0) - (parseInt(b.fields.order, 10) || 0) ||
    key(a).localeCompare(key(b)) ||
    a.id.localeCompare(b.id);

const list = (s: string) =>
    String(s || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
const nonEmptyObject = (v: any) => v && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length);
const compKey = (uid: string) => (uid.startsWith('app/') ? uid.slice(4) : uid);

/** Packed default panel args (`k=v&k=v`, URI-encoded; src/server/lib/default-panel.ts) → an object. */
export function parsePanelArgs(packed: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    const text = String(packed || '')
        .trim()
        .replace(/^\?/, '');
    if (!text) return out;
    const dec = (x: string) => {
        try {
            return decodeURIComponent(x.replace(/\+/g, ' '));
        } catch {
            return x;
        }
    };
    for (const pair of text.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        const k = dec(eq < 0 ? pair : pair.slice(0, eq)).trim();
        if (k) out[k] = eq < 0 ? '' : dec(pair.slice(eq + 1));
    }
    return out;
}

/** An object of args → the packed form the page rule stores (keys sorted, URI-encoded). */
export function packPanelArgs(args: unknown): string {
    if (typeof args === 'string') return args;
    if (!args || typeof args !== 'object') return '';
    const a = args as Record<string, unknown>;
    return Object.keys(a)
        .filter((k) => k.trim() && a[k] !== undefined && a[k] !== null)
        .sort()
        .map((k) => `${encodeURIComponent(k.trim())}=${encodeURIComponent(String(a[k]))}`)
        .join('&');
}

export function serialize(snap: Snapshot, opts: SerializeOptions): Serialized {
    const notes: string[] = [];
    const hashMismatches: string[] = [];
    const records: Record<string, ManifestRecord> = {};
    const ignore = new Set(opts.ignore || []);
    const ignored: string[] = [];
    const schema = snap.schema;

    const check = (r: SnapRecord, label: string) => {
        if (!schema[r.table]) return;
        // content=false snapshots leave content fields out; those can't be re-hashed here.
        if (schema[r.table].fields.some((f) => !(f in r.fields))) return;
        if (recordHash(schema[r.table], r.fields) !== r.hash) hashMismatches.push(label);
    };
    const track = (key: string, r: SnapRecord, extra: Partial<ManifestRecord> = {}) => {
        check(r, key);
        records[key] = {
            table: r.table,
            id: r.id,
            scope: r.scope,
            modCount: r.modCount,
            updatedOn: r.updatedOn,
            hash: r.hash,
            ...extra,
        };
    };

    const of = (table: string) => snap.records.filter((r) => r.table === table);
    const portalRec = of(TB.portal)[0];
    const pages = of(TB.page);
    const variants = of(TB.variant);
    const panels = of(TB.panel);
    const menus = of(TB.menu);
    const items = of(TB.item);
    const placements = of(TB.placement);
    const pageRoute: Record<string, string> = {};
    for (const p of pages) pageRoute[p.id] = p.fields.route_pattern;
    const panelKey: Record<string, string> = {};
    for (const p of panels) panelKey[p.id] = p.fields.key;
    const uidOf = (id: string) => (id && snap.refs[id] ? snap.refs[id].uniqueId : id);
    const critName: Record<string, { name: string; unique: boolean }> = {};
    for (const c of snap.criteria) critName[c.id] = { name: c.name, unique: c.unique };

    // Criteria links per owner id.
    const crit: Record<string, { can: string[]; cannot: string[]; links: SnapRecord[] }> = {};
    for (const r of snap.records) {
        const m = /^x_312987_portal_(.+?)(_no)?$/.exec(r.table);
        if (!m || !CRITERIA_OWNER[m[1]]) continue;
        const owner = r.fields[CRITERIA_OWNER[m[1]]];
        const c = (crit[owner] = crit[owner] || { can: [], cannot: [], links: [] });
        c.links.push(r);
        check(r, 'criteria-link ' + r.id);
        (m[2] ? c.cannot : c.can).push(r.fields.user_criteria);
    }
    const critOut = (o: Record<string, unknown>, ownerId: string, key: string) => {
        const c = crit[ownerId];
        if (!c) return;
        const named = (ids: string[]) =>
            ids
                .map((id) =>
                    critName[id] ? (critName[id].unique ? critName[id].name : { name: critName[id].name, id }) : { id }
                )
                .sort((a: any, b: any) => String(a.name || a).localeCompare(String(b.name || b)));
        for (const [side, ids, field] of [
            ['can', c.can, 'availableFor'],
            ['cannot', c.cannot, 'notAvailableFor'],
        ] as const) {
            if (!ids.length) continue;
            o[field] = named(ids);
            const links = c.links.filter((l) => /_no$/.test(l.table) === (side === 'cannot'));
            records[`criteria:${key}:${side}`] = {
                table: links[0].table,
                id: links.map((l) => l.id).join(','),
                scope: links[0].scope,
                hash: sha256(canonicalJson(ids.slice().sort())),
                links: links.map((l) => l.id),
            };
        }
    };

    /* ---------- Placements ---------- */
    const byParent: Record<string, SnapRecord[]> = {};
    for (const r of placements) (byParent[r.fields.parent || ''] = byParent[r.fields.parent || ''] || []).push(r);
    // Default side panel (page and variant): 'key', or { key, args?, mobile? } (the seed's portal.mjs shape).
    const defaultPanelOf = (f: Record<string, string>): unknown => {
        if (!f.default_panel) return undefined;
        const key = panelKey[f.default_panel] || f.default_panel;
        const args = parsePanelArgs(f.default_panel_args);
        const mobile = isTrue(f.default_panel_mobile);
        if (!Object.keys(args).length && !mobile) return key;
        const o: Record<string, unknown> = { key };
        if (Object.keys(args).length) o.args = args;
        if (mobile) o.mobile = true;
        return o;
    };
    const placementTree = (top: SnapRecord[], owner: string): Record<string, unknown>[] => {
        const legacyCount: Record<string, number> = {};
        const build = (r: SnapRecord, defaultRegion: string, parentKey: string): Record<string, unknown> => {
            const f = r.fields;
            const w: Record<string, unknown> = {};
            const slot = f.seed_slot ? f.seed_slot.replace(/^spec:/, '') : '';
            if (slot) w.key = slot;
            w.c = compKey(uidOf(f.component));
            if (f.region !== defaultRegion) w.region = f.region;
            w.order = parseInt(f.order, 10) || 0;
            if (!isTrue(f.active)) w.active = false;
            if (f.roles) w.roles = f.roles;
            const options = parseJsonField(f.options_json);
            if (nonEmptyObject(options)) w.options = options;
            const layout = parseJsonField(f.layout_json);
            if (nonEmptyObject(layout)) w.layout = layout;
            const style = parseJsonField(f.style_tokens_json);
            if (nonEmptyObject(style)) w.style = style;
            const vis = parseJsonField(f.visibility_config_json);
            if (nonEmptyObject(vis)) w.visibility = vis;
            if (f.classes) w.classes = f.classes;
            let key = slot;
            if (!key) {
                const base = `${parentKey || '-'}/${f.region}/${compKey(uidOf(f.component))}`;
                legacyCount[base] = (legacyCount[base] || 0) + 1;
                key = `${base}#${legacyCount[base]}`;
            }
            const fullKey = `placement:${owner}/${key}`;
            track(fullKey, r);
            critOut(w, r.id, fullKey.slice('placement:'.length));
            const kids = (byParent[r.id] || []).slice().sort((a, b) => byOrder(a, b, () => ''));
            if (kids.length) {
                const children: Record<string, unknown[]> = {};
                for (const k of kids)
                    (children[k.fields.region] = children[k.fields.region] || []).push(
                        build(k, k.fields.region, slot || key)
                    );
                w.children = children;
            }
            return w;
        };
        return top.sort((a, b) => byOrder(a, b, () => '')).map((r) => build(r, 'main', ''));
    };
    const topFor = (pred: (r: SnapRecord) => boolean) => (byParent[''] || []).filter(pred);

    /* ---------- Portal ---------- */
    const pf = portalRec.fields;
    track(`portal:${pf.slug}`, portalRec);
    const def: Record<string, unknown> = {
        slug: pf.slug,
        name: pf.name,
        description: pf.description,
        app: snap.portal.app.scope,
        updateSet: opts.updateSet,
        active: isTrue(pf.active),
        isDefault: isTrue(pf.is_default),
        isTemplate: isTrue(pf.is_template),
        roles: pf.roles,
    };
    if (snap.theme) def.theme = snap.theme.key;
    if (pf.default_layout) def.layout = compKey(uidOf(pf.default_layout));
    if (pf.home_page) def.home = pageRoute[pf.home_page] || pf.home_page;
    def.settings = parseJsonField(pf.settings_json) || {};
    const nav = parseJsonField(pf.navigation_json);
    if (Array.isArray(nav) && nav.length) def.nav = nav;
    critOut(def, portalRec.id, 'portal');
    def.portalWidgets = placementTree(
        topFor((r) => !r.fields.page && !r.fields.panel && !r.fields.variant),
        'portal'
    );

    /* ---------- Pages and variants ---------- */
    def.pages = pages
        .slice()
        .sort((a, b) => byOrder(a, b, (r) => r.fields.route_pattern))
        .map((pg) => {
            const f = pg.fields;
            const route = f.route_pattern;
            track(`page:${route}`, pg);
            const o: Record<string, unknown> = { route, name: f.name };
            if (f.title && f.title !== f.name) o.title = f.title;
            o.order = parseInt(f.order, 10) || 0;
            if (!isTrue(f.active)) o.active = false;
            const access = parseJsonField(f.access_config_json) || {};
            if (Array.isArray(access.roles) && access.roles.length) o.roles = access.roles.join(',');
            const otherAccess = Object.keys(access).filter((k) => k !== 'roles');
            if (otherAccess.length) {
                const rest: Record<string, unknown> = {};
                for (const k of otherAccess) rest[k] = access[k];
                o.access = rest;
            }
            const dp = defaultPanelOf(f);
            if (dp !== undefined) o.defaultPanel = dp;
            if (f.layout_override) o.layout = compKey(uidOf(f.layout_override));
            if (f.content_width && f.content_width !== 'inherit') o.contentWidth = f.content_width;
            const lo = parseJsonField(f.layout_options_json);
            if (nonEmptyObject(lo)) o.layoutOptions = lo;
            critOut(o, pg.id, `page:${route}`);
            o.widgets = placementTree(
                topFor((r) => r.fields.page === pg.id && !r.fields.variant && !r.fields.panel),
                `page:${route}`
            );
            const vs = variants
                .filter((v) => v.fields.page === pg.id)
                .sort((a, b) => byOrder(a, b, (r) => r.fields.key))
                .map((v) => {
                    const vf = v.fields;
                    const vkey = `${route}#${vf.key}`;
                    track(`variant:${vkey}`, v);
                    const vo: Record<string, unknown> = { key: vf.key, name: vf.name };
                    if (vf.title) vo.title = vf.title;
                    vo.order = parseInt(vf.order, 10) || 0;
                    if (!isTrue(vf.active)) vo.active = false;
                    if (vf.roles) vo.roles = vf.roles;
                    if (vf.condition) vo.condition = vf.condition;
                    const vdp = defaultPanelOf(vf);
                    if (vdp !== undefined) vo.defaultPanel = vdp;
                    if (vf.layout_override) vo.layout = compKey(uidOf(vf.layout_override));
                    if (vf.content_width && vf.content_width !== 'inherit') vo.contentWidth = vf.content_width;
                    const vlo = parseJsonField(vf.layout_options_json);
                    if (nonEmptyObject(vlo)) vo.layoutOptions = vlo;
                    critOut(vo, v.id, `variant:${vkey}`);
                    vo.widgets = placementTree(
                        topFor((r) => r.fields.variant === v.id),
                        `variant:${vkey}`
                    );
                    return vo;
                });
            if (vs.length) o.variants = vs;
            return o;
        });

    /* ---------- Panels ---------- */
    def.panels = panels
        .slice()
        .sort((a, b) => byOrder(a, b, (r) => r.fields.key))
        .map((pn) => {
            const f = pn.fields;
            track(`panel:${f.key}`, pn);
            const o: Record<string, unknown> = { key: f.key, title: f.title };
            if (f.icon) o.icon = f.icon;
            const pgs = list(f.pages).map((id) => pageRoute[id] || id);
            if (pgs.length) o.pages = pgs;
            if (f.width) o.width = f.width;
            if (f.body === 'full') o.body = 'full';
            if (f.roles) o.roles = f.roles;
            o.order = parseInt(f.order, 10) || 0;
            if (!isTrue(f.active)) o.active = false;
            critOut(o, pn.id, `panel:${f.key}`);
            o.widgets = placementTree(
                topFor((r) => r.fields.panel === pn.id && !r.fields.variant),
                `panel:${f.key}`
            );
            return o;
        });

    /* ---------- Menus ---------- */
    const itemsByParent: Record<string, SnapRecord[]> = {};
    for (const it of items) {
        const k = it.fields.menu + '/' + (it.fields.parent || '');
        (itemsByParent[k] = itemsByParent[k] || []).push(it);
    }
    const itemTree = (menuId: string, parentId: string, path: string): Record<string, unknown>[] =>
        (itemsByParent[menuId + '/' + parentId] || [])
            .slice()
            .sort((a, b) => byOrder(a, b, (r) => r.fields.label))
            .flatMap((it) => {
                const f = it.fields;
                const type = f.type || 'page';
                const label = type === 'separator' ? `~separator@${f.order}` : f.label;
                const key = `${path}/${label}`;
                if (ignore.has(`item:${key}`)) {
                    ignored.push(`item:${key}`);
                    return [];
                }
                track(`item:${key}`, it);
                const o: Record<string, unknown> = {};
                if (type === 'page') o.page = pageRoute[f.page] || f.page;
                else if (type === 'panel') o.panel = panelKey[f.panel] || f.panel;
                else if (type === 'route') o.route = f.route;
                else if (type === 'url') o.url = f.url;
                else if (type !== 'group') o.type = type;
                if (f.label) o.label = f.label;
                if (f.icon) o.icon = f.icon;
                o.order = parseInt(f.order, 10) || 0;
                if (!isTrue(f.active)) o.active = false;
                const params = parseJsonField(f.params_json);
                if (params && typeof params === 'object' && !Array.isArray(params)) Object.assign(o, params);
                if (f.tooltip) o.tooltip = f.tooltip;
                if (f.match === 'exact') o.match = 'exact';
                const target = f.target === '_self' || f.target === '_blank' ? f.target : '';
                if (target && !(type === 'url' && target === '_blank') && type !== 'group' && type !== 'page')
                    o.target = target;
                if (isTrue(f.collapsed)) o.collapsed = true;
                if (f.roles) o.roles = f.roles;
                if (f.badge) o.badge = f.badge;
                if (f.badge_script) o.badgeScript = f.badge_script;
                if (f.condition) o.condition = f.condition;
                if (f.script) o.script = f.script;
                critOut(o, it.id, `item:${key}`);
                if (type === 'group') o.children = itemTree(menuId, it.id, key);
                return [o];
            });
    // Items whose parent is ignored are ignored with it (itemTree never reaches them).
    def.menus = menus
        .slice()
        .sort((a, b) => a.fields.key.localeCompare(b.fields.key) || a.id.localeCompare(b.id))
        .map((m) => {
            const f = m.fields;
            track(`menu:${f.key}`, m);
            const o: Record<string, unknown> = { key: f.key, name: f.name };
            if (f.description) o.description = f.description;
            if (!isTrue(f.active)) o.active = false;
            o.items = itemTree(m.id, '', f.key);
            return o;
        });
    const reached = new Set(Object.values(records).map((r) => r.id));
    const skipped = items.filter((it) => !reached.has(it.id)).length;
    if (skipped) notes.push(`${skipped} menu item(s) left out by the ignore list (with their children)`);

    /* ---------- View rules, record fields, formatters (Q-E) ---------- */
    const vr = of(TB.viewRule);
    if (vr.length)
        def.viewRules = vr
            .sort((a, b) => byOrder(a, b, (r) => r.fields.name))
            .map((r) => {
                const f = r.fields;
                track(`viewRule:${f.name}`, r);
                const o: Record<string, unknown> = { name: f.name };
                if (f.page) o.page = pageRoute[f.page] || f.page;
                o.table = f.table;
                if (f.applies_to) o.appliesTo = f.applies_to;
                o.order = parseInt(f.order, 10) || 0;
                if (!isTrue(f.active)) o.active = false;
                if (f.condition) o.condition = f.condition;
                if (f.view) o.view = f.view;
                if (f.view_name) o.viewName = f.view_name;
                if (f.roles) o.roles = f.roles;
                if (isTrue(f.advanced)) o.advanced = true;
                if (f.script) o.script = f.script;
                if (f.description) o.description = f.description;
                critOut(o, r.id, `viewRule:${f.name}`);
                return o;
            });
    const rf = of(TB.recordField);
    if (rf.length)
        def.recordFields = rf
            .sort((a, b) => byOrder(a, b, (r) => r.fields.table + '/' + r.fields.slot + '/' + r.fields.field))
            .map((r) => {
                const f = r.fields;
                track(`recordField:${f.table}/${f.slot}/${f.field}`, r);
                const o: Record<string, unknown> = { table: f.table, slot: f.slot, field: f.field };
                if (f.label) o.label = f.label;
                o.order = parseInt(f.order, 10) || 0;
                if (list(f.portals).length > 1) o.portals = list(f.portals);
                if (f.roles) o.roles = f.roles;
                if (!isTrue(f.active)) o.active = false;
                return o;
            });
    const fm = of(TB.formatter);
    if (fm.length)
        def.formatters = fm
            .sort((a, b) => byOrder(a, b, (r) => r.fields.table + '/' + r.fields.formatter))
            .map((r) => {
                const f = r.fields;
                track(`formatter:${f.table}/${f.formatter}`, r);
                const o: Record<string, unknown> = {
                    formatter: f.formatter,
                    c: compKey(uidOf(f.component)),
                    table: f.table,
                };
                o.order = parseInt(f.order, 10) || 0;
                if (list(f.portals).length > 1) o.portals = list(f.portals);
                if (f.roles) o.roles = f.roles;
                if (!isTrue(f.active)) o.active = false;
                return o;
            });

    /* ---------- Files ---------- */
    const files = new Map<string, string>();
    const header =
        opts.header ??
        `// Portal definition, generated by Forge workspace_pull from ${snap.instance} (portal ${pf.slug}).\n` +
            '// Pure data (no logic, no comments): notes go in README.md. Edit it and push with workspace_push.\n';
    files.set('portal.mjs', header + 'export default ' + JSON.stringify(def, null, 4) + ';\n');

    // Components.
    for (const c of snap.components.slice().sort((a, b) => a.uniqueId.localeCompare(b.uniqueId)))
        writeComponent(c, files, records, check, notes);

    // Theme.
    const theme = snap.records.find((r) => r.table === TB.theme);
    if (theme) {
        const f = theme.fields;
        const dir = `themes/${f.key}/`;
        const meta: Record<string, unknown> = {
            key: f.key,
            name: f.name,
            source: f.source,
            order: parseInt(f.order, 10) || 0,
            active: isTrue(f.active),
            description: f.description,
        };
        if (f.preset_group) meta.presetGroup = f.preset_group;
        const builder = parseJsonField(f.builder_json);
        if (nonEmptyObject(builder)) meta.builder = builder;
        const tfiles: Record<string, string> = {};
        const put = (name: string, content: string) => {
            files.set(dir + name, content);
            tfiles[name] = sha256(content);
        };
        put('theme.json', JSON.stringify(meta, null, 4) + '\n');
        put('tokens.json', JSON.stringify(parseJsonField(f.tokens_json) || {}, null, 4) + '\n');
        if (lf(f.stylesheet || '').trim()) put('theme.css', lf(f.stylesheet));
        track(`theme:${f.key}`, theme, { revision: snap.theme ? snap.theme.revision : undefined, files: tfiles });
    } else if (snap.theme)
        notes.push(`theme ${snap.theme.key} belongs to another app (${snap.theme.scope}): reference only`);

    // Dependencies: referenced components outside the portal's app.
    const dependencies: Serialized['dependencies'] = {};
    for (const r of Object.values(snap.refs))
        if (r.scope !== snap.portal.app.id)
            dependencies[r.uniqueId] = { id: r.id, scope: r.scope, revision: r.revision, build: r.build };

    return { files, portal: def, records, dependencies, ignored, notes, hashMismatches };
}

/** The virtual files of a component record (README "Layout"), then its source_file rows. */
function writeComponent(
    c: SnapComponent,
    files: Map<string, string>,
    records: Record<string, ManifestRecord>,
    check: (r: SnapRecord, label: string) => void,
    notes: string[]
): void {
    const f = c.fields;
    const [ns, key] = c.uniqueId.split('/');
    const dir = `components/@${ns}/${key}/`;
    const hashes: Record<string, string> = {};
    const put = (name: string, content: string) => {
        files.set(dir + name, content);
        hashes[name] = sha256(content);
    };
    const meta: Record<string, unknown> = {
        name: f.name,
        kind: f.kind,
        description: f.description,
        tailwind: isTrue(f.tailwind),
    };
    if (f.server_mode && f.server_mode !== 'none') meta.serverMode = f.server_mode;
    if (isTrue(f.placeable) !== (f.kind === 'widget')) meta.placeable = isTrue(f.placeable);
    if (!isTrue(f.active)) meta.active = false;
    const regions = parseJsonField(f.regions_json);
    if (nonEmptyObject(regions)) meta.regions = regions;
    const defaults = parseJsonField(f.default_options_json);
    if (nonEmptyObject(defaults)) meta.defaults = defaults;
    put('component.json', JSON.stringify(meta, null, 4) + '\n');
    put('main.tsx', lf(f.client_script || ''));
    if (lf(f.css || '').trim()) put('styles.css', lf(f.css));
    if (lf(f.script || '').trim()) put('server.js', lf(f.script));
    const schema = parseJsonField(f.options_schema_json);
    if (nonEmptyObject(schema)) put('options.schema.json', JSON.stringify(schema, null, 4) + '\n');
    check(c, `component:${c.uniqueId}`);
    const fileIds: Record<string, string> = {};
    const virtual = new Set([
        'main.tsx',
        'main.jsx',
        'styles.css',
        'server.js',
        'options.schema.json',
        'component.json',
    ]);
    for (const sf of c.files.slice().sort((a, b) => a.fields.path.localeCompare(b.fields.path))) {
        check(sf, `source_file ${c.uniqueId}:${sf.fields.path}`);
        const path = sf.fields.path;
        if (virtual.has(path)) {
            notes.push(`${c.uniqueId}: source_file row "${path}" shadows a virtual file name; not written`);
            continue;
        }
        const expected = path.endsWith('.css') ? 'style' : 'client';
        if (sf.fields.target && sf.fields.target !== expected)
            notes.push(`${c.uniqueId}:${path}: target "${sf.fields.target}" (the folder format implies "${expected}")`);
        put(path, lf(sf.fields.content_text || ''));
        fileIds[path] = sf.id;
        records[`file:${c.uniqueId}:${path}`] = {
            table: sf.table,
            id: sf.id,
            scope: sf.scope,
            modCount: sf.modCount,
            updatedOn: sf.updatedOn,
            hash: sf.hash,
        };
    }
    records[`component:${c.uniqueId}`] = {
        table: c.table,
        id: c.id,
        scope: c.scope,
        modCount: c.modCount,
        updatedOn: c.updatedOn,
        revision: c.revision,
        hash: c.hash,
        files: hashes,
    };
}
