/**
 * Shapes for spark's wire format, decoded with `keepCase: true` so field names
 * match the .proto files verbatim. These describe the decode boundary. The
 * protobuf runtime hands back plain objects, so these are assertions about what
 * spark sends, not guarantees the compiler can check.
 */

export type SamplerMode = 'EXECUTION' | 'ALLOCATION';

export interface WindowStatistics {
    ticks?: number;
    cpu_process?: number;
    cpu_system?: number;
    tps?: number;
    mspt_median?: number;
    mspt_max?: number;
    players?: number;
    entities?: number;
    tile_entities?: number;
    chunks?: number;
    start_time?: number;
    end_time?: number;
    duration?: number;
}

export interface PlatformMetadata {
    name?: string;
    version?: string;
    minecraft_version?: string;
    brand?: string;
    spark_version?: number;
}

/** spark.proto RollingAverageValues. */
export interface RollingAverage {
    mean?: number;
    max?: number;
    min?: number;
    median?: number;
    percentile95?: number;
}

/**
 * One collector's stats, keyed by collector name ("G1 Young Generation", ...).
 *
 * `avg_frequency` is MILLISECONDS. Both sources compute it as uptime/total, so
 * `total * avg_frequency` reconciles with `SystemStatistics.uptime` in each.
 * Verified against two real profiles rather than assumed, because reading the
 * unit wrong turns a 22-second pause interval into an 80-minute one.
 */
export interface GcInfo {
    total?: number;
    /** Mean pause duration in milliseconds. */
    avg_time?: number;
    /** Mean interval between collections in milliseconds. */
    avg_frequency?: number;
}

export interface MemoryUsage {
    used?: number;
    committed?: number;
    init?: number;
    max?: number;
}

/** spark.proto SystemStatistics. Host and JVM facts, not server facts. */
export interface SystemStatistics {
    cpu?: {
        threads?: number;
        process_usage?: { last1m?: number; last15m?: number };
        system_usage?: { last1m?: number; last15m?: number };
        model_name?: string;
    };
    memory?: {
        physical?: { used?: number; total?: number };
        swap?: { used?: number; total?: number };
    };
    /** Cumulative counts from GarbageCollectorMXBean. */
    gc?: Record<string, GcInfo>;
    disk?: { used?: number; total?: number };
    os?: { arch?: string; name?: string; version?: string };
    java?: { vendor?: string; version?: string; vendor_version?: string; vm_args?: string };
    uptime?: number;
}

/** spark.proto PlatformStatistics. What the server itself measures. */
export interface PlatformStatistics {
    memory?: { heap?: MemoryUsage; non_heap?: MemoryUsage };
    /**
     * spark's own collector view. Its `total` disagrees with the
     * SystemStatistics count by orders of magnitude on real profiles, so only
     * `avg_time` is used from here. See describeEnvironment.
     */
    gc?: Record<string, GcInfo>;
    uptime?: number;
    tps?: { last1m?: number; last5m?: number; last15m?: number; game_target_tps?: number };
    mspt?: { last1m?: RollingAverage; last5m?: RollingAverage; game_max_ideal_mspt?: number };
    ping?: { last15m?: RollingAverage };
    player_count?: number;
}

export interface SamplerMetadata {
    start_time?: number;
    end_time?: number;
    interval?: number;
    comment?: string;
    number_of_ticks?: number;
    sampler_mode?: SamplerMode;
    sampler_engine?: 'JAVA' | 'ASYNC';
    platform_metadata?: PlatformMetadata;
    platform_statistics?: PlatformStatistics;
    system_statistics?: SystemStatistics;
}

export interface RawStackTraceNode {
    class_name?: string;
    method_name?: string;
    parent_line_number?: number;
    line_number?: number;
    method_desc?: string;
    times?: number[];
    children_refs?: number[];
}

export interface RawThreadNode {
    name?: string;
    /** The flat pool of every StackTraceNode in this thread. */
    children?: RawStackTraceNode[];
    times?: number[];
    /** Indices into `children` for this thread's direct children. */
    children_refs?: number[];
}

export interface SamplerData {
    metadata?: SamplerMetadata;
    threads?: RawThreadNode[];
    class_sources?: Record<string, string>;
    method_sources?: Record<string, string>;
    line_sources?: Record<string, string>;
    time_windows?: number[];
    time_window_statistics?: Record<string, WindowStatistics>;
}

export interface HeapEntry {
    order?: number;
    instances?: number;
    size?: number;
    type?: string;
}

export interface HeapData {
    metadata?: { generated_time?: number; platform_metadata?: PlatformMetadata };
    entries?: HeapEntry[];
}

export type SparkType = 'sampler' | 'heap' | 'health';

/** A node in the rebuilt call tree. */
export interface Node {
    className: string;
    methodName: string;
    lineNumber: number;
    parentLineNumber: number;
    methodDesc: string;
    times: Float64Array;
    childrenRefs: number[];
    selfTimes: Float64Array;
    parent: number;
    depth: number;
    /** Resolved in tree.ts, where the parent chain is available. See idle.ts. */
    waiting: boolean;
}

export interface Thread {
    name: string;
    totalByWindow: Float64Array;
    nodes: Node[];
    roots: number[];
}

export interface Frame {
    key: string;
    className: string;
    methodName: string;
    lines: Set<number>;
    selfByWindow: Float64Array;
    selfTotal: number;
    threads: Set<string>;
}

export interface Model {
    /** Sorted window ids. A window id is a 60_000ms slot, so roughly unix minutes. */
    windows: number[];
    windowCount: number;
    threads: Thread[];
    frames: Map<string, Frame>;
    totalByWindow: Float64Array;
    total: number;
    mode: SamplerMode;
    metadata: SamplerMetadata;
    windowStats: Record<string, WindowStatistics>;
    classSources: Record<string, string>;
}

/**
 * A codebase we own and can map frames back into. Nothing about this is
 * MCHub-specific. Point it at any repo with any package prefixes.
 */
export interface Codebase {
    name: string;
    path: string;
    /** Directories under `path` to scan, each acting as a package root. */
    sourceRoots: string[];
    /** Runtime package prefixes that belong to this codebase, e.g. "scripts.". */
    packages: string[];
    /**
     * Prefixes to NOT claim, even when they match `packages`. For monorepos that
     * shade or vendor third-party code under their own namespace. For example,
     * relocated libraries under `com.zedarmc.balance.deps.` sit inside the owned
     * `com.zedarmc.` root but are not code you'd optimise. A more specific
     * exclude wins over a broader include.
     */
    exclude?: string[];
    extensions: string[];
}

export interface Config {
    codebases: Codebase[];
    /**
     * Which rule packs to apply. "auto" enables a pack when the profile shows
     * evidence for it (groovy frames present, minecraft frames present, ...).
     */
    rulePacks?: 'auto' | string[];
    /** Extra rule files to load, as paths relative to the config. */
    extraRules?: string[];
}
