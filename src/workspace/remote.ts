import { existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, join, relative } from 'node:path';
import { APPS_ROOT, MANIFEST, REPO_ROOT } from './layout.ts';
import { instanceKey, readManifest } from './manifest.ts';

/**
 * Remote and local together (.plans/forge-local-workspace.md §8). A portal "has a workspace" when a
 * forge.workspace.json under apps/ (or a folder in FORGE_WORKSPACE_ROOTS) tracks it on this instance. Remote
 * writes keep working on such a portal; their result carries a warning, because the next workspace_status
 * shows the change as an instance change (workspace_pull takes it).
 */

export interface KnownWorkspace {
    dir: string;
    /** apps/<name> when under the repo, else the absolute folder. */
    label: string;
    portal: { slug: string; id: string };
    app: string;
    /** Every sys_id the manifest tracks (records, images). */
    ids: Set<string>;
    /** Component uniqueIds the workspace owns. */
    components: Set<string>;
}

function candidates(): string[] {
    const roots = [APPS_ROOT, ...(process.env.FORGE_WORKSPACE_ROOTS || '').split(delimiter).filter(Boolean)];
    const out: string[] = [];
    for (const root of roots) {
        if (!existsSync(root)) continue;
        if (existsSync(join(root, MANIFEST))) out.push(root);
        for (const name of readdirSync(root)) {
            const d = join(root, name);
            try {
                if (statSync(d).isDirectory() && existsSync(join(d, MANIFEST))) out.push(d);
            } catch {
                // unreadable entry
            }
        }
    }
    return [...new Set(out)];
}

/** Workspaces that track a portal on this instance. */
export function knownWorkspaces(instanceUrl: string): KnownWorkspace[] {
    const key = instanceKey(instanceUrl);
    const out: KnownWorkspace[] = [];
    for (const dir of candidates()) {
        let m;
        try {
            m = readManifest(dir);
        } catch {
            continue;
        }
        const inst = m && m.instances[key];
        if (!inst) continue;
        const ids = new Set<string>([inst.portal.id]);
        const components = new Set<string>();
        for (const [k, r] of Object.entries(inst.records)) {
            for (const id of String(r.id || '').split(',')) if (id) ids.add(id);
            if (k.startsWith('component:')) components.add(k.slice('component:'.length));
        }
        for (const im of Object.values(inst.images || {})) ids.add(im.id);
        const rel = relative(REPO_ROOT, dir).split('\\').join('/');
        out.push({
            dir,
            label: rel && !rel.startsWith('..') ? rel : dir,
            portal: inst.portal,
            app: inst.app.scope,
            ids,
            components,
        });
    }
    return out;
}

const ID = /^[0-9a-f]{32}$/;

/** Every string in a value (args, results), depth-limited. */
function strings(v: unknown, out: string[], depth = 0): void {
    if (depth > 8 || out.length > 5000) return;
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out, depth + 1);
}

/** The workspaces a remote write touches: by portal slug or ref, a tracked sys_id, or a workspace component. */
export function touchedWorkspaces(instanceUrl: string, args: any, result: unknown): KnownWorkspace[] {
    const all = knownWorkspaces(instanceUrl);
    if (!all.length) return [];
    const vals: string[] = [];
    strings(args, vals);
    const resVals: string[] = [];
    strings(result, resVals);
    return all.filter((w) => {
        const slug = w.portal.slug;
        for (const v of vals) {
            if (v === slug || v === w.portal.id || v.startsWith(slug + ':')) return true;
            if (ID.test(v) && w.ids.has(v)) return true;
            if (w.components.has(v)) return true;
        }
        for (const v of resVals) if (ID.test(v) && (v === w.portal.id || w.ids.has(v))) return true;
        return false;
    });
}

/** The warning a remote write's result carries, or null. */
export function remoteWriteWarning(instanceUrl: string, tool: string, args: any, result: any): unknown {
    if (tool.startsWith('workspace_') || tool === 'switch_app') return null;
    let hits: KnownWorkspace[];
    try {
        hits = touchedWorkspaces(instanceUrl, args, result);
    } catch {
        return null;
    }
    if (!hits.length) return null;
    const dry = !!(result && result.dryRun);
    return hits.map((w) => ({
        dir: w.label,
        portal: w.portal.slug,
        warning: `Portal ${w.portal.slug} has a local workspace at ${w.label}: ${dry ? 'this write would show' : 'this change shows'} in workspace_status as an instance change; run workspace_pull to take it into the files (or prefer editing the files and workspace_push).`,
    }));
}
