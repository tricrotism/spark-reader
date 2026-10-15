import { isGlue, normaliseClass, type Classifier, type Owner } from './attribute.ts';
import { evaluate, type Finding, type Rule } from './rules/index.ts';
import { locate, readAround, repoRelative, type SourceIndex, type SourceLine } from './source.ts';
import { stackOf } from './tree.ts';
import type { Config, Model, Node, SamplerMetadata, Thread } from './types.ts';

/**
 * Allocation-profile analysis.
 *
 * In ALLOCATION mode spark's `times[]` are BYTES, not milliseconds, and
 * async-profiler records each sample at the JVM primitive that actually
 * allocates (`InstanceKlass::allocate_instance`, `TypeArrayKlass::allocate_common`,
 * …). So nearly all self-bytes pile onto a handful of shared native leaves, and
 * the execution-mode model, which ranks frames by self time, would just report
 * "InstanceKlass::allocate_instance: 16GB" and show 0 for every method you own.
 *
 * The fix is to attribute per NODE, not per frame: each allocating node's bytes
 * are walked UP its own call stack to the responsible method, and summed there.
 * The responsible method is, in priority order:
 *   1. the nearest frame in a codebase you configured (the real answer);
 *   2. failing that, when the profile is from a server whose code you did not
 *      configure, a best-effort judgement: the nearest *application* frame
 *      (a plugin, then unknown app code, then a platform library), skipping the
 *      JVM stubs, invokedynamic glue and generic JDK plumbing that you can't act
 *      on. The report says which mode it used.
 */

export interface AllocVia {
    frame: string;
    bytes: number;
}

export interface AllocSite {
    key: string;
    title: string;
    blame: { className: string; methodName: string; owner: Owner; viaClosure: boolean };
    location: { file: string; line: number } | null;
    repoPath: string | null;
    bytes: number;
    bytesByWindow: Float64Array;
    bytesPerTick: number | null;
    /** What the method called on the way to allocating, biggest first. */
    via: AllocVia[];
    threads: string[];
    stack: string[];
    source: SourceLine[];
    findings: Finding[];
}

export interface AllocReport {
    mode: 'ALLOCATION';
    metadata: SamplerMetadata;
    /** 'owned' = attributed to your configured codebases; 'best-effort' = nearest app frame. */
    attribution: 'owned' | 'best-effort';
    totalBytes: number;
    ticks: number | null;
    bytesPerTick: number | null;
    windowCount: number;
    /** Where the allocation originates, by owner. The full picture. */
    ownerBytes: Array<{ owner: Owner; bytes: number; share: number }>;
    oursBytes: number;
    oursShare: number;
    /** Methods ranked by bytes allocated. The worklist. */
    sites: AllocSite[];
    packs: string[];
    ruleCount: number;
    threadCount: number;
}

const zeros = (n: number) => new Float64Array(n);

function selfBytes(n: Node): number {
    let s = 0;
    for (let i = 0; i < n.selfTimes.length; i++) s += n.selfTimes[i] ?? 0;
    return s;
}

/**
 * How blameable a frame is when we have to guess. Higher wins. Your own code is
 * always caught first (tier 1 here would only be reached with no owned frame in
 * the stack), so this ranks the rest: a plugin's own class over unknown app code
 * over a platform library, and never the JDK or native plumbing underneath.
 */
function appTier(owner: Owner): number {
    if (owner.startsWith('plugin:')) return 3;
    if (owner === 'other') return 2;
    if (owner === 'minecraft' || owner === 'adventure' || owner === 'netty' || owner === 'groovy') return 1;
    return 0; // jdk, native*, waiting, unknown: not actionable as an allocator
}

interface Target {
    /** Node the bytes are attributed to. */
    target: number;
    /** The child of `target` on this path, meaning what it called to allocate. */
    via: number;
}

/** Nearest frame in a configured codebase, walking up from the allocating node. */
function nearestOwned(thread: Thread, index: number, classifier: Classifier): Target | null {
    let below = index;
    let cur = index;
    let guard = 0;
    while (cur >= 0 && guard++ < 1024) {
        const n = thread.nodes[cur];
        if (!n) break;
        if (classifier.isOurs(classifier.ownerOf(n.className, n.methodName))) {
            return { target: cur, via: cur === index ? index : below };
        }
        below = cur;
        cur = n.parent;
    }
    return null;
}

// Third-party libraries that get shaded into a plugin jar, so their frames carry
// the plugin's owner (plugin:core) but are NOT code the plugin author can change.
// Best-effort blame should walk through them to the plugin's own method. Covers
// both un-relocated (kotlin.) and relocated (net.foo.libs.…caffeine.) forms.
const VENDOR_PREFIX = ['kotlin.', 'kotlinx.', 'scala.'];
const VENDOR_SUBSTR = [
    '.libs.',
    '.shaded.',
    '.shadow.',
    '.repackaged.',
    '.jarjar.',
    '.dependencies.',
    'it.unimi.dsi.fastutil.',
    'com.github.benmanes.caffeine.',
    'com.google.common.',
    'com.fasterxml.jackson.',
    'org.apache.commons.',
    'org.yaml.snakeyaml.',
];

function isVendorLib(className: string): boolean {
    return VENDOR_PREFIX.some((p) => className.startsWith(p)) || VENDOR_SUBSTR.some((s) => className.includes(s));
}

/** Best-effort: the highest-tier application frame on the stack (deepest on ties). */
function nearestApp(thread: Thread, index: number, classifier: Classifier): Target | null {
    let below = index;
    let cur = index;
    let guard = 0;
    let best: (Target & { tier: number }) | null = null;
    let vendorFallback: (Target & { tier: number }) | null = null;
    while (cur >= 0 && guard++ < 1024) {
        const n = thread.nodes[cur];
        if (!n) break;
        if (!isGlue(n.className)) {
            const tier = appTier(classifier.ownerOf(n.className, n.methodName));
            if (tier > 0) {
                const cand = { target: cur, via: cur === index ? index : below, tier };
                if (isVendorLib(n.className)) {
                    // a shaded dep: remember it, but keep looking for real plugin code
                    if (vendorFallback === null || tier > vendorFallback.tier) vendorFallback = cand;
                } else if (best === null || tier > best.tier) {
                    best = cand;
                }
            }
        }
        below = cur;
        cur = n.parent;
    }
    const pick = best ?? vendorFallback;
    return pick ? { target: pick.target, via: pick.via } : null;
}

/** Same overview attribution, in owner terms. */
function overviewOwner(thread: Thread, index: number, classifier: Classifier): Owner {
    let cur = index;
    let guard = 0;
    let fallback: Owner | null = null;
    while (cur >= 0 && guard++ < 1024) {
        const n = thread.nodes[cur];
        if (!n) break;
        const owner = classifier.ownerOf(n.className, n.methodName);
        if (classifier.isOurs(owner)) return owner;
        if (fallback === null && owner !== 'native' && owner !== 'native:gc' && owner !== 'native:jit' && owner !== 'waiting') {
            fallback = owner;
        }
        cur = n.parent;
    }
    return fallback ?? 'native';
}

interface Acc {
    key: string;
    blame: AllocSite['blame'];
    blameLine: number;
    bytesByWindow: Float64Array;
    via: Map<string, number>;
    threads: Set<string>;
    repThread: Thread;
    repAlloc: number;
    repTarget: Node;
    repSelf: number;
}

export interface AllocOptions {
    limit?: number;
}

export async function analyseAllocations(
    model: Model,
    config: Config,
    index: SourceIndex,
    classifier: Classifier,
    rules: Rule[],
    packs: string[],
    opts: AllocOptions = {},
): Promise<AllocReport> {
    const windowCount = model.windowCount;
    const ownedAcc = new Map<string, Acc>();
    const appAcc = new Map<string, Acc>();
    const ownerBytes = new Map<Owner, number>();
    let totalBytes = 0;

    const add = (map: Map<string, Acc>, thread: Thread, allocIndex: number, t: Target, node: Node, self: number) => {
        const O = thread.nodes[t.target]!;
        const norm = normaliseClass(O.className);
        const methodName = norm.declaredIn ?? O.methodName;
        const key = `${norm.className}#${methodName}`;
        let acc = map.get(key);
        if (!acc) {
            acc = {
                key,
                blame: {
                    className: norm.className,
                    methodName,
                    owner: classifier.ownerOf(O.className, O.methodName),
                    viaClosure: norm.synthetic,
                },
                blameLine: O.lineNumber,
                bytesByWindow: zeros(windowCount),
                via: new Map(),
                threads: new Set(),
                repThread: thread,
                repAlloc: allocIndex,
                repTarget: O,
                repSelf: -1,
            };
            map.set(key, acc);
        }
        for (let w = 0; w < windowCount; w++) acc.bytesByWindow[w]! += node.selfTimes[w] ?? 0;
        acc.threads.add(thread.name);
        const viaNode = thread.nodes[t.via]!;
        acc.via.set(`${viaNode.className}.${viaNode.methodName}`, (acc.via.get(`${viaNode.className}.${viaNode.methodName}`) ?? 0) + self);
        if (self > acc.repSelf) {
            acc.repSelf = self;
            acc.repThread = thread;
            acc.repAlloc = allocIndex;
            acc.repTarget = O;
            if (O.lineNumber) acc.blameLine = O.lineNumber;
        }
    };

    for (const thread of model.threads) {
        for (let i = 0; i < thread.nodes.length; i++) {
            const n = thread.nodes[i]!;
            const self = selfBytes(n);
            if (self <= 0) continue;
            totalBytes += self;
            ownerBytes.set(overviewOwner(thread, i, classifier), (ownerBytes.get(overviewOwner(thread, i, classifier)) ?? 0) + self);

            const owned = nearestOwned(thread, i, classifier);
            if (owned) {
                add(ownedAcc, thread, i, owned, n, self);
            } else {
                // no configured code in this stack, so accumulate the best-effort
                // view so we can fall back to it if NOTHING is owned server-wide
                const app = nearestApp(thread, i, classifier);
                if (app) add(appAcc, thread, i, app, n, self);
            }
        }
    }

    let ticks = 0;
    for (const s of Object.values(model.windowStats)) ticks += s.ticks ?? 0;
    const bytesPerTick = ticks > 0 ? totalBytes / ticks : null;

    const useOwned = ownedAcc.size > 0;
    const chosen = useOwned ? ownedAcc : appAcc;

    const built = await Promise.all(
        [...chosen.values()].map(async (acc): Promise<AllocSite> => {
            const stack = stackOf(acc.repThread, acc.repAlloc);
            // the work our/the-app method is responsible for is leaf .. target
            const ti = stack.indexOf(acc.repTarget);
            const ownStack = ti >= 0 ? stack.slice(0, ti + 1) : stack;

            let location: AllocSite['location'] = null;
            let source: SourceLine[] = [];
            const resolved = await locate(index, acc.blame.className, acc.blame.methodName);
            if (resolved) {
                const line = acc.blameLine || resolved.line;
                location = { file: resolved.file, line };
                source = await readAround(resolved.file, line, 5);
            }

            const seen = new Set<string>();
            const findings: Finding[] = [];
            for (const f of evaluate(rules, ownStack, source)) {
                if (seen.has(f.rule.id)) continue;
                seen.add(f.rule.id);
                findings.push(f);
            }

            const bytes = acc.bytesByWindow.reduce((a, b) => a + b, 0);
            const via = [...acc.via.entries()]
                .map(([frame, b]) => ({ frame, bytes: b }))
                .sort((a, b) => b.bytes - a.bytes)
                .slice(0, 4);

            return {
                key: acc.key,
                title: `${acc.blame.className}.${acc.blame.methodName}`,
                blame: acc.blame,
                location,
                repoPath: location ? repoRelative(config, location.file) : null,
                bytes,
                bytesByWindow: acc.bytesByWindow,
                bytesPerTick: ticks > 0 ? bytes / ticks : null,
                via,
                threads: [...acc.threads],
                stack: stack.slice(0, 24).map((n) => `${n.className}.${n.methodName}${n.lineNumber ? `:${n.lineNumber}` : ''}`),
                source,
                findings,
            };
        }),
    );

    const sites = built.sort((a, b) => b.bytes - a.bytes).slice(0, opts.limit ?? 25);

    const ownerRanked = [...ownerBytes.entries()]
        .filter(([owner]) => owner !== 'waiting')
        .map(([owner, bytes]) => ({ owner, bytes, share: totalBytes > 0 ? bytes / totalBytes : 0 }))
        .sort((a, b) => b.bytes - a.bytes);
    const oursBytes = ownerRanked.filter((o) => classifier.isOurs(o.owner)).reduce((a, o) => a + o.bytes, 0);

    return {
        mode: 'ALLOCATION',
        metadata: model.metadata,
        attribution: useOwned ? 'owned' : 'best-effort',
        totalBytes,
        ticks: ticks > 0 ? ticks : null,
        bytesPerTick,
        windowCount,
        ownerBytes: ownerRanked,
        oursBytes,
        oursShare: totalBytes > 0 ? oursBytes / totalBytes : 0,
        sites,
        packs,
        ruleCount: rules.length,
        threadCount: model.threads.length,
    };
}
