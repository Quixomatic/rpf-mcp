# Forge MCP

Build React Portal portals and components from **Claude Code** or **Claude Desktop**. Forge MCP is a
local [MCP](https://modelcontextprotocol.io) server (Bun, stdio). Its tools call the instance's Forge API
(`/api/x_312987_portal/rp_forge`) **as your ServiceNow user**, so your React Portal Studio roles decide what
it can do:
- developer = component code;
- designer = portals, pages, placements, menus, themes.

No AI runs on the instance and no AI keys are stored there; your Claude does the thinking.

Design: `.plans/studio-ai-builder.md` §14 (tools) and §15 (kill switch & removal).

## Setup

Needs [Bun](https://bun.sh) 1.4+ and a ServiceNow user with a React Portal Studio role.

```sh
cd packages/forge-mcp
bun install
cp .env.example .env      # then fill in RP_INSTANCE, RP_USER, RP_PASSWORD (.env is gitignored)
bun run check             # verifies the credentials and that Forge is enabled; prints your capabilities
```

Settings come from the environment first, then `packages/forge-mcp/.env`:

| Variable | Meaning |
|---|---|
| `RP_INSTANCE` | `https://<instance>.service-now.com` |
| `FORGE_AUTH` | Sign-in kind: `basic` (default), `oauth-password`, `oauth-client`, `oauth-code`, `bearer`, `apikey`, `mtls`, `session` (see [Authentication](#authentication)) |
| `RP_USER`, `RP_PASSWORD` | Basic auth (dev) and the password grant. Use a user with a Studio role. |
| `RP_TOKEN` | An OAuth bearer token |
| `FORGE_DRY_RUN` | `1` turns every write into a dry run |
| `FORGE_TIMEOUT_MS` | Per-request timeout (default 280000) |

Credentials are never committed: `.mcp.json` only references `${RP_…}` variables, and `.env` is gitignored.

### Claude Code

The repo root's `.mcp.json` registers the server for this project:

```json
{
    "mcpServers": {
        "forge": {
            "command": "bun",
            "args": ["run", "packages/forge-mcp/src/index.ts"],
            "env": { "RP_INSTANCE": "${RP_INSTANCE:-}", "FORGE_AUTH": "${FORGE_AUTH:-}", "RP_USER": "${RP_USER:-}", "…": "…" }
        }
    }
}
```

1. Start `claude` in the repo root.
2. Approve the project server when asked (or run `/mcp`).
3. Empty variables fall back to `packages/forge-mcp/.env`, so either export them in your shell or fill in the
   `.env` file.

To add it to another project or globally instead:

```sh
claude mcp add forge --scope user -e RP_INSTANCE=https://dev189813.service-now.com -e RP_USER=you -e RP_PASSWORD=… -- bun run C:/path/to/react-portal/packages/forge-mcp/src/index.ts
```

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings → Developer → Edit config), then restart Claude Desktop. Use
an absolute path. You can leave the `env` values out and keep them in `packages/forge-mcp/.env`.

```json
{
    "mcpServers": {
        "forge": {
            "command": "bun",
            "args": ["run", "C:\\Users\\you\\…\\react-portal\\packages\\forge-mcp\\src\\index.ts"],
            "env": {
                "RP_INSTANCE": "https://dev189813.service-now.com",
                "RP_USER": "you",
                "RP_PASSWORD": "…"
            }
        }
    }
}
```

## Safety

- **Your roles apply.** Every call runs as you, and the instance checks your Studio duty per operation.
- **Writes follow the application scope** (`docs/guide/concepts/other-app-portals.md`). Any app can own portals,
  components and themes:
  - editing a record needs the user's current application (their application picker) to be the record's app;
  - new portals, components and themes land in the current app, never Global;
  - a portal's pages, placements, menus etc. follow the portal's app.

  Otherwise the write answers `wrong_scope` with the owning app. `switch_app` changes the picker, optionally with an
  update set of that app, and it sticks for the following calls (it writes the user's own current application and
  update set preferences, so it applies to their whole session, their browser included). Every write takes an optional `app` (scope name or sys_id): the
  instance refuses the write unless that app is current, so an agent never writes into whatever app the picker
  happens to be on. Placing a component of a third app (neither the portal's nor React Portal) adds a cross-app
  warning to the plan.
- **Dry run everywhere.** Every write tool accepts `dryRun: true`. The instance validates everything (roles,
  references, regions, option keys, and a full compile of component files through Studio's `check()`) and
  returns exactly what would change: records to create / update / deactivate, field changes, and file diffs.
  The real write runs the same prepared arguments, so the plan and the result can't drift.
  `FORGE_DRY_RUN=1` forces dry runs for a whole session.
- **No deletes.** Removing a page, side panel, page variant, placement or menu item deactivates it. As in
  Studio, `set_criteria` replaces a user criteria list (links left out are removed, never the criteria records);
  `apply_spec` never removes anything and reports what the spec doesn't list in `plan.unlisted`.
- **New portals are drafts** (inactive), always. Forge can't publish: `create_portal` and `update_portal` refuse
  `active: true`. Publishing is a Studio action that needs the publish capability (the `x_312987_portal.publisher`
  role).
- **Kill switch.** Setting `x_312987_portal.forge.mcp.enabled` to anything but `true` blocks the whole Forge
  API, and any Studio API request sent by forge-mcp (header `X-RP-Client: forge-mcp`), with a 403. The server
  then answers every tool with "Forge is disabled on this instance".
  - Honest limit: someone holding credentials can call the Studio API directly without the header. That's the
    same as using Studio itself, with the same roles. The switch kills the MCP channel; it doesn't remove
    Studio.

## Tools

| Tool | Kind | What it does |
|---|---|---|
| `get_context` | read | Your user, Studio capabilities, application scope (current app, where new records land), instance URL |
| `switch_app` | write | Switch your current application (the picker) by scope name or sys_id, optionally with an update set (`updateSet`); returns what's current afterwards, verified by a fresh request. Applies to the user's whole session |
| `list_components` | read | Search components to reuse (description, option keys, build state) |
| `describe_component` | read | Metadata, options schema, defaults, exports, build state and diagnostics |
| `read_component_source` | read | A component's files (developers) |
| `list_portals` / `get_portal` | read | Portals; one portal's pages, panels, variants, portal-wide placements, layouts, menus |
| `get_page` | read | One page's regions and placements |
| `list_themes` / `get_theme` | read | Themes; one theme's tokens and stylesheet |
| `search_docs` / `read_doc` / `lookup_api` | read | The React Portal guide and API reference |
| `search_icons` | read | Lucide icon names |
| `describe_table` | read | Field metadata of a table you can read (never record data) |
| `get_preview` | read | Portal / Studio URLs and the build state of everything placed on a page |
| `get_execution_log` | read | Your own server-script runs (newest first): correlation id, outcome, component, error, `scriptError { line, message }`; filters `component`, `portal`, `since` (ISO or `30m` / `2h` / `1d`), `level`, `limit` |
| `check_component` | read | Compile proposed files without saving |
| `create_component` | write | New component with starter files |
| `write_component_files` | write | Create / replace / delete files, compile, return diagnostics |
| `edit_component_file` | write | Exact replacements in one file, compile |
| `create_portal` / `update_portal` | write | Draft portal; name, theme, layout, home page, settings. `starter: 'basic'` copies the starter template portal (chrome, menus, side panels and, with `starterPages` (default true), its pages; property `x_312987_portal.forge.starter_portal`) |
| `create_theme` / `update_theme` | write | Tokens (flat, or `{ light, dark }`) and stylesheet. `create_theme` takes `from`: a theme / preset key, `{ color, tint?, contrast?, radius?, sans?, serif?, mono? }` (a full contrast-safe palette, made locally with Studio's color code) or `{ css }` (shadcn theme CSS or JSON); the result lists contrast pairs below target |
| `create_page` / `update_page` | write | Pages, their `layoutOptions` included (checked against the layout's options schema; `active:false` removes) |
| `place_component` / `update_placement` / `remove_placement` | write | Placements on pages, page variants (`variant`), portal regions, panels, block zones |
| `set_menu` | write | Declare a whole menu (unlisted items deactivated) |
| `create_panel` / `update_panel` | write | Side panels: key, title, icon, pages (routes; empty = every page), body (`default` / `full`), width, roles, order, active |
| `create_variant` / `update_variant` | write | Page variants: page, key, name, title, condition (param condition, checked with the runtime parser), order, roles, active, clone (default true), layout, contentWidth |
| `set_criteria` | write | Audience of a portal, page, panel, menu item, variant or placement: roles, and the `can` / `cannot` user criteria lists (each replaces its list) |
| `apply_spec` | write | A declarative portal spec (pages, variants, panels, menus, placements by key) in one plan, one batch, one reprocess; idempotent, never deletes (`plan.unlisted`). Format: `docs/guide/studio/forge-mcp.md#apply_spec` |

## Prompts

| Prompt | What |
|---|---|
| `design_theme` | Arguments `brief` (what the portal is for, the look) and `base` (a theme or preset key, optional). Guides Claude through designing a contrast-safe theme with the curated fonts and creating it with `create_theme` (dry run first). |

The color helpers (`src/themes.ts`) import the host's `packages/portal-host/src/runtime/color.js` (culori from `packages/portal-host/node_modules`): run `pnpm install` in `packages/portal-host` once.

## Acceptance test

`bun run test:acceptance` drives the server through a real MCP client against the configured instance:
1. reads;
2. dry-run-only writes;
3. dry run → real for each write, checking that the real plan matches the dry run, including a deliberate
   compile error and its fix;
4. forced dry-run mode;
5. clean-up (deactivate only).

It creates and reuses portal `forge-test` (inactive) and component `forgetest/forge-test-card`.

`bun run test:acceptance-f` dry-runs the F3–F7 tools (side panels, page variants, audiences, the execution log,
`apply_spec`) against `sp`, refusals included; nothing is written. `bun run test:acceptance-f -- --real` runs one
real cycle on the draft portal `forge-f-test` (created from source `empty` when missing): a panel, a variant with a
placement, criteria, `apply_spec` twice (the second run must plan nothing) and the execution log. Set
`FORGE_TEST_CRITERIA` to a user criteria name to include a `can` list step.

## Authentication

Every sign-in kind resolves to a real ServiceNow user, and Forge applies that user's Studio roles. Pick the kind
with `FORGE_AUTH` (unset: `RP_TOKEN` → `bearer`, `RP_COOKIE` → `session`, `RP_API_KEY` → `apikey`, else `basic`).
Code: `src/auth.ts` (providers, token cache, refresh), `src/auth-cli.ts` (`auth login|status|logout`), `src/client.ts`
(one `send()` for the Forge API, the Table API reads and the picker call; one retry after a 401).

| `FORGE_AUTH` | Settings | Runs as | Instance setup |
|---|---|---|---|
| `basic` | `RP_USER`, `RP_PASSWORD` | that user | none |
| `oauth-password` | `RP_OAUTH_CLIENT_ID`, `RP_OAUTH_CLIENT_SECRET`, `RP_USER`, `RP_PASSWORD` | that user | Application Registry client |
| `oauth-client` | `RP_OAUTH_CLIENT_ID`, `RP_OAUTH_CLIENT_SECRET` | the client's OAuth Application User | client with that user + `glide.oauth.inbound.client.credential.grant_type.enabled=true` |
| `oauth-code` | none: `RP_OAUTH_CLIENT_ID` defaults to `react-portal-forge-mcp`; `RP_OAUTH_REDIRECT_URI` defaults to `http://localhost:8765/callback` | whoever signs in in the browser | none: React Portal installs the public PKCE client **Forge MCP** |
| `bearer` | `RP_TOKEN` | the token's user | any OAuth client; not refreshed |
| `apikey` | `RP_API_KEY`, `RP_API_KEY_HEADER` (default `x-sn-apikey`) | the key's user | REST API Key + API key auth profile + an API access policy on `rp_forge` |
| `mtls` | `RP_CLIENT_CERT`, `RP_CLIENT_KEY` (PEM), `RP_CLIENT_KEY_PASSPHRASE`, `RP_CA_CERT` | the mapped user | CA Certificate Chain + User to Certificate Mapping |
| `session` | `RP_COOKIE`, `RP_USER_TOKEN` (the tab's `g_ck`) | the browser session's user | none |

`RP_CLIENT_CERT` / `RP_CLIENT_KEY` are presented under any kind, so a certificate can sit under OAuth or basic too.

React Portal installs one OAuth client with the app (`src/fluent/forge/oauth-client.now.ts`): **Forge MCP**, a public
client with PKCE always on, client ID `react-portal-forge-mcp`, Redirect URL `http://localhost:8765/callback`, access
tokens 30 minutes, refresh tokens 100 days. It has no secret, so it covers `oauth-code` only. `oauth-password` and
`oauth-client` need a confidential client an admin creates by hand (the guide has the steps); set its ID and secret in
`RP_OAUTH_CLIENT_ID` / `RP_OAUTH_CLIENT_SECRET`. A custom `RP_OAUTH_CLIENT_ID` also overrides the default for `oauth-code`.

OAuth tokens are cached in `~/.forge-mcp/tokens.json` (`FORGE_TOKEN_STORE`; owner-only, never in the repo, never
logged), refreshed a minute before expiry and once more after a 401; the password and client grants then re-grant.

```sh
bun run auth login     # oauth-code: browser sign-in with PKCE via the loopback redirect (--no-browser, --paste)
bun run auth status    # kind, cached token expiry, who Forge runs as
bun run auth logout    # revoke + forget the cached token
```

Errors name the kind: `unauthenticated` (401, with `FORGE_AUTH=<kind>`, the instance's message and the usual cause),
`forbidden` (403: a signed-in user without a Studio role, or a token scope / access policy), `oauth_token_failed`
(a grant refused, with that grant's requirements), `login_required` (oauth-code without a valid refresh token).

The full per-kind setup, including the `rp_forge` API access policy an API key needs, is in
`docs/guide/studio/forge-mcp.md#authentication`. Design: `.plans/forge-local-workspace.md` §13.

Tests: `bun run test:auth` (every kind against a mocked instance, mTLS with throwaway certificates when openssl is on
PATH) and `bun run test:auth-live` (read-only against the configured instance: basic, a real browser-style
session, and every other kind whose settings are present; get_context, list_portals, a scratch workspace pull +
status of `saleswon`).

## Removing Forge

The package is self-contained. Delete `packages/forge-mcp/` and `.mcp.json`. The instance side is
`src/server/forge/`, `src/fluent/forge/` and the one header gate in `src/server/api/studio-api.ts` `studio()`
(see §15 of the plan).
