import type { RawThreadNode } from './types.ts';

/**
 * Auto-detects the server's tick threads.
 *
 * The problem this solves: a real profile samples every thread (221 on the one
 * this was built against), ~99% of them parked. Without scoping, real work is
 * divided by a mostly-idle denominator and rounds to 0.0%. Manually passing
 * --thread works but requires knowing the fork's thread names, which differ.
 *
 * Detection is primarily STRUCTURAL and therefore fork-agnostic: a tick thread
 * is one whose call tree contains the server tick loop. Every Paper fork, from
 * Purpur to Pufferfish to Leaf to Folia, shares the NMS `ServerLevel#tick` and
 * `MinecraftServer#tick*` frames because they're all Mojang-mapped downstream of
 * Paper. Regionised forks also root in `io.papermc.paper.threadedregions`.
 *
 * A name signal is UNIONED in, not used as a fallback, to catch world and region
 * threads whose specific tick frame this doesn't pattern-match, such as an
 * off-main "Async World Thread - <world>". It stays clear of async plugin
 * scheduler pools ("Craft Scheduler Thread", "helper-scheduler"), which do real
 * work but are not the tick.
 */

// Frames that only appear inside the server game loop. Matched against
// `${class}#${method}` of any node in a thread's flat pool.
const TICK_FRAMES: RegExp[] = [
    // shared by vanilla and every Mojang-mapped Paper fork
    /^net\.minecraft\.server\.MinecraftServer#(tickServer|tickChildren|runServer|waitUntilNextTick|tick)$/,
    /^net\.minecraft\.server\.level\.ServerLevel#tick$/,
    // Paper regionised threading (Folia and folia-derived forks)
    /^io\.papermc\.paper\.threadedregions\.TickRegionScheduler/,
    /^io\.papermc\.paper\.threadedregions\.TickRegions/,
    /^io\.papermc\.paper\.threadedregions\.RegionizedServer#(tick|globalTick)$/,
];

// Genuine tick / region / world-tick thread names. Deliberately excludes async
// plugin scheduler pools, Netty IO, GC, ForkJoinPool, DB executors.
const TICK_THREAD_NAME =
    /^(Server thread|Region Scheduler Thread|Folia Region Scheduler Thread|Async World Thread|Paper Async World|Region Thread|TickRegionScheduler|Global Tick Thread)/i;

function hasTickFrame(thread: RawThreadNode): boolean {
    for (const node of thread.children ?? []) {
        const key = `${node.class_name ?? ''}#${node.method_name ?? ''}`;
        for (const p of TICK_FRAMES) if (p.test(key)) return true;
    }
    return false;
}

export interface Detection {
    /** Exact thread names to keep. Empty means "keep everything". */
    names: Set<string>;
    /** How each was matched, for a transparent scope note. */
    byFrame: number;
    byName: number;
}

export function detectTickThreads(threads: RawThreadNode[]): Detection {
    const names = new Set<string>();
    let byFrame = 0;
    let byName = 0;

    for (const t of threads) {
        const name = t.name ?? '';
        const frame = hasTickFrame(t);
        const named = TICK_THREAD_NAME.test(name);
        if (!frame && !named) continue;

        if (!names.has(name)) {
            names.add(name);
            if (frame) byFrame++;
            else byName++;
        }
    }

    return { names, byFrame, byName };
}

export function describeDetection(d: Detection): string {
    const parts: string[] = [];
    if (d.byFrame) parts.push(`${d.byFrame} by tick frame`);
    if (d.byName) parts.push(`${d.byName} by thread name`);
    return parts.join(', ');
}
