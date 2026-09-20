import { normaliseClass, type Classifier, type Owner } from './attribute.ts';
import type { HeapData, HeapEntry } from './types.ts';

/**
 * Heap dump analysis.
 *
 * spark's heap format is deliberately thin. HeapEntry is just
 * {order, instances, size, type}, a flat class histogram. There is no reference
 * graph, so nothing here can prove a leak; it can only show what is large and
 * what is ours. Retention has to be argued from the code.
 */

export interface HeapRow {
    type: string;
    instances: number;
    size: number;
    owner: Owner;
    share: number;
    /** Mean bytes per instance, a cheap tell for what kind of object this is. */
    avgSize: number;
}

export interface HeapReport {
    totalSize: number;
    totalInstances: number;
    rows: HeapRow[];
    ours: HeapRow[];
    suspects: Array<{ row: HeapRow; reason: string }>;
    generated: Date | null;
}

// `scripts.foo.Bar$_baz_closure1` and friends. A closure retained on the heap means
// something is holding the capture alive, which is worth calling out separately.
const CLOSURE = /\$_\w+_closure\d+/;

export function analyseHeap(data: HeapData, classifier: Classifier): HeapReport {
    const entries = (data.entries ?? []).filter((e): e is HeapEntry => Boolean(e.type));
    const totalSize = entries.reduce((a, e) => a + (e.size ?? 0), 0);
    const totalInstances = entries.reduce((a, e) => a + (e.instances ?? 0), 0);

    const rows: HeapRow[] = entries.map((e) => {
        const type = e.type!;
        const size = e.size ?? 0;
        const instances = e.instances ?? 0;
        return {
            type,
            instances,
            size,
            owner: classifier.ownerOf(type),
            share: totalSize > 0 ? size / totalSize : 0,
            avgSize: instances > 0 ? size / instances : 0,
        };
    });

    const ours = rows.filter((r) => classifier.isOurs(r.owner));

    const suspects: HeapReport['suspects'] = [];
    for (const row of ours) {
        if (CLOSURE.test(row.type) && row.instances > 10_000) {
            suspects.push({
                row,
                reason: `${row.instances.toLocaleString()} retained Groovy closures. A closure only stays on the heap if something holds its capture, so check for listeners not registered via addUnloadHook, or scheduled tasks left running.`,
            });
        } else if (row.instances > 250_000) {
            suspects.push({
                row,
                reason: `${row.instances.toLocaleString()} live instances. Cap or evict long-lived in-memory tracking collections: debug and event-history buffers, and per-player action logs that only ever grow, will leak on a long-uptime server.`,
            });
        } else if (row.share > 0.02) {
            suspects.push({
                row,
                reason: `holds ${(row.share * 100).toFixed(1)}% of the sampled heap on its own.`,
            });
        }
    }

    return {
        totalSize,
        totalInstances,
        rows: rows.sort((a, b) => b.size - a.size),
        ours: ours.sort((a, b) => b.size - a.size),
        suspects: suspects.sort((a, b) => b.row.size - a.row.size),
        generated: data.metadata?.generated_time ? new Date(data.metadata.generated_time) : null,
    };
}

/** Group the histogram by owner, so you can see how much of the heap is ours at all. */
export function byOwner(report: HeapReport): Array<{ owner: Owner; size: number; instances: number; share: number }> {
    const acc = new Map<Owner, { size: number; instances: number }>();
    for (const row of report.rows) {
        const cur = acc.get(row.owner) ?? { size: 0, instances: 0 };
        cur.size += row.size;
        cur.instances += row.instances;
        acc.set(row.owner, cur);
    }
    return [...acc]
        .map(([owner, v]) => ({
            owner,
            size: v.size,
            instances: v.instances,
            share: report.totalSize > 0 ? v.size / report.totalSize : 0,
        }))
        .sort((a, b) => b.size - a.size);
}

/** Best-effort source class for a heap type. Strips array and closure decoration. */
export function heapTypeToClass(type: string): string {
    const base = type.replace(/(\[\])+$/, '');
    return normaliseClass(base).className;
}
