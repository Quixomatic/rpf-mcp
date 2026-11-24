import { TB, packPanelArgs } from './serialize.ts';
import type { Unit } from './units.ts';

/**
 * Workspace files → raw record fields (the inverse of serialize.ts), for workspace_push. Every value is the
 * string the table stores; references are written as:
 *
 *   - a sys_id, when the instance already has the record (the snapshot read for the push);
 *   - '@<key>' for a record this push creates (a unit key such as page:home, or component:<uid>);
 *   - 'component:<uniqueId>' / 'theme:<key>' for a component or theme the snapshot doesn't name (the instance
 *     resolves it).
 *
 * Fields the folder format leaves implicit (a page title equal to its name, content width 'inherit', a menu
 * item's default target) get the value the serializer would omit, so recordsOf(serialize(R)) and R agree on
 * every field the file can express. A push then writes only the fields where the local record and the
 * instance record (both through this function) differ, so an implicit default never overwrites a stored value
 * the file can't show.
 */

export interface RefContext {
    /** The portal's sys_id. */
    pid: string;
    /** sys_id of an existing unit / component / theme by workspace key, or null when the push creates it. */
    idOf(key: string): string | null;
    /** sys_id of a component by uniqueId (any app), or null. */
    componentId(uid: string): string | null;
    /** sys_id of a theme by key, or null. */
    themeId(key: string): string | null;
    /** Units by key (local or instance tree): placements need their owner. */
    units: Map<string, Unit>;
}

export interface RawRecord {
    table: string;
    fields: Record<string, string>;
}

const ID = /^[0-9a-f]{32}$/;
const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));
const bool = (v: unknown) => (v === true || v === 'true' ? 'true' : 'false');
const num = (v: unknown) => String(typeof v === 'number' ? v : parseInt(s(v), 10) || 0);
const json = (v: unknown) =>
    v === undefined || v === null
        ? ''
        : typeof v === 'object' && !Object.keys(v as object).length
          ? ''
          : JSON.stringify(v);

export const uidOfKey = (c: string) => (c.includes('/') ? c : 'app/' + c);

function ref(ctx: RefContext, key: string): string {
    return ctx.idOf(key) || '@' + key;
}

/** A page / panel reference as the file writes it: a route or key, or a raw sys_id the serializer kept. */
function refAs(ctx: RefContext, prefix: string, v: unknown): string {
    const t = s(v);
    if (!t) return '';
    return ID.test(t) ? t : ref(ctx, prefix + t);
}

function compRef(ctx: RefContext, c: unknown): string {
    const t = s(c);
    if (!t) return '';
    if (ID.test(t)) return t;
    const uid = uidOfKey(t);
    return ctx.componentId(uid) || ctx.idOf('component:' + uid) || 'component:' + uid;
}

function defaultPanel(ctx: RefContext, dp: unknown): Record<string, string> {
    if (dp === undefined || dp === null || dp === '')
        return { default_panel: '', default_panel_args: '', default_panel_mobile: 'false' };
    const o = typeof dp === 'object' ? (dp as Record<string, unknown>) : { key: dp };
    return {
        default_panel: refAs(ctx, 'panel:', o.key),
        default_panel_args: packPanelArgs(o.args),
        default_panel_mobile: bool(o.mobile),
    };
}

const ITEM_KNOWN = new Set([
    'page',
    'panel',
    'route',
    'url',
    'type',
    'label',
    'icon',
    'order',
    'active',
    'tooltip',
    'match',
    'target',
    'collapsed',
    'roles',
    'badge',
    'badgeScript',
    'condition',
    'script',
    'availableFor',
    'notAvailableFor',
    'children',
]);

/** The owner unit of a placement (portal:, page:, variant:, panel:), walking up nested placements. */
function placementOwner(ctx: RefContext, u: Unit): string {
    let p = u.parent;
    for (let guard = 0; p && guard < 50; guard++) {
        if (!p.startsWith('placement:')) return p;
        const up = ctx.units.get(p);
        if (!up) break;
        p = up.parent;
    }
    return p || '';
}

/** The record a portal.mjs unit describes (criteria units are separate: criteriaOf). */
export function unitRecord(ctx: RefContext, u: Unit): RawRecord | null {
    const o = u.node || {};
    const pid = ctx.pid;
    switch (u.kind) {
        case 'portal':
            return {
                table: TB.portal,
                fields: {
                    name: s(o.name),
                    slug: s(o.slug),
                    description: s(o.description),
                    active: bool(o.active),
                    is_default: bool(o.isDefault),
                    is_template: bool(o.isTemplate),
                    roles: s(o.roles),
                    theme: o.theme ? ctx.themeId(s(o.theme)) || 'theme:' + s(o.theme) : '',
                    default_layout: o.layout ? compRef(ctx, o.layout) : '',
                    home_page: o.home ? refAs(ctx, 'page:', o.home) : '',
                    settings_json: json(o.settings),
                    navigation_json: Array.isArray(o.nav) && o.nav.length ? JSON.stringify(o.nav) : '',
                },
            };
        case 'page': {
            const access: Record<string, unknown> = { ...(o.access && typeof o.access === 'object' ? o.access : {}) };
            if (o.roles) access.roles = s(o.roles).split(',');
            return {
                table: TB.page,
                fields: {
                    portal: pid,
                    name: s(o.name),
                    route_pattern: s(o.route),
                    title: o.title !== undefined ? s(o.title) : s(o.name),
                    layout_override: o.layout ? compRef(ctx, o.layout) : '',
                    access_config_json: json(access),
                    content_width: s(o.contentWidth) || 'inherit',
                    layout_options_json: json(o.layoutOptions),
                    order: num(o.order),
                    active: bool(o.active !== false),
                    ...defaultPanel(ctx, o.defaultPanel),
                },
            };
        }
        case 'variant':
            return {
                table: TB.variant,
                fields: {
                    page: ref(ctx, u.parent!),
                    portal: pid,
                    key: s(o.key),
                    name: s(o.name),
                    title: s(o.title),
                    order: num(o.order),
                    active: bool(o.active !== false),
                    roles: s(o.roles),
                    condition: s(o.condition),
                    layout_override: o.layout ? compRef(ctx, o.layout) : '',
                    content_width: s(o.contentWidth) || 'inherit',
                    layout_options_json: json(o.layoutOptions),
                    ...defaultPanel(ctx, o.defaultPanel),
                },
            };
        case 'panel':
            return {
                table: TB.panel,
                fields: {
                    portal: pid,
                    key: s(o.key),
                    title: s(o.title),
                    icon: s(o.icon),
                    pages: (Array.isArray(o.pages) ? o.pages : [])
                        .map((r: unknown) => refAs(ctx, 'page:', r))
                        .join(','),
                    roles: s(o.roles),
                    width: s(o.width),
                    body: o.body === 'full' ? 'full' : 'default',
                    order: num(o.order),
                    active: bool(o.active !== false),
                },
            };
        case 'menu':
            return {
                table: TB.menu,
                fields: {
                    portal: pid,
                    key: s(o.key),
                    name: s(o.name),
                    description: s(o.description),
                    active: bool(o.active !== false),
                },
            };
        case 'item': {
            const type = o.type
                ? s(o.type)
                : 'page' in o
                  ? 'page'
                  : 'panel' in o
                    ? 'panel'
                    : 'route' in o
                      ? 'route'
                      : 'url' in o
                        ? 'url'
                        : 'group';
            const params: Record<string, unknown> = {};
            for (const k of Object.keys(o)) if (!ITEM_KNOWN.has(k)) params[k] = o[k];
            const menuKey = u.key.slice('item:'.length).split('/')[0];
            return {
                table: TB.item,
                fields: {
                    menu: ref(ctx, 'menu:' + menuKey),
                    parent: u.parent && u.parent.startsWith('item:') ? ref(ctx, u.parent) : '',
                    order: num(o.order),
                    label: s(o.label),
                    active: bool(o.active !== false),
                    type,
                    page: type === 'page' ? refAs(ctx, 'page:', o.page) : '',
                    panel: type === 'panel' ? refAs(ctx, 'panel:', o.panel) : '',
                    params_json: json(params),
                    route: type === 'route' ? s(o.route) : '',
                    url: type === 'url' ? s(o.url) : '',
                    icon: s(o.icon),
                    target: o.target !== undefined ? s(o.target) : type === 'url' ? '_blank' : '',
                    match: s(o.match) || 'prefix',
                    tooltip: s(o.tooltip),
                    collapsed: bool(o.collapsed),
                    roles: s(o.roles),
                    condition: s(o.condition),
                    badge: s(o.badge),
                    badge_script: s(o.badgeScript),
                    script: s(o.script),
                },
            };
        }
        case 'placement': {
            const owner = placementOwner(ctx, u);
            const f: Record<string, string> = {
                portal: pid,
                page: '',
                panel: '',
                variant: '',
                parent: u.parent && u.parent.startsWith('placement:') ? ref(ctx, u.parent) : '',
                region: u.slot.startsWith('children.') ? u.slot.slice('children.'.length) : s(o.region) || 'main',
                component: compRef(ctx, o.c),
                order: num(o.order),
                active: bool(o.active !== false),
                roles: s(o.roles),
                options_json: json(o.options),
                style_tokens_json: json(o.style),
                visibility_config_json: json(o.visibility),
                layout_json: json(o.layout),
                classes: s(o.classes),
                seed_slot: o.key ? 'spec:' + s(o.key) : '',
            };
            if (owner.startsWith('page:')) f.page = ref(ctx, owner);
            else if (owner.startsWith('variant:')) f.variant = ref(ctx, owner);
            else if (owner.startsWith('panel:')) f.panel = ref(ctx, owner);
            return { table: TB.placement, fields: f };
        }
        case 'viewRule':
            return {
                table: TB.viewRule,
                fields: {
                    name: s(o.name),
                    portal: pid,
                    page: o.page ? refAs(ctx, 'page:', o.page) : '',
                    table: s(o.table),
                    applies_to: s(o.appliesTo),
                    active: bool(o.active !== false),
                    order: num(o.order),
                    condition: s(o.condition),
                    view: s(o.view),
                    view_name: s(o.viewName),
                    roles: s(o.roles),
                    advanced: bool(o.advanced),
                    script: s(o.script),
                    description: s(o.description),
                },
            };
        case 'recordField':
            return {
                table: TB.recordField,
                fields: {
                    table: s(o.table),
                    slot: s(o.slot),
                    field: s(o.field),
                    label: s(o.label),
                    order: num(o.order),
                    portals: Array.isArray(o.portals) ? o.portals.join(',') : pid,
                    roles: s(o.roles),
                    active: bool(o.active !== false),
                },
            };
        case 'formatter':
            return {
                table: TB.formatter,
                fields: {
                    formatter: s(o.formatter),
                    component: compRef(ctx, o.c),
                    table: s(o.table),
                    order: num(o.order),
                    portals: Array.isArray(o.portals) ? o.portals.join(',') : pid,
                    roles: s(o.roles),
                    active: bool(o.active !== false),
                },
            };
        default:
            return null;
    }
}

/* ---------------- Criteria ---------------- */

/** m2m table of a criteria unit: by the owner's kind and the side. */
export function criteriaTable(ownerKey: string, side: 'can' | 'cannot'): string {
    const kind = ownerKey.split(':')[0];
    const base: Record<string, string> = {
        portal: 'portal_uc',
        page: 'page_uc',
        variant: 'variant_uc',
        panel: 'panel_uc',
        item: 'item_uc',
        placement: 'placement_uc',
        viewRule: 'vrule_uc',
    };
    if (!base[kind]) throw new Error(`criteria of ${ownerKey}: unknown owner kind`);
    return 'x_312987_portal_' + base[kind] + (side === 'cannot' ? '_no' : '');
}

/** The owner column of a criteria m2m table (mirrors the server's CRITERIA). */
export function criteriaColumn(table: string): string {
    const m = /^x_312987_portal_(.+?)(_no)?$/.exec(table);
    const map: Record<string, string> = {
        portal_uc: 'portal',
        page_uc: 'page',
        variant_uc: 'variant',
        panel_uc: 'panel',
        item_uc: 'menu_item',
        placement_uc: 'placement',
        vrule_uc: 'rule',
    };
    return (m && map[m[1]]) || '';
}

/** A criteria list as the file writes it → { id } / { name } refs (names resolved by the instance). */
export function criteriaRefs(list: unknown, idByName: Map<string, string>): { id?: string; name?: string }[] {
    const out: { id?: string; name?: string }[] = [];
    for (const c of Array.isArray(list) ? list : []) {
        if (typeof c === 'string') out.push(idByName.has(c) ? { id: idByName.get(c)! } : { name: c });
        else if (c && typeof c === 'object' && (c as any).id) out.push({ id: String((c as any).id) });
        else if (c && typeof c === 'object' && (c as any).name) out.push({ name: String((c as any).name) });
    }
    return out;
}

/* ---------------- Components and themes ---------------- */

/** Which record fields each virtual file of a component or theme folder holds. */
export const FILE_FIELDS: Record<string, string[]> = {
    'main.tsx': ['client_script'],
    'main.jsx': ['client_script'],
    'styles.css': ['css'],
    'server.js': ['script'],
    'options.schema.json': ['options_schema_json'],
    'component.json': [
        'name',
        'kind',
        'description',
        'tailwind',
        'server_mode',
        'placeable',
        'active',
        'regions_json',
        'default_options_json',
    ],
};

export const THEME_FILE_FIELDS: Record<string, string[]> = {
    'theme.json': ['name', 'key', 'description', 'active', 'source', 'preset_group', 'order', 'builder_json'],
    'tokens.json': ['tokens_json'],
    'theme.css': ['stylesheet'],
};

const parseJsonFile = (name: string, text: string | undefined): any => {
    if (text === undefined) return undefined;
    try {
        return JSON.parse(text);
    } catch (e) {
        throw new Error(`${name} is not valid JSON: ${(e as Error).message}`);
    }
};

/** A component folder's virtual files (name → content) → the component record. */
export function componentRecord(uid: string, files: Record<string, string>): RawRecord {
    const [ns, key] = uid.split('/');
    const meta = parseJsonFile(`${uid}/component.json`, files['component.json']) || {};
    const schema = parseJsonFile(`${uid}/options.schema.json`, files['options.schema.json']);
    return {
        table: TB.component,
        fields: {
            name: s(meta.name),
            namespace: ns,
            key,
            unique_id: uid,
            kind: s(meta.kind),
            description: s(meta.description),
            placeable: bool(meta.placeable !== undefined ? meta.placeable : meta.kind === 'widget'),
            active: bool(meta.active !== false),
            client_script: files['main.tsx'] ?? files['main.jsx'] ?? '',
            css: files['styles.css'] ?? '',
            tailwind: bool(meta.tailwind),
            script: files['server.js'] ?? '',
            server_mode: s(meta.serverMode) || 'none',
            options_schema_json: schema === undefined ? '' : json(schema),
            default_options_json: json(meta.defaults),
            regions_json: json(meta.regions),
        },
    };
}

export function sourceFileRecord(componentRef: string, path: string, content: string): RawRecord {
    return {
        table: TB.sourceFile,
        fields: {
            component: componentRef,
            path,
            target: path.endsWith('.css') ? 'style' : 'client',
            content_text: content,
        },
    };
}

/** A theme folder's files → the theme record. */
export function themeRecord(key: string, files: Record<string, string>): RawRecord {
    const meta = parseJsonFile(`themes/${key}/theme.json`, files['theme.json']) || {};
    const tokens = parseJsonFile(`themes/${key}/tokens.json`, files['tokens.json']);
    return {
        table: TB.theme,
        fields: {
            name: s(meta.name),
            key: s(meta.key) || key,
            description: s(meta.description),
            active: bool(meta.active !== false),
            tokens_json: json(tokens),
            stylesheet: files['theme.css'] ?? '',
            source: s(meta.source),
            preset_group: s(meta.presetGroup),
            order: num(meta.order),
            builder_json: json(meta.builder),
        },
    };
}

export const CONTENT_TYPES: Record<string, string> = {
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',
    avif: 'image/avif',
};
