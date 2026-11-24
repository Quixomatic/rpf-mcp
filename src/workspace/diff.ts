import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeClient } from '../client.ts';
import { diffData } from './compare.ts';
import { FORGE_DIR } from './layout.ts';
import { analyze, isBinary, type Analysis, type Entry, type SnapshotSource } from './status.ts';
import { select } from './resolve.ts';
import { ownFields, type Unit } from './units.ts';

/**
 * workspace_diff (.plans/forge-local-workspace.md §4.2): what changed, per entry. Files as unified diffs
 * (git diff --no-index), portal.mjs units as field diffs. Sides: base → local (the local change),
 * base → instance (the instance change), local → instance (what a pull would bring; reversed, what a push
 * would write). `auto` shows the change(s) behind the entry's state.
 */

export type Against = 'auto' | 'base' | 'instance' | 'local-instance';
export type Side = 'base' | 'local' | 'instance';

const MAX_CHARS = 20000;

export function unifiedDiff(
    dir: string,
    path: string,
    from: Side,
    a: string | null,
    to: Side,
    b: string | null
): string {
    const tmp = join(dir, FORGE_DIR, 'tmp');
    mkdirSync(tmp, { recursive: true });
    const fa = join(tmp, 'a');
    const fb = join(tmp, 'b');
    writeFileSync(fa, (a ?? '').replace(/\r\n/g, '\n'), 'utf8');
    writeFileSync(fb, (b ?? '').replace(/\r\n/g, '\n'), 'utf8');
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '-U3', fa, fb], { maxBuffer: 64 * 1024 * 1024 });
    rmSync(tmp, { recursive: true, force: true });
    const body = String(r.stdout).split('\n');
    const at = body.findIndex((l) => l.startsWith('@@'));
    const hunks = at >= 0 ? body.slice(at).join('\n') : '';
    return `--- ${a === null ? '/dev/null' : from + '/' + path}\n+++ ${b === null ? '/dev/null' : to + '/' + path}\n${hunks}`;
}

function text(a: Analysis, side: Side, path: string): string | null {
    if (side === 'local') return existsSync(join(a.dir, path)) ? readFileSync(join(a.dir, path), 'utf8') : null;
    if (side === 'base') {
        const c = a.base.content(path);
        return c ? c.toString('utf8') : null;
    }
    return a.rFiles && a.rFiles.has(path) ? a.rFiles.get(path)! : null;
}

function unitOf(a: Analysis, side: Side, key: string): Unit | null | undefined {
    if (side === 'local') return a.lUnits.get(key) || null;
    if (side === 'instance') return a.rUnits.get(key) || null;
    const b = a.base.units.has(key) ? a.base.units.get(key) : null;
    return b && !b.node ? undefined : b;
}

const valueOf = (u: Unit) => (u.kind === 'criteria' ? u.value : ownFields(u.kind, u.node));

function pairsFor(e: Entry, against: Against): [Side, Side][] {
    if (against === 'base') return [['base', 'local']];
    if (against === 'instance') return [['base', 'instance']];
    if (against === 'local-instance') return [['local', 'instance']];
    if (e.state === 'local' || e.state === 'converged') return [['base', 'local']];
    if (e.state === 'instance') return [['base', 'instance']];
    if (e.state === 'conflict')
        return e.b === undefined
            ? [['local', 'instance']]
            : [
                  ['base', 'local'],
                  ['base', 'instance'],
              ];
    return [];
}

export interface DiffArgs {
    workspace: string;
    keys: string[];
    against?: Against;
}

export async function diff(
    client: ForgeClient | null,
    args: DiffArgs,
    source?: SnapshotSource
): Promise<Record<string, unknown>> {
    const started = Date.now();
    const a = await analyze(args.workspace, client, { full: true, source });
    const against = args.against || 'auto';
    const { entries, unknown } = select(a, args.keys, against !== 'auto');
    const out: Record<string, unknown>[] = [];
    let budget = MAX_CHARS;
    for (const e of entries) {
        const item: Record<string, unknown> = { id: e.id, state: e.state, change: e.change };
        if (e.b === undefined) item.note = 'no known base (.forge/base/ missing and not in git or on the instance)';
        const diffs: Record<string, unknown>[] = [];
        for (const [from, to] of pairsFor(e, against)) {
            if (hashOf(e, from) === hashOf(e, to) && hashOf(e, from) !== undefined) continue;
            if (e.unit) {
                const ua = unitOf(a, from, e.id);
                const ub = unitOf(a, to, e.id);
                if (ua === undefined || ub === undefined) {
                    diffs.push({ from, to, unavailable: 'base content unknown' });
                    continue;
                }
                const d: Record<string, unknown> = { from, to };
                if (!ua) d.created = valueOf(ub!);
                else if (!ub) d.removed = valueOf(ua);
                else {
                    d.fields = diffData(valueOf(ua), valueOf(ub)).map((x) => ({
                        path: x.path,
                        [from]: x.a,
                        [to]: x.b,
                    }));
                    if (ua.parent !== ub.parent || ua.slot !== ub.slot)
                        d.moved = { [from]: `${ua.parent} ${ua.slot}`, [to]: `${ub.parent} ${ub.slot}` };
                }
                diffs.push(d);
                continue;
            }
            if (isBinary(e.id)) {
                diffs.push({ from, to, binary: true, [from]: hashOf(e, from), [to]: hashOf(e, to) });
                continue;
            }
            const ta = text(a, from, e.id);
            const tb = text(a, to, e.id);
            if (from === 'base' && ta === null && e.b) {
                diffs.push({ from, to, unavailable: 'base content unknown' });
                continue;
            }
            let u = unifiedDiff(a.dir, e.id, from, ta, to, tb);
            if (u.length > budget) {
                u = u.slice(0, Math.max(0, budget)) + '\n… (truncated: ask for this key alone)';
                item.truncated = true;
            }
            budget -= u.length;
            diffs.push({ from, to, diff: u });
        }
        if (!diffs.length) continue;
        item.diffs = diffs;
        out.push(item);
    }
    return { against, entries: out, unknownKeys: unknown, ms: Date.now() - started };
}

function hashOf(e: Entry, side: Side): string | null | undefined {
    return side === 'local' ? e.l : side === 'base' ? e.b : e.r;
}
