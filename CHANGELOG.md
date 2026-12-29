# Changelog

All notable changes to @quixomatic/rpf-mcp. The public rpf packages are released in lockstep:
every release round gives all of them the same version.

## 1.0.16 (unreleased)

- Lockstep release with the other rpf packages. The MCP tools are unchanged (Forge's approvals are Forge's own gate).
- **`auth login` in the browser can't be cancelled or crashed by another page** (from rpf-core): only the redirect with
  the sign-in's own state ends the wait.

## 1.0.15 (2026-12-15)

- **Git and Prettier run nothing a project names** (rpf-core): the workspace tools use your own git settings, and a
  workspace's Prettier configuration only when it is plain data, with a note when one was left out.

## 1.0.14 (2026-12-15)

- **`portal.mjs` is read as data** (rpf-core): the workspace tools refuse code in it, with the line and column, and never
  run it.
- `annotation_list` is newest first by when they were saved, and `annotation_read` says when a record was saved from the
  `rpf dev` page, to be checked with the user.

## 1.0.13 (2026-12-12)

- **Portals in global applications and plain Global.** Every `app` / `targetApp` description says how to name an
  application (sys_id, `global` for plain Global, or a scope name only one app has; a shared name answers
  `ambiguous_app`), the named update set rule (`needs_app_update_set`) and the two switches (`kind_disabled`). The
  server instructions and README cover the three kinds, ES5 server scripts, namespaces and the automatic dependency
  on React Portal.
- `switch_app` and `create_portal` require `updateSet` when `app` is a global application or plain Global (checked
  against the instance's authoring list; nothing is sent without it), so a switch never leaves Global Default current.
  The refusal answers with code `needs_app_update_set`, the same code the instance uses (it was `client_error`).
- `workspace_pull` takes `namespace` for a new workspace; `scaffold_component` gives a bare key the workspace's
  namespace. Test: `test/apps.ts`.

## 1.0.12 (2026-12-11)

- Lockstep release with the other rpf packages. No changes in this package.

## 1.0.11 (2026-12-11)

- Lockstep release with the other rpf packages. No changes in this package.

## 1.0.10 (2026-12-09)
- `dev_snapshot` (new, read-only): the open dev page as text lines with refs (`- button "Save" [@e12]`), whole page
  (shadow roots and iframes), with hints for unnamed and look-alike controls. Options: `interactive`, `selector`
  (scope to every match of a ref or selector), `depth`, `compact`, `modal`, `delta` (only what changed since the
  last snapshot with the same options), `maxChars` (default 16000; long pages are cut with a note). A new tool
  rather than a `dev_inspect` option: it returns text with its own options, and `dev_inspect` keeps its JSON
  sections (console, network, server calls) unchanged.
- `dev_act` takes refs from `dev_snapshot` as its selector, and its result has `observe`: what the action changed,
  one line per change with refs for new elements (`~ button "Pause" [@e13] (was: button "Start")`), `unchanged`,
  or a line saying the page navigated. `observe: false` skips it. The page report is unchanged.
- The server instructions and `dev_inspect`'s description point to `dev_snapshot` for finding what to click.
- `dev_act` checks its target before acting (rpf-core `dev/actionability.ts`): a hidden, disabled, off-screen,
  detached or covered target is refused at once with a coded error (`error.code` `not_visible`, `disabled`,
  `off_screen`, `covered`, `detached`, `not_found`; `details` carries the cover and the click point), nothing
  dispatched, instead of a click that "succeeded" on nothing. New actions `fill` (replace a field's value) and
  `check` / `uncheck`; `type` refuses `not_editable` / `read_only`; `select` also drives ARIA comboboxes and
  listboxes and refuses `option_not_found` (listing the options), `ambiguous`, `not_selectable`. The result's
  `action` field reports the element, toggle state, the field's value, `selected` and `warnings` (`value_changed`
  when a mask or `maxlength` changed typed text, `state_unchanged`). Descriptions updated.
- A ref or selector that doesn't resolve (`ref_unknown`, `ref_stale`, `not_found`) comes back as a coded error from
  every dev tool, `dev_snapshot`'s scope included, instead of `client_error`.

## 1.0.9 (2026-12-08)
- `lookup_api` and `search_catalog` descriptions mention the new fields from rpf-core: `use`, `usages` and
  `effects` on manifest entries, and the instance's synonym list (React Portal 1.90+, Studio's Library parity).

## 1.0.8 (2026-12-06)

- Lockstep release with the other rpf packages (rpf-core 1.0.8: the `rpf dev` proxy guards; rpf-forge 1.0.8: the mini player). No changes in this package.

## 1.0.7 (2026-12-05)

- Lockstep release with the other rpf packages (rpf-forge 1.0.7: the Build plan tab). No changes in this package.

## 1.0.6 (2026-12-05)

- Lockstep release with the other rpf packages. No changes in this package.

## 1.0.5 (2026-12-05)

- Tests: `test/auth.ts` waits until the OAuth callback port can be bound again (at most 10 s) instead of a fixed
  500 ms before the forged-state login.

## 1.0.4 (2026-12-04)

- `workspace_types`: the editor types of a local workspace, the same as `rpf types` (rpf-core 1.0.4): `tsconfig.json`
  when missing, `.forge/types/`, and `.forge/deps/` (read-only copies of imported records). `deps: false` stays
  offline, `check: true` reports what is stale, `tsconfig` decides the root config. A local write (never the
  instance).
- `workspace_pull` refreshes the editor types after the pull (`types: false` skips it, `deps: false` skips the
  copies); the result reports them as `types`. `workspace_check { tsc: true }` uses the same config.
- Tests: `test/schema.ts` (the tool's schema, a local run and its check).

## 1.0.3 (2026-12-04)

- `test/cleanup-forge-f-test.js` deletes the portal's view rules from `x_312987_portal_view_config` (React Portal
  1.85+, where only view rules carry `portal`) and finds their criteria links by `owner_table` =
  `x_312987_portal_view_config`.

- `test/cleanup-forge-f-test.js` (the forge-f-test acceptance cleanup) deletes the portal's user criteria links from
  `x_312987_portal_criteria_link` (React Portal 1.80+), found through their owners by `owner_table` + `owner` and
  re-checked in code, instead of the 14 legacy m2m tables React Portal 1.81 dropped.

## 1.0.2 (2026-12-02)

- `workspace_behind`: is a workspace behind its instance (one metadata read: changed records, who and when, collisions
  with local edits) and its git upstream (after a fetch)? `workspace_pull` takes `check: true` (the re-pull's dry run,
  nothing written) and `git: true` (fast-forward the workspace's git branch). The instructions tell agents to check
  before editing an existing workspace and to pull git first, then the instance.

## 1.0.1 (2026-12-01)

- `auth login` (FORGE_AUTH=oauth-code) checks the instance for the OAuth client first (rpf-core): an instance without
  React Portal's client stops with `oauth_client_missing` and a clear message instead of opening the browser on an
  error page. README: React Portal sign-in with `rpf auth add <url> --oauth --login`, and the fixed redirect.

## 1.0.0 (2026-11-30)

- First release as its own repository, split out of the React Portal tooling with its history. Earlier changes are in
  the history of this repository and in [rpf's changelog](https://github.com/Quixomatic/rpf-cli/blob/main/CHANGELOG.md).
