import type { Environment } from './environment.ts';
import { parseSize } from './environment.ts';

/**
 * JVM flag recommendations derived from one profile.
 *
 * The rule this module lives or dies by: every recommendation names the number
 * that justifies it, and a check that has no evidence emits nothing. A flag
 * recommender that pastes a generic tuned line is worse than useless, because it
 * looks authoritative while knowing nothing about the server it is aimed at.
 *
 * Where a recommendation is a judgement rather than a measurement, it says so in
 * its own `cost` line. The reader should be able to disagree with it on the
 * evidence shown.
 */

const GIB = 1024 ** 3;

export interface FlagChange {
    id: string;
    /** 'change' has evidence behind it; 'consider' is a judgement call. */
    level: 'change' | 'consider';
    title: string;
    /** The literal edit, e.g. "-XX:MaxGCPauseMillis=200  ->  -XX:MaxGCPauseMillis=50". */
    edit: string;
    /** The observed numbers that justify it. */
    why: string;
    /** What it costs, and what to watch afterwards. */
    cost: string;
    /**
     * Whether this change is baked into `recommended`. A change the reader has
     * to weigh against load they can see and this profile cannot is listed but
     * left out of the paste-able line, so pasting it never silently resizes a
     * heap on one sample.
     */
    applied: boolean;
}

/** An edit to apply to the running command line. */
type Edit =
    | { kind: 'set'; name: string; value: string }
    | { kind: 'drop'; name: string }
    | { kind: 'add'; token: string };

export interface FlagAdvice {
    jdkMajor: number | null;
    heapBytes: number | null;
    changes: FlagChange[];
    /** The running command line with every change applied, ready to paste. */
    recommended: string[];
    /** GC-relevant flags deliberately left alone, so the reader sees they were considered. */
    kept: Array<{ flag: string; why: string }>;
    /** True when there was no vm_args to work from. */
    blind: boolean;
}

/** Major version from "25.0.4" or "1.8.0_452". */
export function javaMajor(version: string): number | null {
    const m = /^(\d+)/.exec(version.trim());
    if (!m) return null;
    const n = Number(m[1]);
    if (n === 1) {
        const legacy = /^1\.(\d+)/.exec(version.trim());
        return legacy ? Number(legacy[1]) : null;
    }
    return Number.isFinite(n) ? n : null;
}

/**
 * Rewrite a command line in place: `set` replaces a flag's value where it
 * already sits (so the reader can diff against what they run), `drop` removes
 * it, `add` appends. Anything not named is preserved verbatim, including the
 * --add-opens and -D arguments that have nothing to do with GC.
 */
export function applyEdits(vmArgs: string, edits: Edit[]): string[] {
    const tokens = vmArgs.split(/\s+/).filter(Boolean);
    const dropped = new Set(edits.filter((e) => e.kind === 'drop').map((e) => e.name));
    const sets = new Map(edits.filter((e) => e.kind === 'set').map((e) => [e.name, e.value]));
    const applied = new Set<string>();

    const out: string[] = [];
    for (const token of tokens) {
        const xx = /^-XX:([+-]?)([A-Za-z0-9_]+)(?:=(.*))?$/.exec(token);
        const x = /^-(Xmx|Xms|Xmn|Xss)(.+)$/.exec(token);
        const name = xx ? xx[2]! : x ? x[1]! : null;

        if (name && dropped.has(name)) continue;
        if (name && sets.has(name)) {
            const value = sets.get(name)!;
            out.push(x ? `-${name}${value}` : `-XX:${name}=${value}`);
            applied.add(name);
            continue;
        }
        out.push(token);
    }

    for (const [name, value] of sets) {
        if (applied.has(name)) continue;
        out.push(/^X(mx|ms|mn|ss)$/.test(name) ? `-${name}${value}` : `-XX:${name}=${value}`);
    }
    for (const e of edits) if (e.kind === 'add') out.push(e.token);
    return out;
}

/** GC-relevant flags worth confirming as correct rather than silently ignoring. */
const KEEP_REASONS: Record<string, string> = {
    AlwaysPreTouch: 'zeroes heap pages at startup so no page fault lands mid-tick',
    DisableExplicitGC: 'stops a plugin calling System.gc() and forcing a full pause',
    ParallelRefProcEnabled: 'harmless, but a no-op on G1: g1Arguments.cpp already enables it when ParallelGCThreads > 1',
    PerfDisableSharedMem: 'keeps hsperfdata off the filesystem, which can stall on a write',
    HeapDumpOnOutOfMemoryError: 'costs nothing until the JVM is already dying',
    UseG1GC: 'the collector the rest of these flags are tuned for',
    UnlockExperimentalVMOptions:
        'still required on 21-25 for the experimental G1 flags, G1MixedGCLiveThresholdPercent among them',
};

/**
 * Flags HotSpot no longer honours, keyed by the release that killed them.
 *
 * Verified against the `special_jvm_flags` table in `arguments.cpp` at the
 * jdk-21-ga, jdk-24-ga and jdk-25-ga tags, and by running the JVMs. HotSpot has
 * three end states and they need different advice:
 *   obsolete  accepted, warns, ignored ("support was removed in N.0")
 *   expired   entry deleted, JVM refuses to start unless the flag errors are
 *             suppressed, in which case it boots and still reports the flag
 *
 * Deliberately absent: the DIAGNOSTIC intrinsics (UseAESIntrinsics and friends)
 * and the EXPERIMENTAL G1 flags. Both are fatal without their unlock flag, and
 * suppressing unrecognized options does NOT rescue them, so a profile from a
 * running JVM can never show one unlocked. A check for them would be a rule that
 * looks rigorous and can never fire.
 */
const DEAD_FLAGS: Record<string, { obsoleteIn?: number; expiredIn?: number; note: string }> = {
    ZGenerational: {
        obsoleteIn: 24,
        expiredIn: 26,
        note:
            'JEP 490 removed non-generational ZGC, so -XX:+UseZGC alone is generational from 24. ' +
            'Both polarities are ignored with a warning, which makes -XX:-ZGenerational carried over ' +
            'from a JDK 21 config the dangerous one: it does not get you the old collector back.',
    },
    UseBiasedLocking: {
        expiredIn: 19,
        note: 'Deprecated in 15 by JEP 374 and removed outright in 18, with the entry deleted in 19.',
    },
    G1UsePreventiveGC: {
        obsoleteIn: 21,
        note: 'Obsoleted in 21 and ignored since.',
    },
};

const TARGET_REGIONS = 2048;

/**
 * G1's own ergonomic region size, from G1HeapRegion::setup_heap_region_size and
 * the bounds in g1HeapRegionBounds.hpp (1M min, 32M ergonomic cap, 2048 target).
 * Identical across 21, 24 and 25.
 */
export function ergonomicRegionSize(heapBytes: number): number {
    const MIN = 1024 ** 2;
    const MAX_ERGO = 32 * 1024 ** 2;
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
    const roundUpPow2 = (v: number) => 2 ** Math.ceil(Math.log2(v));
    return clamp(roundUpPow2(clamp(heapBytes / TARGET_REGIONS, MIN, MAX_ERGO)), MIN, 512 * 1024 ** 2);
}

export interface FlagInput {
    env: Environment;
    /** native:gc as a share of active time in this profile, when known. */
    gcShareOfActive: number | null;
}

export function recommendFlags({ env, gcShareOfActive }: FlagInput): FlagAdvice {
    const flags = env.flags;
    const jdkMajor = env.jdk ? javaMajor(env.jdk.version) : null;
    const heapBytes = flags['Xmx'] ? parseSize(flags['Xmx']) : (env.heap?.max ?? null);

    const changes: FlagChange[] = [];
    const edits: Edit[] = [];
    const gb = (b: number) => `${(b / GIB).toFixed(b >= 10 * GIB ? 0 : 1)}GB`;

    const young = env.gc.find((g) => /young|scavenge|copy|parnew|minor/i.test(g.name)) ?? env.gc[0] ?? null;
    const pause = young ? (young.recentAvgTimeMs ?? young.avgTimeMs) : 0;
    const budget = env.mspt?.ideal ?? null;
    const target = Number(flags['MaxGCPauseMillis'] ?? '');

    // 0. Flags this JDK no longer honours. Unambiguous, so they come first.
    for (const [name, dead] of Object.entries(DEAD_FLAGS)) {
        if (flags[name] === undefined || jdkMajor === null) continue;
        const expired = dead.expiredIn !== undefined && jdkMajor >= dead.expiredIn;
        const obsolete = dead.obsoleteIn !== undefined && jdkMajor >= dead.obsoleteIn;
        if (!expired && !obsolete) continue;

        edits.push({ kind: 'drop', name });
        changes.push({
            id: `dead-flag-${name}`,
            applied: true,
            level: 'change',
            title: `-XX:${name} does nothing on Java ${jdkMajor}`,
            edit: `drop -XX:${flags[name] === 'true' ? '+' : flags[name] === 'false' ? '-' : ''}${name}${
                flags[name] !== 'true' && flags[name] !== 'false' ? `=${flags[name]}` : ''
            }`,
            why: expired
                ? `HotSpot deleted this flag in ${dead.expiredIn}, so the JVM only started because unrecognized ` +
                  `options are being ignored. ${dead.note}`
                : `HotSpot obsoleted this flag in ${dead.obsoleteIn}. It is accepted, warns on every start, and ` +
                  `is then ignored. ${dead.note}`,
            cost: 'None. It is already having no effect; removing it just stops the line lying about what it does.',
        });
    }

    // A line carrying dead flags AND the switch that hides them is worth saying
    // out loud, because it is why nobody noticed.
    if (flags['IgnoreUnrecognizedVMOptions'] === 'true') {
        changes.push({
            id: 'unrecognized-options-ignored',
            applied: false,
            level: 'consider',
            title: 'Flag errors are being suppressed',
            edit: '-XX:+IgnoreUnrecognizedVMOptions',
            why:
                'A flag HotSpot has deleted normally stops the JVM starting, which is how you find out it is ' +
                'gone. With this set the JVM boots anyway and still reports the dead flag, so a stale line ' +
                'can survive JDK upgrades indefinitely without a single visible error.',
            cost:
                'Removing it means a genuinely unknown flag becomes a failed start, which is the point, but ' +
                'do it when you can watch the server come up rather than on a restart you are not present for.',
        });
    }

    // 1. The pause target versus the server's own tick budget. G1 sizes the young
    //    generation to hit MaxGCPauseMillis, so a target above the tick budget is
    //    an instruction to allow pauses longer than a tick.
    if (Number.isFinite(target) && target > 0 && budget !== null && target > budget) {
        edits.push({ kind: 'set', name: 'MaxGCPauseMillis', value: String(budget) });
        // The flag is misconfigured either way, but severity should follow the
        // evidence: a target above budget that is not yet producing pauses above
        // budget is latent headroom, not a live problem.
        changes.push({
            id: 'pause-target-above-tick-budget',
            applied: true,
            level: pause > budget ? 'change' : 'consider',
            title: 'Lower the pause target to the tick budget',
            edit: `-XX:MaxGCPauseMillis=${target}  ->  -XX:MaxGCPauseMillis=${budget}`,
            why:
                `G1 sizes the young generation to hit MaxGCPauseMillis, and at ${target}ms it is ` +
                `permitted a pause ${(target / budget).toFixed(1)}x longer than this server's ${budget}ms tick budget. ` +
                (pause > budget
                    ? `The observed mean pause is ${pause.toFixed(0)}ms, already past budget, so G1 is meeting the target it was given rather than the one you want.`
                    : pause > 0
                      ? `The observed mean pause is ${pause.toFixed(0)}ms, still inside budget, so this is latent headroom rather than a live problem: G1 is permitted to grow pauses to ${target}ms as load rises.`
                      : ''),
            cost:
                'G1 will shrink the young generation to hit the lower target, so collections get ' +
                'more frequent and total GC CPU goes up while individual pauses come down. That is ' +
                'the right trade only because the tick is healthy at p95 and the spikes are what hurt. ' +
                'Watch the native:gc share after the change.',
        });
    }

    // 2. The young-size pins and the pause target fight each other: while young gen
    //    is pinned, G1 cannot shrink it to honour a lower target.
    const pinMax = Number(flags['G1MaxNewSizePercent'] ?? '');
    const pinMin = Number(flags['G1NewSizePercent'] ?? '');
    const pinnedBytes = heapBytes && Number.isFinite(pinMax) ? (heapBytes * pinMax) / 100 : null;
    if (heapBytes && pinnedBytes !== null && pinnedBytes >= 6 * GIB) {
        const dropped = [
            Number.isFinite(pinMin) ? `-XX:G1NewSizePercent=${pinMin}` : '',
            `-XX:G1MaxNewSizePercent=${pinMax}`,
        ]
            .filter(Boolean)
            .join(' ');
        if (Number.isFinite(pinMin)) edits.push({ kind: 'drop', name: 'G1NewSizePercent' });
        edits.push({ kind: 'drop', name: 'G1MaxNewSizePercent' });
        const fallbackPct = Math.max(5, Math.floor(((4 * GIB) / heapBytes) * 100));
        changes.push({
            id: 'young-gen-pinned-large',
            applied: true,
            level: 'change',
            title: 'Unpin the young generation so the pause target can act',
            edit: `drop ${dropped}`,
            why:
                `These pin the young generation at ${gb(pinnedBytes)} of a ${gb(heapBytes)} heap. Evacuation ` +
                `pause length scales with how much survives in it, so while the pins are set G1 cannot ` +
                `shrink young gen to honour a lower pause target. ` +
                `The 30/40 split in Aikar's flags is sized for 6-12GB heaps, where it means 2-5GB.`,
            cost:
                'This is a judgement, not a measurement. Adaptive young sizing is G1\'s documented ' +
                'mechanism and is the reason MaxGCPauseMillis exists, but the pins are in Aikar\'s ' +
                'flags because adaptive sizing behaved badly on small heaps on older JDKs. If you want ' +
                `an explicit cap instead, keep -XX:G1MaxNewSizePercent=${fallbackPct} for roughly 4GB.`,
        });
    }

    // 3. Region count. G1's bookkeeping is per region and every extra one is work
    //    inside the pause.
    const mb = (b: number) => `${Math.round(b / 1024 ** 2)}M`;
    const regionSize = flags['G1HeapRegionSize'] ? parseSize(flags['G1HeapRegionSize']) : null;
    if (heapBytes && regionSize && regionSize > 0) {
        const regions = Math.round(heapBytes / regionSize);
        const ergonomic = ergonomicRegionSize(heapBytes);
        const ergonomicRegions = Math.round(heapBytes / ergonomic);

        if (regions > TARGET_REGIONS && ergonomicRegions <= TARGET_REGIONS) {
            // G1 would already pick the right size. The fix is to stop overriding
            // it, not to hand-tune a second number that has to track the heap.
            edits.push({ kind: 'drop', name: 'G1HeapRegionSize' });
            changes.push({
                id: 'region-size-override-worse-than-default',
                applied: true,
                level: 'change',
                title: 'Delete the region size override; G1 already picks better',
                edit: `drop -XX:G1HeapRegionSize=${mb(regionSize)}`,
                why:
                    `A ${gb(heapBytes)} heap at ${mb(regionSize)} is ${regions.toLocaleString()} regions, and G1's ` +
                    `remembered-set and evacuation bookkeeping is per region, so the excess is work inside every ` +
                    `pause. Left alone, G1 sizes regions as heap/2048 rounded up to a power of two and clamped to ` +
                    `32M, which for this heap is ${mb(ergonomic)} and ${ergonomicRegions.toLocaleString()} regions. ` +
                    `The override is doing nothing but making it worse.`,
                cost:
                    'Larger regions mean coarser granularity for mixed collections and a higher ' +
                    'humongous-allocation threshold, which is half a region, so very large arrays change ' +
                    'category. Neither is usually visible on a server workload. Dropping the flag also means ' +
                    'the size tracks the heap automatically if you resize it later.',
            });
        } else if (regions > TARGET_REGIONS) {
            // Heap is big enough that even ergonomics hits the 32M cap, so an
            // explicit value is the only way down.
            edits.push({ kind: 'set', name: 'G1HeapRegionSize', value: mb(64 * 1024 ** 2) });
            changes.push({
                id: 'region-count-high',
                applied: true,
                level: 'consider',
                title: 'Raise the region size past what ergonomics can choose',
                edit: `-XX:G1HeapRegionSize=${mb(regionSize)}  ->  -XX:G1HeapRegionSize=64M`,
                why:
                    `A ${gb(heapBytes)} heap at ${mb(regionSize)} is ${regions.toLocaleString()} regions against a ` +
                    `target of ${TARGET_REGIONS}. G1's own ergonomics caps at 32M, which still leaves ` +
                    `${ergonomicRegions.toLocaleString()} regions, so only an explicit value gets you there.`,
                cost:
                    'Past the ergonomic cap you are outside what G1 tunes itself to, so verify against a ' +
                    'profile rather than assuming. The humongous threshold rises with the region size.',
            });
        }

        // Non-powers of two are silently rounded UP, with nothing but
        // PrintFlagsFinal to tell you. Verified on 21 and 25: 20M becomes 32M.
        const rounded = 2 ** Math.ceil(Math.log2(regionSize));
        if (rounded !== regionSize) {
            changes.push({
                id: 'region-size-not-power-of-two',
                applied: false,
                level: 'consider',
                title: `G1HeapRegionSize=${mb(regionSize)} is not a power of two`,
                edit: `-XX:G1HeapRegionSize=${mb(regionSize)}  is actually  ${mb(rounded)}`,
                why:
                    `HotSpot rounds the region size up to the next power of two without rejecting the value ` +
                    `or warning, so you are running ${mb(rounded)} regions, not ${mb(regionSize)}. Only ` +
                    `-XX:+PrintFlagsFinal shows the real number.`,
                cost: 'None. Write the value you actually want so the line says what it does.',
            });
        }
    }

    // 4. Heap sized far above the live set. Everything about pause length scales
    //    with heap, so this is upstream of the other changes.
    //
    //    Gated on uptime: a JVM that started 20 minutes ago has not filled its
    //    heap yet, and recommending a smaller one off that sample would be advice
    //    to shrink the heap because the server is new. Caught on a real profile
    //    taken 24 minutes after a restart.
    const settled = env.uptimeMs === null || env.uptimeMs >= 2 * 3_600_000;
    if (heapBytes && env.heap && env.heap.used > 0 && settled) {
        const occupancy = env.heap.used / heapBytes;
        if (occupancy < 0.5) {
            const suggestedGb = Math.max(4, Math.ceil((env.heap.used * 1.6) / GIB));
            changes.push({
                id: 'heap-above-live-set',
                applied: false,
                level: 'consider',
                title: `Heap is ${gb(heapBytes)} against ${gb(env.heap.used)} in use`,
                edit: `-Xms${flags['Xms'] ?? '?'} -Xmx${flags['Xmx'] ?? '?'}  ->  -Xms${suggestedGb}G -Xmx${suggestedGb}G`,
                why:
                    `Heap occupancy in this profile is ${(occupancy * 100).toFixed(0)}%. Young-generation size, ` +
                    `and therefore pause length, is a percentage of total heap, so an oversized heap ` +
                    `lengthens every pause for headroom you are not using. It also takes RAM the OS ` +
                    `would otherwise spend on the page cache for region-file I/O.`,
                cost:
                    'This is a single sample of a value that moves with load, so confirm it against a ' +
                    'profile taken at peak before acting. Too small a heap trades a pause problem for ' +
                    'a much worse full-GC problem. Change it on its own and re-profile.',
            });
        }
    }

    // 5. Baseline hygiene, only worth saying when it is actually missing.
    if (flags['Xms'] && flags['Xmx'] && flags['Xms'] !== flags['Xmx']) {
        edits.push({ kind: 'set', name: 'Xms', value: flags['Xmx'] });
        changes.push({
            id: 'heap-not-pinned',
            applied: true,
            level: 'change',
            title: 'Pin the heap so it never resizes at runtime',
            edit: `-Xms${flags['Xms']}  ->  -Xms${flags['Xmx']}`,
            why: `-Xms${flags['Xms']} and -Xmx${flags['Xmx']} differ, so the heap can grow or shrink mid-run, and each resize is a full pause.`,
            cost: 'The process reserves the full heap from the start. On a dedicated box that is what you want.',
        });
    }
    if (heapBytes && heapBytes >= 4 * GIB && flags['AlwaysPreTouch'] !== 'true') {
        edits.push({ kind: 'add', token: '-XX:+AlwaysPreTouch' });
        changes.push({
            id: 'no-pretouch',
            applied: true,
            level: 'change',
            title: 'Pre-touch the heap at startup',
            edit: 'add -XX:+AlwaysPreTouch',
            why: `A ${gb(heapBytes)} heap without pre-touching takes first-touch page faults during normal operation, which land inside ticks as small unexplained stalls.`,
            cost: 'Startup gets slower in proportion to heap size, and the process commits its full heap immediately.',
        });
    }

    const kept: Array<{ flag: string; why: string }> = [];
    const changedNames = new Set(edits.map((e) => (e.kind === 'add' ? '' : e.name)));
    for (const [name, why] of Object.entries(KEEP_REASONS)) {
        const value = flags[name];
        if (value === undefined || changedNames.has(name)) continue;
        // a boolean flag without its +/- is not the flag the reader is running
        const flag = value === 'true' ? `-XX:+${name}` : value === 'false' ? `-XX:-${name}` : `-XX:${name}=${value}`;
        kept.push({ flag, why });
    }

    void gcShareOfActive;

    return {
        jdkMajor,
        heapBytes,
        changes,
        recommended: env.vmArgs ? applyEdits(env.vmArgs, edits) : [],
        kept,
        blind: !env.vmArgs,
    };
}
