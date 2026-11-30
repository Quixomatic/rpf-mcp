/**
 * Checks the files this repo receives from the TurboForge workspace sync (listed in .sync-manifest.json): each must
 * still hash as it did when it was copied. A mismatch means a hand edit; edit the source repo instead (the manifest
 * names it). The full two-way check (`node scripts/sync.mjs --check`) runs at the workspace root.
 *
 *   node scripts/sync-check.mjs
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = join(ROOT, '.sync-manifest.json');
if (!existsSync(manifest)) {
    console.log('no .sync-manifest.json: nothing synced into this repo');
    process.exit(0);
}
let bad = 0;
for (const [file, e] of Object.entries(JSON.parse(readFileSync(manifest, 'utf8')).files)) {
    const f = join(ROOT, file);
    const text = existsSync(f) ? readFileSync(f, 'utf8').replace(/\r\n/g, '\n') : null;
    if (text === null || createHash('sha256').update(text).digest('hex') !== e.copySha) {
        bad++;
        console.error(`${file}: ${text === null ? 'missing' : 'edited by hand'} (its source is ${e.source})`);
    }
}
console.log(bad ? `${bad} synced file(s) changed` : 'synced files are untouched');
process.exit(bad ? 1 : 0);
