import { buildClassifier, type Owner } from './attribute.ts';
import { attributeFrames, ownerSelfTime, type AttributedFrame } from './blame.ts';
import { describeEnvironment, type Environment } from './environment.ts';
import { activeByThread, splitTime, type ThreadTime, type TimeSplit } from './idle.ts';
import { detectPacks, evaluate, resolveRules, type Finding, type Rule } from './rules/index.ts';
import { readAround, repoRelative, resolve, type SourceIndex, type SourceLine } from './source.ts';
import type { Config, Model, Node } from './types.ts';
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
    /** Runtime facts the frame list cannot show. Null when spark sent no statistics. */
    environment: Environment | null;
    windows: WindowInfo[];
    split: Split;
    regressions: Hotspot[];
    hot: Hotspot[];
    /** Everything attributable to code we own, ranked by self time. The micro-opt worklist. */
    ours: Hotspot[];
    oursShare: number;
    ownerShares: Array<{ owner: Owner; share: number }>;
    /** Active time per thread, biggest first. The complement to ownerShares. */
    threadTimes: ThreadTime[];
    packs: string[];
    ruleCount: number;
    threadCount: number;
}

function displayStack(stack: Node[], limit = 24): string[] {
    return stack.slice(0, limit).map((n) => `${n.className}.${n.methodName}${n.lineNumber ? `:${n.lineNumber}` : ''}`);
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
     * Leaf up to and including the blamed frame, the work OUR method is
     * responsible for. Rules match against this, never the full stack: the
     * frames above us are Bukkit/NMS calling in, and matching them made every
     * single row report reflection-hot + dynamic-dispatch, which is noise.
     */
    ownStack: Node[];
    topSelf: number;
}

function groupFor(frame: AttributedFrame): Group {
    return {
        key: frame.groupKey,
        blame: frame.blame,
        blameLine: frame.blameLine,
        lines: new Set(frame.blame ? (frame.blameLine ? [frame.blameLine] : []) : frame.lines),
        threads: new Set(frame.threads),
        deltas: [],
        stack: frame.stack,
        ownStack: frame.ownStack,
        topSelf: 0,
    };
}

function collapse(attributed: Map<string, AttributedFrame>, deltas: FrameDelta[]): Group[] {
    const groups = new Map<string, Group>();

    for (const delta of deltas) {
        const frame = attributed.get(delta.key);
        if (!frame) continue;
        const fresh = groupFor(frame);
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
    // source, then dedupe, since several contributors would otherwise re-report
    // the same rule.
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
    /** Include every frame we own, however small. The micro-optimisation pass. */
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

    // Per-node blame, once. Every section below reads from this, so a frame's
    // time is split across the methods that actually drove it instead of landing
    // wholesale on whichever call path happened to be heaviest. See blame.ts.
    const attributedList = attributeFrames(model, classifier);
    const attributed = new Map(attributedList.map((f) => [f.key, f]));

    const build = async (deltas: FrameDelta[], sort: (a: Hotspot, b: Hotspot) => number, cap: number) => {
        const groups = collapse(attributed, deltas);
        const spots = await Promise.all(groups.map((g) => toHotspot(config, index, rules, g)));
        return spots.filter((h) => (opts.onlyOurs ? h.blame !== null : true)).sort(sort).slice(0, cap);
    };

    // micro mode drops the noise floor: on a wall-clock profile our code is a
    // fraction of a percent, and that's exactly what we want to enumerate
    const minShare = opts.minShare ?? (opts.micro ? 0 : 0.002);

    // An on-demand profile is one window, so there is no baseline to diff against
    // and every frame would read as a growth from 0%: the flat profile wearing a
    // delta. Withhold the section rather than publish a number that means nothing.
    const regressions = split.baseline.length
        ? await build(
              diffWindows(attributedList, split, { minShare }).filter((d) => d.deltaShare > 0),
              (a, b) => b.deltaShare - a.deltaShare,
              limit,
          )
        : [];

    const hot = await build(hottest(attributedList, all, limit * 8), (a, b) => b.badShare - a.badShare, limit);

    // every frame we own, however small: the micro-optimisation worklist
    const ours = opts.micro
        ? (
              await build(
                  diffWindows(attributedList, { bad: all, baseline: [], metric: 'sampled-time' }, { minShare: 0 }),
                  (a, b) => b.badShare - a.badShare,
                  200,
              )
          ).filter((h) => h.blame !== null)
        : [];

    // shares are over ACTIVE time; 'waiting' is reported separately, not ranked
    const ownerShares = [...ownerSelfTime(model, classifier)]
        .filter(([owner]) => owner !== 'waiting')
        .map(([owner, self]) => ({ owner, share: time.active > 0 ? self / time.active : 0 }))
        .sort((a, b) => b.share - a.share);
    const oursShare = ownerShares.filter((o) => classifier.isOurs(o.owner)).reduce((a, o) => a + o.share, 0);

    // Whether the native rules CAN fire is a property of the JDK build. A named
    // libjvm frame anywhere in the profile proves symbols resolved; without one,
    // an empty native:gc share says nothing about the workload.
    const hasNativeSymbols = [...model.frames.values()].some(
        (f) => /libjvm/.test(f.className) && f.methodName !== '' && !f.methodName.startsWith('0x'),
    );
    const environment = describeEnvironment(model.metadata, {
        hasNativeSymbols,
        engine: model.metadata.sampler_engine ?? 'JAVA',
    });

    return {
        model,
        time,
        environment,
        windows: all,
        split,
        regressions,
        hot,
        ours,
        oursShare,
        ownerShares,
        threadTimes: activeByThread(model),
        packs,
        ruleCount: rules.length,
        threadCount: model.threads.length,
    };
}
