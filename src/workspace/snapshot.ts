import type { ForgeClient } from '../client.ts';
import type { TableSchema } from './normalize.ts';

/** Shapes of GET /workspace/snapshot (src/server/forge/workspace.ts). */

export interface AppRef {
    id: string;
    scope: string;
    name: string;
}

export interface SnapRecord {
    table: string;
    id: string;
    scope: string;
    modCount: number;
    updatedOn: string;
    updatedBy: string;
    hash: string;
    fields: Record<string, string>;
}

export interface SnapComponent extends SnapRecord {
    uniqueId: string;
    revision: number;
    files: SnapRecord[];
}

export interface CompRef {
    id: string;
    uniqueId: string;
    scope: string;
    active: boolean;
    revision: number;
    build: string;
}

export interface SnapImage {
    id: string;
    name: string;
    scope: string;
    active: boolean;
    modCount: number;
    updatedOn: string;
    contentType: string;
    size: number;
    sha256: string;
}

export interface Snapshot {
    format: number;
    reactPortal: string;
    instance: string;
    user: string;
    portal: { id: string; slug: string; name: string; app: AppRef };
    schema: Record<string, TableSchema>;
    records: SnapRecord[];
    theme: { id: string; key: string; scope: string; revision: number; pulled: boolean } | null;
    criteria: { id: string; name: string; unique: boolean }[];
    updateSets: { id: string; name: string }[];
    images: SnapImage[];
    components: SnapComponent[];
    refs: Record<string, CompRef>;
}

export interface SnapImageContent {
    id: string;
    name: string;
    contentType: string;
    size: number;
    sha256: string;
    base64: string;
}

/** Every chunk of one portal's snapshot, merged (structure from the first, components from all). */
export async function fetchSnapshot(
    client: ForgeClient,
    portal: string,
    opts: { budgetKb?: number; content?: boolean } = {}
): Promise<Snapshot> {
    let offset = 0;
    let first: any = null;
    const components: SnapComponent[] = [];
    const refs: Record<string, CompRef> = {};
    for (let guard = 0; guard < 200; guard++) {
        const chunk: any = await client.get('/workspace/snapshot', {
            portal,
            offset,
            budgetKb: opts.budgetKb,
            content: opts.content === false ? 'false' : undefined,
        });
        if (!first) first = chunk;
        components.push(...chunk.components.items);
        Object.assign(refs, chunk.refs || {});
        if (chunk.components.next === null || chunk.components.next === undefined) break;
        if (chunk.components.next <= offset) throw new Error('snapshot paging did not advance');
        offset = chunk.components.next;
    }
    return {
        format: first.format,
        reactPortal: first.reactPortal,
        instance: first.instance,
        user: first.user,
        portal: first.portal,
        schema: first.schema,
        records: first.records,
        theme: first.theme,
        criteria: first.criteria || [],
        updateSets: first.updateSets || [],
        images: first.images || [],
        components,
        refs,
    };
}

export function fetchImage(client: ForgeClient, portal: string, name: string): Promise<SnapImageContent> {
    return client.get('/workspace/image', { portal, name });
}
