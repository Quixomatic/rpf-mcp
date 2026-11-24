import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeClient } from '../client.ts';
import { ensureForgeDir, formatFile, REPO_ROOT } from './layout.ts';
import { analyze, report, recordOfPath, type Analysis } from './status.ts';
import { checkComponents, dryRunPush } from './push.ts';
import { captureCoverage } from './capture.ts';

/**
 * workspace_check (.plans/forge-local-workspace.md §5): everything a push would run into, in one report, with
 * no instance writes.
 *
 *   status      the three-way analysis (conflicts, markers, local changes)
 *   local       Prettier on every changed file (the repo's .prettierrc.json), a small lint of component code
 *               (compiler reserved names, responsive display variants that lose to later widget sheets),
 *               optional tsc (a generated .forge/tsconfig.json over the host's runtime and kit types)
 *   instance    the push dry run with check: true, so the instance compiles every changed component with the
 *               new files (source-service check(), nothing saved) and validates every record (refs, regions,
 *               counters, scope). Its planHash can be pushed directly. When the push is refused (conflicts),
 *               the changed components are still compiled.
 *   updateSet   (updateSet: true) the update-set coverage of capture.ts
 */

export interface CheckArgs {
    workspace: string;
    force?: boolean;
    removeFiles?: string[];
    tsc?: boolean;
    updateSet?: boolean;
}

const PRETTIER_EXT = /\.(tsx?|jsx?|mjs|cjs|css|json)$/;
const CODE_EXT = /\.(tsx?|jsx?)$/;

/* ---------------- Local checks ---------------- */

/** Text files that differ locally (local changes, conflicts, new files): what a push would send. */
function changedFiles(a: Analysis): string[] {
    const out = a.entries
        .filter((e) => !e.unit && e.l !== null && (e.state === 'local' || e.state === 'conflict'))
        .map((e) => e.id)
        .filter((p) => !p.startsWith('assets/'));
    if (a.entries.some((e) => e.unit && (e.state === 'local' || e.state === 'conflict'))) out.unshift('portal.mjs');
    return out;
}

async function prettierCheck(
    a: Analysis,
    files: string[]
): Promise<{ checked: number; unformatted: string[]; errors: string[] }> {
    const unformatted: string[] = [];
    const errors: string[] = [];
    let checked = 0;
    for (const p of files) {
        if (!PRETTIER_EXT.test(p)) continue;
        const text = readFileSync(join(a.dir, p), 'utf8');
        checked++;
        try {
            if ((await formatFile(p, text)) !== text) unformatted.push(p);
        } catch (e) {
            errors.push(`${p}: ${String((e as Error).message).split('\n')[0]}`);
        }
    }
    return { checked, unformatted, errors };
}

interface LintHit {
    file: string;
    line: number;
    rule: string;
    message: string;
}

const RESERVED =
    /\b(?:const|let|var|function|class)\s+(exports|module|require)\b|[({,]\s*(exports|module|require)\s*[,}:=)]/;
const DISPLAY_VARIANT =
    /(?:^|[\s"'`])((?:max-)?(?:sm|md|lg|xl|2xl):(?:block|flex|grid|hidden|inline|inline-block|inline-flex|contents|table))(?![!\w-])/;

/** Component code lint: rules the instance compiler can't see until it's too late (memory: compiler-reserved-names, widget-tailwind-cascade-bug). */
export function lintText(file: string, text: string): LintHit[] {
    const hits: LintHit[] = [];
    if (!CODE_EXT.test(file)) return hits;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (/^\s*(\/\/|\*)/.test(ln)) continue;
        const r = RESERVED.exec(ln);
        if (r)
            hits.push({
                file,
                line: i + 1,
                rule: 'reserved-name',
                message: `"${r[1] || r[2]}" as a local, parameter or prop shadows the compiled module object (Sucrase CJS): rename it`,
            });
        const d = DISPLAY_VARIANT.exec(ln);
        if (d)
            hits.push({
                file,
                line: i + 1,
                rule: 'display-variant',
                message: `${d[1]} can lose to a base display utility of a widget styled later on the page: use ${d[1]}! if it must win`,
            });
    }
    return hits;
}

function lint(a: Analysis, files: string[]): LintHit[] {
    const out: LintHit[] = [];
    for (const p of files)
        if (p.startsWith('components/')) out.push(...lintText(p, readFileSync(join(a.dir, p), 'utf8')));
    return out;
}

/** tsc --noEmit over the workspace's components with the host's runtime and kit types (informational). */
function tscCheck(a: Analysis, files: string[]): Record<string, unknown> {
    const tscJs = join(REPO_ROOT, 'node_modules', 'typescript', 'lib', 'tsc.js');
    if (!existsSync(tscJs)) return { skipped: `TypeScript not found at ${tscJs} (npm install in the repo root)` };
    const forge = ensureForgeDir(a.dir);
    const types = join(REPO_ROOT, 'packages', 'portal-host', 'types').split('\\').join('/');
    const nm = join(REPO_ROOT, 'node_modules').split('\\').join('/');
    // Workspace components resolve to their own folders; every other components:/utilities: import is `any`.
    writeFileSync(
        join(forge, 'stubs.d.ts'),
        "declare module 'components:*';\ndeclare module 'utilities:*';\ndeclare module '*.css';\n",
        'utf8'
    );
    const config = {
        compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            jsx: 'react-jsx',
            noEmit: true,
            strict: false,
            skipLibCheck: true,
            allowJs: false,
            esModuleInterop: true,
            allowImportingTsExtensions: true,
            typeRoots: [nm + '/@types'],
            types: ['react'],
            baseUrl: '..',
            paths: {
                'components:*': ['components/@*/main.tsx', 'components/@app/*/main.tsx'],
                'utilities:*': ['components/@*/main.tsx', 'components/@app/*/main.tsx'],
            },
        },
        include: ['../components/**/*.tsx', '../components/**/*.ts', 'stubs.d.ts', types + '/*.d.ts'],
    };
    writeFileSync(join(forge, 'tsconfig.json'), JSON.stringify(config, null, 4) + '\n', 'utf8');
    const r = spawnSync('node', [tscJs, '-p', join(forge, 'tsconfig.json'), '--pretty', 'false'], {
        cwd: forge,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    const lines = String(r.stdout || '')
        .split(/\r?\n/)
        .filter((l) => /error TS\d+/.test(l));
    const norm = (l: string) => l.replace(/\\/g, '/').replace(/^\.\.\//, '');
    const changed = new Set(files);
    const inChanged = lines.map(norm).filter((l) => [...changed].some((f) => l.startsWith(f + '(')));
    return {
        config: '.forge/tsconfig.json',
        errors: lines.length,
        inChangedFiles: inChanged.length,
        diagnostics: inChanged.slice(0, 50),
        note: 'Informational: the instance compile (Sucrase, no type check) is authoritative; imports outside the workspace are typed as any.',
    };
}

/* ---------------- The tool ---------------- */

export async function check(client: ForgeClient, args: CheckArgs): Promise<Record<string, unknown>> {
    const started = Date.now();
    const a = await analyze(args.workspace, client, { full: true });
    const rep: any = report(a);
    const files = changedFiles(a);

    const prettier = await prettierCheck(a, files);
    const lintHits = lint(a, files);
    const tsc = args.tsc ? tscCheck(a, files) : undefined;

    // The push dry run with compile checks (saves .forge/last-plan.json: its planHash is pushable).
    let push: any;
    try {
        push = await dryRunPush(
            client,
            { workspace: a.dir, force: args.force, removeFiles: args.removeFiles },
            { analysis: a, check: true }
        );
    } catch (e) {
        push = { refused: true, reason: (e as Error).message, details: (e as any).details };
    }
    let compiles: unknown[] = [];
    const compileProblems: string[] = [];
    if (push.refused) {
        const c = await checkComponents(client, a);
        compiles = c.checks;
        compileProblems.push(...c.problems);
    } else for (const ch of push.chunks || []) compiles.push(...(ch.checks || []));
    const compileErrors = compiles.filter((c: any) => !c.ok);

    const updateSet = args.updateSet ? await captureCoverage(client, a) : undefined;

    const changedComponents = [
        ...new Set(files.filter((p) => p.startsWith('components/')).map((p) => recordOfPath(p).group)),
    ];
    const problems: string[] = [];
    if (rep.conflicts.length) problems.push(`${rep.conflicts.length} conflict(s)`);
    if (rep.markers.length) problems.push(`conflict markers in ${rep.markers.join(', ')}`);
    if (compileErrors.length) problems.push(`${compileErrors.length} component(s) don't compile`);
    if (prettier.unformatted.length) problems.push(`${prettier.unformatted.length} file(s) not Prettier-formatted`);
    if (prettier.errors.length) problems.push(`${prettier.errors.length} file(s) Prettier can't parse`);
    if (lintHits.some((h) => h.rule === 'reserved-name')) problems.push('compiler reserved names in component code');
    if (push.refused) problems.push(`push refused: ${push.reason}`);
    if (push.problems && push.problems.length) problems.push(...push.problems);
    if (updateSet && (updateSet as any).error) problems.push(String((updateSet as any).error));
    else if (updateSet && !(updateSet as any).ok)
        problems.push(`${(updateSet as any).counts.gaps} record(s) not captured in the update set`);

    return {
        dir: a.dir,
        portal: a.inst.portal,
        ok: !problems.length,
        problems,
        status: {
            counts: rep.counts,
            conflicts: rep.conflicts.length ? rep.conflicts : undefined,
            markers: rep.markers.length ? rep.markers : undefined,
            hints: rep.hints.length ? rep.hints : undefined,
        },
        changed: { files: files.length, components: changedComponents },
        local: {
            prettier,
            lint: lintHits.length ? lintHits : undefined,
            tsc,
        },
        instance: {
            compiles,
            compileProblems: compileProblems.length ? compileProblems : undefined,
            push: push.refused
                ? { refused: true, reason: push.reason, conflicts: push.conflicts }
                : {
                      nothingToPush: push.nothingToPush,
                      planHash: push.planHash,
                      next: push.next,
                      chunks: (push.chunks || []).map((c: any) => ({ ...c, checks: undefined })),
                      kept: push.kept,
                      problems: push.problems,
                      overwrites: push.overwrites,
                      instanceChangesLeftAlone: push.instanceChangesLeftAlone,
                  },
        },
        updateSet,
        ms: Date.now() - started,
    };
}
