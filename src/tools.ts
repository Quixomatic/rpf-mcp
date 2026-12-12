import type { ForgeClient } from '@quixomatic/rpf-core/client.ts';
import { COMPONENT_KEY_RE, COMPONENT_KINDS, COMPONENT_NAMESPACE_RE } from '@quixomatic/rpf-core/create/component-id.ts';
import {
    ambiguousMessage,
    appLabel,
    findApp,
    isGlobalKind,
    withKind,
    type AppLike,
} from '@quixomatic/rpf-core/apps.ts';
import { pull as workspacePull } from '@quixomatic/rpf-core/workspace/pull.ts';
import { status as workspaceStatus } from '@quixomatic/rpf-core/workspace/status.ts';
import { behind as workspaceBehind } from '@quixomatic/rpf-core/workspace/behind.ts';
import { diff as workspaceDiff } from '@quixomatic/rpf-core/workspace/diff.ts';
import { resolveEntries as workspaceResolve } from '@quixomatic/rpf-core/workspace/resolve.ts';
import { push as workspacePush } from '@quixomatic/rpf-core/workspace/push.ts';
import { check as workspaceCheck } from '@quixomatic/rpf-core/workspace/check.ts';
import { rename as workspaceRename } from '@quixomatic/rpf-core/workspace/rename.ts';
import { workspaceTypes } from '@quixomatic/rpf-core/workspace/types.ts';
import { workspaceDir } from '@quixomatic/rpf-core/workspace/status.ts';
import { agentPage, devJson, devSend, imageEncoderPage, readDevSession } from '@quixomatic/rpf-core/dev/agent.ts';
import type { ActionResult } from '@quixomatic/rpf-core/dev/actionability.ts';
import { tokensFromColor, tokensFromCss, layTokens, contrastSummary, type ThemeTokens } from './themes.ts';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { findWorkspace } from '@quixomatic/rpf-core/profiles/profiles.ts';
import { ORIENT_TOPICS, orient, renderOrientation } from '@quixomatic/rpf-core/orient.ts';
import { findExample, listExamples, readExampleFile } from '@quixomatic/rpf-core/examples.ts';
import {
    dataGraphql,
    dataQuery,
    dataRelations,
    dataStats,
    dataTableApi,
    describeTable,
    findTables,
    lookupApi,
    showExample,
    whereUsed,
} from '@quixomatic/rpf-core/discover/data.ts';
import { findPatterns } from '@quixomatic/rpf-core/discover/patterns.ts';
import { checkPlanFile } from '@quixomatic/rpf-core/plans-check.ts';
import { PLAN_FORMAT } from '@quixomatic/rpf-core/plans.ts';
import { searchCatalogLive } from '@quixomatic/rpf-core/discover/catalog.ts';
import {
    REF_LICENSES,
    RefError,
    addFiles,
    licenseNote,
    listRefs,
    readRefFile,
    viewRef,
} from '@quixomatic/rpf-core/refs/refs.ts';
import { captureReference } from '@quixomatic/rpf-core/refs/capture.ts';
import { COMPARE_KINDS, compactResult, compareReference } from '@quixomatic/rpf-core/compare/compare.ts';
import { evidenceFile, keepScreenshot, listEvidence } from '@quixomatic/rpf-core/compare/evidence.ts';
import {
    MODEL_IMAGE_MAX_WIDTH,
    modelImage,
    modelImageFormat,
    modelImageMaxWidth,
    pageImageEncoder,
} from '@quixomatic/rpf-core/compare/model-image.ts';
import { referenceFacts } from '@quixomatic/rpf-core/compare/source.ts';
import { checkPlanItem } from '@quixomatic/rpf-core/plans-parity.ts';
import { annotationPayload } from '@quixomatic/rpf-core/annotations/annotation.ts';
import {
    annotationFile,
    annotationShotPath,
    listAnnotations,
    readAnnotation,
} from '@quixomatic/rpf-core/annotations/store.ts';
import { takeAnnotationShot } from '@quixomatic/rpf-core/annotations/shot.ts';
import { reuseReport } from '@quixomatic/rpf-core/reuse.ts';
import {
    KINDS,
    resolveNewComponentId,
    scaffoldComponent,
    workspaceAppScope,
    workspaceNamespace,
    workspaceReactPortal,
} from '@quixomatic/rpf-core/create/scaffold.ts';

/**
 * Facts about the process the tools run in, set by the server at start (server.ts): rpf's version for the
 * orientation, whether the client is Forge, and whether the instance answered (offline tools skip it when not).
 */
export const toolHost = { rpfVersion: '', forge: false, instanceConfigured: false };

/**
 * The Forge tool registry (adapted for MCP): Claude Code / Desktop ask
 * the user themselves, so the loop-only tools (ask_user, propose_plan, request_approval) are gone, and the
 * browser preview became get_preview (URLs plus the build state of what's placed).
 *
 * Every write takes dryRun: the instance validates everything (roles, refs, regions, a check() compile for
 * component files) and returns the plan of exactly what would change, without writing.
 */

type Schema = Record<string, unknown>;

export interface Tool {
    name: string;
    description: string;
    inputSchema: Schema;
    write: boolean;
    /** Writes local files only (workspace tools): not an instance write, but not read-only either. */
    localWrite?: boolean;
    /**
     * Works without the instance (orientation, examples, scaffold_component): runs even while Forge is unreachable or
     * disabled, so Claude Code keeps its local knowledge tools. It must not need the client, or handle its absence.
     */
    offline?: boolean;
    run: (client: ForgeClient, args: any) => Promise<unknown>;
}

const Ref = (description: string): Schema => ({ type: 'string', minLength: 1, maxLength: 300, description });
const TABLE: Schema = { type: 'string', pattern: '^[a-z0-9_]{2,80}$', description: 'Table name, e.g. incident' };
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
});
const anyObject = (description: string): Schema => ({ type: 'object', description });

const COMPONENT = Ref('Component sys_id, uniqueId ("app/my-widget") or key ("my-widget")');
const PORTAL = Ref('Portal slug (e.g. "sp") or sys_id');
const PAGE = Ref('Page as "portalSlug:route" (e.g. "sp:home") or sys_id');
const THEME = Ref('Theme key or sys_id');
const LAYOUT = Ref('Layout component uniqueId (e.g. "app/standard-layout") or sys_id');
const WIDTHS = ['inherit', 'full', '7xl', '6xl', '5xl', '4xl', '3xl'];
const LAYOUT_OPTIONS: Schema = {
    type: ['object', 'null'],
    description: `Per-page layout options (Studio: page inspector, Layout): the keys of the effective layout's options schema (describe_component on the layout, or get_portal layouts). For app/app-shell: subheader ("bar" | "banner" | "hidden"), subheaderTitle, subheaderSubtitle, subheaderIcon, subheaderTint, texture ("noise" | "plain"), frame ("inset" | "flat"), contentPadding ("none" | "sm" | "md" | "lg"), sidePanel, sidePanelRail. Checked on the instance against the layout the record uses (its own layout, else the portal default); unknown keys and values outside an enum are refused. Replaces the stored options whole; null or {} clears them (the portal default applies). Content width is contentWidth, not a layout option.`,
};
export const DEFAULT_PANEL: Schema = {
    description:
        "Default side panel: opens when someone ARRIVES on the page without a panel in the URL (the URL gains /panel/<key> by replacing the history entry); closing works as usual and it opens again on the next arrival. A panel key of the page's portal (it must apply to the page: global, or scoped to it), or { key, args?: { k: 'v' } (static panelArgs), mobile?: true (also on phones; default desktop and tablet only) }. null or '' clears it. Variants have their own (never inherited); create_variant without it copies the page's.",
    anyOf: [
        { type: 'string', maxLength: 60 },
        { type: 'null' },
        {
            type: 'object',
            additionalProperties: false,
            required: ['key'],
            properties: {
                key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,59}$' },
                args: { type: 'object', additionalProperties: { type: 'string', maxLength: 500 } },
                mobile: { type: 'boolean' },
            },
        },
    ],
};
const ROUTE = {
    type: 'string',
    pattern: '^[a-z0-9\\-/:]{0,120}$',
    description: 'Route, e.g. "my-requests" or "accounts/:id"',
};

const write = (op: string) => (client: ForgeClient, args: any) => client.post(`/write/${op}`, args);

/** How tools name an application, for every `app` / `targetApp` description. */
const APP_REF =
    'An application: its sys_id, "global" for plain Global (no application), or a scope name exactly one app holds. Global applications all have the scope name "global": name them by sys_id (a shared name is refused with ambiguous_app, listing the candidates)';

/**
 * The authoring application a tool argument names, with its kind (from `/apps?list=authoring`, derived on older
 * instances), or null when the list doesn't hold it (the instance then decides). A name several apps share throws
 * `ambiguous_app` with the candidates, like the instance does.
 * @param client the profile's client
 * @param ref the argument: sys_id, `global` or a scope name
 * @returns the app row, or null
 */
async function authoringApp(client: ForgeClient, ref: string): Promise<AppLike | null> {
    let rows: AppLike[] = [];
    try {
        rows = (((await client.get('/apps', { list: 'authoring' })) as any).apps || []) as AppLike[];
    } catch {
        return null;
    }
    const found = findApp(rows, ref);
    if (found.ambiguous)
        throw Object.assign(new Error(ambiguousMessage(ref, found.ambiguous)), {
            code: 'ambiguous_app',
            details: { candidates: found.ambiguous },
        });
    return found.app ? withKind(found.app) : null;
}

/**
 * Refuses a switch or create into a global application or plain Global without a named update set: with none, the
 * session would keep Global Default current and the instance refuses the writes (needs_app_update_set).
 * @param client the profile's client
 * @param tool the tool's name (for the message)
 * @param ref the app argument
 * @param updateSet the updateSet argument
 * @throws `needs_app_update_set` when the app is a Global kind and no set was given
 */
export async function requireSetForGlobalKinds(
    client: ForgeClient,
    tool: string,
    ref: string,
    updateSet: unknown
): Promise<void> {
    if (!ref) return;
    const app = await authoringApp(client, ref);
    if (!app || !isGlobalKind(app) || (typeof updateSet === 'string' && updateSet.trim())) return;
    throw Object.assign(
        new Error(
            `${tool}: ${appLabel(app)} has no Default update set of its own: pass updateSet (a named in-progress set of it, sys_id or exact name), so the writes don't land in Global Default. create_update_set makes one.`
        ),
        { code: 'needs_app_update_set' }
    );
}

const PANEL = Ref('Side panel as "portalSlug:key" (e.g. "sp:help"), a key with portal, or sys_id');
const VARIANT = Ref('Page variant as "portalSlug:route#key" (e.g. "crm:record#quote") or sys_id');
const ROLES = (what: string): Schema => ({
    type: 'array',
    maxItems: 30,
    items: { type: 'string', minLength: 1, maxLength: 100 },
    description: `${what}: role names, any of them grants access ([] = everyone who can see the portal). Unknown roles warn`,
});
const CRITERIA_LIST = (what: string): Schema => ({
    type: 'array',
    maxItems: 30,
    items: { type: 'string', minLength: 1, maxLength: 200 },
    description: `${what}: user criteria sys_ids or exact names`,
});
const CONDITION: Schema = {
    type: 'string',
    maxLength: 2000,
    description:
        'Param condition over URL params, in the condition builder\'s encoded form: "table=x_acme_crm_quote", "tableINincident,problem^sys_id!=-1". ^ AND, ^OR, ^NQ; operators =, !=, LIKE, NOT LIKE, STARTSWITH, ENDSWITH, IN, NOT IN, ISEMPTY, ISNOTEMPTY, ANYTHING. Empty = always matches',
};
const SPEC_CRITERIA: Schema = obj({
    can: CRITERIA_LIST('Available for (added when missing)'),
    cannot: CRITERIA_LIST('Not available for (added when missing)'),
});

const specPlacement: Schema = {
    type: 'object',
    additionalProperties: false,
    required: ['key', 'component'],
    properties: {
        key: {
            type: 'string',
            pattern: '^[a-z0-9][a-z0-9._-]{0,59}$',
            description: 'Stable key, unique within its page / variant / panel / portal: how re-runs find it',
        },
        component: COMPONENT,
        region: {
            type: 'string',
            maxLength: 60,
            description: 'Layout region (default "main"); for children, the parent block\'s zone (required)',
        },
        options: anyObject('Placement options (compared as a whole: when given, they replace the current ones)'),
        roles: ROLES('Widget audience'),
        criteria: SPEC_CRITERIA,
        active: { type: 'boolean', description: 'Default true' },
        children: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/placement' } },
    },
};
const specItem: Schema = {
    type: 'object',
    additionalProperties: false,
    required: ['label'],
    properties: {
        label: { type: 'string', maxLength: 60, description: 'Matched by (parent, label) on re-runs' },
        icon: { type: 'string', maxLength: 60 },
        page: { type: 'string', maxLength: 120, description: 'A route of this portal (existing or in the spec)' },
        route: { type: 'string', maxLength: 200 },
        url: { type: 'string', maxLength: 500, description: 'https://…, mailto:… or /path' },
        panel: { type: 'string', maxLength: 60, description: 'A side panel key (existing or in the spec)' },
        roles: ROLES('Item audience'),
        criteria: SPEC_CRITERIA,
        active: { type: 'boolean', description: 'Default true' },
        children: { type: 'array', maxItems: 40, items: { $ref: '#/$defs/item' } },
    },
};
const specVariant: Schema = obj(
    {
        key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,59}$' },
        name: { type: 'string', maxLength: 100 },
        title: { type: 'string', maxLength: 100 },
        condition: CONDITION,
        order: { type: 'integer' },
        roles: ROLES('Variant audience'),
        active: { type: 'boolean', description: 'Default true' },
        layout: LAYOUT,
        contentWidth: { type: 'string', enum: WIDTHS },
        layoutOptions: LAYOUT_OPTIONS,
        defaultPanel: DEFAULT_PANEL,
        criteria: SPEC_CRITERIA,
        placements: { type: 'array', maxItems: 200, items: { $ref: '#/$defs/placement' } },
    },
    ['key']
);
const specPage: Schema = obj(
    {
        route: ROUTE,
        name: { type: 'string', maxLength: 100 },
        title: { type: 'string', maxLength: 100 },
        layout: LAYOUT,
        contentWidth: { type: 'string', enum: WIDTHS },
        layoutOptions: LAYOUT_OPTIONS,
        active: { type: 'boolean', description: 'Default true' },
        roles: ROLES('Page audience'),
        defaultPanel: DEFAULT_PANEL,
        criteria: SPEC_CRITERIA,
        placements: { type: 'array', maxItems: 200, items: { $ref: '#/$defs/placement' } },
        variants: { type: 'array', maxItems: 20, items: specVariant },
    },
    ['route']
);
const specPanel: Schema = obj(
    {
        key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,59}$' },
        title: { type: 'string', maxLength: 100 },
        icon: { type: 'string', maxLength: 60 },
        pages: {
            type: 'array',
            maxItems: 80,
            items: { type: 'string', maxLength: 120 },
            description: 'Routes where it opens ([] = every page)',
        },
        body: { type: 'string', enum: ['default', 'full'] },
        width: { type: 'string', maxLength: 20 },
        roles: ROLES('Panel audience'),
        order: { type: 'integer' },
        active: { type: 'boolean', description: 'Default true' },
        criteria: SPEC_CRITERIA,
        placements: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/placement' } },
    },
    ['key']
);

const menuItem: Schema = {
    type: 'object',
    additionalProperties: false,
    required: ['label'],
    properties: {
        label: { type: 'string', maxLength: 60 },
        icon: { type: 'string', description: 'Lucide icon name (search_icons)' },
        page: Ref('Page in the same portal: route, "portalSlug:route" or sys_id'),
        route: { type: 'string' },
        url: { type: 'string', description: 'https://…, mailto:… or /path' },
        panel: Ref('Side panel sys_id'),
        children: { type: 'array', maxItems: 20, items: { $ref: '#/$defs/item' } },
    },
};

/**
 * switch_app on an instance without the switch_app write: the platform picker's own call. Under basic auth it
 * only changes that one request's session, so it's reported as unverified unless a fresh request agrees.
 */
async function legacySwitch(c: ForgeClient, app: string, dryRun: boolean) {
    const before = await c.get('/context');
    let id = /^[0-9a-f]{32}$/.test(app) ? app : '';
    if (!id) {
        const found = await c.get('/apps', { scope: app }).catch(() => null);
        id = found && found.id ? found.id : '';
    }
    if (!id) throw new Error(`Unknown application "${app}": give its sys_id (or a scope name only one app has)`);
    if (dryRun) return { dryRun: true, legacy: true, from: before.scope && before.scope.currentApp, to: id };
    await c.switchApp(id);
    const after = await c.get('/context');
    const switched = !!(after.scope && after.scope.currentApp && after.scope.currentApp.id === id);
    return {
        switched,
        verified: switched,
        legacy: true,
        current: { app: after.scope && after.scope.currentApp, updateSet: after.scope && after.scope.updateSet },
        from: before.scope && before.scope.currentApp,
        ...(switched
            ? {}
            : {
                  problem:
                      'The instance has no switch_app write (React Portal / Global Helpers older than 1.3.0): the picker call did not stick. Switch in the browser, or update the instance.',
              }),
    };
}

/**
 * A read_doc heading as the instance matches it: the doc's headings list prints them with their markdown #s
 * ("## Layout options"), and the instance compares the text after them, so a copied heading would 404.
 * @param heading the heading the model passed (may be undefined)
 * @returns the heading text without leading #s, or undefined
 */
export function docHeading(heading: unknown): string | undefined {
    if (typeof heading !== 'string') return undefined;
    const text = heading.replace(/^\s*#+\s*/, '').trim();
    return text || undefined;
}

/** One search_docs row as the instance returns it. */
interface DocHit {
    path?: string;
    collection?: string;
    title?: string;
    snippet?: string;
    score?: number;
}

/**
 * The option names in a query spelled out as words ("layoutOptions" → "layout options"), or '' when it has none.
 * The instance scores whole lowercase terms against titles and headings, so "layoutoptions" never meets the
 * "Layouts" page or its "Layout options" heading; a second search with the words does.
 * @param query the search text
 */
export function optionWords(query: string): string {
    const words: string[] = [];
    for (const w of String(query || '').split(/[^A-Za-z0-9_]+/)) {
        const parts = w.split(/(?<=[a-z0-9])(?=[A-Z])/);
        if (parts.length > 1) for (const p of parts) if (p.length > 2) words.push(p.toLowerCase());
    }
    return [...new Set(words)].join(' ');
}

/** How many of a search's rows go to the option-words search's best hits. */
const OPTION_SLOTS = 3;

/**
 * Merges and re-ranks the instance's docs search hits for an agent. Template docs (the starter docs template's
 * pages) drop out unless a collection was asked for or nothing else matched. The main search keeps the instance's
 * order (title > headings > path > body); when the query names an option, the option-words search's best hits
 * (guide pages before reference pages at the same score) take the last few rows, so the page that owns the option
 * shows up even when generic title hits fill the main list.
 * @param main the instance's hits for the query (up to 20)
 * @param extra the instance's hits for optionWords(query) ([] when it has none)
 * @param collection the collection the caller asked for ('' or undefined: all)
 * @param limit how many to return
 * @returns the hits, main ones first
 */
export function rankDocHits(main: DocHit[], extra: DocHit[], collection: string | undefined, limit: number): DocHit[] {
    const max = Math.max(1, Math.min(20, limit));
    const pick = (rows: DocHit[]) => {
        if (collection) return rows;
        const kept = rows.filter((r) => r.collection !== 'template-docs');
        return kept.length ? kept : rows;
    };
    const first = pick(main);
    const second = pick(extra)
        .map((r, i) => ({ r, i }))
        .sort(
            (a, b) =>
                (Number(b.r.score) || 0) - (Number(a.r.score) || 0) ||
                Number(b.r.collection === 'react-portal') - Number(a.r.collection === 'react-portal') ||
                a.i - b.i
        )
        .map((x) => x.r);
    const seen = new Set<string>();
    const key = (r: DocHit) => `${r.collection}:${r.path}`;
    // Rows the main list shows anyway don't take an option slot.
    const shown = new Set(first.slice(0, Math.max(0, max - OPTION_SLOTS)).map(key));
    const fromExtra: DocHit[] = [];
    for (const r of second) {
        if (fromExtra.length >= Math.min(OPTION_SLOTS, max)) break;
        if (shown.has(key(r))) continue;
        fromExtra.push(r);
    }
    const out: DocHit[] = [];
    for (const r of first) {
        if (out.length >= max - fromExtra.length) break;
        if (seen.has(key(r))) continue;
        out.push(r);
        seen.add(key(r));
    }
    for (const r of fromExtra) {
        if (seen.has(key(r))) continue;
        out.push(r);
        seen.add(key(r));
    }
    return out;
}

export const TOOLS: Tool[] = [
    /* ---------- Read ---------- */
    {
        name: 'get_context',
        description:
            "Who you are on the instance (user, Studio capabilities: author = component code, design = portals/pages/placements/themes), the application scope (scope.currentApp: the user's application picker; scope.authoringApp: where new portals, components and themes land, with its kind (scoped, global-app, global = plain Global, react-portal) and display label; null with a readOnlyReason when the current app can't take them, such as a kind an admin switched off), and the instance URL. Call first. Any app can own portals, components and themes (list_portals / list_components / list_themes show each one's app): editing a record needs its app to be current, so call switch_app first when it isn't.",
        inputSchema: obj({}),
        write: false,
        run: (c) => c.get('/context'),
    },
    {
        name: 'switch_app',
        description:
            'Switch the user\'s current application (their application picker) to an app by sys_id, "global" (plain Global) or a unique scope name (e.g. "x_acme_crm"), optionally with an update set of that app (updateSet: sys_id or exact name; default: the set the user last used for that app, else the app\'s default set). A global application (scope name "global", named by sys_id) or plain Global REQUIRES updateSet: a named in-progress set of it (they have no Default set of their own, and Global Default is refused). Needed before editing a record of another app, or to create portals, components and themes in that app. The instance writes the user\'s own current-application and update-set preferences, so the switch sticks for the following Forge calls. It applies to the USER\'S WHOLE SESSION, their browser included (its next page load follows): tell the user, and switch back when done if they want. Returns what is current afterwards (app, update set), verified by a fresh get_context: check verified.',
        inputSchema: obj(
            {
                app: { type: 'string', minLength: 1, maxLength: 100, description: APP_REF },
                updateSet: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 100,
                    description:
                        'An in-progress update set of that app: sys_id or exact name (optional for scoped apps; required, and never a Default set, for global applications and plain Global)',
                },
            },
            ['app']
        ),
        write: true,
        run: async (c, a) => {
            const app = String(a.app || '').trim();
            await requireSetForGlobalKinds(c, 'switch_app', app, a.updateSet);
            const body: Record<string, unknown> = { app, dryRun: !!a.dryRun };
            if (a.updateSet) body.updateSet = String(a.updateSet).trim();
            let res: any;
            try {
                res = await c.post('/write/switch_app', body);
            } catch (e: any) {
                // An older instance (no switch_app write, or no global helper 1.3.0): the picker's own call,
                // which only lasts for that one request's session.
                const old = e && (e.code === 'helper_missing' || /Unknown write "switch_app"/.test(String(e.message)));
                if (!old) throw e;
                if (a.updateSet)
                    throw new Error(
                        'This instance cannot pick an update set: update React Portal and its Global Helpers (1.3.0+)'
                    );
                return legacySwitch(c, app, !!a.dryRun);
            }
            if (res.dryRun) return res;
            // Verify on a NEW request (a new session under basic auth): that's what the next tool calls see.
            const want = res.result || {};
            const after = await c.get('/context');
            const cur = (after && after.scope) || {};
            const appOk = !!(cur.currentApp && want.app && cur.currentApp.id === want.app.id);
            const setOk = !want.updateSet || !!(cur.updateSet && cur.updateSet.id === want.updateSet.id);
            return {
                switched: appOk,
                verified: appOk && setOk,
                current: { app: cur.currentApp || null, updateSet: cur.updateSet || null },
                from: want.from || null,
                updateSetSource: want.updateSetSource,
                note: "The switch applies to the user's whole session, their browser included (its next page load follows).",
                ...(appOk && setOk
                    ? {}
                    : {
                          problem: `Asked for ${want.app ? want.app.scope || want.app.id : app}${want.updateSet ? ` / "${want.updateSet.name}"` : ''}, but a fresh request reports ${cur.currentApp ? cur.currentApp.scope || cur.currentApp.id : 'no app'}${cur.updateSet ? ` / "${cur.updateSet.name}"` : ''}`,
                      }),
            };
        },
    },
    {
        name: 'list_components',
        description:
            'Search existing components to REUSE before building new ones. Returns uniqueId, kind, description, option keys and build state.',
        inputSchema: obj({
            query: { type: 'string', maxLength: 100 },
            kind: { type: 'string', enum: ['widget', 'primitive', 'block', 'layout', 'utility'] },
            limit: { type: 'integer', minimum: 1, maximum: 300 },
        }),
        write: false,
        run: (c, a) => c.get('/components', { q: a.query, kind: a.kind, limit: a.limit }),
    },
    {
        name: 'describe_component',
        description:
            "A component's metadata: kind, options schema, defaults, exports, regions, build state and diagnostics. No source.",
        inputSchema: obj({ component: COMPONENT }, ['component']),
        write: false,
        run: (c, a) => c.get('/component', { ref: a.component }),
    },
    {
        name: 'read_component_source',
        description: "Read a component's files (developers only). Omit paths for every file.",
        inputSchema: obj({ component: COMPONENT, paths: { type: 'array', maxItems: 30, items: { type: 'string' } } }, [
            'component',
        ]),
        write: false,
        run: (c, a) => c.get('/component/source', { ref: a.component, paths: (a.paths || []).join(',') }),
    },
    {
        name: 'list_portals',
        description: 'All portals: slug, name, active (inactive = draft), theme, layout, release state.',
        inputSchema: obj({}),
        write: false,
        run: (c) => c.get('/portals'),
    },
    {
        name: 'get_portal',
        description:
            "A portal's structure: pages (route, layout), side panels, page variants, portal-wide placements, layouts with their regions, and menus.",
        inputSchema: obj({ portal: PORTAL }, ['portal']),
        write: false,
        run: (c, a) => c.get('/portal', { ref: a.portal }),
    },
    {
        name: 'get_page',
        description: "One page: its layout's regions and the placements in each region (component, options, order).",
        inputSchema: obj({ page: PAGE }, ['page']),
        write: false,
        run: (c, a) => c.get('/page', { ref: a.page }),
    },
    {
        name: 'list_themes',
        description: 'All themes: key, name, active, build state.',
        inputSchema: obj({}),
        write: false,
        run: (c) => c.get('/themes'),
    },
    {
        name: 'get_theme',
        description: "A theme's files: tokens.json (CSS variable values) and theme.css.",
        inputSchema: obj({ theme: THEME }, ['theme']),
        write: false,
        run: (c, a) => c.get('/theme', { ref: a.theme }),
    },
    {
        name: 'search_docs',
        description:
            'Search the React Portal guide (collection react-portal) and API reference (reference, api-manifest). Returns path, title and a snippet; then read_doc. Read the docs before writing component code.',
        inputSchema: obj(
            {
                query: { type: 'string', minLength: 2, maxLength: 200 },
                collection: { type: 'string', enum: ['react-portal', 'reference', 'api-manifest'] },
                limit: { type: 'integer', minimum: 1, maximum: 20 },
            },
            ['query']
        ),
        write: false,
        run: async (c, a) => {
            // The instance's order lets template docs and generic title hits crowd out the page that owns an option
            // (rankDocHits): ask for its widest page, plus a second search for the option names spelled as words.
            const words = optionWords(a.query);
            const [main, extra] = await Promise.all([
                c.get('/docs/search', { q: a.query, collection: a.collection, limit: 20 }),
                words ? c.get('/docs/search', { q: words, collection: a.collection, limit: 20 }) : Promise.resolve([]),
            ]);
            const list = (v: unknown) => (Array.isArray(v) ? (v as DocHit[]) : []);
            return rankDocHits(list(main), list(extra), a.collection, a.limit || 8);
        },
    },
    {
        name: 'read_doc',
        description:
            'Read one doc page by path (from search_docs), optionally only the section under one heading (as listed in headings, with or without the leading #s).',
        inputSchema: obj(
            {
                path: { type: 'string', maxLength: 300 },
                collection: { type: 'string', enum: ['react-portal', 'reference', 'api-manifest'] },
                heading: { type: 'string', maxLength: 200 },
            },
            ['path']
        ),
        write: false,
        run: (c, a) => c.get('/doc', { path: a.path, collection: a.collection, heading: docHeading(a.heading) }),
    },
    {
        name: 'lookup_api',
        description:
            'Exact API reference (signature, params, return type, notes) from the API manifest: a hook or function ("useTableQuery", "@portal/runtime#useServer"), a host-kit module ("components:card", which lists its exports) or export ("components:card#CardTitle"), or a record component ("components:app/record-list"). On React Portal 1.90+ entries also carry how to use them: `use` (the import and JSX of the Library sample in Studio), `usages` (up to 3 composition examples from seeded components) and `effects` (pure, context, read, ui or write). Components without a manifest entry (other apps\' components, e.g. "x_acme_hr/greeting") come back from their record: exports and option keys (source: describe_component). Use before importing anything.',
        inputSchema: obj({ symbol: { type: 'string', minLength: 1, maxLength: 120 } }, ['symbol']),
        write: false,
        run: (c, a) => lookupApi(c, String(a.symbol)),
    },
    {
        name: 'search_icons',
        description: 'Find lucide icon names for menus and components.',
        inputSchema: obj(
            { query: { type: 'string', maxLength: 60 }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
            ['query']
        ),
        write: false,
        run: (c, a) => c.get('/icons', { q: a.query, limit: a.limit }),
    },
    {
        name: 'describe_table',
        description:
            'Field names, labels, types, references and choice values of a ServiceNow table YOU can read (checked with your ACLs). On React Portal 1.74+ also: the extends chain, the display field, choice labels next to values, reference qualifier kinds (refQual), sensitive flags and canWrite / canCreate hints. include keeps only the extras named (choices, hierarchy, display). Never returns record data.',
        inputSchema: obj(
            {
                table: TABLE,
                include: {
                    type: 'array',
                    maxItems: 3,
                    items: { type: 'string', enum: ['choices', 'hierarchy', 'display'] },
                    description: 'Extras to keep (default: everything the instance returns)',
                },
            },
            ['table']
        ),
        write: false,
        run: (c, a) => describeTable(c, { table: String(a.table), include: a.include }),
    },
    {
        name: 'list_cell_renderers',
        description:
            "List cell renderers: which renderer (from a renderer kit) draws a list column's cells instead of the plain value. Returns the rows (a table's chain and the type rules, or every row), whether each one wins for its column on the portal (shadowedBy names the row that does), and every kit's catalog (renderers with label, compatible types, requires, options). Display only: lists keep inline edit, sorting and export. describe_component also shows a kit's catalog (exports.cellRenderers).",
        inputSchema: obj({
            table: {
                type: 'string',
                pattern: '^[a-z0-9_]{2,80}$',
                description: 'List table (rows on it, its parents and type rules)',
            },
            portal: { ...PORTAL, description: 'Rank the rows for this portal' },
        }),
        write: false,
        run: (c, a) => c.get('/cell-renderers', { table: a.table, portal: a.portal }),
    },
    {
        name: 'get_preview',
        description:
            'Where to look at a portal or page (portal URL for active portals, Studio designer URL for drafts) and the build state and diagnostics of every component placed on the page. Use after building and placing.',
        inputSchema: obj({ page: PAGE, portal: PORTAL }),
        write: false,
        run: (c, a) => c.get('/preview', { page: a.page, portal: a.portal }),
    },
    {
        name: 'get_execution_log',
        description:
            "Your own server-script runs from the execution log, newest first: correlationId (the id in the portal's error toast and the API's meta), time (UTC), outcome, action, component, portal, placement, duration and the error. A script error adds scriptError { line, message } (the line in server.js). level: 'problems' (default: error and denied), 'error', 'denied', 'success' (logged only while x_312987_portal.log_executions is on) or 'all'. since: an ISO date/time (UTC) or a span like \"30m\", \"2h\", \"1d\". Read-only.",
        inputSchema: obj({
            component: COMPONENT,
            portal: PORTAL,
            since: { type: 'string', maxLength: 40 },
            level: { type: 'string', enum: ['problems', 'error', 'denied', 'success', 'all'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
        }),
        write: false,
        run: (c, a) =>
            c.get('/log', { component: a.component, portal: a.portal, since: a.since, level: a.level, limit: a.limit }),
    },

    /* ---------- Component code (developers) ---------- */
    {
        name: 'create_component',
        description:
            "Create a component with starter files (compiled) in the target app. Prefer reusing an existing component (list_components). Then write its files. The id is <namespace>/<key>: 409 exists (with takenBy and a suggestion) when taken, 409 restricted_namespace for React Portal's namespaces (app, charts, sn, …) outside React Portal; another app's scope as the namespace is allowed with a plan warning.",
        inputSchema: obj(
            {
                name: { type: 'string', minLength: 2, maxLength: 80 },
                kind: { type: 'string', enum: [...COMPONENT_KINDS] },
                key: {
                    type: 'string',
                    pattern: COMPONENT_KEY_RE.source,
                    description: 'Default: from the name ("Order List" → order-list)',
                },
                namespace: {
                    type: 'string',
                    pattern: COMPONENT_NAMESPACE_RE.source,
                    description: "Default: the target app's scope name (x_acme_crm); in React Portal itself, app",
                },
                description: { type: 'string', maxLength: 500 },
            },
            ['name', 'kind']
        ),
        write: true,
        run: write('create_component'),
    },
    {
        name: 'write_component_files',
        description:
            'Create, replace or delete component files (main.tsx, styles.css, server.js, options.schema.json, options.defaults.json, regions.json, extra files) and compile. Returns diagnostics: fix every error before moving on. Dry run: file diffs plus a full compile of the new contents, nothing saved.',
        inputSchema: obj(
            {
                component: COMPONENT,
                files: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 20,
                    items: obj(
                        {
                            path: { type: 'string', maxLength: 200 },
                            content: { type: 'string' },
                            deleted: { type: 'boolean' },
                        },
                        ['path']
                    ),
                },
                meta: obj({
                    description: { type: 'string', maxLength: 500 },
                    placeable: { type: 'boolean' },
                    serverMode: { type: 'string', enum: ['none', 'on-load', 'on-demand'] },
                    name: { type: 'string', maxLength: 80 },
                }),
            },
            ['component', 'files']
        ),
        write: true,
        run: write('write_component_files'),
    },
    {
        name: 'edit_component_file',
        description:
            'Exact text replacements in one component file, then compile. Each oldText must occur exactly once. Cheaper than rewriting the file.',
        inputSchema: obj(
            {
                component: COMPONENT,
                path: { type: 'string', maxLength: 200 },
                edits: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 30,
                    items: obj({ oldText: { type: 'string', minLength: 1 }, newText: { type: 'string' } }, [
                        'oldText',
                        'newText',
                    ]),
                },
            },
            ['component', 'path', 'edits']
        ),
        write: true,
        run: write('edit_component_file'),
    },
    {
        name: 'check_component',
        description:
            'Compile proposed file contents without saving anything (same as write_component_files with dryRun).',
        inputSchema: obj(
            {
                component: COMPONENT,
                files: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 20,
                    items: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
                },
            },
            ['component', 'files']
        ),
        write: false,
        run: (c, a) => c.post('/write/write_component_files', { ...a, dryRun: true }),
    },

    /* ---------- Design (designers and developers) ---------- */
    {
        name: 'create_portal',
        description:
            "Create a portal as an INACTIVE draft (visitors can't see it; Studio users can preview it). Forge never publishes: tell the user to publish it in Studio's Portals activity. Same choices as Studio's New portal wizard: source { kind: 'template' } copies a template portal (default: the instance's default template, normally Starter) with everything, pages included; { kind: 'portal', portal } copies any portal's layout, theme, chrome, side panels and menus, and its pages only with include.pages; { kind: 'empty' } is the layout, one empty Home page and empty menus. include narrows the copy: pages ('all', 'none' or a list of the source's routes), panels (side panel keys to keep), menusOff (menu keys to leave out), variants / viewRules / criteria (default true). Menu items that point at pages or panels that aren't copied are left out; widgets that link to them are listed as warnings (never rewritten). Always dry-run first and show the plan. The older starter 'basic' / starterPages still work (= source template). theme / layout / settings override the source's; themeCopy makes an editable copy of the theme for this portal. app + updateSet put it in an application and update set without changing the user's picker; requestId makes a retry replay instead of duplicating; planHash pins the dry run you showed.",
        inputSchema: obj(
            {
                name: { type: 'string', maxLength: 100 },
                slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' },
                description: { type: 'string', maxLength: 1000 },
                source: {
                    type: 'object',
                    additionalProperties: false,
                    description:
                        "Where it starts from (wins over starter). portal: a slug or sys_id (a template for kind 'template', any portal for kind 'portal').",
                    properties: {
                        kind: { type: 'string', enum: ['template', 'portal', 'empty'] },
                        portal: { type: 'string', maxLength: 64 },
                    },
                    required: ['kind'],
                },
                include: {
                    type: 'object',
                    additionalProperties: false,
                    description: 'What to copy from the source',
                    properties: {
                        pages: {
                            description:
                                "'all', 'none' or the source's page routes to keep (e.g. [\"home\", \"list\"])",
                            oneOf: [
                                { type: 'string', enum: ['all', 'none'] },
                                { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 200 },
                            ],
                        },
                        panels: {
                            type: 'array',
                            items: { type: 'string', maxLength: 60 },
                            description: 'Side panel keys to keep',
                        },
                        menusOff: {
                            type: 'array',
                            items: { type: 'string', maxLength: 60 },
                            description: 'Menu keys to leave out',
                        },
                        menus: {
                            type: 'object',
                            description:
                                'Per menu key of the source: false leaves the menu out; { drop: [item labels or sys_ids], rename: { "label or sys_id": "New label" } } edits its items (labels match top-level items first)',
                            additionalProperties: {
                                anyOf: [
                                    { type: 'boolean', enum: [false] },
                                    {
                                        type: 'object',
                                        additionalProperties: false,
                                        properties: {
                                            drop: {
                                                type: 'array',
                                                maxItems: 100,
                                                items: { type: 'string', minLength: 1, maxLength: 200 },
                                            },
                                            rename: {
                                                type: 'object',
                                                additionalProperties: { type: 'string', minLength: 1, maxLength: 100 },
                                            },
                                        },
                                    },
                                ],
                            },
                        },
                        variants: { type: 'boolean' },
                        viewRules: { type: 'boolean' },
                        criteria: {
                            type: 'boolean',
                            description: "Copy the copied records' user criteria (default true)",
                        },
                    },
                },
                homePage: { type: 'string', maxLength: 120, description: "A copied page's route to be the home page" },
                roles: {
                    type: 'array',
                    items: { type: 'string', maxLength: 100 },
                    description: 'Audience roles (replaces the source’s; [] = every signed-in user)',
                },
                brand: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        icon: { type: 'string', maxLength: 60, description: 'Lucide icon name for the sidebar brand' },
                        logo: { type: 'string', maxLength: 400, description: 'Logo URL (https:// or /…)' },
                    },
                },
                theme: {
                    description:
                        'A theme key or sys_id; or { tokens: { light, dark }, name?, brand? } to create a new theme from finished tokens (e.g. generated from a brand color); or { ref, copy?: true, name? } for an editable copy of a theme',
                    anyOf: [
                        THEME,
                        {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                tokens: {
                                    type: 'object',
                                    description: 'CSS variable values: { light: {...}, dark: {...} }',
                                },
                                name: { type: 'string', maxLength: 100 },
                                brand: { type: 'string', maxLength: 60, description: 'The brand color it came from' },
                            },
                            required: ['tokens'],
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                ref: Ref('Theme key or sys_id'),
                                copy: { type: 'boolean' },
                                name: { type: 'string', maxLength: 100 },
                            },
                            required: ['ref'],
                        },
                    ],
                },
                themeCopy: {
                    type: 'boolean',
                    description: 'Make an editable copy of the theme (or the source’s) for this portal',
                },
                themeName: { type: 'string', maxLength: 100, description: 'The editable copy’s name (themeCopy)' },
                layout: LAYOUT,
                settings: anyObject('Portal settings, e.g. { "contentWidth": "6xl" }'),
                app: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 100,
                    description:
                        'The owning application. ' +
                        APP_REF +
                        ". With updateSet, the create switches to that app and set for this request only and restores the user's picker before answering (the dry run doesn't switch). Without it: the user's current application. The dry run's plan shows the dependency on React Portal the app gets (dependency: create, raise or none; none for plain Global)",
                },
                updateSet: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 100,
                    description:
                        'An in-progress update set of app (sys_id or exact name) that captures the new records. Required, and never a Default set, when app is a global application or plain Global',
                },
                chrome: {
                    type: 'object',
                    additionalProperties: false,
                    description:
                        'Options merged into the copied sidebar (app/app-sidebar) and footer (app/site-footer) placements, e.g. { footer: { text: "© Acme" } }',
                    properties: {
                        sidebar: { type: 'object' },
                        footer: { type: 'object' },
                    },
                },
                access: {
                    type: 'object',
                    additionalProperties: false,
                    description:
                        'Portal audience: roles (replaces the source’s, like roles), user criteria can (Available for) and cannot (Not available for)',
                    properties: {
                        roles: ROLES('Audience roles'),
                        can: CRITERIA_LIST('Available for'),
                        cannot: CRITERIA_LIST('Not available for'),
                    },
                },
                requestId: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 100,
                    description:
                        'Idempotency key: a retry with the same requestId and slug returns the portal it created',
                },
                planHash: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 64,
                    description: 'The dry run’s plan.hash: the real create refuses (409) when the plan changed since',
                },
                starter: {
                    type: 'string',
                    enum: ['none', 'basic'],
                    description:
                        "Older switch (source wins): 'none' (default) = an empty portal; 'basic' = the default template.",
                },
                starterPages: {
                    type: 'boolean',
                    description:
                        "With starter 'basic': also copy the template's pages (default true). false = chrome, menus and global panels only.",
                },
            },
            ['name', 'slug']
        ),
        write: true,
        run: async (c, a) => {
            await requireSetForGlobalKinds(c, 'create_portal', String(a.app || '').trim(), a.updateSet);
            return c.post('/write/create_portal', a);
        },
    },
    {
        name: 'update_portal',
        description:
            "Change a portal's name, theme, default layout, home page or settings. Forge can't publish a portal: publishing is done in Studio.",
        inputSchema: obj(
            {
                portal: PORTAL,
                name: { type: 'string', maxLength: 100 },
                theme: THEME,
                layout: LAYOUT,
                homePage: PAGE,
                settings: anyObject('Replaces the portal settings object'),
            },
            ['portal']
        ),
        write: true,
        run: write('update_portal'),
    },
    {
        name: 'create_theme',
        description:
            'Create a theme. tokens: CSS variable values, flat (light only) or { light, dark } (e.g. { "light": { "primary": "oklch(0.55 0.2 260)" } }). from (optional) gives a starting point that `tokens` are laid over: a theme or preset key ("ocean-breeze"), { color: "<brand color>", tint?: "neutral"|"tinted", contrast?: "AA"|"AAA", radius?, sans?, serif?, mono? } for a full contrast-safe palette, or { css: "<shadcn :root / .dark CSS or JSON>" } to import. The result lists any contrast pairs below target. Use the design_theme prompt for the full guide.',
        inputSchema: obj(
            {
                key: {
                    type: 'string',
                    pattern: '^[a-z][a-z0-9-]{0,79}$',
                    description: 'Starts with a letter; lowercase letters, digits and dashes (up to 80)',
                },
                name: { type: 'string', maxLength: 80 },
                tokens: anyObject('CSS variable name → value (strings); flat = light, or { light, dark }'),
                from: {
                    description: 'Starting point: a theme / preset key, { color, … } or { css }',
                    oneOf: [
                        { type: 'string', minLength: 1, maxLength: 120 },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['color'],
                            properties: {
                                color: { type: 'string', maxLength: 80 },
                                tint: { enum: ['neutral', 'tinted'] },
                                contrast: { enum: ['AA', 'AAA'] },
                                radius: { type: 'string', maxLength: 20 },
                                sans: { type: 'string', maxLength: 200 },
                                serif: { type: 'string', maxLength: 200 },
                                mono: { type: 'string', maxLength: 200 },
                            },
                        },
                        {
                            type: 'object',
                            additionalProperties: false,
                            required: ['css'],
                            properties: { css: { type: 'string', maxLength: 100000 } },
                        },
                    ],
                },
                stylesheet: { type: 'string' },
            },
            ['key', 'name']
        ),
        write: true,
        run: async (client: ForgeClient, args: any) => {
            const from = args.from;
            if (!from || typeof from === 'string') {
                // A theme / preset key: the instance copies it (or plain tokens).
                return client.post('/write/create_theme', args);
            }
            // A brand color or pasted CSS: tokens are made here (Studio's color code), then sent.
            const base: ThemeTokens = from.color ? await tokensFromColor(from) : await tokensFromCss(from.css);
            const tokens = layTokens(base, args.tokens);
            const body = { ...args, tokens };
            delete body.from;
            const result: any = await client.post('/write/create_theme', body);
            const notes = await contrastSummary(tokens);
            return { ...result, contrast: notes.length ? notes : 'every pair meets its target' };
        },
    },
    {
        name: 'update_theme',
        description:
            "Replace a theme's tokens and/or stylesheet. Presets are read-only (409): create_theme with from: the preset's key to customize one.",
        inputSchema: obj(
            { theme: THEME, tokens: anyObject('CSS variable name → value'), stylesheet: { type: 'string' } },
            ['theme']
        ),
        write: true,
        run: write('update_theme'),
    },
    {
        name: 'create_page',
        description:
            "Add a page to a portal. layoutOptions sets its own layout options (sub-header bar or banner, banner title / subtitle / icon, texture, content padding…), checked against its layout's options schema. defaultPanel: a GLOBAL panel only here (a new page has no scoped panels yet; scope one with update_panel, then update_page defaultPanel).",
        inputSchema: obj(
            {
                portal: PORTAL,
                route: ROUTE,
                name: { type: 'string', maxLength: 100 },
                title: { type: 'string', maxLength: 100 },
                layout: LAYOUT,
                contentWidth: { type: 'string', enum: WIDTHS },
                layoutOptions: LAYOUT_OPTIONS,
                defaultPanel: DEFAULT_PANEL,
            },
            ['portal', 'route', 'name']
        ),
        write: true,
        run: write('create_page'),
    },
    {
        name: 'update_page',
        description:
            "Change a page: name, title, route, layout, contentWidth, layoutOptions (replaces the page's own layout options; null clears them), defaultPanel (the side panel that opens on arrival; null clears it), active. active:false removes it from the portal (deactivated, never deleted).",
        inputSchema: obj(
            {
                page: PAGE,
                name: { type: 'string', maxLength: 100 },
                title: { type: 'string', maxLength: 100 },
                route: ROUTE,
                layout: LAYOUT,
                contentWidth: { type: 'string', enum: WIDTHS },
                layoutOptions: LAYOUT_OPTIONS,
                defaultPanel: DEFAULT_PANEL,
                active: { type: 'boolean' },
            },
            ['page']
        ),
        write: true,
        run: write('update_page'),
    },
    {
        name: 'place_component',
        description:
            "Place a component in a region: on a page (page), in a page variant (variant: the variant's own placements), portal-wide on every page (none of page / panel / variant), in a side panel (panel; region \"main\"), or inside a block's drop zone (parent). index = position in the region (0 = first). Options follow the component's options schema.",
        inputSchema: obj(
            {
                portal: PORTAL,
                page: PAGE,
                panel: PANEL,
                variant: VARIANT,
                parent: Ref('Block placement sys_id'),
                region: { type: 'string', maxLength: 60, description: 'Layout region or block zone, e.g. "main"' },
                component: COMPONENT,
                options: anyObject('Placement options'),
                index: { type: 'integer', minimum: 0 },
            },
            ['portal', 'region', 'component']
        ),
        write: true,
        run: write('place_component'),
    },
    {
        name: 'update_placement',
        description: "Change a placement's options, region, position or parent block.",
        inputSchema: obj(
            {
                placement: Ref('Placement sys_id'),
                options: anyObject('Replaces the placement options'),
                region: { type: 'string', maxLength: 60 },
                index: { type: 'integer', minimum: 0 },
                parent: Ref('Block placement sys_id'),
            },
            ['placement']
        ),
        write: true,
        run: write('update_placement'),
    },
    {
        name: 'remove_placement',
        description: 'Remove a placement from its page (deactivated, never deleted).',
        inputSchema: obj({ placement: Ref('Placement sys_id') }, ['placement']),
        write: true,
        run: write('remove_placement'),
    },
    {
        name: 'set_menu',
        description:
            'Declare one portal menu in full (e.g. key "primary"). Items are matched by label and updated, new ones created, unlisted ones deactivated (never deleted). An item links to a page, route, url or side panel; items with children are groups.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['portal', 'key', 'items'],
            properties: {
                portal: PORTAL,
                key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,39}$' },
                name: { type: 'string', maxLength: 80 },
                items: { type: 'array', maxItems: 40, items: { $ref: '#/$defs/item' } },
            },
            $defs: { item: menuItem },
        },
        write: true,
        run: write('set_menu'),
    },
    {
        name: 'create_panel',
        description:
            "Create a side panel: a small page beside the current page, opened by a menu item or a widget (…/panel/<key>). pages: the routes where it opens ([] or omitted = every page). body 'full' = no padding, the content scrolls itself (chats, builders). Then place components in it with place_component { panel, region: 'main' }. It lives in the portal's app.",
        inputSchema: obj(
            {
                portal: PORTAL,
                key: {
                    type: 'string',
                    pattern: '^[a-z0-9][a-z0-9-]{0,59}$',
                    description: 'The URL value, unique per portal',
                },
                title: { type: 'string', maxLength: 100 },
                icon: { type: 'string', maxLength: 60, description: 'Lucide icon name (search_icons)' },
                pages: {
                    type: 'array',
                    maxItems: 80,
                    items: { type: 'string', maxLength: 160 },
                    description: 'Pages where it opens: routes, "portalSlug:route" or sys_ids ([] = every page)',
                },
                body: { type: 'string', enum: ['default', 'full'] },
                width: {
                    type: 'string',
                    maxLength: 20,
                    description: 'Preferred width, e.g. "28rem" (empty = the layout default)',
                },
                roles: ROLES('Panel audience'),
                order: { type: 'integer' },
                active: { type: 'boolean', description: 'Default true' },
            },
            ['portal', 'key']
        ),
        write: true,
        run: write('create_panel'),
    },
    {
        name: 'update_panel',
        description:
            'Change a side panel: key, title, icon, pages (replaces the list), body, width, roles (replaces the list), order, active. active:false removes it (deactivated, never deleted).',
        inputSchema: obj(
            {
                panel: PANEL,
                portal: { ...PORTAL, description: 'Portal slug when panel is a bare key' },
                key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,59}$' },
                title: { type: 'string', maxLength: 100 },
                icon: { type: 'string', maxLength: 60 },
                pages: { type: 'array', maxItems: 80, items: { type: 'string', maxLength: 160 } },
                body: { type: 'string', enum: ['default', 'full'] },
                width: { type: 'string', maxLength: 20 },
                roles: ROLES('Panel audience'),
                order: { type: 'integer' },
                active: { type: 'boolean' },
            },
            ['panel']
        ),
        write: true,
        run: write('update_panel'),
    },
    {
        name: 'create_variant',
        description:
            'Create a page variant: another experience of a page on the SAME URL, picked per visit by its condition on URL params (for example a record page per table: condition "table=x_acme_crm_quote") and its audience (roles; user criteria with set_criteria). Variants rank by order: the first match wins, otherwise the base page shows. clone (default true) copies the page\'s title, layout settings and every placement; clone:false starts empty. It starts inactive, as in Studio, unless you pass active:true (a warning says when it would shadow the page for everyone). Then place components with place_component { variant }.',
        inputSchema: obj(
            {
                page: PAGE,
                portal: { ...PORTAL, description: 'Portal slug when page is a bare route' },
                key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,59}$' },
                name: { type: 'string', maxLength: 100 },
                title: { type: 'string', maxLength: 100, description: "Its own title ('' = the page's)" },
                condition: CONDITION,
                order: { type: 'integer', description: 'Rank (lower first); default: after the existing variants' },
                roles: ROLES('Variant audience'),
                active: { type: 'boolean', description: 'Default false (as in Studio)' },
                clone: { type: 'boolean', description: "Copy the page's placements (default true)" },
                layout: LAYOUT,
                contentWidth: { type: 'string', enum: WIDTHS },
                layoutOptions: LAYOUT_OPTIONS,
                defaultPanel: DEFAULT_PANEL,
            },
            ['page', 'key']
        ),
        write: true,
        run: write('create_variant'),
    },
    {
        name: 'update_variant',
        description:
            "Change a page variant: key, name, title, condition (checked with the runtime's parser), order, roles (replaces the list), active, layout, contentWidth, layoutOptions (replaces its own layout options, checked against its layout: its own override, else the portal default), defaultPanel (its own; null = none even when the page has one). active:false removes it (deactivated, never deleted). The page itself never changes.",
        inputSchema: obj(
            {
                variant: VARIANT,
                portal: { ...PORTAL, description: 'Portal slug when variant is "route#key"' },
                key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,59}$' },
                name: { type: 'string', maxLength: 100 },
                title: { type: 'string', maxLength: 100 },
                condition: CONDITION,
                order: { type: 'integer' },
                roles: ROLES('Variant audience'),
                active: { type: 'boolean' },
                layout: LAYOUT,
                contentWidth: { type: 'string', enum: WIDTHS },
                layoutOptions: LAYOUT_OPTIONS,
                defaultPanel: DEFAULT_PANEL,
            },
            ['variant']
        ),
        write: true,
        run: write('update_variant'),
    },
    {
        name: 'set_criteria',
        description:
            'Set the audience of a portal, page, side panel, menu item, page variant or placement, as Studio\'s audience editor does: roles (any of them; replaces the list; a page\'s are its access roles) and the user criteria lists can (Available for) and cannot (Not available for). Each list you give REPLACES that list: links not in it are removed (the user criteria records themselves are never touched). Give only what you want to change. Criteria are sys_ids or exact names; inactive ones warn (they never match). id: a portal slug, "portalSlug:route" (page), "portalSlug:key" (panel), "portalSlug:route#key" (variant), or a sys_id (menu item, placement, any kind).',
        inputSchema: obj(
            {
                kind: { type: 'string', enum: ['portal', 'page', 'panel', 'item', 'variant', 'placement'] },
                id: Ref('The record (see the description)'),
                portal: { ...PORTAL, description: 'Portal slug when id is a bare route or key' },
                roles: ROLES('Audience'),
                can: CRITERIA_LIST('Available for (replaces the list)'),
                cannot: CRITERIA_LIST('Not available for (replaces the list)'),
            },
            ['kind', 'id']
        ),
        write: true,
        run: write('set_criteria'),
    },
    {
        name: 'set_cell_renderer',
        description:
            'Map a list column to a cell renderer on a portal: a field row (table + field, dot-walk allowed: "primary_quote.customer_cost") or a type rule (fieldType, optional refTable; table optional). renderer is "kit#name" (e.g. "acme/crm-cells#stage"); the kit is a component exporting cellRenderers (list_cell_renderers shows the catalogs). An existing row for the same table + field (or type) listing the portal is updated; otherwise a row is created in your current application. pages (routes) limits it to those pages (trials). Every list on the portal follows after the automatic reprocess.',
        inputSchema: obj(
            {
                portal: PORTAL,
                table: { type: 'string', pattern: '^[a-z0-9_]{2,80}$' },
                field: { type: 'string', pattern: '^[a-z0-9_]+(\\.[a-z0-9_]+){0,3}$' },
                fieldType: { type: 'string', pattern: '^[a-z0-9_]{2,40}$' },
                refTable: { type: 'string', pattern: '^[a-z0-9_]{2,80}$' },
                renderer: {
                    type: 'string',
                    maxLength: 300,
                    description: '"kit#name", e.g. "acme/crm-cells#money"',
                },
                options: { type: 'object', description: "Merged over the renderer's defaults" },
                pages: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 160 } },
                roles: ROLES('Who gets the renderer'),
                order: { type: 'integer' },
                active: { type: 'boolean' },
                id: Ref('Update this row (sys_id) instead of matching by table + field'),
            },
            ['portal', 'renderer']
        ),
        write: true,
        run: write('set_cell_renderer'),
    },
    {
        name: 'remove_cell_renderer',
        description:
            'Turn a list cell renderer row off (active=false; never deleted). id: a row sys_id from list_cell_renderers.',
        inputSchema: obj({ id: Ref('The row sys_id') }, ['id']),
        write: true,
        run: write('remove_cell_renderer'),
    },
    {
        name: 'apply_spec',
        description:
            'Apply a declarative, portal-relative spec as ONE plan, ONE design batch and ONE reprocess: pages (by route) with their placements and variants (by key), side panels (by key) with placements, menus (by key) with items (by parent and label), and portal-wide placements. Placements are found again by their key (stable, unique per page / variant / panel / portal), so re-running the same spec is a no-op and an edited spec changes only what differs. Only the fields you give are compared and written. It NEVER deletes or deactivates what the spec leaves out: those records come back in plan.unlisted (put active:false in the spec to remove something). Criteria in a spec are additive. New variants start empty and active unless active:false. Pages and variants may name a defaultPanel (a panel key of the portal, including panels the spec creates; set after the panels in the same batch). Always dry-run first and review plan.creates / updates / deactivates / unlisted. The format is on the Forge MCP docs page (search_docs "apply_spec").',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['spec'],
            properties: {
                spec: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['portal'],
                    properties: {
                        portal: PORTAL,
                        pages: { type: 'array', maxItems: 80, items: specPage },
                        panels: { type: 'array', maxItems: 20, items: specPanel },
                        menus: {
                            type: 'array',
                            maxItems: 10,
                            items: obj(
                                {
                                    key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,39}$' },
                                    name: { type: 'string', maxLength: 80 },
                                    items: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/item' } },
                                },
                                ['key', 'items']
                            ),
                        },
                        placements: {
                            type: 'array',
                            maxItems: 100,
                            items: { $ref: '#/$defs/placement' },
                            description: 'Portal-wide placements (the chrome, on every page)',
                        },
                    },
                },
            },
            $defs: { placement: specPlacement, item: specItem },
        },
        write: true,
        run: write('apply_spec'),
    },
];

/* ---------------- Local workspaces ---------------- */

TOOLS.push({
    name: 'workspace_pull',
    description:
        'Component workspaces: give app + components (and no portal) to pull components of one application (scoped, a global application or plain Global) into a component-only workspace (components/@<ns>/<key>/ only, no portal.mjs; status / check / push work the same and push into that app and update set; a new component is just a new folder with component.json + main.tsx; rpf dev shows the component stage, see dev_stage); in such a folder, workspace_pull with only workspace-level arguments re-syncs every tracked component. Portals: ' +
        'Bring a portal into a local workspace folder (<workspaces folder>/<name>/, the app-pack layout: portal.mjs, components/@<ns>/<key>/, themes/, assets/) plus its manifest forge.workspace.json (the base state of every record, committed) and the gitignored .forge/ (base snapshot). Read-only on the instance. Any portal of a scoped application, a global application or plain Global, React Portal-owned ones included (sp, crm…: their records belong to React Portal, so reconcile edits after upgrades; only the React Portal components the portal uses are pulled). The workspaces folder is the folder the server was started in (or the apps/ folder it is configured with). A new or empty folder is a fresh pull; a folder with files but no manifest is adopted (nothing overwritten: the instance becomes the base and the local differences are reported); a folder with a manifest is re-synced three-way (instance changes taken, local changes kept, conflicts left local with the instance copy in .forge/conflicts/ for workspace_resolve; records deleted on the instance are removed locally; records removed locally are restored unless keepRemoved). This re-pull is how a workspace catches up when the portal changed on the instance since its base (someone else, another agent, a seed): workspace_behind says whether it is behind; check: true shows what the re-pull would take and the conflicts it would leave, writing nothing. Every pull also refreshes the editor types (as workspace_types: tsconfig.json when missing, .forge/types, .forge/deps; reported as types).',
    inputSchema: obj(
        {
            portal: PORTAL,
            app: {
                type: 'string',
                maxLength: 100,
                description:
                    'Component workspaces (no portal): the owning application (never React Portal). ' +
                    APP_REF +
                    '. A global application or plain Global also needs updateSet (a named set) and a component namespace of its own (rpf init --component --namespace)',
            },
            components: {
                type: 'array',
                maxItems: 200,
                items: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,39}/[a-z][a-z0-9-]{0,79}$' },
                description: 'Component workspaces: component ids (<namespace>/<key>) of that app to add and pull',
            },
            name: {
                type: 'string',
                pattern: '^[a-z][a-z0-9-]{0,59}$',
                description:
                    'Folder name in the workspaces folder (default: the portal slug; required for a new component workspace)',
            },
            out: {
                type: 'string',
                maxLength: 500,
                description: 'Absolute folder path instead of <workspaces folder>/<name> (e.g. a scratch folder)',
            },
            updateSet: {
                type: 'string',
                maxLength: 200,
                description:
                    "The in-progress update set of the portal's app that pushes will write into (name or sys_id). Needed on the first pull unless the folder's portal.mjs names one. Global applications and plain Global: a named set (Default sets are not offered)",
            },
            namespace: {
                type: 'string',
                pattern: '^[a-z][a-z0-9_-]{0,39}$',
                description:
                    "A new workspace: the component namespace it records (forge.workspace.json namespace), which a bare key in scaffold_component takes. Give one for a global application or plain Global (no unique scope name); not a React Portal namespace (app, sn, global, …) or another app's scope name",
            },
            ignore: {
                type: 'array',
                maxItems: 200,
                items: { type: 'string', maxLength: 300 },
                description:
                    'Natural keys the workspace never pulls (kept in the manifest), e.g. "item:primary/More" (a menu item and its children)',
            },
            images: {
                type: 'array',
                maxItems: 100,
                items: { type: 'string', maxLength: 200 },
                description:
                    "db_image names of the portal's app to pull even though no file names them (kept in the manifest)",
            },
            mode: {
                type: 'string',
                enum: ['auto', 'fresh', 'adopt'],
                description: 'auto (default) picks fresh / adopt / resync from the folder; fresh and adopt insist',
            },
            keepRemoved: {
                type: 'boolean',
                description: 'Resync: leave records and files removed locally removed (default: restore them)',
            },
            check: {
                type: 'boolean',
                description:
                    'An existing workspace (out, name, or the portal slug folder): a dry run of the re-pull. Returns take (instance changes it takes, who and when), conflicts (changed on both sides: left local for workspace_resolve), restore and keptLocal; writes nothing',
            },
            git: {
                type: 'boolean',
                description:
                    "An existing workspace (out or name): fast-forward its git branch from the upstream (git pull --ff-only: teammates' commits) instead of pulling the instance. Refused when the branch diverged (rebase or merge with git). When workspace_behind shows both git and the instance behind, pull git first, then the instance, then push",
            },
            types: {
                type: 'boolean',
                description: 'false: skip the editor types refresh after the pull (default true; see workspace_types)',
            },
            deps: {
                type: 'boolean',
                description: 'false: refresh the editor types without the .forge/deps copies of imported records',
            },
        },
        []
    ),
    write: false,
    localWrite: true,
    run: (client, args) => workspacePull(client, args),
});

const WORKSPACE: Schema = {
    type: 'string',
    minLength: 1,
    maxLength: 500,
    description: 'The workspace: a folder name in the workspaces folder (e.g. "acme") or an absolute folder path',
};
const WS_KEYS: Schema = {
    type: 'array',
    minItems: 1,
    maxItems: 100,
    items: { type: 'string', minLength: 1, maxLength: 300 },
    description:
        'What to look at, as workspace_status names it: a unit key ("page:pipeline", "item:primary/Sell/Quotes", "placement:page:home/kpis", "criteria:page:home:can"), a file path ("components/@acme/quote/main.tsx"), a component, theme or image ("component:acme/quote", "theme:acme", "image:logo.svg"), or a folder',
};

TOOLS.push({
    name: 'workspace_status',
    description:
        'Three-way status of a local workspace (made by workspace_pull): every portal.mjs record and every file compared across local (the files), base (the instance at the last sync: forge.workspace.json + .forge/base/) and the instance now. Lists local changes (a push would write them), instance changes (a pull takes them; who and when), conflicts (both sides changed it differently: workspace_diff, then workspace_resolve), converged (both made the same change), instance renames (same sys_id, new key), hints (local renames that read as new + removed), files with merge conflict markers, and untracked files. Read-only: a metadata read of the instance, and component content only when a server hash moved (compile-only changes never show).',
    inputSchema: obj({ workspace: WORKSPACE }, ['workspace']),
    write: false,
    run: (client, args) => workspaceStatus(client, args),
});

TOOLS.push({
    name: 'workspace_behind',
    description:
        'Is a local workspace behind its instance? The cheap check to run before editing or pushing a workspace someone else may have changed on the instance (a teammate, another agent, a seed): one metadata read (no file content), compared with the base in forge.workspace.json. Also git: the workspace git branch against its upstream after a fetch (behind / ahead commits, incoming files; nothing when there is no remote). Returns behind (records the instance changed since the base: changed / new / deleted, who and when), ahead (records changed locally), collisions (changed on both sides: a re-pull leaves them as conflicts) and next. When behind > 0: workspace_pull { check: true } to see the re-pull, then workspace_pull to take the changes before you edit those records. Compiles never count; the re-pull plan is the exact list. Read-only.',
    inputSchema: obj({ workspace: WORKSPACE }, ['workspace']),
    write: false,
    run: (client, args) => workspaceBehind(client, args),
});

TOOLS.push({
    name: 'workspace_diff',
    description:
        'Show what changed in a workspace, per entry of workspace_status: unified diffs for files, field diffs for portal.mjs records (with moves). against: auto (default: the change behind the state; both sides for a conflict), base (local change: base → local), instance (instance change: base → instance), local-instance (local → instance: what a pull would bring; read backwards, what a push would write). Read-only.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            keys: WS_KEYS,
            against: { type: 'string', enum: ['auto', 'base', 'instance', 'local-instance'] },
        },
        ['workspace', 'keys']
    ),
    write: false,
    run: (client, args) => workspaceDiff(client, args),
});

TOOLS.push({
    name: 'workspace_resolve',
    description:
        "Settle workspace entries (usually conflicts) locally; never writes to the instance. take-instance: the local copy becomes the instance's (a local edit is discarded; a record deleted on the instance is removed locally). take-local: the local copy stays and the base moves to the instance, so the next push writes it over the instance (revision-checked against what was just read). merge: files through git merge-file (clean merges applied; overlapping hunks leave conflict markers to edit out, with the base and instance copies in .forge/conflicts/), portal.mjs records field by field (fields changed on one side combine; a field changed on both is returned as { base, local, instance } and nothing is applied: pick a side). Every resolved entry's base becomes the instance's state. Returns the status counts after.",
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            keys: WS_KEYS,
            action: { type: 'string', enum: ['take-instance', 'take-local', 'merge'] },
        },
        ['workspace', 'keys', 'action']
    ),
    write: false,
    localWrite: true,
    run: (client, args) => workspaceResolve(client, args),
});

TOOLS.push({
    name: 'workspace_rename',
    description:
        'Rename a record of a local workspace so a push updates the existing record (same sys_id) instead of creating a new one and leaving the old one. Local only (portal.mjs, the manifest; the instance is untouched until workspace_push). Structure: from / to are workspace_status keys of the same kind and parent: page:<route> (references follow: home, menu items, panel pages, view rules), variant:<route>#<key>, panel:<key> (menu items and default panels follow), menu:<key>, item:<menu>/…/<label>, placement:<owner>/<key> (a keyless legacy placement gets a key). Status then shows the rename as one local change. Components (component:<ns>/<key>): the instance fixes namespace and key after insert, so the folder is copied to the new key (a create on push), the workspace is pointed at it (portal.mjs component references, import specifiers in the workspace code) and the old component.json gets "active": false (a deactivation on push; nothing is deleted).',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            from: {
                type: 'string',
                minLength: 3,
                maxLength: 300,
                description: 'The current key, e.g. "page:pipeline"',
            },
            to: { type: 'string', minLength: 3, maxLength: 300, description: 'The new key, e.g. "page:deals"' },
        },
        ['workspace', 'from', 'to']
    ),
    write: false,
    localWrite: true,
    run: (_client, args) => workspaceRename(args),
});

TOOLS.push({
    name: 'workspace_check',
    description:
        "Everything a workspace_push would run into, in one report, without writing to the instance: the three-way status (conflicts, conflict markers), Prettier on every changed file, a lint of component code (compiler reserved names exports / module / require; responsive display variants that lose to later widget sheets), optional tsc (tsc: true; the workspace's editor config from workspace_types: tsconfig.json, the host's runtime and kit types, the .forge/deps copies; informational), the instance compiling every changed component with the new files (nothing saved; new components compile on push), and the push dry run itself (references, regions, counters, scope; its planHash can be pushed directly, the same as workspace_push { dryRun: true }). updateSet: true also checks that every record the portal needs (records, criteria links, components, source files, theme, images, plus builds, build assets and deps and the release) is captured in the workspace's update set (needs read access to sys_update_xml, normally admin). ok is true when nothing would stop a push or leave the set incomplete. When the dry run is refused, missingRefs lists the records that point at records the request doesn't create, each page with the unfinished .plans/ phases that mention its route (plannedIn): those are expected while a later phase still has to build the page. warnings (never part of ok) lists components created in the workspace that no .plans/ plan in progress or completed names in its Components table: add them to the plan with a reason, or reuse existing components.",
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            force: { type: 'boolean', description: 'Check the force push plan instead of the default one' },
            removeFiles: {
                type: 'array',
                maxItems: 50,
                items: { type: 'string', maxLength: 300 },
                description: 'As workspace_push removeFiles',
            },
            tsc: { type: 'boolean', description: 'Also run tsc --noEmit over the workspace components (slower)' },
            updateSet: {
                type: 'boolean',
                description: "Also check the update set's coverage of everything the portal needs",
            },
        },
        ['workspace']
    ),
    write: false,
    // A report only (readOnlyHint true): Prettier and the lint compare without rewriting, compiles save nothing. Its
    // only writes are rpf's own bookkeeping under .forge/ (last-plan.json, the tsc types), never workspace files.
    localWrite: false,
    run: (client, args) => workspaceCheck(client, args),
});

TOOLS.push({
    name: 'workspace_types',
    description:
        "Editor types for a local workspace (the same as `rpf types`; every workspace_pull does it too), so VS Code's TypeScript gives completions, hovers and go to definition on components:*, utilities:* and @portal/runtime imports, and workspace_check { tsc: true } type-checks with the same config. Writes tsconfig.json at the root only when the workspace has none (one line extending .forge/types/tsconfig.base.json; a tsconfig.json of the user's own is never changed: a warning names the extends line to add), .forge/types/ (the compiler options and paths, the host's portal-runtime.d.ts and host-kit.d.ts, the React types) and .forge/deps/<@ns>/<key>/ (read-only copies of the records the components import but the workspace doesn't hold, two import hops, read with the component source read). Read-only on the instance. check: true reports what is stale and writes nothing. Agents read other records with read_component_source and lookup_api; this is for the editor.",
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            deps: {
                type: 'boolean',
                description: 'false: local types only (no instance call; .forge/deps left as it is). Default true',
            },
            tsconfig: {
                type: 'boolean',
                description:
                    "true: write tsconfig.json even if an earlier init skipped it; false: don't write it (remembered). Never overwrites the user's own",
            },
            check: { type: 'boolean', description: 'Report whether the types are current; write nothing' },
        },
        ['workspace']
    ),
    write: false,
    // Writes rpf's editor files (tsconfig.json when missing, .forge/types, .forge/deps), never component files.
    localWrite: true,
    run: (client, args) => workspaceTypes(client, args),
});

/** Every write tool gets dryRun in its schema; the instance writes (not switch_app) also take app. */
for (const t of TOOLS) {
    if (!t.write) continue;
    const props = (t.inputSchema.properties || {}) as Record<string, Schema>;
    props.dryRun = {
        type: 'boolean',
        description: 'Validate everything on the instance and return exactly what would change, without writing.',
    };
    // create_portal declares its own app (with updateSet the create switches for its request only).
    if (t.name !== 'switch_app' && !props.app)
        props.app = {
            type: 'string',
            maxLength: 100,
            description:
                'The application this write is meant for. ' +
                APP_REF +
                ". The instance refuses it (wrong_scope) unless that app is the user's current application, so nothing lands in whatever app the picker happens to be on; a global application or plain Global also needs a named update set of it current (needs_app_update_set: switch_app with updateSet). Default: the current application. Records keep their own app: editing one needs its app to be current (switch_app).",
        };
    t.inputSchema.properties = props;
}

/* workspace_push: an instance write with its own dryRun (no `app`: the workspace names its app and set). */
TOOLS.push({
    name: 'workspace_push',
    description:
        "Write a local workspace's changes to the instance. Always two steps: dryRun: true returns the instance's own plan per chunk (creates, updates from/to, deactivations, source file deletions, compiles, the reprocess) and a planHash; then the same call with planHash writes exactly that plan, refused if the files or any planned record changed since. Writes run in the portal's application and the workspace's update set (switched, verified and restored per request); builds, instance CSS and the release are written in the same set. Default push: refused while conflicts, conflict markers or records without a known base are open; instance changes are left alone (workspace_pull takes them). force: true makes the instance match the files: instance changes and conflicts are overwritten (the dry run lists each one with who changed it and when; the overwritten values are kept in .forge/overwritten/). Never deletes records: records removed from the files are reported (active: false deactivates); source files only when listed in removeFiles; criteria links follow the file. After the push the base moves to the instance and status should be clean.",
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            dryRun: { type: 'boolean', description: 'Plan only (default when no planHash is given)' },
            planHash: {
                type: 'string',
                maxLength: 64,
                description: 'The planHash of the dry run to execute (required for a real push)',
            },
            force: {
                type: 'boolean',
                description:
                    'Make the instance match the files, overwriting instance-side changes and conflicts (never deletes). The real run needs the same flag as its dry run',
            },
            removeFiles: {
                type: 'array',
                maxItems: 50,
                items: { type: 'string', maxLength: 300 },
                description:
                    'Extra component source files removed locally to delete on the instance too (paths like "components/@ns/key/old.ts" or file:<ns>/<key>:<path>)',
            },
            reprocess: {
                type: 'boolean',
                description:
                    'Finish an interrupted push: compile what it left and reprocess, even with nothing to write',
            },
        },
        ['workspace']
    ),
    write: true,
    run: (client, args) => workspacePush(client, args),
});

/* ---------------- The knowledge layer: orientation, examples, scaffolding (.plans/forge-portal-builder.md B1) ---------------- */

/**
 * The workspace a knowledge tool works on: the given one, else the workspace the server was started in (Claude Code
 * starts `rpf mcp` in the project folder), else none.
 * @param arg the `workspace` argument
 * @returns the folder, or '' when there's none
 */
function knowledgeWorkspace(arg: unknown): string {
    if (arg) return workspaceDir(String(arg));
    return findWorkspace(process.cwd()) || '';
}

TOOLS.push({
    name: 'orientation',
    description:
        'Call this first, before working in a React Portal workspace: the hard rules, the workspace (kind, portal, app, update set, pages, local components), the instance (React Portal version, Forge API level, features, your capabilities), the component anatomy card (files, component.json fields incl. serverMode vs the record field server_mode, server.js, useServer, imports, previewing on the stage), the examples index, a catalog summary (instance counts, key React Portal pieces per area, the host kit modules) and a reading list of doc paths by intent. topic expands one block in full (rules, workspace, instance, anatomy, examples, catalog, patterns, recipes, reading). Read-only; works without an instance (the bundled blocks still come back).',
    inputSchema: obj({
        topic: { type: 'string', enum: [...ORIENT_TOPICS], description: 'Expand one block in full' },
        workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
    }),
    write: false,
    offline: true,
    run: async (client, args) => {
        const dir = knowledgeWorkspace(args.workspace);
        const or = await orient({
            rpfVersion: toolHost.rpfVersion,
            dir,
            client: toolHost.instanceConfigured ? client : null,
            surface: toolHost.forge ? 'forge' : 'mcp',
        });
        return { reactPortal: or.reactPortal, workspace: dir || null, text: renderOrientation(or, args.topic) };
    },
});

TOOLS.push({
    name: 'examples',
    description:
        "rpf's examples: small, complete, original React Portal setups in the exact workspace file formats (a widget whose server.js reads the user with useServer and a pending state, widget options, a primitive + utility imported by a widget, a header-slot widget, a bespoke layout with regions and side panels, list and record pages in portal.mjs, a side panel, a theme, a component workspace). No id: the list with what each teaches. id: its README and file list. id + file: that file's text. Start a component from one with scaffold_component { from }. Read-only, local.",
    inputSchema: obj({
        id: { type: 'string', maxLength: 80, description: 'An example id (from the list)' },
        file: { type: 'string', maxLength: 300, description: 'One file of the example (a path from its file list)' },
    }),
    write: false,
    offline: true,
    run: async (_client, args) => {
        if (!args.id)
            return {
                examples: listExamples().map((e) => ({
                    id: e.id,
                    title: e.title,
                    teaches: e.teaches,
                    kind: e.kind,
                    requires: e.requires,
                    scaffoldFrom: !!e.main,
                })),
            };
        const e = findExample(String(args.id));
        if (!e)
            throw new Error(
                `No example "${args.id}": ${listExamples()
                    .map((x) => x.id)
                    .join(', ')}`
            );
        if (args.file) {
            const text = readExampleFile(e.id, String(args.file));
            if (text === null) throw new Error(`No file "${args.file}" in ${e.id}: ${e.files.join(', ')}`);
            return { id: e.id, file: args.file, text };
        }
        return { example: e, readme: readExampleFile(e.id, 'README.md') || '' };
    },
});

TOOLS.push({
    name: 'scaffold_component',
    description:
        'Create a new component in a local workspace with every file its kind needs, never from a blank file. widget: main.tsx (useServer with a pending state), server.js (a commented IIFE: input, data, options, $sp.getParameter, GlideRecordSecure), options.schema.json, styles.css and component.json with placeable and serverMode "on-demand" (switch to "on-load" when the first render needs the data; a widget keeps server.js and serverMode even when unused: leave the stub, never delete it); layout: regions, <Region>, <SidePanelRegion>, CSS-only options; block: useBlock + <Region>; primitive: named exports + a preview default; utility: a named hook. from: start from an example instead (examples lists them; e.g. widget-server-user, layout-regions). In a component workspace the component joins the tracked list; preview it on the stage (dev_stage) and run workspace_check. Local files only, never overwrites (an existing folder is refused); nothing reaches the instance until a push.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            id: {
                type: 'string',
                pattern: '^@?([a-z][a-z0-9_-]{0,39}/)?[a-z][a-z0-9-]{0,79}$',
                description:
                    "The component id <namespace>/<key> (e.g. x_acme_hr/greeting); a bare key takes the workspace app's namespace",
            },
            kind: { type: 'string', enum: [...KINDS], description: 'Default widget; ignored with from' },
            name: { type: 'string', maxLength: 100, description: 'Display name (default: from the key)' },
            description: { type: 'string', maxLength: 500 },
            from: { type: 'string', maxLength: 80, description: 'An example id to start from (see examples)' },
        },
        ['workspace', 'id']
    ),
    write: false,
    localWrite: true,
    offline: true,
    run: async (_client, args) => {
        const dir = workspaceDir(String(args.workspace));
        if (!existsSync(join(dir, 'forge.workspace.json')))
            throw new Error(`${args.workspace} is not a workspace (no forge.workspace.json)`);
        const scope = workspaceAppScope(dir);
        const id = resolveNewComponentId(String(args.id), scope, workspaceNamespace(dir));
        if (id.problem) throw new Error(id.problem);
        const r = await scaffoldComponent(dir, {
            id: id.uid,
            kind: args.kind,
            name: args.name,
            description: args.description,
            from: args.from,
            reactPortal: workspaceReactPortal(dir),
        });
        return { ...r, ...(id.warning ? { warning: id.warning } : {}) };
    },
});

/* ---------------- Discovery: data, patterns, catalog (.plans/forge-portal-builder.md B3) ---------------- */

/*
 * Read-only lookups as the signed-in user (§3.5, §4.2, §5.2). The data tools answer through the Forge API's
 * discovery routes (GlideRecordSecure, every query term validated) on React Portal 1.74+ and fall back to the
 * platform REST APIs on older instances (marked); data_stats, data_graphql and data_table_api always use the platform
 * APIs. Caps everywhere, sensitive fields never returned, record values only while the instance's sample policy
 * (x_312987_portal.forge.record_samples) allows them. The logic lives in forge-core/discover, shared with the CLI.
 */

const ENCODED_QUERY: Schema = {
    type: 'string',
    maxLength: 4000,
    description:
        'Encoded query, e.g. "active=true^priority<=2^ORDERBYDESCsys_updated_on" (javascript: values are refused)',
};
const FIELDS: Schema = {
    type: 'array',
    maxItems: 30,
    items: { type: 'string', pattern: '^[a-z0-9_.]{1,120}$' },
    description: 'Field paths (dot-walks allowed). Default: sys_id, the display field and common ones the table has',
};
const DISPLAY_VALUE: Schema = {
    description:
        'false: raw values (default for data_query), true: display values (default for data_sample), "all": both',
    anyOf: [{ type: 'boolean' }, { type: 'string', enum: ['all'] }],
};

TOOLS.push({
    name: 'data_find_tables',
    description:
        'Find ServiceNow tables by words in their name or label that YOU can read (e.g. "hr case" → sn_hr_core_case): name, label, extends chain, scope. scope / extends narrow the search (extends: "task" for task tables). At most 25. On instances before React Portal 1.74 it falls back to reading sys_db_object (admins only), marked source: table-api.',
    inputSchema: obj(
        {
            query: { type: 'string', minLength: 1, maxLength: 100 },
            scope: { type: 'string', maxLength: 100, description: 'Only tables of this application scope' },
            extends: { ...TABLE, description: 'Only tables that extend this one (and the table itself)' },
            limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
        ['query']
    ),
    write: false,
    run: (c, a) => findTables(c, { query: String(a.query), scope: a.scope, extends: a.extends, limit: a.limit }),
});

TOOLS.push({
    name: 'data_relations',
    description:
        'How other tables point at a table: inbound reference fields on tables you can read (via: the parent table the field references, e.g. task), many-to-many tables and the related lists of its default form view. Useful for record pages (which related lists to show) and for joins in server.js. Needs React Portal 1.74+.',
    inputSchema: obj({ table: TABLE, limit: { type: 'integer', minimum: 1, maximum: 50 } }, ['table']),
    write: false,
    run: (c, a) => dataRelations(c, { table: String(a.table), limit: a.limit }),
});

TOOLS.push({
    name: 'data_query',
    description:
        'Run an encoded query on a table as YOU, read-only, through the platform Table API exactly like `now-sdk query` (so tables of other scopes, such as HR, answer as they do for you): { count, rows (at most 20, record values only while the instance allows samples), invalidTerms, appliedQuery, nextOffset, sensitiveFields, journalFields, hiddenFields, source }. Every term is checked against the dictionary (dot-walks too): the platform silently drops a condition on a field that does not exist, so a list filter that "works" may return everything; invalidTerms names them and appliedQuery is what really ran. Check every fixedQuery / query option and server.js query with it before using it. count is X-Total-Count, counted before ACLs (countApproximate when the page came back short). Passwords, encrypted and journal values are never returned. When the Table API refuses you (no REST access, an OAuth scope) React Portal\'s /data/query answers instead (source: forge-api). A table you can read may still refuse a server.js running in another app\'s scope: plan_check_file warns (query_scope_access).',
    inputSchema: obj(
        {
            table: TABLE,
            query: ENCODED_QUERY,
            fields: FIELDS,
            orderBy: { type: 'string', pattern: '^-?[a-z0-9_.]{1,120}$', description: 'field or -field (descending)' },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
            displayValue: DISPLAY_VALUE,
        },
        ['table']
    ),
    write: false,
    run: (c, a) => dataQuery(c, a),
});

TOOLS.push({
    name: 'data_sample',
    description:
        'A few records of a table (at most 5, display values by default), as YOU see them through the Table API: data_query in sample mode, so the same checks, caps and sample policy apply. For a feel of real values (state labels, reference names) before choosing columns or writing a renderer.',
    inputSchema: obj(
        {
            table: TABLE,
            query: ENCODED_QUERY,
            fields: FIELDS,
            limit: { type: 'integer', minimum: 1, maximum: 5 },
            displayValue: DISPLAY_VALUE,
        },
        ['table']
    ),
    write: false,
    run: (c, a) => dataQuery(c, a, true),
});

TOOLS.push({
    name: 'data_stats',
    description:
        'Counts from the platform Aggregate API as YOU: the total for an encoded query, or the count per value of groupBy (largest first, at most 50 groups; label is the display value). Cheap: prefer it over rows when you only need numbers (dashboards, badge counts). While record samples are off, group values are withheld.',
    inputSchema: obj(
        {
            table: TABLE,
            query: ENCODED_QUERY,
            groupBy: {
                type: 'string',
                pattern: '^[a-z0-9_.]{1,120}$',
                description: 'A field to group by (e.g. state)',
            },
        },
        ['table']
    ),
    write: false,
    run: (c, a) => dataStats(c, { table: String(a.table), query: a.query, groupBy: a.groupBy }),
});

TOOLS.push({
    name: 'data_graphql',
    description:
        "Run a GraphQL QUERY against the platform's GraphQL API (/api/now/graphql) as YOU, e.g. to test the one-request composition a component will use (utilities:app/graphql). Mutations and subscriptions are refused before anything is sent. The result is trimmed (24 KB); while record samples are off only its shape comes back.",
    inputSchema: obj(
        {
            query: { type: 'string', minLength: 1, maxLength: 20000 },
            variables: { type: 'object', description: 'The query variables' },
        },
        ['query']
    ),
    write: false,
    run: (c, a) => dataGraphql(c, { query: String(a.query), variables: a.variables }),
});

TOOLS.push({
    name: 'data_table_api',
    description:
        "Read rows exactly as a component's useTableQuery would get them from the platform Table API (raw values by default), as YOU: at most 20 rows, strings cut at 200 characters, password / encrypted / journal fields left out, the sample policy applied. No term validation and no fallback (data_query reads the same API and validates every term).",
    inputSchema: obj(
        {
            table: TABLE,
            query: ENCODED_QUERY,
            fields: FIELDS,
            limit: { type: 'integer', minimum: 1, maximum: 20 },
            displayValue: DISPLAY_VALUE,
        },
        ['table']
    ),
    write: false,
    run: (c, a) => dataTableApi(c, a),
});

TOOLS.push({
    name: 'find_pattern',
    description:
        'Before you create a component or a page: how the portals already build it. Searches the instance\'s patterns collection (and the workspace\'s patterns/) for what you are building (intent, e.g. "my hr cases", "catalog item page", "header with search") and returns the best patterns: id, title, why it matched, the primitives to reuse, the data source, real example pages (portal + page) and the first pitfalls. Then show_example { pattern } opens the example live; read_doc pat/<id> has the whole pattern. area narrows it (lists, records, shell, layout, home, catalog, knowledge, work, insight, people, docs, data).',
    inputSchema: obj(
        {
            intent: { type: 'string', minLength: 2, maxLength: 200, description: 'What you are building, in words' },
            area: { type: 'string', maxLength: 40 },
            limit: { type: 'integer', minimum: 1, maximum: 8 },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['intent']
    ),
    write: false,
    run: (c, a) =>
        findPatterns(c, {
            intent: String(a.intent),
            area: a.area,
            limit: a.limit,
            dir: knowledgeWorkspace(a.workspace),
        }),
});

TOOLS.push({
    name: 'show_example',
    description:
        "Open a pattern's example page live (or any page: page \"portal:route\"): its layout and layout options, regions, every placement in order with its component and FULL options, the portal-wide chrome, and each component's one-line summary, option keys and how code uses it. Copy the placements and options instead of inventing them; read_component_source <id> shows a component's code.",
    inputSchema: obj({
        pattern: { type: 'string', maxLength: 80, description: 'A pattern id (from find_pattern): its first example' },
        portal: { type: 'string', maxLength: 60, description: 'A portal slug (with page)' },
        page: {
            type: 'string',
            maxLength: 200,
            description: 'A page as "portal:route" or a route (with portal); with pattern, picks that example',
        },
        workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
    }),
    write: false,
    run: (c, a) =>
        showExample(c, { pattern: a.pattern, portal: a.portal, page: a.page, dir: knowledgeWorkspace(a.workspace) }),
});

TOOLS.push({
    name: 'search_catalog',
    description:
        'Search everything you can reuse, by meaning: the host kit (components:button, components:dialog …) and every component record (widgets, primitives, blocks, layouts, utilities), ranked over names, exports, props, option keys, areas and summaries with synonyms ("modal" finds components:dialog, "grid of records" finds app/data-table, "kanban" finds boards; React Portal 1.90+ sends its own synonym list, the one the Studio Library searches with). Each hit says how code uses it (import specifier or placed), its exports and option keys, and how often it is placed. Cached per instance version; refresh: true refetches. kind: host-kit or a component kind; area: e.g. lists, forms, dialogs.',
    inputSchema: obj(
        {
            query: { type: 'string', minLength: 1, maxLength: 200 },
            kind: { type: 'string', enum: ['host-kit', 'widget', 'primitive', 'block', 'layout', 'utility'] },
            area: { type: 'string', maxLength: 60 },
            limit: { type: 'integer', minimum: 1, maximum: 30 },
            refresh: { type: 'boolean', description: 'Refetch the catalog instead of using the cache' },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['query']
    ),
    write: false,
    run: (c, a) =>
        searchCatalogLive(c, {
            query: String(a.query),
            kind: a.kind,
            area: a.area,
            limit: a.limit,
            refresh: !!a.refresh,
            dir: knowledgeWorkspace(a.workspace),
        }),
});

TOOLS.push({
    name: 'where_used',
    description:
        "Where a component is placed, as real examples of its options: portal, page (or panel / variant / portal-wide), region, order and the placement's options. On instances before React Portal 1.74: the workspace's portal.mjs is searched instead (source: workspace).",
    inputSchema: obj(
        {
            component: COMPONENT,
            portal: { type: 'string', maxLength: 60, description: 'Only this portal (slug)' },
            limit: { type: 'integer', minimum: 1, maximum: 50 },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['component']
    ),
    write: false,
    run: (c, a) =>
        whereUsed(c, {
            component: String(a.component),
            portal: a.portal,
            limit: a.limit,
            dir: knowledgeWorkspace(a.workspace),
        }),
});

TOOLS.push({
    name: 'plan_check_file',
    description: `Check a plan file (.plans/<slug>.md) the way Forge does before the user approves it: every Pages row names a pattern id find_pattern knows or \`new: <reason of 8+ words>\`, every new component has a kind, a reason and what it starts from, every encoded query is run through data_query (read-only, as you) and has no invalid terms, every parity item names a reference in references/index.json and a width, phase and item ids are unique. Also: ticked parity items need a recorded check with evidence (errors); warnings for a checklist below its size (two items per page up to 12) or without a phone width, dark mode or look items, generic or unrelated queries (active=true on a "my" page), a page's Data written as prose, a query fenced across scopes (query_scope_fenced: keep it in the table), and components created in the workspace that a plan in progress or completed doesn't list (component_not_in_plan). Returns the problems (errors block approval) by line. Without the instance, pattern ids and queries become warnings. CLI: rpf plan check <file>. ${PLAN_FORMAT}`,
    inputSchema: obj(
        {
            path: {
                type: 'string',
                minLength: 1,
                maxLength: 300,
                description: 'The plan file, e.g. .plans/hr-portal.md',
            },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['path']
    ),
    write: false,
    offline: true,
    run: async (client, a) => {
        const dir = knowledgeWorkspace(a.workspace) || process.cwd();
        return checkPlanFile(String(a.path), { dir, client: toolHost.instanceConfigured ? client : null });
    },
});

/* ---------------- References (.plans/forge-portal-builder.md §7, B5) ---------------- */

/**
 * A reference id argument.
 */
const REF_ID_ARG: Schema = {
    type: 'string',
    pattern: '^[a-z0-9][a-z0-9-]{0,63}$',
    description: 'A reference id from ref_list (e.g. "esc-home")',
};

/**
 * The folders ref_add may copy from: the workspace, and Forge's attachment store for the project (FORGE_ATTACHMENTS_DIR,
 * set by Forge for its rpf children). Outside Forge (Claude Code with rpf mcp) any readable file may be added: the
 * client has file access of its own there.
 * @param ws the workspace folder
 * @param p the path the agent gave
 * @returns the absolute real path
 */
function refSourcePath(ws: string, p: string): string {
    const abs = isAbsolute(p) ? p : join(ws, p);
    if (!existsSync(abs)) throw new RefError('not_found', `${p} not found`);
    const real = realpathSync.native(abs);
    // Forge sets FORGE_ATTACHMENTS_DIR for its rpf children (both connection kinds).
    if (!toolHost.forge && !process.env.FORGE_ATTACHMENTS_DIR) return real;
    const roots = [ws, process.env.FORGE_ATTACHMENTS_DIR || ''].filter(Boolean).map((r) => {
        try {
            return realpathSync.native(r);
        } catch {
            return r;
        }
    });
    const within = (root: string) => {
        const rel = relative(root, real);
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    };
    if (!roots.some(within))
        throw new RefError('bad_path', `${p} is outside the workspace and this project's chat attachments`);
    return real;
}

/** The workspace a reference tool works on, or an error naming how to give one. */
function refWorkspace(arg: unknown): string {
    const dir = knowledgeWorkspace(arg);
    if (!dir) throw new RefError('no_workspace', 'References live in a workspace: pass workspace, or run in one');
    return dir;
}

TOOLS.push({
    name: 'ref_list',
    description:
        "The workspace's design references (references/index.json): id, title, kind (image, url capture, instance capture, linked source folder), files, license and the cached image description. study-only references are for matching the look and behavior: write your own code, never paste their source. Read one with ref_read, look at an image with ref_view. Read-only, local. CLI: rpf refs list.",
    inputSchema: obj({
        workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
    }),
    write: false,
    offline: true,
    run: async (_c, a) => {
        const dir = refWorkspace(a.workspace);
        const refs = listRefs(dir).map((r) => ({
            id: r.id,
            title: r.title,
            kind: r.kind,
            license: r.license,
            files: r.files,
            ...(r.source.url ? { url: r.source.url } : {}),
            ...(r.source.path ? { linkedFolder: r.source.path } : {}),
            ...(r.widths ? { widths: r.widths, modes: r.modes } : {}),
            ...(r.description ? { description: r.description } : {}),
            ...(r.notes ? { notes: r.notes } : {}),
            ...(r.tags.length ? { tags: r.tags } : {}),
        }));
        return {
            refs,
            ...(refs.some((r) => r.license === 'study-only') ? { rule: licenseNote('study-only') } : {}),
        };
    },
});

TOOLS.push({
    name: 'ref_read',
    description:
        "Read a reference: no path lists its files (a linked source folder's tree, read-only); a text file (source, dom.html with scripts removed, styles.json with the computed styles of header, nav, headings, buttons, links, cards and inputs, notes) comes back with line paging (from / to, up to 2000 lines). Images: ref_view. Paths stay inside the reference (no .., no symlink escape). Respect the license: study-only means quote identifiers and measurements only. CLI: rpf refs show <id> [file].",
    inputSchema: obj(
        {
            id: REF_ID_ARG,
            path: { type: 'string', maxLength: 500, description: 'A file or folder inside the reference' },
            from: { type: 'integer', minimum: 1, description: 'First line (1-based)' },
            to: { type: 'integer', minimum: 1, description: 'Last line' },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['id']
    ),
    write: false,
    offline: true,
    run: async (_c, a) => {
        const r = readRefFile(refWorkspace(a.workspace), String(a.id), { path: a.path, from: a.from, to: a.to });
        return { ...r, rule: licenseNote(r.license) };
    },
});

/**
 * The arguments of the tools whose result carries an image for the model (screenshots, compare composites, reference
 * images). Images are billed by pixel size, so the model's copy is at most MODEL_IMAGE_MAX_WIDTH wide unless asked for
 * more; files on disk keep full resolution. Forge pins imageFormat per provider (png where WebP isn't accepted).
 */
const IMAGE_ARGS: Record<string, Schema> = {
    fullResolution: {
        type: 'boolean',
        description: `Send the image at full resolution instead of at most ${MODEL_IMAGE_MAX_WIDTH} px wide: only when you need fine detail (an image costs about width × height / 750 tokens)`,
    },
    maxWidth: {
        type: 'integer',
        minimum: 256,
        maximum: 8192,
        description: `The widest image to send (default ${MODEL_IMAGE_MAX_WIDTH}; never upscaled)`,
    },
    imageFormat: {
        type: 'string',
        enum: ['webp', 'png'],
        description: 'How the image is encoded (default webp; png for clients that can’t read WebP)',
    },
};

/**
 * A tool result with the model's copy of an image (the server turns `image` into an image content block): shrunk to
 * the call's width (aspect kept, never upscaled) and encoded as the call asks; WebP is encoded in a page of the agent
 * browser when one is at hand, else the image goes as PNG. A shrunk image says so (`imageSize`), since boxes in the
 * result are in full-size pixels.
 * @param data the result's other fields
 * @param image the full-size image (base64 or bytes) and its type
 * @param args the call's arguments (fullResolution, maxWidth, imageFormat)
 * @param page a browser page for encoding, if any
 */
async function withModelImage(
    data: Record<string, unknown>,
    image: { data: string | Uint8Array; mimeType?: string },
    args: any,
    page: { evaluate(expression: string, timeoutMs?: number): Promise<any> } | null
): Promise<Record<string, unknown>> {
    const img = await modelImage(image, {
        maxWidth: modelImageMaxWidth(args || {}),
        format: modelImageFormat(args?.imageFormat),
        encoder: page ? pageImageEncoder(page) : null,
    });
    const shrunk = img.width !== img.sourceWidth || img.height !== img.sourceHeight;
    return {
        ...data,
        ...(shrunk
            ? { imageSize: `${img.width}×${img.height}, scaled from ${img.sourceWidth}×${img.sourceHeight}` }
            : {}),
        image: { mimeType: img.mimeType, data: img.data },
    };
}

TOOLS.push({
    name: 'ref_view',
    description:
        'Look at a reference image (default: its main image, the widest light capture): the image, plus its cached description when one was made (models without vision get the description; Forge makes one with a vision helper model the first time). CLI: rpf refs show <id> <file>.',
    inputSchema: obj(
        {
            id: REF_ID_ARG,
            file: { type: 'string', maxLength: 300, description: 'An image of the reference (e.g. "390-dark.png")' },
            ...IMAGE_ARGS,
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['id']
    ),
    write: false,
    offline: true,
    run: async (_c, a) => {
        const dir = refWorkspace(a.workspace);
        const v = viewRef(dir, String(a.id), a.file ? String(a.file) : undefined);
        // WebP needs a canvas: an open agent page, else a blank page in a browser already at hand (Forge's attached
        // agent browser); never a new browser for this.
        const page = await imageEncoderPage(dir, process.env.FORGE_DEV_ATTACH || undefined).catch(() => null);
        return withModelImage(
            {
                id: v.id,
                file: v.file,
                bytes: v.bytes,
                license: v.license,
                ...(v.description ? { description: v.description } : {}),
            },
            { data: v.base64, mimeType: v.mimeType },
            a,
            page
        );
    },
});

TOOLS.push({
    name: 'ref_add',
    description:
        'Keep files as a reference (references/<id>/ with ref.json): images the user attached in chat (their saved path), or files of the workspace. Copies, never moves; the license starts as study-only unless the user said the material is their own. into adds to an existing reference. Local only. CLI: rpf refs add <files…>.',
    inputSchema: obj(
        {
            files: {
                type: 'array',
                minItems: 1,
                maxItems: 50,
                items: { type: 'string', minLength: 1, maxLength: 1000 },
                description: "Paths of the files (a chat attachment's saved path, or a workspace path)",
            },
            title: { type: 'string', maxLength: 120 },
            id: { type: 'string', maxLength: 64, description: 'A wanted id (made unique)' },
            into: { ...REF_ID_ARG, description: 'Add to this existing reference' },
            license: { type: 'string', enum: [...REF_LICENSES] },
            notes: { type: 'string', maxLength: 4000, description: 'What to match from it' },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['files']
    ),
    write: false,
    localWrite: true,
    offline: true,
    run: async (_c, a) => {
        const dir = refWorkspace(a.workspace);
        const files = (a.files as string[]).map((p) => {
            const path = refSourcePath(dir, p);
            // Chat attachments are stored as <id>.<ext>; their real name is in the meta file beside them.
            let name = path.split(/[\\/]/).pop() || 'file';
            try {
                const meta = JSON.parse(readFileSync(path.replace(/\.[^.\\/]+$/, '') + '.json', 'utf8'));
                if (meta && typeof meta.name === 'string') name = meta.name;
            } catch {
                // not an attachment
            }
            return { name, path };
        });
        const r = addFiles(dir, {
            files,
            title: a.title,
            id: a.id,
            into: a.into,
            license: a.license,
            notes: a.notes,
        });
        return { ref: { id: r.id, title: r.title, kind: r.kind, files: r.files, license: r.license } };
    },
});

TOOLS.push({
    name: 'ref_capture',
    description:
        "Capture a web page as a reference with the capture browser (its own headless profile and a fresh context per capture: no cookies of the user or the instance): a screenshot per width and mode (prefers-color-scheme), the rendered DOM with scripts removed (dom.html) and the computed styles of landmark elements (styles.json). instance: true captures a page of this workspace's instance (url a path like /esc) with a read-only UI session minted from the profile, as rpf dev does; OAuth and API-key profiles can't and say so. An error page (HTTP 4xx/5xx, or a Page not found or 404 title or heading) fails the capture instead of being saved; a path that looks like a Windows path (Git Bash turned /esc into C:/Program Files/Git/esc) is refused. In Forge an external URL needs the user's approval each time. Local files only (references/<id>/). CLI: rpf refs capture <url>.",
    inputSchema: obj(
        {
            url: {
                type: 'string',
                minLength: 1,
                maxLength: 2000,
                description: 'An http(s) URL; with instance, a path on the instance ("/esc") or a URL on its host',
            },
            widths: {
                type: 'array',
                minItems: 1,
                maxItems: 4,
                items: { type: 'integer', minimum: 320, maximum: 2560 },
                description: 'CSS widths (default [1440, 390])',
            },
            modes: {
                type: 'array',
                minItems: 1,
                maxItems: 2,
                items: { type: 'string', enum: ['light', 'dark'] },
                description: 'Color schemes (default ["light"])',
            },
            instance: {
                type: 'boolean',
                description: "A page of the workspace's instance, with the profile's UI session",
            },
            id: {
                type: 'string',
                maxLength: 64,
                description: 'A wanted id; an existing capture with this id is captured again',
            },
            title: { type: 'string', maxLength: 120 },
            fullPage: {
                type: 'boolean',
                description:
                    'The whole page, also when it scrolls inside a container (app shells such as /esc). Default: the viewport plus what the document itself scrolls',
            },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['url']
    ),
    write: false,
    localWrite: true,
    offline: true,
    run: async (client, a) => {
        const dir = refWorkspace(a.workspace);
        const r = await captureReference(
            dir,
            {
                url: String(a.url),
                widths: a.widths,
                modes: a.modes,
                instance: !!a.instance,
                id: a.id,
                title: a.title,
                fullPage: !!a.fullPage,
            },
            { client: a.instance && toolHost.instanceConfigured ? client : null }
        );
        return {
            ref: { id: r.id, title: r.title, kind: r.kind, files: r.files, license: r.license, url: r.source.url },
            next: `ref_view { id: "${r.id}" } to look at it; ref_read { id: "${r.id}", path: "styles.json" } for measurements.`,
        };
    },
});

/* ---------------- rpf dev: agent browser control (D7) ---------------- */

/**
 * The workspace's running `rpf dev` server, driven in a browser rpf controls: a visible window the user can watch
 * by default (FORGE_DEV_HEADLESS=1 for none, FORGE_DEV_ATTACH=<http://127.0.0.1:port> to use a running browser).
 * One browser per workspace, kept between calls, with one page per page key: parallel agents each drive their own
 * page (.plans/forge-portal-builder.md §8.3). The key is the call's `page`, else FORGE_DEV_PAGE_KEY (one per MCP
 * session, for a host that starts an MCP server per agent), else the default page. The page enters READ-ONLY (rpf
 * refuses its writes: Table API writes, server actions other than initialize / get), so none of these tools changes
 * instance data.
 */
const devPage = (args: any) =>
    agentPage(workspaceDir(String(args.workspace)), {
        headless: process.env.FORGE_DEV_HEADLESS === '1',
        attach: process.env.FORGE_DEV_ATTACH || undefined,
        pageKey: typeof args.page === 'string' && args.page ? args.page : process.env.FORGE_DEV_PAGE_KEY || '',
    });

/** The page key argument of the dev_* page tools: each parallel agent drives its own page of the one browser. */
const PAGE_KEY: Schema = {
    type: 'string',
    maxLength: 120,
    description:
        "Which page of the agent browser to drive (default: the main page). Parallel agents each pass their own key (e.g. their name) so they don't navigate each other's page; Forge pins it for its sub-agents.",
};

const SELECTOR: Schema = {
    type: 'string',
    minLength: 1,
    maxLength: 500,
    description:
        'An element: a ref from the latest dev_snapshot ("@e12"; the surest way, also inside iframes), a CSS selector (it pierces the portal shadow roots), "text=<visible text>" or "role=<role>[name=<accessible name>]"',
};

/**
 * A dev page report as dev_open / dev_act return it by default: the server-call log as counts plus the failed
 * calls, the record watch as its connection and a channel count plus channels that aren't subscribed. The full
 * lists (dozens of base64 channel names, every successful call) were most of a dev_open result and rarely read;
 * `verbose: true` or dev_inspect returns them.
 * @param report the page report (url, title, idle, problems, console, serverLog, amb…)
 * @returns a copy with serverLog and amb summarized
 */
export function compactReport(report: any): any {
    if (!report || typeof report !== 'object') return report;
    const out: any = { ...report };
    if (out.amb && typeof out.amb === 'object' && Array.isArray(out.amb.channels)) {
        const channels: any[] = out.amb.channels;
        const odd = channels.filter((c) => c?.status !== 'subscribed');
        out.amb = {
            connection: out.amb.state?.connection,
            channels: channels.length,
            ...(odd.length ? { notSubscribed: odd.map((c) => ({ channel: c.channel, status: c.status })) } : {}),
        };
    }
    if (Array.isArray(out.serverLog)) {
        // A 200 initialize batch can still carry failed instances (`failed`): those count as failures too.
        const failed = out.serverLog.filter(
            (e: any) => !(Number(e?.status) >= 200 && Number(e?.status) < 400) || Number(e?.failed) > 0
        );
        const kinds: Record<string, number> = {};
        for (const e of out.serverLog) kinds[e?.kind || 'call'] = (kinds[e?.kind || 'call'] || 0) + 1;
        out.serverLog = {
            calls: out.serverLog.length,
            ok: out.serverLog.length - failed.length,
            kinds,
            ...(failed.length ? { failed } : {}),
        };
    }
    return out;
}

const VERBOSE: Schema = {
    type: 'boolean',
    description: 'Return the full server-call log and record watch channels (default: counts and failures)',
};

/** Throws when a dev_act action lacks an argument. */
function need(ok: unknown, action: string, what: string): void {
    if (!ok) throw new Error(`${action} needs ${what}`);
}

TOOLS.push({
    name: 'dev_status',
    description:
        "The workspace's rpf dev server: URL, portal, module generation, compiled components, staged server scripts, problems (compile errors, missing components), proxy and compile timings, and instance.serverScriptPreview: the instance's own answer on whether changed or new server.js files can run staged in the preview (available, code and message when not, the x_312987_portal.dev.server_script_preview property, the production verdict, checkedAt). Check it instead of guessing why a server script didn't run. Read-only. Start the server with `rpf dev` in the workspace first.",
    inputSchema: obj({ workspace: WORKSPACE }, ['workspace']),
    write: false,
    run: async (_c, args) => {
        const s = readDevSession(workspaceDir(String(args.workspace)));
        if (!s) throw new Error(`No rpf dev server runs for ${args.workspace}: start \`rpf dev\` in that workspace`);
        const status = await devJson(s, '/__rpf/status?fresh=1');
        return { url: s.url, slug: s.slug, startedAt: s.startedAt, ...status };
    },
});

TOOLS.push({
    name: 'dev_stage',
    description:
        'The component stage of a component workspace\'s rpf dev server: pick the component and set what it renders with: options (over its defaults), URL params and context (table, sysId, view, query, extra q pairs), the theme of any portal (themePortal: slug) or a theme key, light / dark, and a device width. Saved to the workspace\'s stage.json (local only, never pushed); the page rebuilds. Returns the state and the URLs: stageUrl (the chrome with the form) and frameUrl (the component alone; dev_open with route "stage" opens the same). Fields left out keep their value; pass reset: true to start from an empty state.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            component: {
                type: 'string',
                maxLength: 121,
                description: 'The component (<namespace>/<key>); default: the current one',
            },
            options: { type: 'object', description: 'Option values (replace the stored options object)' },
            params: {
                type: 'object',
                properties: {
                    table: { type: 'string', maxLength: 80 },
                    sysId: { type: 'string', maxLength: 32 },
                    view: { type: 'string', maxLength: 80 },
                    query: { type: 'string', maxLength: 2000 },
                    q: {
                        type: 'array',
                        maxItems: 50,
                        items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'string', maxLength: 1000 } },
                        description: 'Extra [name, value] pairs (carried in the q param)',
                    },
                },
                description: 'URL params and context (replace the stored params)',
            },
            themePortal: {
                type: 'string',
                maxLength: 40,
                description: 'Render with this portal\'s slug and theme ("" = none)',
            },
            theme: { type: 'string', maxLength: 80, description: 'Or with this theme key ("" = none)' },
            mode: { type: 'string', enum: ['light', 'dark', 'system'] },
            width: {
                description:
                    "phone (390), tablet (820), laptop (1280), full, or a pixel width (the stage chrome's frame)",
                anyOf: [
                    { type: 'string', enum: ['phone', 'tablet', 'laptop', 'full'] },
                    { type: 'integer', minimum: 240, maximum: 3840 },
                ],
            },
            reset: { type: 'boolean', description: 'Start from an empty state before applying the fields given' },
        },
        ['workspace']
    ),
    write: false,
    localWrite: true,
    run: async (_c, args) => {
        const s = readDevSession(workspaceDir(String(args.workspace)));
        if (!s) throw new Error(`No rpf dev server runs for ${args.workspace}: start \`rpf dev\` in that workspace`);
        const q = args.component ? '?c=' + encodeURIComponent(String(args.component)) : '';
        const info: any = await devJson(s, '/__rpf/stage/info' + q);
        if (args.component && info.current !== args.component)
            throw new Error(
                `No component ${args.component} in this workspace (${(info.components || []).map((c: any) => c.uniqueId).join(', ')})`
            );
        const state: any = args.reset ? { options: {}, params: {} } : { ...info.state };
        for (const k of ['options', 'params', 'mode', 'width']) if (args[k] !== undefined) state[k] = args[k];
        for (const k of ['themePortal', 'theme']) if (args[k] !== undefined) state[k] = args[k] || undefined;
        const saved: any = await devSend(s, '/__rpf/stage/state', 'PUT', { component: info.current, state });
        const after: any = await devJson(s, '/__rpf/stage/info');
        return {
            component: after.current,
            state: after.state,
            slug: saved.slug,
            stageUrl: `${s.url}/__rpf/stage?c=${encodeURIComponent(after.current)}`,
            frameUrl: `${s.url}/x/312987/portal/site/${encodeURIComponent(saved.slug)}/params/page-id/stage`,
            components: (after.components || []).map((c: any) => ({
                uniqueId: c.uniqueId,
                kind: c.kind,
                name: c.name,
            })),
        };
    },
});

TOOLS.push({
    name: 'dev_open',
    description:
        'Open a route of the workspace\'s rpf dev page in the controlled browser (read-only) and wait until it\'s idle (no server call or data request in flight). Record and list pages take their URL params in params, e.g. route "case" with params { table: "sn_hr_core_case", sysId: "<sys_id>" }, or route "list" with params { table: "incident" } (a "list?table=incident" suffix works too); never put them into the route. Returns the URL, title, problems (compile errors, missing components, staging notices, and every server run of the page that failed or was skipped, with its message), console errors, and server calls and record watch as counts plus failures (verbose: the full lists). screenshot: true adds a PNG: look at it, since text in the DOM can still be hidden. Dialogs the page opens are answered (Leave site and alert accepted, confirm and prompt cancelled) and logged in dev_inspect console; a page that stops answering fails with a clear error instead of hanging.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            route: {
                type: 'string',
                maxLength: 300,
                description:
                    'Portal-relative route, the page id (empty = home), e.g. "opportunities", "kb/article" or "orders/42"; URL params go in params',
            },
            params: {
                type: 'object',
                additionalProperties: { type: ['string', 'number', 'boolean'] },
                description:
                    'URL params of the page: table, sysId, view, query, or any param the page reads. Names are dash-cased into the site URL (sysId / sys_id → sys-id), values encoded.',
            },
            width: { type: 'integer', minimum: 320, maximum: 3840 },
            height: { type: 'integer', minimum: 320, maximum: 2160 },
            theme: {
                type: 'string',
                enum: ['light', 'dark'],
                description: 'Force the mode on the portal (never stored)',
            },
            screenshot: { type: 'boolean' },
            ...IMAGE_ARGS,
            verbose: VERBOSE,
        },
        ['workspace']
    ),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        const opened = await page.open({
            route: args.route || '',
            params: args.params && typeof args.params === 'object' ? args.params : undefined,
            width: args.width,
            height: args.height,
            theme: args.theme,
        });
        const report = args.verbose ? opened : compactReport(opened);
        return args.screenshot ? withModelImage(report as any, { data: await page.screenshot() }, args, page) : report;
    },
});

TOOLS.push({
    name: 'dev_act',
    description:
        'Act on the open dev page like a user: click, double-click, hover, type (appends: into the focused field, or click the field given as selector first), fill (replaces the value of the field; "" clears it), check / uncheck (a checkbox, radio or switch, or its label), press a key ("Enter", "Escape", "Control+a"), scroll, or select an option (a native <select>, or an ARIA combobox / listbox: opened, the option clicked, typed into its filter when needed); then wait for idle and report. Before any input the target is checked like a real user would meet it, and the action is refused at once (nothing dispatched) with error.code: not_visible, disabled, off_screen, covered (names the element on top, e.g. a banner or an overlay: close it first), detached, not_found; type / fill: not_editable, read_only; select: option_not_found (lists the options), ambiguous, not_selectable; check: not_checkable. The action field of the result says what happened: the element, checked / pressed for toggles, the value of the field after type / fill, selected for select, and warnings such as value_changed (the page reformatted or cut the text: a mask, maxlength) or state_unchanged. Target elements by a ref from dev_snapshot ("@e12") when you have one. Its observe field lists what the action changed, one line per change (`~ button "Pause" [@e13] (was: button "Start")`, `+ dialog "Confirm" [@e40]`, `- …`, or "unchanged"), with refs for new elements: act on them directly instead of reading the page again. The page stays read-only: writes it triggers are refused by rpf (rpf_read_only) and show in the server-call log.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            action: {
                type: 'string',
                enum: ['click', 'dblclick', 'hover', 'type', 'fill', 'check', 'uncheck', 'press', 'scroll', 'select'],
            },
            selector: SELECTOR,
            text: {
                type: 'string',
                maxLength: 5000,
                description: 'type / fill: the text; select: the option value or label',
            },
            key: { type: 'string', maxLength: 40, description: 'press: the key or combination' },
            dy: { type: 'integer', description: 'scroll: pixels down (negative = up)' },
            observe: {
                type: 'boolean',
                description:
                    'Return what the action changed on the page, one line per change (default true; false skips the two snapshots it takes)',
            },
            screenshot: { type: 'boolean' },
            ...IMAGE_ARGS,
            verbose: VERBOSE,
        },
        ['workspace', 'action']
    ),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        const a = String(args.action);
        // The observation's baseline: the page right before the action (a failure here never blocks the action).
        const observing =
            args.observe !== false &&
            (await page.observeBaseline().then(
                () => true,
                () => false
            ));
        // What the action did beyond being dispatched (toggle state, the field's value, warnings). A refused action
        // throws an ActionError, which the server returns as a coded error (nothing was dispatched).
        let acted: ActionResult | undefined;
        if (a === 'click') {
            need(args.selector, a, 'selector');
            acted = await page.click(args.selector);
        } else if (a === 'dblclick') {
            need(args.selector, a, 'selector');
            acted = await page.click(args.selector, { clickCount: 2 });
        } else if (a === 'hover') {
            need(args.selector, a, 'selector');
            acted = await page.hover(args.selector);
        } else if (a === 'type') {
            need(args.text, a, 'text');
            acted = await page.type(args.text, args.selector);
        } else if (a === 'fill') {
            need(args.selector && typeof args.text === 'string', a, 'selector and text');
            acted = await page.fill(args.selector, args.text);
        } else if (a === 'check' || a === 'uncheck') {
            need(args.selector, a, 'selector');
            acted = await page.check(args.selector, a === 'check');
        } else if (a === 'press') {
            need(args.key, a, 'key');
            await page.press(args.key);
        } else if (a === 'scroll') await page.scroll(args.dy || 400, 0, args.selector);
        else if (a === 'select') {
            need(args.selector && args.text, a, 'selector and text');
            acted = await page.select(args.selector, args.text);
        }
        await page.waitIdle(10000);
        const full: any = await page.report();
        if (acted && Object.keys(acted).length) full.action = acted;
        // What changed, one line per change: 'unchanged', the lines, or that the page navigated.
        if (observing) full.observe = await page.observe().catch((e: any) => `not observed: ${e?.message || e}`);
        const report = args.verbose ? full : compactReport(full);
        return args.screenshot ? withModelImage(report as any, { data: await page.screenshot() }, args, page) : report;
    },
});

TOOLS.push({
    name: 'dev_screenshot',
    description:
        'A screenshot of the open dev page (viewport, or fullPage; sent at most ' +
        MODEL_IMAGE_MAX_WIDTH +
        ' px wide unless fullResolution or maxWidth), with the problems of the page (failed or skipped server runs among them). The rpf diagnostics dock is hidden unless withDock. keep: true also saves it as evidence (.forge/compare/shot-…, local) and returns its id for plan_check (a behavior item checked with dev_act, a look item without a reference image).',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            fullPage: { type: 'boolean' },
            withDock: { type: 'boolean' },
            keep: { type: 'boolean', description: 'Save the shot as evidence and return its id (shot-…)' },
            ...IMAGE_ARGS,
        },
        ['workspace']
    ),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        const r = await page.report();
        const png = await page.screenshot({ fullPage: !!args.fullPage, withDock: !!args.withDock });
        const evidence = args.keep
            ? keepScreenshot(workspaceDir(String(args.workspace)), png, { url: r.url, title: r.title })
            : undefined;
        const problems = Array.isArray(r.problems) && r.problems.length ? { problems: r.problems } : {};
        // The evidence file keeps the full-size PNG; only the model's copy shrinks.
        return withModelImage(
            { url: r.url, title: r.title, ...problems, ...(evidence ? { evidence } : {}) },
            { data: png, mimeType: 'image/png' },
            args,
            page
        );
    },
});

TOOLS.push({
    name: 'dev_inspect',
    description:
        'Read the open dev page: the accessibility tree as JSON (roles, names, values, states; dev_snapshot is the smaller text form with refs to act on, use it to find what to click), the problems overlay, console messages and errors, the network log (method, URL, status, time), the server-call log, record watch channels, and whether it is idle. find: "text=<text>" or a CSS selector, across the portal shadow roots: each match with visible (true / false), its rect and, when hidden, hiddenBy (the element and the reason: display: none, visibility, opacity 0, zero size, clipped, outside the viewport). Text in the DOM is not proof it is visible: use find (or a screenshot) to confirm. Read-only.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            include: {
                type: 'array',
                items: { type: 'string', enum: ['accessibility', 'problems', 'console', 'network', 'server', 'amb'] },
                description: 'What to return (default: all; with find, nothing else unless listed)',
            },
            find: {
                type: 'string',
                minLength: 1,
                maxLength: 500,
                description:
                    '"text=<text>" (hidden elements included) or a CSS selector: matches with their visibility',
            },
        },
        ['workspace']
    ),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        const all = ['accessibility', 'problems', 'console', 'network', 'server', 'amb'];
        const want = new Set<string>(args.include && args.include.length ? args.include : args.find ? [] : all);
        const r = await page.report();
        const out: Record<string, unknown> = { url: r.url, title: r.title, idle: r.idle, readOnly: r.readOnly };
        if (args.find) out.found = await page.locate(String(args.find), 10);
        if (want.has('accessibility')) out.accessibility = await page.accessibility();
        if (want.has('problems')) out.problems = r.problems;
        if (want.has('console')) out.console = { page: r.console, cdp: page.consoleMessages().slice(-100) };
        if (want.has('network')) out.network = page.networkLog().slice(-150);
        if (want.has('server')) out.serverLog = r.serverLog;
        if (want.has('amb')) out.amb = r.amb;
        return out;
    },
});

TOOLS.push({
    name: 'dev_snapshot',
    description:
        'Read the open dev page as text lines with refs, to find what to click or type into: the accessibility tree of the whole page (portal shadow roots and iframes included), one element per line with nesting, e.g. `- button "Save" [@e12] disabled`, `- textbox "Email" [@e4] required: "a@b.c"`. Pass a ref ("@e12") as dev_act\'s selector: it names exactly that element, also inside an iframe. Refs stay the same while the page lives (same element, same ref; numbers are never reused); after a navigation old refs fail with ref_stale: take a new snapshot. Controls without a name or with the same name as others (row actions, icon buttons) carry a hint: `hint="icon:lucide-trash-2; testid:del-3; in:INC001003 Printer jam"` (icon, image file, test id, name/id attributes, the text of the row or card around it). Keep it small: interactive: true lists only controls; selector scopes to every match of a ref or CSS selector (e.g. one table row or a dialog); depth limits nesting; compact drops unnamed containers. delta: true returns only the lines that changed since the last snapshot with the same options (`+` new, `-` gone, `~` changed) or delta "unchanged". When a modal dialog is open only the dialog is shown (modal: false for the whole page). Long pages are cut at maxChars (default 16000) with a note saying so: scope instead of raising it. Read-only.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            interactive: { type: 'boolean', description: 'Only controls (and the frames and dialogs around them)' },
            selector: {
                type: 'string',
                minLength: 1,
                maxLength: 500,
                description:
                    'Scope: a ref ("@e12") or a selector (CSS through shadow roots, "text=…", "role=…"); every match is shown',
            },
            depth: { type: 'integer', minimum: 1, maximum: 50, description: 'The most nesting levels shown' },
            compact: { type: 'boolean', description: 'Drop unnamed containers and repeated text, shorten long text' },
            modal: {
                type: 'boolean',
                description: 'When a modal dialog is open, show only it (default true)',
            },
            delta: {
                type: 'boolean',
                description:
                    'Only what changed since the last snapshot with the same options (the first call returns the full baseline)',
            },
            maxChars: {
                type: 'integer',
                minimum: 1000,
                maximum: 200000,
                description: 'Character budget (default 16000)',
            },
        },
        ['workspace']
    ),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        const r = await page.snapshot({
            interactive: !!args.interactive,
            selector: args.selector ? String(args.selector) : undefined,
            depth: args.depth,
            compact: !!args.compact,
            modal: args.modal,
            delta: !!args.delta,
            maxChars: args.maxChars,
        });
        return {
            url: r.url,
            title: r.title,
            ...(r.delta ? { delta: r.delta, changes: r.changes } : {}),
            ...(r.modal ? { modal: true } : {}),
            ...(r.cut ? { cut: true } : {}),
            lines: r.lines,
            refs: r.refs,
            ...(r.frames ? { frames: r.frames } : {}),
            snapshot: r.text,
        };
    },
});

TOOLS.push({
    name: 'dev_eval',
    description:
        'Evaluate a JavaScript expression in the open dev page (promises awaited) and return its JSON value, e.g. "window.__RPF_AGENT__.serverLog()" or "document.title". To go to another page use dev_open (or dev_act on a link), not location changes here; an expression that navigates returns or fails with "the page navigated", then call dev_wait_idle. Calls time out after 30 s instead of hanging. The portal renders inside open shadow roots, so document.querySelector does not reach its elements (walk element.shadowRoot, or use dev_inspect find, which also says whether a match is visible). The page is read-only: instance writes from it are refused by rpf.',
    inputSchema: obj({ workspace: WORKSPACE, expression: { type: 'string', minLength: 1, maxLength: 20000 } }, [
        'workspace',
        'expression',
    ]),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        return { value: await page.evaluate(String(args.expression)) };
    },
});

TOOLS.push({
    name: 'dev_wait_idle',
    description:
        'Wait until the open dev page has nothing in flight (server calls, data requests) for quietMs (default 600), up to timeoutMs (default 20000). A page that is still navigating is never idle; one that stops answering is an error, not a hang.',
    inputSchema: obj(
        {
            workspace: WORKSPACE,
            timeoutMs: { type: 'integer', minimum: 100, maximum: 120000 },
            quietMs: { type: 'integer', minimum: 0, maximum: 10000 },
        },
        ['workspace']
    ),
    write: false,
    run: async (_c, args) => {
        const { page } = await devPage(args);
        return { idle: await page.waitIdle(args.timeoutMs || 20000, args.quietMs ?? 600) };
    },
});

// Every tool that drives the page takes the page key (dev_status and dev_stage read the server, not a page).
for (const t of TOOLS)
    if (
        ['dev_open', 'dev_act', 'dev_screenshot', 'dev_inspect', 'dev_snapshot', 'dev_eval', 'dev_wait_idle'].includes(
            t.name
        )
    )
        (t.inputSchema as any).properties.page = PAGE_KEY;

/* ---------------- Visual comparison and the parity checklist (.plans/forge-portal-builder.md §9, B6) ---------------- */

TOOLS.push({
    name: 'ref_compare',
    description:
        "Compare a reference with a route of the workspace's running rpf dev page (read-only, its own page of the agent browser), in layers. source (first whenever the reference has source: a linked or copied folder, or a capture's dom.html): exact values read from the reference's code (tokens, CSS of header / nav / headings / buttons / cards, Tailwind classes and config, fonts, nav items, headings, routes, button copy) against our computed styles, DOM and portal.mjs routes; each mismatch names the reference's file:line (\"header height: reference 64px (src/layout/header.css:12), ours 56px\"): fix those values, don't guess. styles: a capture's styles.json against the same landmarks on our page. pixels: the reference image vs our page at the same width and mode: diff %, the five largest changed areas with the element under each, and ONE labeled composite image (reference | live) to judge by eye; pixel numbers only rank where to look. Returns compareId: cite it as plan_check evidence. study-only references: match values and structure, write your own code. CLI: rpf refs compare <id> <route>.",
    inputSchema: obj(
        {
            ref: REF_ID_ARG,
            route: {
                type: 'string',
                maxLength: 300,
                description: 'Portal-relative route of our page (empty = home), as dev_open takes it',
            },
            width: {
                type: 'integer',
                minimum: 320,
                maximum: 2560,
                description: "CSS width (default: the reference's)",
            },
            mode: { type: 'string', enum: ['light', 'dark'] },
            kind: {
                type: 'string',
                enum: [...COMPARE_KINDS],
                description: 'Which layers (default all: source, styles and pixels where the reference has them)',
            },
            region: {
                ...SELECTOR,
                description: "Compare only this element's area (the same box is cut from the reference image)",
            },
            file: { type: 'string', maxLength: 300, description: 'A specific image of the reference' },
            page: { type: 'string', maxLength: 120, description: 'Your agent page key, when you are a parallel agent' },
            ...IMAGE_ARGS,
            workspace: WORKSPACE,
        },
        ['ref', 'workspace']
    ),
    write: false,
    // Needs the running dev server, not the instance's Forge API (the dev server holds its own session).
    offline: true,
    run: async (_c, a) => {
        const dir = workspaceDir(String(a.workspace));
        const key = (typeof a.page === 'string' && a.page) || process.env.FORGE_DEV_PAGE_KEY || '';
        const r = await compareReference(
            dir,
            {
                ref: String(a.ref),
                route: a.route,
                width: a.width,
                mode: a.mode,
                kind: a.kind,
                region: a.region,
                file: a.file,
            },
            {
                browser: {
                    headless: process.env.FORGE_DEV_HEADLESS === '1',
                    attach: process.env.FORGE_DEV_ATTACH || undefined,
                    // A page of its own (per agent), so the agent's page keeps its size and route.
                    pageKey: key ? `${key}:compare` : 'compare',
                },
            }
        );
        const out = compactResult(r);
        // composite.png on disk stays full size (the Compare tab and plan_check evidence); the model gets a copy.
        const png = evidenceFile(dir, r.id, 'composite.png');
        const page = png
            ? await imageEncoderPage(dir, process.env.FORGE_DEV_ATTACH || undefined).catch(() => null)
            : null;
        return png ? withModelImage(out, { data: png, mimeType: 'image/png' }, a, page) : out;
    },
});

TOOLS.push({
    name: 'ref_facts',
    description:
        "The exact values and structure read from a reference's source (a linked or copied folder, or a capture's dom.html), each with file:line: design tokens and CSS variables, landmark rules (header, nav, headings, buttons, cards, inputs) with var() resolved, fonts, breakpoints, the palette, landmarks, headings, nav items, routes and button copy. Cached per reference until a file changes. Offline (no dev server needed); ref_compare uses the same facts against the live page. study-only: values and structure only, never code. CLI: rpf refs facts <id>.",
    inputSchema: obj(
        {
            id: REF_ID_ARG,
            fresh: { type: 'boolean', description: 'Read the files again instead of the cache' },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['id']
    ),
    write: false,
    offline: true,
    run: async (_c, a) => {
        const dir = refWorkspace(a.workspace);
        const f = referenceFacts(dir, String(a.id), { fresh: !!a.fresh });
        const cap = <T>(list: T[], n: number) => list.slice(0, n);
        return {
            ref: f.ref,
            files: f.files.length,
            tokens: cap(f.tokens, 120),
            rules: cap(f.rules, 150),
            fonts: cap(f.fonts, 30),
            breakpoints: f.breakpoints,
            colors: cap(f.colors, 40),
            landmarks: cap(f.landmarks, 30),
            headings: cap(f.headings, 40),
            nav: cap(f.nav, 80),
            routes: cap(f.routes, 60),
            copy: cap(f.copy, 60),
            ...(f.truncated ? { truncated: true } : {}),
        };
    },
});

TOOLS.push({
    name: 'plan_check',
    description:
        "Record a parity checklist result in the plan file (.plans/<slug>.md): the item's box is ticked for pass and n/a (unticked for fail) and a `> check:` line under it keeps the status, the evidence and your note. A look or content item passes only with evidence that exists: a ref_compare compareId (cmp-…), a dev_screenshot kept with keep: true (shot-…) or an image path in the workspace. Behavior items (checked with dev_act) may pass on the note. Never tick a parity box by hand: plan_check_file reports a ticked item without a check line, or a pass without the evidence it needs, as an error. Returns what still blocks the item's phase: the build doesn't go on to the next phase until its parity items pass (or are n/a). Local only. CLI: rpf plan item <item> <status>.",
    inputSchema: obj(
        {
            item: {
                type: 'string',
                pattern: '^[A-Za-z]{1,3}\\d+(\\.\\d+)*$',
                description: 'The parity item id, e.g. C1',
            },
            status: { type: 'string', enum: ['pass', 'fail', 'n/a'] },
            evidence: {
                type: 'string',
                maxLength: 300,
                description: 'A compareId (cmp-…), a kept screenshot (shot-…) or an image path in the workspace',
            },
            note: { type: 'string', minLength: 1, maxLength: 400, description: 'What you compared and what you saw' },
            plan: {
                type: 'string',
                maxLength: 300,
                description: 'The plan file (default: the newest plan in .plans/ with this item)',
            },
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['item', 'status', 'note']
    ),
    write: false,
    localWrite: true,
    offline: true,
    run: async (_c, a) =>
        checkPlanItem(refWorkspace(a.workspace), {
            item: String(a.item),
            status: a.status,
            evidence: a.evidence,
            note: String(a.note || ''),
            plan: a.plan,
        }),
});

TOOLS.push({
    name: 'reuse_report',
    description:
        'How much of this build reused what exists (the workspace against its last pull, .forge/base/): new and changed pages, their placements split into existing components and components created here (reuse %), new components and lines written, host-kit imports in new code, and hand-rolled equivalents of kit pieces with file and line (a <table> where app/data-table fits, a hand-made dialog where components:dialog fits, raw <button> / <input> / <select>…). Read-only, local. CLI: rpf reuse.',
    inputSchema: obj({
        workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
    }),
    write: false,
    offline: true,
    run: async (_c, a) => reuseReport(refWorkspace(a.workspace)),
});

TOOLS.push({
    name: 'compare_list',
    description:
        'The saved comparisons and kept screenshots of the workspace (.forge/compare/), newest first: id, reference, route, width, mode, diff %, mismatch counts. Read-only, local.',
    inputSchema: obj({
        ref: { ...REF_ID_ARG, description: 'Only comparisons of this reference' },
        workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
    }),
    write: false,
    offline: true,
    run: async (_c, a) => ({ results: listEvidence(refWorkspace(a.workspace), { ref: a.ref, limit: 50 }) }),
});

/* ---------------- Preview annotations (.plans/forge-portal-builder.md §7.6) ---------------- */

/** The workspace annotations live in (an annotation is local, like a reference). */
function annotationWorkspace(arg: unknown): string {
    const dir = knowledgeWorkspace(arg);
    if (!dir) throw new Error('Annotations live in a workspace: pass workspace, or run in one');
    return dir;
}

const ANNOTATION_ID_ARG: Schema = {
    type: 'string',
    pattern: '^ann-[0-9]{14}-[0-9a-f]{6}$',
    description: 'The annotation id (ann-…), as annotation_list or the chat message names it',
};

TOOLS.push({
    name: 'annotation_list',
    description:
        "The workspace's preview annotations (.forge/annotations/), newest first: id, when, route, the comment, how many elements and regions were picked, the components under them, the viewport and the screenshot path. An annotation is the user pointing at something in the running portal (Forge's Preview \"Point at it\", or the Annotate button of rpf dev's dock) and saying what to change. Read one with annotation_read. Read-only, local. CLI: rpf annotations.",
    inputSchema: obj({
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'The most to list (default 20)' },
        workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
    }),
    write: false,
    offline: true,
    run: async (_c, a) => ({ annotations: listAnnotations(annotationWorkspace(a.workspace), a.limit || 20) }),
});

TOOLS.push({
    name: 'annotation_read',
    description:
        'One preview annotation: the record the agent reads (page, route, viewport, the comment, and per picked element its selector, the component and placement that rendered it with region and scope, the blocks around it, its files in the workspace, HTML and computed styles; per dragged region what it covers) and the screenshot of the spot (sent at most ' +
        MODEL_IMAGE_MAX_WIDTH +
        ' px wide unless fullResolution or maxWidth). An annotation saved without a screenshot (rpf dev without Forge) gets one now: its page is opened read-only in a page of the agent browser (key "annotate") at its route and viewport and the spot is cropped (needs the dev server; screenshot: false skips it). Selectors work with dev_inspect find. CLI: rpf annotations show <id>.',
    inputSchema: obj(
        {
            id: ANNOTATION_ID_ARG,
            screenshot: { type: 'boolean', description: 'Include the screenshot (default true)' },
            ...IMAGE_ARGS,
            workspace: { ...WORKSPACE, description: 'The workspace (default: the folder the server runs in)' },
        },
        ['id']
    ),
    write: false,
    localWrite: true,
    offline: true,
    run: async (_c, a) => {
        const dir = annotationWorkspace(a.workspace);
        const id = String(a.id);
        let ann = readAnnotation(dir, id);
        if (!ann) throw new Error(`No annotation ${id} (annotation_list lists them)`);
        let shotError = '';
        if (a.screenshot !== false && !annotationFile(dir, id, 'shot.png'))
            try {
                const r = await takeAnnotationShot(dir, id, {
                    browser: {
                        headless: process.env.FORGE_DEV_HEADLESS === '1',
                        attach: process.env.FORGE_DEV_ATTACH || undefined,
                        pageKey: 'annotate',
                    },
                });
                if (r) ann = readAnnotation(dir, id) || ann;
                else shotError = 'nothing picked is on screen at that route and viewport';
            } catch (e: any) {
                shotError = String(e?.message || e);
            }
        const file = ann.screenshot?.file;
        const data: Record<string, unknown> = {
            id,
            record: annotationPayload(ann, file ? { path: annotationShotPath(id, file) } : {}),
            ...(shotError ? { screenshotError: shotError } : {}),
        };
        const png = a.screenshot === false ? null : annotationFile(dir, id, 'shot.png');
        if (!png) return data;
        // WebP needs a canvas: an open agent page, else a blank page in a browser already at hand.
        const page = await imageEncoderPage(dir, process.env.FORGE_DEV_ATTACH || undefined).catch(() => null);
        return withModelImage(data, { data: png, mimeType: 'image/png' }, a, page);
    },
});
