import type { ForgeClient } from './client.ts';

/**
 * The Forge tool registry (.plans/studio-ai-builder.md §14.2, adapted for MCP): Claude Code / Desktop ask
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
    run: (client: ForgeClient, args: any) => Promise<unknown>;
}

const Ref = (description: string): Schema => ({ type: 'string', minLength: 1, maxLength: 300, description });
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
const ROUTE = {
    type: 'string',
    pattern: '^[a-z0-9\\-/:]{0,120}$',
    description: 'Route, e.g. "my-requests" or "accounts/:id"',
};

const write = (op: string) => (client: ForgeClient, args: any) => client.post(`/write/${op}`, args);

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

export const TOOLS: Tool[] = [
    /* ---------- Read ---------- */
    {
        name: 'get_context',
        description:
            'Who you are on the instance (user, Studio capabilities: author = component code, design = portals/pages/placements/themes), whether the application picker is on React Portal (writes need it), and the instance URL. Call first.',
        inputSchema: obj({}),
        write: false,
        run: (c) => c.get('/context'),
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
        run: (c, a) => c.get('/docs/search', { q: a.query, collection: a.collection, limit: a.limit }),
    },
    {
        name: 'read_doc',
        description: 'Read one doc page by path (from search_docs), optionally only the section under one heading.',
        inputSchema: obj(
            {
                path: { type: 'string', maxLength: 300 },
                collection: { type: 'string', enum: ['react-portal', 'reference', 'api-manifest'] },
                heading: { type: 'string', maxLength: 200 },
            },
            ['path']
        ),
        write: false,
        run: (c, a) => c.get('/doc', { path: a.path, collection: a.collection, heading: a.heading }),
    },
    {
        name: 'lookup_api',
        description:
            'Exact API reference (signature, params, return type, notes) from the API manifest: a hook or function ("useTableQuery", "@portal/runtime#useServer"), a host-kit module ("components:card", which lists its exports) or export ("components:card#CardTitle"), or a record component ("components:app/record-list"). Use before importing anything.',
        inputSchema: obj({ symbol: { type: 'string', minLength: 1, maxLength: 120 } }, ['symbol']),
        write: false,
        run: (c, a) => c.get('/lookup', { symbol: a.symbol }),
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
            'Field names, labels, types, references and choice values of a ServiceNow table YOU can read (checked with your ACLs). Never returns record data.',
        inputSchema: obj({ table: { type: 'string', pattern: '^[a-z0-9_]{2,80}$' } }, ['table']),
        write: false,
        run: (c, a) => c.get('/table', { name: a.table }),
    },
    {
        name: 'get_preview',
        description:
            'Where to look at a portal or page (portal URL for active portals, Studio designer URL for drafts) and the build state and diagnostics of every component placed on the page. Use after building and placing.',
        inputSchema: obj({ page: PAGE, portal: PORTAL }),
        write: false,
        run: (c, a) => c.get('/preview', { page: a.page, portal: a.portal }),
    },

    /* ---------- Component code (developers) ---------- */
    {
        name: 'create_component',
        description:
            'Create a component with starter files (compiled). Prefer reusing an existing component (list_components). Then write its files.',
        inputSchema: obj(
            {
                name: { type: 'string', minLength: 2, maxLength: 80 },
                kind: { type: 'string', enum: ['widget', 'primitive', 'block', 'layout', 'utility'] },
                key: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,60}$' },
                namespace: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$', description: 'Default "app"' },
                description: { type: 'string', maxLength: 500 },
            },
            ['name', 'kind', 'key']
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
            "Create a portal as an INACTIVE draft (visitors can't see it; Studio users can preview it). Forge never publishes: tell the user to publish it in Studio's Portals activity. starter 'basic' starts from the instance's default template portal (property x_312987_portal.portal.default_template, normally Starter): its theme, layout, settings, chrome (sidebar, header, sub-header, footer, notification bell, chat), menus, side panels, page variants, view rules and (starterPages, default true) its pages, branded with the new name. starter 'none' makes an empty portal: the layout, one empty Home page and empty primary / footer / account menus. Prefer 'basic' unless the user wants an empty portal; theme / layout / settings passed here override the template's.",
        inputSchema: obj(
            {
                name: { type: 'string', maxLength: 100 },
                slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' },
                theme: THEME,
                layout: LAYOUT,
                settings: anyObject('Portal settings, e.g. { "contentWidth": "6xl" }'),
                starter: {
                    type: 'string',
                    enum: ['none', 'basic'],
                    description:
                        "'none' (default): an empty portal (one empty Home page, empty menus). 'basic': copy the default template portal.",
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
        run: write('create_portal'),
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
            'Create a theme from design tokens (CSS variable values, e.g. { "--primary": "oklch(0.55 0.2 260)" }) and an optional stylesheet.',
        inputSchema: obj(
            {
                key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' },
                name: { type: 'string', maxLength: 80 },
                tokens: anyObject('CSS variable name → value (strings)'),
                stylesheet: { type: 'string' },
            },
            ['key', 'name', 'tokens']
        ),
        write: true,
        run: write('create_theme'),
    },
    {
        name: 'update_theme',
        description: "Replace a theme's tokens and/or stylesheet.",
        inputSchema: obj(
            { theme: THEME, tokens: anyObject('CSS variable name → value'), stylesheet: { type: 'string' } },
            ['theme']
        ),
        write: true,
        run: write('update_theme'),
    },
    {
        name: 'create_page',
        description: 'Add a page to a portal.',
        inputSchema: obj(
            {
                portal: PORTAL,
                route: ROUTE,
                name: { type: 'string', maxLength: 100 },
                title: { type: 'string', maxLength: 100 },
                layout: LAYOUT,
                contentWidth: { type: 'string', enum: WIDTHS },
            },
            ['portal', 'route', 'name']
        ),
        write: true,
        run: write('create_page'),
    },
    {
        name: 'update_page',
        description: 'Change a page. active:false removes it from the portal (deactivated, never deleted).',
        inputSchema: obj(
            {
                page: PAGE,
                name: { type: 'string', maxLength: 100 },
                title: { type: 'string', maxLength: 100 },
                route: ROUTE,
                layout: LAYOUT,
                contentWidth: { type: 'string', enum: WIDTHS },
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
            "Place a component in a region: on a page (page), portal-wide on every page (no page), in a side panel (panel), or inside a block's drop zone (parent). index = position in the region (0 = first). Options follow the component's options schema.",
        inputSchema: obj(
            {
                portal: PORTAL,
                page: PAGE,
                panel: Ref('Side panel sys_id'),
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
];

/** Every write tool gets dryRun in its schema. */
for (const t of TOOLS) {
    if (!t.write) continue;
    const props = (t.inputSchema.properties || {}) as Record<string, Schema>;
    props.dryRun = {
        type: 'boolean',
        description: 'Validate everything on the instance and return exactly what would change, without writing.',
    };
    t.inputSchema.properties = props;
}
