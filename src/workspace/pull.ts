import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { ForgeClient } from '../client.ts';
import { canonicalJson, sha256 } from './normalize.ts';
import { fetchImage, fetchSnapshot, type Snapshot } from './snapshot.ts';
import { serialize } from './serialize.ts';
import {
    APPS_ROOT,
    ensureForgeDir,
    formatFile,
    importPortal,
    listFiles,
    MANIFEST,
    writeBytes,
    writeText,
} from './layout.ts';
import { instanceKey, readManifest, writeManifest, type Manifest } from './manifest.ts';
import { compareDirs, type Comparison } from './compare.ts';
import { analyze, componentDir, fileHash, FORMATTED } from './status.ts';
import { resync } from './resolve.ts';
import { decompose } from './units.ts';

/**
 * workspace_pull (.plans/forge-local-workspace.md §3): read one portal through GET /workspace/snapshot and
 * write it as apps/<name>/ (or `out`).
 *
 * - fresh: the folder doesn't exist or is empty: every file is written, plus the manifest and .forge/base/.
 * - adopt: the folder has files but no manifest (apps/saleswon/ today): nothing is overwritten. The instance
 *   becomes the base (manifest + .forge/base/), and the local differences are reported.
 * - resync: the folder has a manifest. Three-way (status.ts, resolve.ts): instance changes are taken, local
 *   changes kept, conflicts left local with the instance copy in .forge/conflicts/; records deleted on the
 *   instance are removed locally (reported); records removed locally are restored unless keepRemoved.
 *
 * Never writes to the instance.
 */

export interface PullArgs {
    portal: string;
    out?: string;
    name?: string;
    updateSet?: string;
    ignore?: string[];
    images?: string[];
    mode?: 'auto' | 'fresh' | 'adopt';
    budgetKb?: number;
    /** Resync: leave records removed locally removed (default: restore them from the instance). */
    keepRemoved?: boolean;
}

function targetDir(args: PullArgs, slug: string): string {
    if (args.out) return isAbsolute(args.out) ? args.out : resolve(args.out);
    const name = args.name || slug;
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`Workspace name "${name}": lowercase letters, digits and -`);
    return join(APPS_ROOT, name);
}

function pickUpdateSet(snap: Snapshot, wanted: string): { id: string; name: string } {
    const sets = snap.updateSets;
    if (wanted) {
        const hit = sets.filter((s) => s.name === wanted || s.id === wanted);
        if (hit.length !== 1)
            throw new Error(
                `Update set "${wanted}": ${hit.length} in-progress sets of ${snap.portal.app.scope} match (in progress: ${sets.map((s) => s.name).join(', ') || 'none'})`
            );
        return hit[0];
    }
    throw new Error(
        `Which update set should pushes of ${snap.portal.slug} write into? Pass updateSet: one of the in-progress sets of ${snap.portal.app.scope}: ${sets.map((s) => `"${s.name}"`).join(', ') || 'none (create one first)'}`
    );
}

export async function pull(client: ForgeClient, args: PullArgs): Promise<Record<string, unknown>> {
    const started = Date.now();
    const snap = await fetchSnapshot(client, args.portal, { budgetKb: args.budgetKb });
    const dir = targetDir(args, snap.portal.slug);
    const key = instanceKey(snap.instance);
    const manifest: Manifest = readManifest(dir) || { format: 1, ignore: [], images: [], instances: {} };
    const hasManifest = existsSync(join(dir, MANIFEST));
    const existing = existsSync(dir) ? listFiles(dir) : [];
    const mode = hasManifest ? 'resync' : existing.length ? 'adopt' : 'fresh';
    if (args.mode === 'fresh' && mode !== 'fresh')
        throw new Error(`${dir} is not empty: a fresh pull needs an empty or new folder (mode: auto adopts it)`);
    if (args.mode === 'adopt' && mode !== 'adopt') throw new Error(`${dir}: nothing to adopt (mode ${mode})`);
    const prior = manifest.instances[key];
    if (prior && prior.portal.id !== snap.portal.id)
        throw new Error(
            `${dir} tracks portal ${prior.portal.slug} (${prior.portal.id}) on ${key}, not ${snap.portal.slug}`
        );

    // Settings: arguments, then the manifest, then (adopt) the local portal.mjs.
    let localPortal: any = null;
    if (existing.includes('portal.mjs')) {
        try {
            localPortal = await importPortal(join(dir, 'portal.mjs'));
        } catch (e) {
            if (mode === 'adopt') throw new Error(`portal.mjs doesn't load: ${(e as Error).message}`);
        }
    }
    if (localPortal && localPortal.slug && localPortal.slug !== snap.portal.slug)
        throw new Error(`${dir}/portal.mjs is portal "${localPortal.slug}", not "${snap.portal.slug}"`);
    const updateSet = pickUpdateSet(
        snap,
        args.updateSet || (prior && prior.updateSet.name) || (localPortal && localPortal.updateSet) || ''
    );
    for (const k of args.ignore || []) if (!manifest.ignore.includes(k)) manifest.ignore.push(k);
    for (const n of args.images || []) if (!manifest.images.includes(n)) manifest.images.push(n);
    if (mode === 'adopt')
        for (const p of existing)
            if (p.startsWith('assets/') && !manifest.images.includes(p.slice(7))) manifest.images.push(p.slice(7));

    const s = serialize(snap, { updateSet: updateSet.name, ignore: manifest.ignore });
    const unknownIgnores = manifest.ignore.filter((k) => !s.ignored.includes(k));

    // Prettier for generated files.
    for (const [p, c] of s.files) if (FORMATTED.test(p)) s.files.set(p, await formatFile(p, c));
    const forge = ensureForgeDir(dir);
    const base = join(forge, 'base');

    // Resync: three-way. Instance changes are taken, local changes kept, conflicts reported (resolve.ts).
    if (mode === 'resync') {
        if (!prior)
            throw new Error(
                `${dir} tracks ${Object.keys(manifest.instances).join(', ')}, not ${key}: pull ${key} into another folder`
            );
        prior.updateSet = updateSet;
        await writeManifest(dir, manifest);
        const a = await analyze(dir, client, { snapshot: snap, full: true });
        const r = await resync(client, a, {
            keepRemoved: args.keepRemoved,
            instState: {
                url: snap.instance,
                app: snap.portal.app,
                updateSet,
                reactPortal: snap.reactPortal,
                syncedAt: new Date().toISOString(),
                syncedBy: 'pull',
                user: snap.user,
                schemaHash: sha256(canonicalJson(snap.schema)),
                dependencies: s.dependencies,
            },
        });
        writeFileSync(join(forge, 'snapshot.json'), JSON.stringify(snap), 'utf8');
        return {
            mode,
            dir,
            portal: snap.portal,
            updateSet,
            reactPortal: snap.reactPortal,
            ...r,
            unknownIgnores,
            hashMismatches: s.hashMismatches,
            notes: s.notes.concat(a.notes),
            ms: Date.now() - started,
        };
    }

    // Images: the ones any pulled file names, plus the manifest's list.
    const text = [...s.files.values()].join('\n');
    const wanted = snap.images.filter((im) => manifest.images.includes(im.name) || text.includes(im.name));
    const missingIncludes = manifest.images.filter((n) => !snap.images.some((im) => im.name === n));
    const images: Record<string, Uint8Array> = {};
    const imageNotes: string[] = [];
    for (const im of wanted) {
        let got: Awaited<ReturnType<typeof fetchImage>>;
        try {
            got = await fetchImage(client, snap.portal.slug, im.name);
        } catch (e: any) {
            // An image row with no attachment (e.g. a create that failed halfway): nothing to pull. Status then
            // shows the local file as new, and the next push fills the row.
            if (e && e.code === 'not_found') {
                imageNotes.push(`${im.name}: no attachment on the instance; skipped`);
                continue;
            }
            throw e;
        }
        const bytes = Buffer.from(got.base64, 'base64');
        const h = sha256(bytes);
        if (im.sha256 && h !== im.sha256)
            imageNotes.push(`${im.name}: content sha256 ${h} ≠ attachment hash ${im.sha256}`);
        images[im.name] = bytes;
    }

    // File-space hashes in the manifest (status.ts fileHash; hashVersion 2) and a unit hash per structure record.
    for (const [k, rec] of Object.entries(s.records)) {
        if (!rec.files) continue;
        const prefix = k.startsWith('component:') ? componentDir(k.slice(10)) : `themes/${k.slice(6)}/`;
        for (const name of Object.keys(rec.files))
            rec.files[name] = fileHash(prefix + name, s.files.get(prefix + name)!);
    }
    const units = decompose(s.portal).units;
    for (const [k, rec] of Object.entries(s.records)) if (units.has(k)) rec.unit = units.get(k)!.hash;

    // The instance rendering: .forge/base/ (what status compares against), and the raw snapshot.
    rmSync(base, { recursive: true, force: true });
    for (const [p, c] of s.files) writeText(base, p, c);
    for (const [n, b] of Object.entries(images)) writeBytes(base, 'assets/' + n, b);
    writeFileSync(join(forge, 'snapshot.json'), JSON.stringify(snap), 'utf8');

    let comparison: Comparison | null = null;
    let written = 0;
    if (mode === 'adopt') comparison = await compareDirs(base, dir);
    else {
        for (const [p, c] of s.files) {
            writeText(dir, p, c);
            written++;
        }
        for (const [n, b] of Object.entries(images)) {
            writeBytes(dir, 'assets/' + n, b);
            written++;
        }
    }

    const imgState: Manifest['instances'][string]['images'] = {};
    for (const im of wanted) {
        // Skipped above (no attachment): not in the base, so a push treats it as a create and fills the row.
        if (!images[im.name]) continue;
        imgState[im.name] = {
            id: im.id,
            scope: im.scope,
            sha256: sha256(images[im.name]),
            size: images[im.name].length,
            modCount: im.modCount,
        };
    }
    manifest.instances[key] = {
        url: snap.instance,
        app: snap.portal.app,
        updateSet,
        portal: { slug: snap.portal.slug, id: snap.portal.id },
        reactPortal: snap.reactPortal,
        syncedAt: new Date().toISOString(),
        syncedBy: mode === 'adopt' ? 'adopt' : 'pull',
        user: snap.user,
        schemaHash: sha256(canonicalJson(snap.schema)),
        records: s.records,
        images: imgState,
        dependencies: s.dependencies,
        hashVersion: 2,
    };
    await writeManifest(dir, manifest);

    const count = (prefix: string) => Object.keys(s.records).filter((k) => k.startsWith(prefix)).length;
    return {
        mode,
        dir,
        portal: snap.portal,
        updateSet,
        reactPortal: snap.reactPortal,
        counts: {
            components: count('component:'),
            sourceFiles: count('file:'),
            pages: count('page:'),
            variants: count('variant:'),
            panels: count('panel:'),
            menus: count('menu:'),
            items: count('item:'),
            placements: count('placement:'),
            criteriaLists: count('criteria:'),
            theme: count('theme:'),
            images: wanted.length,
            files: s.files.size + wanted.length,
        },
        written,
        ignored: s.ignored,
        unknownIgnores,
        imagesNotPulled: snap.images.filter((im) => !wanted.includes(im)).map((im) => im.name),
        missingIncludes,
        dependencies: Object.keys(s.dependencies).length,
        hashMismatches: s.hashMismatches,
        notes: s.notes.concat(imageNotes),
        differences: comparison ? brief(comparison) : undefined,
        ms: Date.now() - started,
    };
}

function brief(c: Comparison) {
    return {
        same: c.same,
        onlyInstance: c.onlyA,
        onlyLocal: c.onlyB,
        differ: c.differ,
        portal: c.portal,
    };
}
