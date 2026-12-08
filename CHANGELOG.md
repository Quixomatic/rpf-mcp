# Changelog

All notable changes to @quixomatic/rpf-mcp. The public rpf packages are released in lockstep:
every release round gives all of them the same version.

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
