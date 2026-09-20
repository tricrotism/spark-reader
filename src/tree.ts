import { resolveWaiting } from './idle.ts';
import type { Frame, Model, Node, RawThreadNode, SamplerData, Thread } from './types.ts';

/**
 * Rebuilds spark's flattened call tree and computes per-window self time.
 *
 * Wire format, confirmed against AbstractNodeExporter.java: ThreadNode.children
 * is a FLAT POOL of every StackTraceNode in the thread. ThreadNode.children_refs
 * index that pool for the thread's direct children; each pooled node's own
 * children_refs index the same pool. StackTraceNode.children is reserved/unused.
 * IndexedListBuilder appends without deduping, so every node has exactly one
 * parent and the walk below cannot double-count.
 *
 * times[i] pairs positionally with SamplerData.time_windows[i]. ProtoTimeEncoder
 * emits a full-length array, zero-filled for windows the node was absent from.
 */

const zeros = (n: number) => new Float64Array(n);

function addInto(target: Float64Array, src: ArrayLike<number> | undefined): Float64Array {
    if (!src) return target;
    for (let i = 0; i < target.length; i++) target[i]! += src[i] ?? 0;
    return target;
}

/**
 * JVM hidden classes carry a per-definition address suffix. Paper generates
 * event executors this way since 1.21.4, so `MethodHandleEventExecutorTemplate`
 * appears as `.../0x00007f2a1c3d4e50` with a DIFFERENT address per registered
 * listener and per restart. Aggregating on the raw name shatters one logical
 * frame into hundreds. Lambdas ($$Lambda$123) have the same problem.
 */
const HIDDEN_CLASS = /\/0x[0-9a-f]+/gi;
const LAMBDA_SUFFIX = /\$\$Lambda(\$\d+)?(\/0x[0-9a-f]+)?/gi;

export function canonicalClass(className: string): string {
    return className.replace(HIDDEN_CLASS, '').replace(LAMBDA_SUFFIX, '$$Lambda');
}

export function frameKey(className: string, methodName: string): string {
    return `${canonicalClass(className)}#${methodName}`;
}

function walkThread(thread: RawThreadNode, windowCount: number): Thread {
    const pool = thread.children ?? [];
    const nodes: Node[] = pool.map((n) => ({
        className: canonicalClass(n.class_name ?? ''),
        methodName: n.method_name ?? '',
        lineNumber: n.line_number ?? 0,
        parentLineNumber: n.parent_line_number ?? 0,
        methodDesc: n.method_desc ?? '',
        times: Float64Array.from(n.times ?? []),
        childrenRefs: n.children_refs ?? [],
        selfTimes: zeros(windowCount),
        parent: -1,
        depth: 0,
        waiting: false,
    }));

    // Link parents and depth with an explicit stack. A 1-hour profile nests
    // deep enough that recursion risks blowing the JS stack.
    const roots = thread.children_refs ?? [];
    const stack: Array<{ ref: number; depth: number; parent: number }> = roots.map((ref) => ({
        ref,
        depth: 0,
        parent: -1,
    }));
    while (stack.length) {
        const item = stack.pop()!;
        const node = nodes[item.ref];
        if (!node) continue;
        node.depth = item.depth;
        node.parent = item.parent;
        for (const child of node.childrenRefs) {
            stack.push({ ref: child, depth: item.depth + 1, parent: item.ref });
        }
    }

    // self time = own time minus whatever is attributed to children
    for (const node of nodes) {
        const self = zeros(windowCount);
        addInto(self, node.times);
        for (const ref of node.childrenRefs) {
            const child = nodes[ref];
            if (!child) continue;
            for (let i = 0; i < self.length; i++) self[i]! -= child.times[i] ?? 0;
        }
        // clamp tiny negatives from spark's own rounding
        for (let i = 0; i < self.length; i++) if (self[i]! < 0) self[i] = 0;
        node.selfTimes = self;
    }

    // after parent linking, so the ancestor walk can resolve caller-dependent waits
    for (const node of nodes) node.waiting = resolveWaiting(nodes, node);

    const totalByWindow = addInto(zeros(windowCount), Float64Array.from(thread.times ?? []));
    // older data can omit the thread's own times, so fall back to summing roots
    if (totalByWindow.every((v) => v === 0)) {
        for (const ref of roots) addInto(totalByWindow, nodes[ref]?.times);
    }

    return { name: thread.name ?? '(unnamed)', totalByWindow, nodes, roots };
}

/**
 * @param opts.threadFilter keep only threads whose name satisfies this
 * predicate. A real profile samples every thread on the server (221 on the
 * sample this was tuned against), and scoping to the tick threads is usually the
 * only way to get a meaningful denominator. See threads.ts for auto-detection.
 */
export function buildModel(data: SamplerData, opts: { threadFilter?: (name: string) => boolean } = {}): Model {
    const windows = [...(data.time_windows ?? [])];
    const windowCount = windows.length;
    const threads = (data.threads ?? [])
        .filter((t) => (opts.threadFilter ? opts.threadFilter(t.name ?? '') : true))
        .map((t) => walkThread(t, windowCount));

    // Aggregate self time per unique frame across every call path and thread.
    // Self time is the safe thing to aggregate this way; inclusive time would
    // double-count under recursion.
    // Waiting nodes are left out so the frame table sums to active time. One
    // frame key can be both: libc read is a hotspot under a region file and idle
    // under the console, and only the console nodes drop.
    const frames = new Map<string, Frame>();
    for (const thread of threads) {
        for (const node of thread.nodes) {
            if (node.waiting) continue;
            const key = frameKey(node.className, node.methodName);
            let f = frames.get(key);
            if (!f) {
                f = {
                    key,
                    className: node.className,
                    methodName: node.methodName,
                    lines: new Set<number>(),
                    selfByWindow: zeros(windowCount),
                    selfTotal: 0,
                    threads: new Set<string>(),
                };
                frames.set(key, f);
            }
            addInto(f.selfByWindow, node.selfTimes);
            if (node.lineNumber) f.lines.add(node.lineNumber);
            f.threads.add(thread.name);
        }
    }

    for (const f of frames.values()) {
        f.selfTotal = f.selfByWindow.reduce((a, b) => a + b, 0);
    }

    const totalByWindow = zeros(windowCount);
    for (const t of threads) addInto(totalByWindow, t.totalByWindow);

    return {
        windows,
        windowCount,
        threads,
        frames,
        totalByWindow,
        total: totalByWindow.reduce((a, b) => a + b, 0),
        mode: data.metadata?.sampler_mode ?? 'EXECUTION',
        metadata: data.metadata ?? {},
        windowStats: data.time_window_statistics ?? {},
        classSources: data.class_sources ?? {},
    };
}

/** Walk from a node up to the thread root, innermost first. */
export function stackOf(thread: Thread, index: number): Node[] {
    const out: Node[] = [];
    let i = index;
    let guard = 0;
    while (i >= 0 && guard++ < 1024) {
        const n = thread.nodes[i];
        if (!n) break;
        out.push(n);
        i = n.parent;
    }
    return out;
}
