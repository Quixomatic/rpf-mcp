import type { ForgeClient } from '../client.ts';
import type { Analysis } from './status.ts';

/**
 * workspace_check updateSet (.plans/forge-local-workspace.md §7): is every record the workspace's portal needs
 * captured in the workspace's update set? Read-only. The MCP's own engine (the idea of scripts/ship-check.mjs,
 * not its code): the records come from the analysis (the instance now: portal.mjs records, criteria links,
 * components, source files, the theme, the tracked images), plus the derived rows a target needs to render
 * without a compile (builds, build assets and deps of those components and the theme, the portal's release and
 * its entries). Each row is looked up in sys_update_xml by name (<table>_<sys_id>).
 *
 *   in set       the set carries it (stale: the live row changed after the captured copy)
 *   earlier      only in completed sets of the same app (shipped before; fine if those went first)
 *   other set    captured only in another set (named): a gap
 *   none         in no update set: a gap
 *   delete       the set deletes it on the target: a gap
 *
 * Only rows of the portal's app must be in the set. React Portal's rows ship with React Portal (the target
 * needs the same version); rows of a third app are cross-app warnings.
 *
 * sys_update_xml has no Forge read, so this uses the Table API with the same credentials (the platform's ACLs
 * apply: reading update sets normally needs admin).
 */

const P = 'x_312987_portal_';
const RP_SCOPE_NAME = 'x_312987_portal';
const IN_CHUNK = 40;

interface Row {
    key: string;
    table: string;
    id: string;
    scope: string;
    updatedOn: string;
    derived?: boolean;
}

export interface CaptureLine {
    key: string;
    table: string;
    id: string;
    status: 'in set' | 'earlier' | 'other set' | 'none' | 'delete';
    stale?: boolean;
    sets?: string[];
}

const chunked = <T>(xs: T[], n: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
    return out;
};

async function readIn(
    client: ForgeClient,
    table: string,
    field: string,
    values: string[],
    fields: string[],
    extra = ''
): Promise<Record<string, string>[]> {
    const out: Record<string, string>[] = [];
    for (const part of chunked([...new Set(values)].filter(Boolean), IN_CHUNK))
        out.push(...(await client.tableRead(table, `${field}IN${part.join(',')}${extra}`, fields)));
    return out;
}

/** Every row the portal needs: the workspace's records now, and the derived build / release rows. */
async function neededRows(client: ForgeClient, a: Analysis): Promise<Row[]> {
    const rows: Row[] = [];
    const seen = new Set<string>();
    const add = (r: Row) => {
        if (!r.id || seen.has(r.table + r.id)) return;
        seen.add(r.table + r.id);
        rows.push(r);
    };
    const byId = new Map<string, { scope: string; updatedOn: string }>();
    for (const r of a.snap.records) byId.set(r.id, { scope: r.scope, updatedOn: r.updatedOn });
    for (const c of a.snap.components) {
        byId.set(c.id, { scope: c.scope, updatedOn: c.updatedOn });
        for (const f of c.files) byId.set(f.id, { scope: f.scope, updatedOn: f.updatedOn });
    }
    for (const [key, rec] of Object.entries(a.ser.records))
        for (const id of rec.id.split(',').filter(Boolean)) {
            const s = byId.get(id);
            add({ key, table: rec.table, id, scope: s ? s.scope : rec.scope, updatedOn: s ? s.updatedOn : '' });
        }
    for (const im of a.snap.images)
        if (a.inst.images[im.name] || a.manifest.images.includes(im.name))
            add({ key: `image:${im.name}`, table: 'db_image', id: im.id, scope: im.scope, updatedOn: im.updatedOn });

    // Derived: builds of the workspace's components and theme, their assets and deps; the release and entries.
    const owners: string[] = a.snap.components.map((c) => `component:${c.id}`);
    const theme = Object.entries(a.ser.records).find(([k]) => k.startsWith('theme:'));
    if (theme) owners.push(`theme:${theme[1].id}`);
    const base = ['sys_id', 'sys_scope', 'sys_updated_on'];
    const builds = await readIn(client, P + 'build', 'owner_key', owners, [...base, 'owner_key']);
    for (const b of builds)
        add({
            key: `build:${b.owner_key}`,
            table: P + 'build',
            id: b.sys_id,
            scope: b.sys_scope,
            updatedOn: b.sys_updated_on,
            derived: true,
        });
    const buildIds = builds.map((b) => b.sys_id);
    for (const t of ['build_asset', 'build_dep'])
        for (const r of await readIn(client, P + t, 'build', buildIds, [...base, 'build']))
            add({
                key: `${t}:${r.build}`,
                table: P + t,
                id: r.sys_id,
                scope: r.sys_scope,
                updatedOn: r.sys_updated_on,
                derived: true,
            });
    const releases = await client.tableRead(P + 'release', `portal=${a.snap.portal.id}`, base);
    for (const r of releases)
        add({
            key: `release:${a.snap.portal.slug}`,
            table: P + 'release',
            id: r.sys_id,
            scope: r.sys_scope,
            updatedOn: r.sys_updated_on,
            derived: true,
        });
    for (const r of await readIn(
        client,
        P + 'release_entry',
        'release',
        releases.map((x) => x.sys_id),
        [...base, 'release']
    ))
        add({
            key: `release_entry:${a.snap.portal.slug}`,
            table: P + 'release_entry',
            id: r.sys_id,
            scope: r.sys_scope,
            updatedOn: r.sys_updated_on,
            derived: true,
        });
    return rows;
}

export async function captureCoverage(client: ForgeClient, a: Analysis): Promise<Record<string, unknown>> {
    const started = Date.now();
    const setId = a.inst.updateSet.id;
    const appId = a.inst.app.id;
    let rows: Row[];
    let xml: Record<string, string>[];
    try {
        rows = await neededRows(client, a);
        xml = await readIn(
            client,
            'sys_update_xml',
            'name',
            rows.map((r) => `${r.table}_${r.id}`),
            ['name', 'update_set', 'action', 'sys_updated_on']
        );
    } catch (e) {
        return { error: `The update-set check couldn't read the instance: ${(e as Error).message}` };
    }
    const sets = new Map<string, Record<string, string>>();
    for (const s of await readIn(
        client,
        'sys_update_set',
        'sys_id',
        xml.map((x) => x.update_set),
        ['sys_id', 'name', 'state', 'application']
    ))
        sets.set(s.sys_id, s);
    const byName = new Map<string, Record<string, string>[]>();
    for (const x of xml) {
        if (!byName.has(x.name)) byName.set(x.name, []);
        byName.get(x.name)!.push(x);
    }
    const setName = (id: string) => (sets.get(id) ? sets.get(id)!.name : id);

    // Scope names for the report (React Portal's own rows, third apps).
    const scopes = new Map<string, string>([[appId, a.inst.app.scope]]);
    const otherScopes = [...new Set(rows.map((r) => r.scope))].filter((s) => s && !scopes.has(s));
    if (otherScopes.length)
        for (const s of await readIn(client, 'sys_scope', 'sys_id', otherScopes, ['sys_id', 'scope']))
            scopes.set(s.sys_id, s.scope);

    const gaps: CaptureLine[] = [];
    const stale: CaptureLine[] = [];
    const earlier: CaptureLine[] = [];
    const crossApp: { key: string; table: string; id: string; scope: string }[] = [];
    const counts: Record<string, number> = {
        needed: rows.length,
        inSet: 0,
        earlier: 0,
        gaps: 0,
        stale: 0,
        reactPortal: 0,
        crossApp: 0,
    };
    for (const r of rows) {
        const scope = scopes.get(r.scope) || r.scope;
        if (r.scope !== appId) {
            if (scope === RP_SCOPE_NAME) counts.reactPortal++;
            else {
                counts.crossApp++;
                crossApp.push({ key: r.key, table: r.table, id: r.id, scope });
            }
            continue;
        }
        const versions = byName.get(`${r.table}_${r.id}`) || [];
        const mine = versions.find((x) => x.update_set === setId);
        const line: CaptureLine = { key: r.key, table: r.table, id: r.id, status: 'none' };
        if (mine && mine.action === 'DELETE') line.status = 'delete';
        else if (mine) {
            line.status = 'in set';
            if (r.updatedOn && mine.sys_updated_on && r.updatedOn > mine.sys_updated_on) line.stale = true;
        } else if (versions.length) {
            const done = versions.filter((x) => {
                const s = sets.get(x.update_set);
                return s && s.application === appId && s.state === 'complete';
            });
            line.status = done.length === versions.length ? 'earlier' : 'other set';
            line.sets = [...new Set(versions.map((x) => setName(x.update_set)))];
        }
        if (line.status === 'in set') {
            counts.inSet++;
            if (line.stale) {
                counts.stale++;
                stale.push(line);
            }
        } else if (line.status === 'earlier') {
            counts.earlier++;
            earlier.push(line);
        } else {
            counts.gaps++;
            gaps.push(line);
        }
    }
    return {
        updateSet: { name: a.inst.updateSet.name, id: setId },
        app: a.inst.app.scope,
        ok: !gaps.length,
        counts,
        gaps: gaps.length ? gaps : undefined,
        stale: stale.length ? stale : undefined,
        earlier: earlier.length ? earlier : undefined,
        crossApp: crossApp.length ? crossApp : undefined,
        next: gaps.length
            ? `Capture the gaps in "${a.inst.updateSet.name}": touch the records (a no-op save in the portal's app with that set current) or use "Add to Update Set"; derived rows (builds, release) are recaptured by a workspace_push { reprocess: true }.`
            : undefined,
        notes: [
            'Images: the db_image row is checked; its attachment travels with the db_image capture.',
            `React Portal's own rows ship with React Portal ${a.snap.reactPortal}: the target needs that version.`,
        ],
        ms: Date.now() - started,
    };
}
