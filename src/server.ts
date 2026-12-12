import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    ListPromptsRequestSchema,
    GetPromptRequestSchema,
    ListResourcesRequestSchema,
    ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import Ajv from 'ajv';
import { configProblem, type Config } from '@quixomatic/rpf-core/config.ts';
import { ForgeClient, ForgeError } from '@quixomatic/rpf-core/client.ts';
import { knownWorkspaces, remoteWriteWarning } from '@quixomatic/rpf-core/workspace/remote.ts';
import { describeAuth } from '@quixomatic/rpf-core/auth.ts';
import { RefError } from '@quixomatic/rpf-core/refs/refs.ts';
import { ParityError } from '@quixomatic/rpf-core/plans.ts';
import { listGuides, readGuide } from '@quixomatic/rpf-core/guides.ts';
import { TOOLS, toolHost } from './tools.ts';
import { closeAgentBrowsers } from '@quixomatic/rpf-core/dev/agent.ts';
import { ActionError } from '@quixomatic/rpf-core/dev/actionability.ts';
import { TargetError } from '@quixomatic/rpf-core/dev/snapshot.ts';
import { designThemePrompt } from './themes.ts';

/**
 * Forge MCP server (stdio). Exposes the Forge tools to Claude Code / Claude Desktop and runs them against the
 * instance's Forge API as the configured user. Logs go to stderr only (stdout is the MCP channel).
 *
 * Started by forge-mcp's own entry (index.ts: settings from env + its env file, see config.ts) and by `rpforge mcp`
 * (settings from a profile): both hand over a finished Config.
 */

/** forge-mcp's own version (its standalone entry); `rpf mcp` reports rpf's version instead (startServer's rpfVersion). */
export const VERSION = '0.3.0';

/**
 * rpf tools Claude Code loads without a ToolSearch in Forge sessions (the ones nearly every turn calls). New
 * components start from scaffold_component, component workspaces preview with dev_stage and every page or component
 * starts with find_pattern (the reuse rule), so those load up front. orientation doesn't: Forge already puts it in
 * the system prompt.
 */
export const ALWAYS_LOAD_IN_FORGE = [
    'dev_open',
    'dev_stage',
    'find_pattern',
    'read_doc',
    'scaffold_component',
    'workspace_check',
];

/**
 * The MCP server's instructions (the client puts them in its system prompt once).
 * @param forceDryRun the server runs with FORGE_DRY_RUN
 * @param forge the client is the Forge app (RPFORGE_MCP_HOST=forge). Forge's own system prompt sets the workflow
 *   (a local workspace, the dev browser, workspace_check, the user pushes), so the remote-authoring workflow below
 *   ("get_context first", create_component, place_component…) would contradict it; only facts true everywhere stay.
 * @returns the instruction text
 */
export function serverInstructions(forceDryRun: boolean | undefined, forge = false): string {
    const dry = forceDryRun ? 'This server runs with FORGE_DRY_RUN: every write is a dry run, nothing is saved.' : '';
    if (forge)
        return [
            'rpf tools for React Portal on a ServiceNow instance, as the signed-in user (their Studio roles apply).',
            "The work happens in a local workspace: the session's system prompt sets the workflow and already holds the orientation (don't call orientation). New components: scaffold_component. Instance writes (create_*, update_*, apply_spec, place_component) only exist when the user allows remote writes, and every write accepts dryRun: true. Nothing is ever published or deleted.",
            'Design references live in references/ (ref_list, ref_read, ref_view; ref_capture for a page, ref_add to keep an attachment): study-only ones are matched, never copied.',
            dry,
        ]
            .filter(Boolean)
            .join(' ');
    return [
        'Forge builds React Portal portals and components on a ServiceNow instance, as the signed-in user (their Studio roles apply).',
        'Workflow: orientation first (the hard rules, the workspace, the instance, the component anatomy, the examples, a catalog summary and a reading list; read what its reading list names for the task); get_context for identity and scope; before you create a page or a component, find_pattern with what you build and show_example to open its example live, then search_catalog for pieces to reuse (where_used shows real placements); search_docs / lookup_api / read_doc before writing code.',
        'Data, as the user and read-only: data_find_tables, describe_table, data_relations, data_query (it flags query terms on fields that do not exist, which the platform drops silently: check every filter with it), data_sample, data_stats, data_graphql (queries only), data_table_api.',
        'In a local workspace: scaffold_component for a new component (every file its kind needs, or from an example), dev_stage to preview components of a component workspace, workspace_check before any push. A workspace can fall behind its instance when someone else changes the portal there: workspace_behind before you start editing an existing workspace, and workspace_pull (check: true first) to catch up.',
        'Design references: ref_list, then ref_view (images) and ref_read (source, dom.html, styles.json); ref_capture captures a URL (screenshots per width and mode, DOM, computed styles; instance: true for a page of the instance), ref_add keeps files. study-only references are matched, never copied: write your own code.',
        'Bigger builds start with a plan: write .plans/<slug>.md in the plan format (plan_check_file states it), run plan_check_file until it has no errors, and build only after the user approves it.',
        "Parity with references: ref_compare compares a reference with a route of the running rpf dev page: when the reference has source (a linked folder, or a capture's dom.html) its exact values come first, with file:line (fix those, don't guess); then the capture's styles.json; then pixels, with one labeled composite image. Record each parity checklist item with plan_check (a look item passes only with evidence: the compare id). reuse_report shows how much of the build reused existing components.",
        'Remote authoring: create_component then write_component_files and fix every compile error; place_component on a page; get_preview to check; get_execution_log for server script errors.',
        'Structure: create_panel / update_panel for side panels, create_variant / update_variant for page variants (one URL, a condition on URL params), set_criteria for audiences (roles and user criteria). For many pages, variants, panels, menus and placements at once, prefer apply_spec: one declarative spec, one plan, idempotent by keys, never deletes.',
        'rpf dev (a running local preview of a workspace): dev_status, then dev_open a route, dev_snapshot to read it as lines with refs (@e12; interactive, scoped or as a delta), dev_act to click / type / press (by ref; its observe lists what changed), dev_inspect for console, network and server calls, dev_screenshot. The dev browser is read-only: instance writes from it are refused.',
        'Parallel agents (when you split a build across sub-agents): they share the one workspace, split by ownership. Give each build sub-agent its own component folder (components/@ns/key/**) and its own dev_* page key; portal.mjs, themes/, forge.workspace.json, .plans/ and pushes stay with you, and sub-agents propose page, placement and theme changes in their final report instead of making them. plan_check_file warns about plan items that break this.',
        'Every write accepts dryRun:true and returns exactly what would change. Prefer a dry run before writes to live (active) portals.',
        'Forge creates portals as inactive drafts only; it cannot publish (active: true is refused). Publishing is a Studio action that needs the publish capability, so tell the user to publish the draft in Studio. Nothing is ever deleted: removals deactivate.',
        "Application scope: any app can own portals, components and themes (like Service Portal and Workspace content): a scoped app, a global application (scope name \"global\", always named by sys_id) or plain Global (app \"global\"). New ones land in the user's current application (get_context scope.authoringApp, with its kind and label); a portal's pages, placements and menus follow the portal's app. Editing a record needs its app to be current (wrong_scope otherwise: switch_app, and tell the user it changes their picker). Pass app on writes to pin the target app. Global applications and plain Global need a named in-progress update set of theirs current (switch_app and create_portal require updateSet for them; Default sets are refused: needs_app_update_set), their server scripts (server.js, menu conditions, variant and criteria scripts) run as ES5, and their components take a namespace of their own. Scoped and global applications get a dependency on React Portal automatically on their first write (dry runs show it). An admin can turn either Global kind off (x_312987_portal.scopes.allow_global_apps, x_312987_portal.scopes.allow_plain_global): writes then answer kind_disabled; stop and tell the user. Using React Portal's own components and themes from any app is fine; components or themes of a third app trigger a cross-app warning (they won't travel in the portal app's update set).",
        dry,
    ]
        .filter(Boolean)
        .join(' ');
}

export async function startServer(config: Config, opts: { name?: string; rpfVersion?: string } = {}): Promise<void> {
    const problem = configProblem(config);
    toolHost.rpfVersion = opts.rpfVersion || VERSION;
    toolHost.forge = process.env.RPFORGE_MCP_HOST === 'forge';
    toolHost.instanceConfigured = !problem;
    const client = new ForgeClient(config);
    const tag = opts.name || 'forge-mcp';
    const log = (msg: string) => process.stderr.write(`[${tag}] ${msg}\n`);

    /** Instance state, checked at startup and re-checked when a call is refused for being disabled. */
    let blocked = problem;

    async function checkStatus(): Promise<void> {
        if (problem) return;
        try {
            const s: any = await client.get('/status');
            if (!s.enabled) {
                blocked = `Forge is disabled on this instance (${s.property || 'x_312987_portal.forge.mcp.enabled'} is not true). Ask an admin to enable it.`;
            } else {
                blocked = '';
                log(
                    `connected to ${config.instance} as ${s.user} via ${describeAuth(config)} (author=${s.capabilities.author}, design=${s.capabilities.design})${config.forceDryRun ? ' [FORGE_DRY_RUN: every write is a dry run]' : ''}`
                );
            }
        } catch (e) {
            const err = e as ForgeError;
            blocked =
                err.code === 'forge_api_missing'
                    ? 'The Forge API is not installed on this instance (React Portal without Forge).'
                    : `Can't reach Forge on ${config.instance}: ${err.message}`;
        }
        if (blocked) log(blocked);
    }

    // Started by the Forge app for a Claude subscription chat (claude/turn.ts sets it).
    const forgeHost = process.env.RPFORGE_MCP_HOST === 'forge';
    const ajv = new Ajv({ allErrors: true, strict: false });
    const validators = new Map(TOOLS.map((t) => [t.name, ajv.compile(t.inputSchema)]));

    const server = new Server(
        // serverInfo: rpf's version when `rpf mcp` started it (read from rpf's package.json, bundled at build time).
        { name: 'forge', version: toolHost.rpfVersion },
        {
            capabilities: { tools: {}, prompts: {}, resources: {} },
            instructions: serverInstructions(config.forceDryRun, forgeHost),
        }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema as any,
            annotations: {
                readOnlyHint: !t.write && !t.localWrite,
                destructiveHint: false,
                idempotentHint: !t.write,
                openWorldHint: false,
            },
            // Claude Code defers MCP tools behind its tool search; in Forge sessions the tools every turn uses load
            // up front, which saves a ToolSearch round trip per chat.
            ...(forgeHost && ALWAYS_LOAD_IN_FORGE.includes(t.name) ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
        })),
    }));

    // Prompts: guided workflows the user can pick in Claude (Studio Themes: design_theme).
    const PROMPTS = [
        {
            name: 'design_theme',
            description:
                'Design a React Portal theme (colors, fonts, radius; light and dark, contrast-safe) and create it with Forge.',
            arguments: [
                { name: 'brief', description: 'What the portal is for and the look you want', required: false },
                { name: 'base', description: 'A theme or preset key to start from (optional)', required: false },
            ],
        },
    ];

    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: PROMPTS }));

    server.setRequestHandler(GetPromptRequestSchema, async (req) => {
        if (req.params.name !== 'design_theme') throw new Error(`No prompt ${req.params.name}`);
        const a: any = req.params.arguments || {};
        return {
            description: PROMPTS[0].description,
            messages: [
                {
                    role: 'user' as const,
                    content: {
                        type: 'text' as const,
                        text: designThemePrompt(String(a.brief || ''), a.base ? String(a.base) : undefined),
                    },
                },
            ],
        };
    });

    // Resources: the agent guides (forge-core/guides), the same files rpforge installs as Claude Code skills.
    const GUIDE_URI = 'forge://guides/';
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: listGuides().map((g) => ({
            uri: GUIDE_URI + g.path,
            name: g.path,
            title: g.title,
            description: g.description,
            mimeType: 'text/markdown',
        })),
    }));

    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
        const uri = String(req.params.uri || '');
        const body = uri.startsWith(GUIDE_URI) ? readGuide(uri.slice(GUIDE_URI.length)) : null;
        if (body === null) throw new Error(`No resource ${uri}`);
        return { contents: [{ uri, mimeType: 'text/markdown', text: body }] };
    });

    function text(value: unknown, isError = false) {
        // Compact JSON: tool results go straight into the model's context. A result's image field ({ mimeType, data })
        // becomes an image content block (the rpf dev tools' screenshots) instead of base64 in the JSON.
        const v: any = value;
        if (v && typeof v === 'object' && v.image && typeof v.image.data === 'string') {
            const { image, ...rest } = v;
            return {
                content: [
                    { type: 'text' as const, text: JSON.stringify(rest) },
                    { type: 'image' as const, data: image.data, mimeType: image.mimeType || 'image/png' },
                ],
                isError,
            };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError };
    }

    /**
     * Local workspaces (.plans/forge-local-workspace.md §8): get_context and list_portals name them, and a remote
     * write to a portal that has one says so (the change becomes an instance change for workspace_status).
     */
    function decorate(name: string, write: boolean, args: any, result: any): void {
        if (!result || typeof result !== 'object') return;
        try {
            if (name === 'get_context' || name === 'list_portals') {
                const ws = knownWorkspaces(config.instance);
                if (!ws.length) return;
                if (name === 'get_context')
                    result.workspaces = ws.map((w) => ({ portal: w.portal.slug, dir: w.label, app: w.app }));
                const list = Array.isArray(result) ? result : Array.isArray(result.portals) ? result.portals : null;
                if (list)
                    for (const p of list) {
                        const w = ws.find((x) => x.portal.id === p.id || x.portal.slug === p.slug);
                        if (w && p && typeof p === 'object') p.workspace = w.label;
                    }
                return;
            }
            if (!write) return;
            const warn = remoteWriteWarning(config.instance, name, args, result);
            if (warn) result.workspace = warn;
        } catch (e) {
            log(`workspace lookup failed: ${(e as Error).message}`);
        }
    }

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
        const tool = TOOLS.find((t) => t.name === req.params.name);
        if (!tool) return text({ error: { code: 'unknown_tool', message: `No tool ${req.params.name}` } }, true);
        // Local knowledge tools (orientation, examples, scaffold_component) keep working without the instance.
        if (blocked && !tool.offline) await checkStatus();
        if (blocked && !tool.offline) return text({ error: { code: 'forge_unavailable', message: blocked } }, true);
        const args: any = { ...(req.params.arguments || {}) };
        const validate = validators.get(tool.name)!;
        const valid = (validate as (data: unknown) => boolean)(args);
        if (!valid) {
            return text(
                {
                    error: {
                        code: 'invalid_input',
                        message: 'Input does not match the schema',
                        details: validate.errors,
                    },
                },
                true
            );
        }
        if (tool.write && config.forceDryRun) args.dryRun = true;
        try {
            const result: any = await tool.run(client, args);
            // A real write already showed its diffs in the dry run: drop the hunks to keep the context small.
            if (tool.write && result && result.dryRun === false && result.plan && Array.isArray(result.plan.files)) {
                for (const f of result.plan.files) delete f.hunk;
            }
            decorate(tool.name, tool.write, args, result);
            return text(tool.write && config.forceDryRun ? { forcedDryRun: true, ...result } : result);
        } catch (e) {
            if (e instanceof ForgeError) {
                if (e.code === 'forge_mcp_disabled') blocked = e.message;
                return text(
                    { error: { status: e.status, code: e.code, message: e.message, details: e.details } },
                    true
                );
            }
            // Local reference errors carry their own code (not_found, bad_path, no_ui_session…).
            // A target that didn't resolve (snapshot.ts: ref_unknown, ref_stale, not_found), e.g. dev_snapshot's scope.
            if (e instanceof RefError || e instanceof ParityError || e instanceof TargetError)
                return text({ error: { code: e.code, message: e.message } }, true);
            // A refused dev_act (actionability.ts): the reason code, the message naming the element and what is in
            // the way, and its details (the cover, the click point, the options); nothing was dispatched.
            if (e instanceof ActionError)
                return text(
                    { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } },
                    true
                );
            // Local refusals may carry their own code (switch_app / create_portal: needs_app_update_set); keep it so
            // the answer matches the instance's refusal.
            const own = e && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : '';
            return text({ error: { code: own || 'client_error', message: String((e as Error).message || e) } }, true);
        }
    });

    await checkStatus();
    await server.connect(new StdioServerTransport());
    // The rpf dev tools' browsers (windows rpf launched) close with the server.
    const shutdown = () => void closeAgentBrowsers().finally(() => process.exit(0));
    process.stdin.once('close', shutdown);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    log(`ready (${TOOLS.length} tools)`);
}
