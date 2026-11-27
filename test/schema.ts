#!/usr/bin/env bun
/**
 * Offline schema test: every tool schema compiles; create_portal accepts the fields the instance supports (app,
 * updateSet, generated theme tokens, a theme copy, chrome, access, include.menus, requestId, planHash) and refuses
 * unknown fields and bad shapes; the agent guides are listed for the MCP resources.
 *
 *   bun run test:schema
 */
import Ajv from 'ajv';
import { TOOLS } from '../src/tools.ts';
import { listGuides, readGuide } from '@quixomatic/forge-core/guides.ts';

let failures = 0;
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail).slice(0, 600)}`);
}

const ajv = new Ajv({ allErrors: true, strict: false });
const compiled = new Map<string, (d: unknown) => boolean>();
for (const t of TOOLS) {
    try {
        compiled.set(t.name, ajv.compile(t.inputSchema) as (d: unknown) => boolean);
    } catch (e) {
        ok(`${t.name}: schema compiles`, false, String(e));
    }
}
ok(`every tool schema compiles (${TOOLS.length})`, compiled.size === TOOLS.length);

const cp = compiled.get('create_portal')!;
const valid = (label: string, args: unknown) => ok(`create_portal accepts ${label}`, cp(args), (cp as any).errors);
const invalid = (label: string, args: unknown) => ok(`create_portal refuses ${label}`, !cp(args));
const base = { name: 'HR Portal', slug: 'hr', dryRun: true };

valid('the basics', base);
valid('app + updateSet', { ...base, app: 'x_acme_hr', updateSet: 'HR Portal (React Portal)' });
valid('a theme key', { ...base, theme: 'ocean-breeze' });
valid('generated theme tokens', {
    ...base,
    theme: {
        tokens: { light: { primary: 'oklch(0.55 0.2 260)' }, dark: { primary: 'oklch(0.7 0.15 260)' } },
        name: 'HR theme',
        brand: '#2563eb',
    },
});
valid('a theme copy', { ...base, theme: { ref: 'ocean-breeze', copy: true, name: 'HR theme' } });
valid('themeCopy + themeName', { ...base, themeCopy: true, themeName: 'HR theme' });
valid('chrome', { ...base, chrome: { footer: { text: '© Acme' }, sidebar: { collapsed: false } } });
valid('access', {
    ...base,
    access: { roles: ['x_acme_hr.user'], can: ['Employees'], cannot: ['0123456789abcdef0123456789abcdef'] },
});
valid('include.menus edits', {
    ...base,
    source: { kind: 'template' },
    include: { menus: { footer: false, primary: { drop: ['Help'], rename: { Home: 'Start' } } } },
});
valid('requestId + planHash', { ...base, dryRun: false, requestId: 'a6c1-42', planHash: '0123456789abcdef' });
valid('an empty source', { ...base, source: { kind: 'empty' } });

invalid('an unknown field', { ...base, publish: true });
invalid('a bad slug', { ...base, slug: 'HR Portal' });
invalid('tokens without the tokens object', { ...base, theme: { name: 'x' } });
invalid('a copy without ref', { ...base, theme: { copy: true } });
invalid('include.menus set to true', { ...base, include: { menus: { footer: true } } });
invalid('an unknown include.menus key', { ...base, include: { menus: { primary: { hide: ['x'] } } } });
invalid('an unknown chrome part', { ...base, chrome: { header: {} } });
invalid('an unknown access field', { ...base, access: { everyone: true } });
invalid('a non-string updateSet', { ...base, updateSet: 42 });

const cpTool = TOOLS.find((t) => t.name === 'create_portal')!;
const appProp = (cpTool.inputSchema.properties as any).app;
ok(
    'create_portal keeps its own app description (switched for the request, picker restored)',
    appProp && /restores the user's picker/.test(appProp.description),
    appProp
);
ok(
    'other writes still get the generic app field',
    /wrong_scope/.test((TOOLS.find((t) => t.name === 'update_portal')!.inputSchema.properties as any).app.description)
);

const guides = listGuides();
ok(
    'the guides are there for the MCP resources (2 skills, SKILL.md each)',
    guides.filter((g) => g.path.endsWith('/SKILL.md')).length === 2 && guides.length >= 7,
    guides.map((g) => g.path)
);
ok('a guide reads back', (readGuide('react-portal/references/cli.md') || '').includes('rpforge'));

console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
