import type { Model, Node } from './types.ts';

/**
 * Separates time a thread spent WAITING from time it spent WORKING.
 *
 * This is the difference between a meaningful percentage and a meaningless one.
 * spark's async engine (async-profiler) samples every thread in wall-clock mode.
 * A real server has hundreds of threads that are almost always parked. On a
 * 221-thread sample, ~99.8% of the profile was threads sitting in epoll_wait or
 * Unsafe#park doing nothing. Dividing real work by that total makes everything
 * round to 0.0%.
 *
 * Parked time is not a cost and there is nothing to optimise about it: a
 * sleeping thread burns no CPU and no tick time. So it is excluded from the
 * denominator rather than reported.
 *
 * Note this is NOT the same as "native". libjvm G1 and JIT frames are native AND
 * real work. They are exactly what allocation pressure looks like, so they stay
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
    // glibc 2.34+ resolves the same waits to its internal names, the futex leaf
    // under every park, monitor wait and semaphore wait
    /^libc\.so(\.\d+)*#(__futex_abstimed_wait_common(64)?|__futex_abstimed_wait_cancelable64|_+pthread_cond_(timed)?wait(64)?|__pthread_clockjoin_ex|__new_sem_wait_slow64.*)$/,
    /^libpthread\.so(\.\d+)*#/,
    // JVM-level parking primitives
    /^libjvm\.so#SafepointSynchronize::block$/,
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

/**
 * A blocking read is work or idle depending entirely on who called it, so it
 * cannot live in WAITING. Reading a region file stalls a thread that had work to
 * do; reading the terminal is a thread waiting for a human to type. Both land on
 * the same libc leaf, and async-profiler resolves no argument to tell them apart.
 */
const BLOCKING_READ = /^libc\.so(\.\d+)*#(read|__read|__GI___read|readv|pread|pread64|recv|recvfrom)$/;

/**
 * Netty's io_uring transport waits for completions inside io_uring_enter, which
 * async-profiler resolves to a bare libc syscall. Under ioUringEnter it is the
 * io_uring form of epoll_wait, and read as work it put ~4.6% of active time on
 * four idle IO threads.
 */
const BARE_SYSCALL = /^libc\.so(\.\d+)*#syscall$/;
const SYSCALL_WAITING_UNDER = /^io\.netty\.channel\.uring\.Native#ioUringEnter$/;

/**
 * Callers that make a blocking read idle. Matched against any ancestor frame.
 *
 * The console handler parks in read() on the terminal for the whole profile. On
 * the 391-thread dump this was added for it held 28% of all "active" time, which
 * understated every other share by a third, reported the thread as "100.0% busy",
 * and pushed a false blocking-IO finding onto a thread with no tick budget.
 *
 * Structural rather than by thread name: jline is a line reader, so a blocking
 * read underneath it is always waiting on input, on any fork.
 *
 * Without a tty (Pterodactyl, docker) terminalconsole skips jline and reads
 * System.in through a BufferedReader, so jline never appears. System$In is the
 * Java 25 frame, SimpleTerminalConsole covers JDKs that read FileInputStream
 * directly. A blocking UDP receive is a socket waiting for its next packet, the
 * datagram form of accept. Missing both put 49% of "active" time on two idle
 * threads in a 667-thread GolemPaper profile.
 */
const WAITING_UNDER: Array<RegExp> = [
    /^org\.jline\./,
    /^java\.io\.Console#/,
    /^jdk\.internal\.io\.JdkConsole/,
    /^java\.lang\.System\$In#/,
    /^net\.minecrell\.terminalconsole\.SimpleTerminalConsole#readCommands$/,
    /^sun\.nio\.ch\.DatagramChannelImpl#blockingReceive$/,
];

/**
 * A thread stopped for a safepoint is waiting out a VM operation, usually a GC
 * pause. Its leaf is a bare libc syscall (the futex under LinuxWaitBarrier) that
 * names nothing, so it is recognised by this frame above it. Counted as work, one
 * pause was charged to every thread it stopped: on a 228-thread profile it ranked
 * as the top hotspot at 7.9% of active time.
 */
const SAFEPOINT_WAIT = /^libjvm\.so#SafepointSynchronize::block$/;

/** Safepoint waits only sit under native frames, so the walk stops at the first Java one. */
const NATIVE_FRAME = /^(native|lib[\w.-]+\.so(\.\d+)*)$/;

/** Native frames that ARE real work, and stay in the denominator. */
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

/**
 * Waiting including the caller-dependent cases. `nodes` is the thread's flat
 * pool, so the ancestor walk follows Node.parent up to the root.
 */
export function resolveWaiting(nodes: Node[], node: Node): boolean {
    if (isWaiting(node.className, node.methodName)) return true;

    if (NATIVE_FRAME.test(node.className)) {
        for (let up = node.parent; up >= 0 && NATIVE_FRAME.test(nodes[up]!.className); up = nodes[up]!.parent) {
            if (SAFEPOINT_WAIT.test(`${nodes[up]!.className}#${nodes[up]!.methodName}`)) return true;
        }
    }

    const leaf = `${node.className}#${node.methodName}`;
    const under = BLOCKING_READ.test(leaf) ? WAITING_UNDER : BARE_SYSCALL.test(leaf) ? [SYSCALL_WAITING_UNDER] : null;
    if (!under) return false;

    for (let up = node.parent; up >= 0; up = nodes[up]!.parent) {
        const key = `${nodes[up]!.className}#${nodes[up]!.methodName}`;
        if (under.some((p) => p.test(key))) return true;
    }
    return false;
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

const isWaitingNode = (n: Node) => n.waiting;

export interface ThreadTime {
    name: string;
    /** Everything sampled on this thread, parked included. */
    total: number;
    /** total - parked. What this thread actually cost. */
    active: number;
}

/**
 * Active time per thread, biggest first.
 *
 * The owner breakdown answers "which code", this answers "which thread", and the
 * two disagree in the way that matters: on the profile this was built against,
 * the netty IO pool burned as much CPU as the tick thread, spread thin enough
 * across packet handlers that no single owner row showed it.
 */
export function activeByThread(model: Model): ThreadTime[] {
    const out: ThreadTime[] = [];

    for (const thread of model.threads) {
        let total = 0;
        for (let i = 0; i < thread.totalByWindow.length; i++) total += thread.totalByWindow[i]!;

        let waiting = 0;
        for (const node of thread.nodes) {
            if (!isWaitingNode(node)) continue;
            for (let i = 0; i < node.selfTimes.length; i++) waiting += node.selfTimes[i]!;
        }

        out.push({ name: thread.name, total, active: Math.max(0, total - waiting) });
    }

    return out.sort((a, b) => b.active - a.active);
}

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
