#!/usr/bin/env bun
/**
 * Offline schema cases for defaultPanel (.plans/default-panels.md §9): create_page / update_page /
 * create_variant / update_variant / apply_spec accept a panel key, null or { key, args?, mobile? }.
 * Run: bun run test/default-panel.ts
 */
import Ajv from 'ajv';
import { TOOLS } from '../src/tools.ts';

const ajv = new Ajv({ strict: false, allErrors: true });
let failed = 0;
const check = (label: string, ok: boolean) => {
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
};
const tool = (name: string) => {
    const t = TOOLS.find((x: any) => x.name === name) as any;
    if (!t) throw new Error(`no tool ${name}`);
    return ajv.compile(t.inputSchema);
};

const updatePage = tool('update_page');
check('update_page: a key', updatePage({ page: 'saleswon:quote-builder', defaultPanel: 'products' }) as boolean);
check('update_page: null clears', updatePage({ page: 'saleswon:quote-builder', defaultPanel: null }) as boolean);
check(
    'update_page: { key, args, mobile }',
    updatePage({
        page: 'saleswon:quote-builder',
        defaultPanel: { key: 'products', args: { tab: 'catalog' }, mobile: true },
    }) as boolean
);
check(
    'update_page: refuses non-string args',
    !updatePage({ page: 'saleswon:quote-builder', defaultPanel: { key: 'products', args: { n: 1 } } })
);
check(
    'update_page: refuses a bad key in the object form',
    !updatePage({ page: 'saleswon:quote-builder', defaultPanel: { key: 'Products!' } })
);
check('update_page: refuses unknown object keys', !updatePage({ page: 'p', defaultPanel: { key: 'x', open: 1 } }));

const createVariant = tool('create_variant');
check('create_variant: defaultPanel null', createVariant({ page: 'p', key: 'plain', defaultPanel: null }) as boolean);
check(
    'update_variant: defaultPanel key',
    tool('update_variant')({ variant: 'v', defaultPanel: 'products' }) as boolean
);
check(
    'create_page: defaultPanel key',
    tool('create_page')({ portal: 'sp', route: 'x', name: 'X', defaultPanel: 'help' }) as boolean
);

const applySpec = tool('apply_spec');
check(
    'apply_spec: page + variant defaultPanel',
    applySpec({
        spec: {
            portal: 'saleswon',
            pages: [
                {
                    route: 'quote-builder',
                    defaultPanel: 'products',
                    variants: [{ key: 'plain', defaultPanel: null }],
                },
            ],
        },
    }) as boolean
);

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
