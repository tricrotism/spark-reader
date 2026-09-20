import type { GcInfo, SamplerMetadata } from './types.ts';

/**
 * Reads the runtime facts spark already ships in the profile and that the frame
 * list cannot show: the JDK build, the host, heap occupancy, tick percentiles,
 * and GC pause behaviour.
 *
 * This exists because the frame list can be entirely healthy while the server
 * still stutters. A stop-the-world pause is not sampled as anyone's stack, so a
 * profile whose tick thread is 70% parked and whose p95 tick time is well inside
 * budget can still show a 194ms worst tick. The answer is in these fields, not
 * in the flame graph.
 *
 * Provenance matters here and the two sources disagree, so read the note on
 * GcStats before trusting a number out of this module.
 */

export interface GcStats {
    name: string;
    /** Collections counted by GarbageCollectorMXBean over the JVM's lifetime. */
    total: number;
    /** Mean pause in ms over the JVM's lifetime. */
    avgTimeMs: number;
    /**
     * Mean interval between collections in ms, or null when the reported
     * frequency does not reconcile against uptime.
     */
    everyMs: number | null;
    /**
     * Mean pause in ms from PlatformStatistics, which spark maintains
     * separately. Its collection COUNT disagrees with the MXBean count by
     * orders of magnitude on real profiles, so only the mean is taken from it,
     * and only when it differs enough from the lifetime mean to be worth
     * showing. Null otherwise.
     */
    recentAvgTimeMs: number | null;
}

export interface EnvFinding {
    id: string;
    level: 'high' | 'note';
    title: string;
    detail: string;
}

export interface Environment {
    jdk: { vendor: string; version: string; build: string } | null;
    os: { name: string; arch: string } | null;
    cpu: { threads: number; model: string; process: number | null; system: number | null } | null;
    physical: { used: number; total: number } | null;
    heap: { used: number; committed: number; max: number | null } | null;
    tps: { last1m: number; target: number | null } | null;
    mspt: { mean: number; median: number; p95: number; max: number; ideal: number | null } | null;
    ping: { median: number; p95: number } | null;
    players: number | null;
    uptimeMs: number | null;
    vmArgs: string | null;
    /** Parsed -Xmx / -Xms / -XX: arguments. Boolean flags map to "true"/"false". */
    flags: Record<string, string>;
    gc: GcStats[];
    findings: EnvFinding[];
}

const GIB = 1024 ** 3;

/** "30G" / "512m" / "8388608" to bytes. Null when it isn't a size. */
export function parseSize(raw: string): number | null {
    const m = /^(\d+)([kmgt])?$/i.exec(raw.trim());
    if (!m) return null;
    const n = Number(m[1]);
    const unit = (m[2] ?? '').toLowerCase();
    const scale = unit === 'k' ? 1024 : unit === 'm' ? 1024 ** 2 : unit === 'g' ? GIB : unit === 't' ? 1024 ** 4 : 1;
    return n * scale;
}

/**
 * Pull -Xmx/-Xms and every -XX: argument out of the command line. `-XX:+Foo`
 * and `-XX:-Foo` become "true"/"false" so callers read them uniformly.
 */
export function parseVmArgs(vmArgs: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const token of vmArgs.split(/\s+/)) {
        const xx = /^-XX:([+-]?)([A-Za-z0-9_]+)(?:=(.*))?$/.exec(token);
        if (xx) {
            const [, sign, name, value] = xx;
            out[name!] = sign === '+' ? 'true' : sign === '-' ? 'false' : (value ?? '');
            continue;
        }
        const x = /^-(Xmx|Xms|Xmn|Xss)(.+)$/.exec(token);
        if (x) out[x[1]!] = x[2]!;
    }
    return out;
}

const number = (v: number | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Collectors that do the young/minor collection, whose pause lands on the tick. */
const YOUNG = /young|scavenge|copy|parnew|minor/i;

function gcStats(lifetime: Record<string, GcInfo>, recent: Record<string, GcInfo>, uptimeMs: number | null): GcStats[] {
    const out: GcStats[] = [];
    for (const [name, info] of Object.entries(lifetime)) {
        const total = number(info.total) ?? 0;
        if (total <= 0) continue;
        const avgTimeMs = number(info.avg_time) ?? 0;
        const freq = number(info.avg_frequency);

        // Both sources derive avg_frequency as uptime/total, so the product is
        // the sanity check. If it doesn't land near uptime, the field means
        // something other than what we think and we report no interval at all.
        let everyMs: number | null = null;
        if (freq !== null && freq > 0 && uptimeMs !== null && uptimeMs > 0) {
            if (Math.abs(total * freq - uptimeMs) / uptimeMs < 0.2) everyMs = freq;
        }

        // A zero recent mean means no collections in spark's window, not a
        // zero-length pause, so it is absent rather than reported as 0ms.
        const recentAvg = number(recent[name]?.avg_time);
        const worthShowing =
            recentAvg !== null && recentAvg > 0 && avgTimeMs > 0 && Math.abs(recentAvg - avgTimeMs) / avgTimeMs > 0.2;

        out.push({ name, total, avgTimeMs, everyMs, recentAvgTimeMs: worthShowing ? recentAvg : null });
    }
    return out.sort((a, b) => b.total - a.total);
}

/** The collector whose pauses stall the tick, for the findings below. */
function youngCollector(gc: GcStats[]): GcStats | null {
    return gc.find((g) => YOUNG.test(g.name)) ?? gc[0] ?? null;
}

export interface EnvironmentInput {
    /** Whether any libjvm.so frame in the profile carried a resolved symbol. */
    hasNativeSymbols: boolean;
    engine: 'JAVA' | 'ASYNC';
}

export function describeEnvironment(md: SamplerMetadata, input: EnvironmentInput): Environment | null {
    const ss = md.system_statistics;
    const ps = md.platform_statistics;
    if (!ss && !ps) return null;

    const uptimeMs = number(ss?.uptime) ?? number(ps?.uptime);
    const vmArgs = ss?.java?.vm_args ?? null;
    const flags = vmArgs ? parseVmArgs(vmArgs) : {};
    const gc = gcStats(ss?.gc ?? {}, ps?.gc ?? {}, uptimeMs);

    const m5 = ps?.mspt?.last5m ?? ps?.mspt?.last1m;
    const mspt =
        m5 && number(m5.max) !== null
            ? {
                  mean: number(m5.mean) ?? 0,
                  median: number(m5.median) ?? 0,
                  p95: number(m5.percentile95) ?? 0,
                  max: number(m5.max) ?? 0,
                  // proto3 defaults a missing double to 0, so an unset budget
                  // arrives as 0 rather than absent. Treat it as unknown.
                  ideal: number(ps?.mspt?.game_max_ideal_mspt) || null,
              }
            : null;

    const heapUsage = ps?.memory?.heap;
    const ping = ps?.ping?.last15m;
    const cpu = ss?.cpu;

    const env: Environment = {
        jdk: ss?.java?.version
            ? {
                  vendor: ss.java.vendor ?? 'unknown',
                  version: ss.java.version,
                  build: ss.java.vendor_version ?? '',
              }
            : null,
        os: ss?.os?.name ? { name: ss.os.name, arch: ss.os.arch ?? '' } : null,
        cpu: cpu?.threads
            ? {
                  threads: cpu.threads,
                  model: cpu.model_name ?? '',
                  process: number(cpu.process_usage?.last1m),
                  system: number(cpu.system_usage?.last1m),
              }
            : null,
        physical: ss?.memory?.physical?.total
            ? { used: ss.memory.physical.used ?? 0, total: ss.memory.physical.total }
            : null,
        heap: heapUsage?.committed
            ? { used: heapUsage.used ?? 0, committed: heapUsage.committed, max: number(heapUsage.max) }
            : null,
        tps: number(ps?.tps?.last1m) !== null
            ? { last1m: ps!.tps!.last1m!, target: number(ps?.tps?.game_target_tps) }
            : null,
        mspt,
        ping: ping && number(ping.median) !== null
            ? { median: number(ping.median) ?? 0, p95: number(ping.percentile95) ?? 0 }
            : null,
        players: number(ps?.player_count),
        uptimeMs,
        vmArgs,
        flags,
        gc,
        findings: [],
    };

    env.findings = derive(env, input);
    return env;
}

function derive(env: Environment, input: EnvironmentInput): EnvFinding[] {
    const out: EnvFinding[] = [];
    const { mspt, flags } = env;
    const young = youngCollector(env.gc);
    const pause = young ? (young.recentAvgTimeMs ?? young.avgTimeMs) : 0;
    const heapBytes = flags['Xmx'] ? parseSize(flags['Xmx']) : (env.heap?.max ?? null);

    // The headline. A stop-the-world pause is nobody's stack, so a profile can
    // look clean and still stutter. Three gates, all needed: the worst tick has
    // to actually hurt (a 71ms worst on a 50ms budget is not worth shouting
    // about), the tick has to be healthy at p95 so the spikes really are
    // outliers, and the mean pause has to account for most of the worst tick.
    const hurts = mspt !== null && mspt.max > (mspt.ideal ?? 50) * 2;
    if (mspt && hurts && pause > 0 && pause >= mspt.max * 0.4 && mspt.p95 <= mspt.max * 0.5) {
        out.push({
            id: 'gc-pause-dominates-mspt',
            level: 'high',
            title: 'Tick spikes are GC pauses, not tick work',
            detail:
                `${young!.name} averages ${pause.toFixed(0)}ms while p95 tick time is ` +
                `${mspt.p95.toFixed(1)}ms against a worst tick of ${mspt.max.toFixed(0)}ms. ` +
                `The tick is inside budget almost all the time, so the outliers are ` +
                `stop-the-world pauses. Cutting tick work will not move them; cutting ` +
                `allocation rate and pause length will. See REMEDIATION.md#gc.`,
        });
    }

    // Aikar's 30/40 young split assumes a 6-12GB heap. At 30GB it pins a 12GB
    // young gen, and young-pause length scales with what has to be evacuated.
    const youngPct = Number(flags['G1MaxNewSizePercent'] ?? flags['G1NewSizePercent'] ?? '');
    if (heapBytes && Number.isFinite(youngPct) && youngPct > 0) {
        const youngBytes = (heapBytes * youngPct) / 100;
        if (youngBytes >= 6 * GIB) {
            const target = flags['MaxGCPauseMillis'];
            out.push({
                id: 'young-gen-oversized',
                level: 'note',
                title: `Young generation is pinned at ${(youngBytes / GIB).toFixed(1)}GB`,
                detail:
                    `G1MaxNewSizePercent=${youngPct} of a ${(heapBytes / GIB).toFixed(0)}GB heap. Young-pause ` +
                    `length scales with the size of the young generation, and the 30/40 split in ` +
                    `Aikar's flags targets 6-12GB heaps.` +
                    (pause > 0 && target ? ` Observed pause is ${pause.toFixed(0)}ms against MaxGCPauseMillis=${target}.` : '') +
                    ` Lower G1MaxNewSizePercent, or drop both pins and let MaxGCPauseMillis size it.`,
            });
        }
    }

    // G1 is tuned around roughly 2048 regions. More than that adds per-region
    // bookkeeping to every evacuation pause.
    const regionSize = flags['G1HeapRegionSize'] ? parseSize(flags['G1HeapRegionSize']) : null;
    if (heapBytes && regionSize && regionSize > 0) {
        const regions = Math.round(heapBytes / regionSize);
        if (regions > 2048) {
            let suggested = regionSize;
            while (heapBytes / suggested > 2048 && suggested < 32 * 1024 * 1024) suggested *= 2;
            out.push({
                id: 'g1-region-count',
                level: 'note',
                title: `${regions.toLocaleString()} G1 regions`,
                detail:
                    `A ${(heapBytes / GIB).toFixed(0)}GB heap at G1HeapRegionSize=${(regionSize / 1024 ** 2).toFixed(0)}M. ` +
                    `G1 is tuned around 2048 regions and each extra one adds bookkeeping to every ` +
                    `evacuation pause. -XX:G1HeapRegionSize=${(suggested / 1024 ** 2).toFixed(0)}M gives ` +
                    `${Math.round(heapBytes / suggested).toLocaleString()}.`,
            });
        }
    }

    // Whether the native rules could fire at all is a property of the build, not
    // the workload. Say so rather than letting a silent gap read as "clean".
    const unixLike = env.os ? !/windows/i.test(env.os.name) : true;
    if (input.engine === 'JAVA' || !unixLike) {
        out.push({
            id: 'async-engine-unavailable',
            level: 'note',
            title: 'No native frames in this profile',
            detail:
                (input.engine === 'JAVA'
                    ? "This is the Java sampler, which cannot see native frames."
                    : `spark's async engine is Linux and macOS only, and this profile came from ${env.os?.name}.`) +
                ' Every GC, JIT and lock rule is inert here regardless of workload.',
        });
    } else if (!input.hasNativeSymbols) {
        out.push({
            id: 'native-symbols-unresolved',
            level: 'note',
            title: 'libjvm.so symbols did not resolve',
            detail:
                `${env.jdk?.build || env.jdk?.vendor || 'This JDK'} did not ship resolvable symbols, so native ` +
                'frames collapse to raw addresses and the GC, JIT and lock rules cannot fire. ' +
                'An absent native:gc share here proves nothing about the workload.',
        });
    }

    return out;
}
