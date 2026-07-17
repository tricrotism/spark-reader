import { blameFrame, buildClassifier, normaliseClass, type Classifier, type Owner } from './attribute.ts';
import { splitTime, type TimeSplit } from './idle.ts';
import { detectPacks, evaluate, resolveRules, type Finding, type Rule } from './rules/index.ts';
import { readAround, repoRelative, resolve, type SourceIndex, type SourceLine } from './source.ts';
import { frameKey, stackOf } from './tree.ts';
import type { Config, Model, Node, Thread } from './types.ts';
import { diffWindows, hottest, splitWindows, windowInfos, type FrameDelta, type Split, type WindowInfo } from './windows.ts';

/**
 * A hotspot is grouped by the method you would actually go and fix, NOT by the
 * hot leaf frame.
 *
 * One `lore.each { MiniMessage.format(...) }` shows up in the profile as several
 * distinct leaf frames (DefaultGroovyMethods#each, the synthetic closure's
 * doCall, MiniMessageImpl#deserialize). Reported separately they split one
 * problem across four rows and each looks small enough to ignore. They all blame
 * back to one method, so they get summed into one finding against it.
 */
export interface Hotspot {
    key: string;
    title: string;
    blame: { className: string; methodName: string; owner: Owner; viaClosure: boolean } | null;
    location: { file: string; line: number } | null;
    repoPath: string | null;

    badShare: number;
    baselineShare: number;
    deltaShare: number;
    badSelf: number;
    selfTotal: number;
    badMsPerTick: number | null;
    baselineMsPerTick: number | null;

    lines: number[];
    threads: string[];
    /** The hot leaf frames that rolled up into this, biggest first. */
    contributors: Array<{ frame: string; share: number; delta: number }>;
    stack: string[];
    source: SourceLine[];
    findings: Finding[];
}

export interface Analysis {
    model: Model;
    time: TimeSplit;
    windows: WindowInfo[];
    split: Split;
    regressions: Hotspot[];
    hot: Hotspot[];
    /** Everything attributable to code we own, ranked by self time — the micro-opt worklist. */
    ours: Hotspot[];
    oursShare: number;
    ownerShares: Array<{ owner: Owner; share: number }>;
    packs: string[];
    ruleCount: number;
    threadCount: number;
}

function displayStack(stack: Node[], limit = 24): string[] {
    return stack.slice(0, limit).map((n) => `${n.className}.${n.methodName}${n.lineNumber ? `:${n.lineNumber}` : ''}`);
}

/**
 * frameKey -> every node carrying that frame, across all threads. Built once per
 * analysis. Without this, finding a frame's nodes meant scanning every thread's
 * whole pool per lookup — O(frames × total_nodes), which is minutes at 221
 * threads. With it, each lookup is O(1) and the build is a single O(total_nodes)
 * pass.
 */
type FrameNodeIndex = Map<string, Array<{ thread: Thread; index: number }>>;

function buildFrameNodeIndex(model: Model): FrameNodeIndex {
    const idx: FrameNodeIndex = new Map();
    for (const thread of model.threads) {
        for (let i = 0; i < thread.nodes.length; i++) {
            const n = thread.nodes[i]!;
            const key = frameKey(n.className, n.methodName);
            let arr = idx.get(key);
            if (!arr) {
                arr = [];
                idx.set(key, arr);
            }
            arr.push({ thread, index: i });
        }
    }
    return idx;
}

function representative(idx: FrameNodeIndex, key: string, windows: WindowInfo[]): { node: Node; stack: Node[] } | null {
    let best: { node: Node; stack: Node[] } | null = null;
    let bestSelf = -1;
    for (const { thread, index } of idx.get(key) ?? []) {
        const node = thread.nodes[index]!;
        let self = 0;
        for (const w of windows) self += node.selfTimes[w.index] ?? 0;
        if (self > bestSelf) {
            bestSelf = self;
            best = { node, stack: stackOf(thread, index) };
        }
    }
    return best;
}

interface Group {
    key: string;
    blame: Hotspot['blame'];
    blameLine: number;
    lines: Set<number>;
    threads: Set<string>;
    deltas: FrameDelta[];
    /** Full stack, leaf first, for display. */
    stack: Node[];
    /**
     * Leaf up to and including the blamed frame — the work OUR method is
     * responsible for. Rules match against this, never the full stack: the
     * frames above us are Bukkit/NMS calling in, and matching them made every
     * single row report reflection-hot + dynamic-dispatch, which is noise.
     */
    ownStack: Node[];
    topSelf: number;
}

function groupFor(idx: FrameNodeIndex, classifier: Classifier, delta: FrameDelta, windows: WindowInfo[]): Group {
    const rep = representative(idx, delta.key, windows);
    const stack = rep?.stack ?? [];
    const blamed = blameFrame(stack, classifier);

    if (!blamed) {
        return {
            key: delta.key,
            blame: null,
            blameLine: 0,
            lines: new Set(delta.lines),
            threads: new Set(delta.threads),
            deltas: [],
            stack,
            ownStack: stack,
            topSelf: 0,
        };
    }

    const norm = normaliseClass(blamed.node.className);
    // a closure's `doCall` is not a name anyone searches for — report the method
    // the closure was written inside
    const methodName = norm.declaredIn ?? blamed.node.methodName;
    return {
        key: `${norm.className}#${methodName}`,
        blame: { className: norm.className, methodName, owner: blamed.owner, viaClosure: norm.synthetic },
        blameLine: blamed.node.lineNumber,
        lines: new Set(blamed.node.lineNumber ? [blamed.node.lineNumber] : []),
        threads: new Set(delta.threads),
        deltas: [],
        stack,
        ownStack: stack.slice(0, blamed.depth + 1),
        topSelf: 0,
    };
}

function collapse(idx: FrameNodeIndex, classifier: Classifier, deltas: FrameDelta[], windows: WindowInfo[]): Group[] {
    const groups = new Map<string, Group>();

    for (const delta of deltas) {
        const fresh = groupFor(idx, classifier, delta, windows);
        let g = groups.get(fresh.key);
        if (!g) {
            g = fresh;
            groups.set(fresh.key, g);
        }
        g.deltas.push(delta);
        for (const l of fresh.lines) g.lines.add(l);
        for (const t of delta.threads) g.threads.add(t);

        // keep the stack of whichever contributor carries the most time
        if (delta.badSelf > g.topSelf) {
            g.topSelf = delta.badSelf;
            g.stack = fresh.stack;
            g.ownStack = fresh.ownStack;
            if (fresh.blameLine) g.blameLine = fresh.blameLine;
        }
    }

    return [...groups.values()];
}

async function toHotspot(config: Config, index: SourceIndex, rules: Rule[], g: Group): Promise<Hotspot> {
    const sum = (pick: (d: FrameDelta) => number) => g.deltas.reduce((a, d) => a + pick(d), 0);
    const sumNullable = (pick: (d: FrameDelta) => number | null): number | null => {
        const vals = g.deltas.map(pick).filter((v): v is number => v !== null);
        return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    };

    let location: Hotspot['location'] = null;
    let source: SourceLine[] = [];

    if (g.blame) {
        const found = resolve(index, g.blame.className);
        if (found) {
            // spark's line number is authoritative when present; the index only
            // knows where the class was declared
            const line = g.blameLine || found.line;
            location = { file: found.file, line };
            source = await readAround(found.file, line, 5);
        }
    }

    const contributors = g.deltas
        .map((d) => ({ frame: `${d.className}.${d.methodName}`, share: d.badShare, delta: d.deltaShare }))
        .sort((a, b) => b.delta - a.delta || b.share - a.share);

    // Evaluate against the biggest contributor's OWN stack plus the mapped
    // source, then dedupe — several contributors would otherwise re-report the
    // same rule.
    const seen = new Set<string>();
    const findings: Finding[] = [];
    for (const f of evaluate(rules, g.ownStack, source)) {
        if (seen.has(f.rule.id)) continue;
        seen.add(f.rule.id);
        findings.push(f);
    }

    return {
        key: g.key,
        title: g.blame ? `${g.blame.className}.${g.blame.methodName}` : g.key.replace('#', '.'),
        blame: g.blame,
        location,
        repoPath: location ? repoRelative(config, location.file) : null,
        badShare: sum((d) => d.badShare),
        baselineShare: sum((d) => d.baselineShare),
        deltaShare: sum((d) => d.deltaShare),
        badSelf: sum((d) => d.badSelf),
        selfTotal: sum((d) => d.selfTotal),
        badMsPerTick: sumNullable((d) => d.badMsPerTick),
        baselineMsPerTick: sumNullable((d) => d.baselineMsPerTick),
        lines: [...g.lines].sort((a, b) => a - b),
        threads: [...g.threads],
        contributors,
        stack: displayStack(g.stack),
        source,
        findings,
    };
}

export interface AnalyseOptions {
    limit?: number;
    badCount?: number;
    onlyOurs?: boolean;
    /** Include every frame we own, however small — the micro-optimisation pass. */
    micro?: boolean;
    packs?: string[];
    minShare?: number;
}

export async function analyse(
    model: Model,
    config: Config,
    index: SourceIndex,
    opts: AnalyseOptions = {},
): Promise<Analysis> {
    const limit = opts.limit ?? 12;
    const classifier = buildClassifier(config, model.classSources);
    const time = splitTime(model);
    const split = splitWindows(model, time, opts.badCount !== undefined ? { badCount: opts.badCount } : {});
    const all = windowInfos(model, time);

    const packs = opts.packs ?? (config.rulePacks === 'auto' || !config.rulePacks ? detectPacks(model) : config.rulePacks);
    const rules = resolveRules(packs);

    const frameIndex = buildFrameNodeIndex(model);

    const build = async (deltas: FrameDelta[], windows: WindowInfo[], sort: (a: Hotspot, b: Hotspot) => number, cap: number) => {
        const groups = collapse(frameIndex, classifier, deltas, windows);
        const spots = await Promise.all(groups.map((g) => toHotspot(config, index, rules, g)));
        return spots.filter((h) => (opts.onlyOurs ? h.blame !== null : true)).sort(sort).slice(0, cap);
    };

    // micro mode drops the noise floor: on a wall-clock profile our code is a
    // fraction of a percent, and that's exactly what we want to enumerate
    const minShare = opts.minShare ?? (opts.micro ? 0 : 0.002);

    const regressions = await build(
        diffWindows(model, split, time, { minShare }).filter((d) => d.deltaShare > 0),
        split.bad,
        (a, b) => b.deltaShare - a.deltaShare,
        limit,
    );

    const hot = await build(hottest(model, time, limit * 8), all, (a, b) => b.badShare - a.badShare, limit);

    // every frame we own, however small — the micro-optimisation worklist. Only
    // built under --micro: it blame-walks EVERY frame in the profile (minShare 0),
    // which is the most expensive thing the tool does, and the result is unused
    // otherwise.
    const ours = opts.micro
        ? (
              await build(
                  diffWindows(model, { bad: all, baseline: [], metric: 'sampled-time' }, time, { minShare: 0 }),
                  all,
                  (a, b) => b.badShare - a.badShare,
                  200,
              )
          ).filter((h) => h.blame !== null)
        : [];

    const byOwner = new Map<Owner, number>();
    for (const frame of model.frames.values()) {
        const owner = classifier.ownerOf(frame.className, frame.methodName);
        byOwner.set(owner, (byOwner.get(owner) ?? 0) + frame.selfTotal);
    }
    // shares are over ACTIVE time; 'waiting' is reported separately, not ranked
    const ownerShares = [...byOwner]
        .filter(([owner]) => owner !== 'waiting')
        .map(([owner, self]) => ({ owner, share: time.active > 0 ? self / time.active : 0 }))
        .sort((a, b) => b.share - a.share);
    const oursShare = ownerShares.filter((o) => classifier.isOurs(o.owner)).reduce((a, o) => a + o.share, 0);

    return {
        model,
        time,
        windows: all,
        split,
        regressions,
        hot,
        ours,
        oursShare,
        ownerShares,
        packs,
        ruleCount: rules.length,
        threadCount: model.threads.length,
    };
}
