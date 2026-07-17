import type { Model, Node } from './types.ts';

/**
 * Separates time a thread spent WAITING from time it spent WORKING.
 *
 * This is the difference between a meaningful percentage and a meaningless one.
 * spark's async engine (async-profiler) samples every thread in wall-clock mode.
 * A real server has hundreds of threads that are almost always parked — on a
 * 221-thread sample, ~99.8% of the profile was threads sitting in epoll_wait or
 * Unsafe#park doing nothing. Dividing real work by that total makes everything
 * round to 0.0%.
 *
 * Parked time is not a cost and there is nothing to optimise about it: a
 * sleeping thread burns no CPU and no tick time. So it is excluded from the
 * denominator rather than reported.
 *
 * Note this is NOT the same as "native". libjvm G1 and JIT frames are native AND
 * real work — they are exactly what allocation pressure looks like. Those stay
 * in the denominator.
 */

/** Thread is blocked/parked with nothing to do. */
const WAITING: Array<RegExp> = [
    // async-profiler leaves the parked libc frame unresolved; it is the single
    // biggest frame in a typical wall-clock profile and it is pure idle
    /^native#\/.*\/libc\.so(\.\d+)*$/,
    /^native#\/.*\/libpthread\.so(\.\d+)*$/,
    /^libc\.so(\.\d+)*#(epoll_wait|epoll_pwait2?|__poll|poll|ppoll|select|pselect6?|accept4?|futex|futex_wait)$/,
    /^libc\.so(\.\d+)*#(pthread_cond_wait|pthread_cond_timedwait|pthread_join|nanosleep|clock_nanosleep)$/,
    /^libpthread\.so(\.\d+)*#/,
    // JVM-level parking primitives
    /^jdk\.internal\.misc\.Unsafe#park$/,
    /^sun\.misc\.Unsafe#park$/,
    /^java\.lang\.Object#wait$/,
    /^java\.lang\.Thread#(sleep|onSpinWait|yield)$/,
    /^java\.util\.concurrent\.locks\.LockSupport#park/,
    /^libjvm\.so#(Unsafe_Park|JVM_Sleep|.*ParkEvent.*|.*os::PlatformEvent::park.*)$/,
    // blocking NIO selector waits
    /^sun\.nio\.ch\.(EPoll|KQueue|WindowsSelectorImpl|EPollSelectorImpl)#(wait|poll|doSelect|select)/,
    /^io\.netty\.channel\.epoll\.Native#epollWait/,
];

/** Native frames that ARE real work — kept in the denominator. */
const NATIVE_WORK: Array<{ pattern: RegExp; kind: 'gc' | 'jit' | 'vm' }> = [
    { pattern: /^libjvm\.so#.*(G1|OopOopIterate|CardSet|CardTable|HeapRegion|ParallelGC|ShenandoahGC|ZCollect|Rem[Ss]et|markWord|CollectedHeap|MemAllocator)/, kind: 'gc' },
    { pattern: /^libjvm\.so#.*(Compile|C2Compiler|C1_|Matcher|PhaseChaitin|PhaseIdealLoop|CodeHeap|nmethod|Assembler)/, kind: 'jit' },
    { pattern: /^native#(itable stub|vtable stub|.*stub.*)$/, kind: 'vm' },
    { pattern: /^libjvm\.so#/, kind: 'vm' },
];

export function isWaiting(className: string, methodName: string): boolean {
    const key = `${className}#${methodName}`;
    return WAITING.some((p) => p.test(key));
}

export function nativeWorkKind(className: string, methodName: string): 'gc' | 'jit' | 'vm' | null {
    const key = `${className}#${methodName}`;
    if (isWaiting(className, methodName)) return null;
    for (const { pattern, kind } of NATIVE_WORK) {
        if (pattern.test(key)) return kind;
    }
    return null;
}

export interface TimeSplit {
    /** Everything spark sampled, waiting included. Rarely the number you want. */
    total: number;
    /** Time threads spent parked/blocked. Not a cost; not optimisable. */
    waiting: number;
    /** total - waiting. The denominator for every share this tool reports. */
    active: number;
    activeByWindow: Float64Array;
    /** Real native work, already counted inside `active`. */
    gc: number;
    jit: number;
}

const isWaitingNode = (n: Node) => isWaiting(n.className, n.methodName);

/**
 * Sum waiting time from self time. Self time is the right basis: a parked
 * thread's whole stack is "waiting", but only the leaf actually holds the time,
 * so summing self avoids double-counting the frames above it.
 */
export function splitTime(model: Model): TimeSplit {
    const waitingByWindow = new Float64Array(model.windowCount);
    let gc = 0;
    let jit = 0;

    for (const thread of model.threads) {
        for (const node of thread.nodes) {
            if (isWaitingNode(node)) {
                for (let i = 0; i < waitingByWindow.length; i++) {
                    waitingByWindow[i]! += node.selfTimes[i] ?? 0;
                }
                continue;
            }
            const kind = nativeWorkKind(node.className, node.methodName);
            if (kind === 'gc') gc += node.selfTimes.reduce((a, b) => a + b, 0);
            else if (kind === 'jit') jit += node.selfTimes.reduce((a, b) => a + b, 0);
        }
    }

    const waiting = waitingByWindow.reduce((a, b) => a + b, 0);
    const activeByWindow = new Float64Array(model.windowCount);
    for (let i = 0; i < activeByWindow.length; i++) {
        activeByWindow[i] = Math.max(0, (model.totalByWindow[i] ?? 0) - (waitingByWindow[i] ?? 0));
    }

    return {
        total: model.total,
        waiting,
        active: activeByWindow.reduce((a, b) => a + b, 0),
        activeByWindow,
        gc,
        jit,
    };
}
