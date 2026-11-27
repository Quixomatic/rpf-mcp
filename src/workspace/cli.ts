#!/usr/bin/env bun
/**
 * Forge workspaces from a terminal or CI: the same functions as the MCP's workspace_* tools, same settings
 * (RP_INSTANCE, FORGE_AUTH and its sign-in settings, packages/forge-mcp/.env; see the README).
 *
 *   bun run packages/forge-mcp/src/workspace/cli.ts <command> <workspace|portal> [options]
 *
 *   pull <portal>       [--name n] [--out dir] [--update-set name] [--mode auto|fresh|adopt] [--keep-removed]
 *                       [--ignore key,key] [--images a.svg,b.png]
 *   status <ws>
 *   diff <ws> <key…>    [--against auto|base|instance|local-instance]
 *   resolve <ws> <take-instance|take-local|merge> <key…>
 *   check <ws>          [--force] [--tsc] [--update-set] [--remove-files a,b]
 *   push <ws>           [--force] [--remove-files a,b] [--reprocess]          (dry run)
 *   push <ws> --plan-hash <hash> [--force] [--remove-files a,b]              (the real push)
 *   rename <ws> <from> <to>
 *
 * <ws> is a folder name under apps/ or a path. Output is the tool's JSON (--compact for one line). Exit code 1
 * when the result is an error, a refusal, a check that isn't ok, or a status with conflicts.
 */
import { loadConfig, configProblem } from '../config.ts';
import { ForgeClient, ForgeError } from '@quixomatic/forge-core/client.ts';
import { pull } from '@quixomatic/forge-core/workspace/pull.ts';
import { status } from '@quixomatic/forge-core/workspace/status.ts';
import { diff } from '@quixomatic/forge-core/workspace/diff.ts';
import { resolveEntries } from '@quixomatic/forge-core/workspace/resolve.ts';
import { push } from '@quixomatic/forge-core/workspace/push.ts';
import { check } from '@quixomatic/forge-core/workspace/check.ts';
import { rename } from '@quixomatic/forge-core/workspace/rename.ts';

const argv = process.argv.slice(2);
/** Flags that take a value (--update-set does for pull; for check it's a switch). */
const VALUED = new Set(['name', 'out', 'mode', 'ignore', 'images', 'against', 'removeFiles', 'planHash']);
if (argv[0] === 'pull') VALUED.add('updateSet');
const flags: Record<string, string | boolean> = {};
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
        pos.push(a);
        continue;
    }
    const eq = a.indexOf('=');
    const name = (eq > 0 ? a.slice(2, eq) : a.slice(2)).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    if (eq > 0) flags[name] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && VALUED.has(name)) flags[name] = argv[++i];
    else flags[name] = true;
}
function listFlag(v: string | boolean | undefined): string[] | undefined {
    return typeof v === 'string'
        ? v
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean)
        : undefined;
}

const [cmd, ws, ...rest] = pos;
if (!cmd || flags.help || flags.h) {
    console.log(USAGE());
    process.exit(cmd ? 0 : 2);
}

const config = loadConfig();
const problem = configProblem(config);
if (problem && cmd !== 'rename') {
    console.error(problem);
    process.exit(2);
}
const client = new ForgeClient(config);

let out: any;
try {
    if (!ws) throw new Error(`${cmd} needs a workspace (or a portal for pull)`);
    switch (cmd) {
        case 'pull':
            out = await pull(client, {
                portal: ws,
                name: flags.name as string,
                out: flags.out as string,
                updateSet: typeof flags.updateSet === 'string' ? flags.updateSet : undefined,
                mode: flags.mode as any,
                keepRemoved: !!flags.keepRemoved,
                ignore: listFlag(flags.ignore),
                images: listFlag(flags.images),
            } as any);
            break;
        case 'status':
            out = await status(client, { workspace: ws });
            break;
        case 'diff':
            out = await diff(client, { workspace: ws, keys: rest, against: flags.against as any } as any);
            break;
        case 'resolve':
            out = await resolveEntries(client, { workspace: ws, action: rest[0] as any, keys: rest.slice(1) } as any);
            break;
        case 'check':
            out = await check(client, {
                workspace: ws,
                force: !!flags.force,
                tsc: !!flags.tsc,
                updateSet: !!flags.updateSet,
                removeFiles: listFlag(flags.removeFiles),
            });
            break;
        case 'push':
            out = await push(client, {
                workspace: ws,
                force: !!flags.force,
                planHash: typeof flags.planHash === 'string' ? flags.planHash : undefined,
                dryRun: typeof flags.planHash === 'string' ? false : true,
                removeFiles: listFlag(flags.removeFiles),
                reprocess: !!flags.reprocess,
            });
            break;
        case 'rename':
            out = await rename({ workspace: ws, from: rest[0], to: rest[1] });
            break;
        default:
            throw new Error(`Unknown command ${cmd}\n\n${USAGE()}`);
    }
} catch (e) {
    const err = e as ForgeError;
    out = { error: { code: err.code || 'client_error', message: err.message, details: err.details } };
}
console.log(flags.compact ? JSON.stringify(out) : JSON.stringify(out, null, 2));
const failed =
    !out ||
    out.error ||
    out.refused ||
    out.failed ||
    (cmd === 'check' && out.ok === false) ||
    (cmd === 'status' && out.counts && out.counts.conflicts > 0);
process.exit(failed ? 1 : 0);

function USAGE(): string {
    return [
        'Usage: bun run packages/forge-mcp/src/workspace/cli.ts <command> <workspace|portal> [options]',
        '  pull <portal> [--name n] [--out dir] [--update-set name] [--mode auto|fresh|adopt] [--keep-removed]',
        '  status <ws>',
        '  diff <ws> <key…> [--against auto|base|instance|local-instance]',
        '  resolve <ws> <take-instance|take-local|merge> <key…>',
        '  check <ws> [--force] [--tsc] [--update-set] [--remove-files a,b]',
        '  push <ws> [--force] [--remove-files a,b] [--reprocess]   (dry run; prints planHash)',
        '  push <ws> --plan-hash <hash> [--force]                   (the real push)',
        '  rename <ws> <from> <to>',
        'Options: --compact (one-line JSON)',
    ].join('\n');
}
