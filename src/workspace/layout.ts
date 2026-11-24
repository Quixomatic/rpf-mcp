import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The apps/<name>/ folder on disk: the repo root, Prettier (the repo's own, with .prettierrc.json), reading and
 * writing file trees. Text files only; images are written as bytes by pull.ts.
 */

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
export const APPS_ROOT = join(REPO_ROOT, 'apps');
export const MANIFEST = 'forge.workspace.json';
export const FORGE_DIR = '.forge';

/** Never part of the workspace's own files. */
export const LOCAL_ONLY = new Set(['README.md', MANIFEST]);

let prettierMod: any = null;
let prettierConfig: any = null;

async function prettier(): Promise<any> {
    if (!prettierMod) {
        const entry = join(REPO_ROOT, 'node_modules', 'prettier', 'index.mjs');
        if (!existsSync(entry)) throw new Error(`Prettier not found at ${entry} (run npm install in the repo root)`);
        prettierMod = await import(pathToFileURL(entry).href);
        prettierConfig = (await prettierMod.resolveConfig(join(REPO_ROOT, 'apps', 'x.mjs'))) || {};
    }
    return prettierMod;
}

/** Format one generated file the way `npm run format` would (by its extension). */
export async function formatFile(path: string, content: string): Promise<string> {
    const p = await prettier();
    return p.format(content, { ...prettierConfig, filepath: join(REPO_ROOT, 'apps', path) });
}

/** True when a and b are the same after the repo's Prettier (false when Prettier can't parse either). */
export async function samePrettier(path: string, a: string, b: string): Promise<boolean> {
    try {
        return (await formatFile(path, a)) === (await formatFile(path, b));
    } catch {
        return false;
    }
}

/** Every file under dir (relative, forward slashes), skipping .forge/ and node_modules. */
export function listFiles(dir: string): string[] {
    const out: string[] = [];
    if (!existsSync(dir)) return out;
    const walk = (d: string) => {
        for (const name of readdirSync(d).sort()) {
            const full = join(d, name);
            if (statSync(full).isDirectory()) {
                if (name === FORGE_DIR || name === 'node_modules' || name === '.git') continue;
                walk(full);
            } else out.push(relative(dir, full).split(sep).join('/'));
        }
    };
    walk(dir);
    return out;
}

export function writeText(dir: string, rel: string, content: string): void {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
}

export function writeBytes(dir: string, rel: string, content: Uint8Array): void {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
}

export function readText(dir: string, rel: string): string | null {
    const full = join(dir, rel);
    return existsSync(full) ? readFileSync(full, 'utf8') : null;
}

/** .forge/ ignores itself, so it stays out of git wherever the workspace lives. */
export function ensureForgeDir(dir: string): string {
    const f = join(dir, FORGE_DIR);
    mkdirSync(f, { recursive: true });
    if (!existsSync(join(f, '.gitignore'))) writeFileSync(join(f, '.gitignore'), '*\n', 'utf8');
    return f;
}

/**
 * Load a portal.mjs as data, always the current content. Not through import(): Bun caches modules by path
 * (a query string cache buster is ignored) and data: URLs by a prefix of the URL, so an edited file came back
 * stale. portal.mjs is pure data (one `export default`, no imports), so its expression is evaluated directly.
 */
export async function importPortal(file: string): Promise<any> {
    return importPortalSource(readFileSync(file));
}

export async function importPortalSource(source: Uint8Array): Promise<any> {
    const text = Buffer.from(source).toString('utf8');
    if (/^\s*import\s/m.test(text)) throw new Error('portal.mjs must be plain data: it may not import anything');
    const body = text.replace(/^\s*export\s+default\s+/m, 'return ');
    if (body === text) throw new Error('portal.mjs has no `export default`');
    return new Function(body)();
}
