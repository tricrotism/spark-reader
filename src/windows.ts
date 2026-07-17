import { isWaiting, type TimeSplit } from './idle.ts';
import type { Model, WindowStatistics } from './types.ts';

/**
 * Window-level analysis.
 *
 * A window id is unixMillis / 60_000 (ProfilingWindowUtils.unixMillisToWindow),
 * so one window is one minute and spark keeps 60 — the trailing hour. Every
 * node's times[] is indexed positionally against model.windows, so a per-minute
 * slice of the profile is just an array index.
 *
 * Every share reported here is over ACTIVE time (total minus parked threads).
 * See idle.ts: on a real async wall-clock profile the raw total is ~99.8% idle
 * threads, and dividing by it rounds all real work to 0.0%.
 */

export const WINDOW_MS = 60_000;

export interface WindowInfo {
    /** Index into model.windows and into every times[] array. */
    index: number;
    id: number;
    start: Date;
    stats: WindowStatistics | null;
    /** Active (non-waiting) sampled time in this window — the denominator. */
    active: number;
}

export function windowInfos(model: Model, split: TimeSplit): WindowInfo[] {
    return model.windows.map((id, index) => ({
        index,
        id,
        start: new Date(id * WINDOW_MS),
        stats: model.windowStats[String(id)] ?? null,
        active: split.activeByWindow[index] ?? 0,
    }));
}

export interface Split {
    bad: WindowInfo[];
    baseline: WindowInfo[];
    metric: 'mspt_max' | 'tps' | 'sampled-time';
}

/**
 * Split windows into the ones that hurt and the ones that didn't. Prefers
 * mspt_max (a spike is what players feel), falls back to tps, then to active
 * sampled time so it never silently reports nothing.
 */
export function splitWindows(model: Model, time: TimeSplit, opts: { badCount?: number } = {}): Split {
    const infos = windowInfos(model, time).filter((w) => w.active > 0);
    if (infos.length < 2) return { bad: infos, baseline: [], metric: 'sampled-time' };

    const hasMspt = infos.some((w) => (w.stats?.mspt_max ?? 0) > 0);
    const hasTps = infos.some((w) => (w.stats?.tps ?? 0) > 0);
    const metric: Split['metric'] = hasMspt ? 'mspt_max' : hasTps ? 'tps' : 'sampled-time';

    const score = (w: WindowInfo): number => {
        if (metric === 'mspt_max') return w.stats?.mspt_max ?? 0;
        if (metric === 'tps') return -(w.stats?.tps ?? 20); // lower tps = worse
        return w.active;
    };

    const ranked = [...infos].sort((a, b) => score(b) - score(a));
    const badCount = opts.badCount ?? Math.max(1, Math.min(5, Math.floor(infos.length / 6)));
    const bad = ranked.slice(0, badCount);
    const badIdx = new Set(bad.map((w) => w.index));

    return { bad, baseline: infos.filter((w) => !badIdx.has(w.index)), metric };
}

const share = (value: number, total: number) => (total > 0 ? value / total : 0);

export interface FrameDelta {
    key: string;
    className: string;
    methodName: string;
    lines: number[];
    /** Mean share of ACTIVE time during the bad windows, 0..1. */
    badShare: number;
    baselineShare: number;
    /** badShare - baselineShare. Positive means it grew when things got worse. */
    deltaShare: number;
    /** Self time per tick during the bad windows, in ms — null without tick counts. */
    badMsPerTick: number | null;
    baselineMsPerTick: number | null;
    badSelf: number;
    selfTotal: number;
    threads: string[];
}

function meanShare(model: Model, key: string, windows: WindowInfo[]): number {
    const frame = model.frames.get(key);
    if (!frame || !windows.length) return 0;
    let sum = 0;
    for (const w of windows) sum += share(frame.selfByWindow[w.index] ?? 0, w.active);
    return sum / windows.length;
}

function meanMsPerTick(model: Model, key: string, windows: WindowInfo[]): number | null {
    const frame = model.frames.get(key);
    if (!frame) return null;
    const usable = windows.filter((w) => (w.stats?.ticks ?? 0) > 0);
    if (!usable.length) return null;
    let sum = 0;
    for (const w of usable) sum += (frame.selfByWindow[w.index] ?? 0) / (w.stats!.ticks as number);
    return sum / usable.length;
}

/** Parked frames are not hotspots — there is nothing to optimise about sleeping. */
const isCandidate = (className: string, methodName: string) => !isWaiting(className, methodName);

function toDelta(model: Model, key: string, split: Split, all: WindowInfo[]): FrameDelta | null {
    const frame = model.frames.get(key);
    if (!frame) return null;

    let badSelf = 0;
    for (const w of split.bad) badSelf += frame.selfByWindow[w.index] ?? 0;

    return {
        key,
        className: frame.className,
        methodName: frame.methodName,
        lines: [...frame.lines].sort((a, b) => a - b),
        badShare: meanShare(model, key, split.bad),
        baselineShare: meanShare(model, key, split.baseline),
        deltaShare: meanShare(model, key, split.bad) - meanShare(model, key, split.baseline),
        badMsPerTick: meanMsPerTick(model, key, split.bad),
        baselineMsPerTick: meanMsPerTick(model, key, split.baseline),
        badSelf,
        selfTotal: frame.selfTotal,
        threads: [...frame.threads],
    };
}

/**
 * Compare each frame's share of active time in the bad windows against the
 * baseline. This is the question a flame graph can't answer: not "what is
 * expensive" but "what got worse exactly when the server did".
 */
export function diffWindows(
    model: Model,
    split: Split,
    time: TimeSplit,
    opts: { minShare?: number } = {},
): FrameDelta[] {
    const minShare = opts.minShare ?? 0.002;
    const all = windowInfos(model, time);
    const out: FrameDelta[] = [];

    for (const [key, frame] of model.frames) {
        if (!isCandidate(frame.className, frame.methodName)) continue;
        const d = toDelta(model, key, split, all);
        if (!d) continue;
        if (d.badShare < minShare && d.baselineShare < minShare) continue;
        out.push(d);
    }

    return out.sort((a, b) => b.deltaShare - a.deltaShare);
}

/** Frames ranked by flat self time across the whole profile. */
export function hottest(model: Model, time: TimeSplit, limit = 40): FrameDelta[] {
    const all = windowInfos(model, time);
    const whole: Split = { bad: all, baseline: [], metric: 'sampled-time' };

    return [...model.frames.values()]
        .filter((f) => isCandidate(f.className, f.methodName))
        .sort((a, b) => b.selfTotal - a.selfTotal)
        .slice(0, limit)
        .map((f) => toDelta(model, f.key, whole, all))
        .filter((d): d is FrameDelta => d !== null)
        .map((d) => ({ ...d, baselineShare: 0, deltaShare: 0, baselineMsPerTick: null }));
}
