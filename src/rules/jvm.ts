import type { Rule } from './shared.ts';

/**
 * Anti-patterns that apply to any JVM program. Nothing here assumes Minecraft,
 * Groovy, or a particular codebase. This is the pack that still fires when you
 * point the tool at something unfamiliar.
 */
export const JVM_RULES: Rule[] = [
    {
        id: 'exception-control-flow',
        title: 'Exception used as control flow on a hot path',
        tags: ['jvm'],
        trace: /#fillInStackTrace$|^java\.lang\.Throwable#<init>$/,
        source: /\btry\s*\{|catch\s*\(/,
        why: 'Constructing an exception runs Throwable.fillInStackTrace, a native walk of the entire stack. It costs far more than the throw/catch itself, and it is invisible until it shows up in a profile exactly like this.',
        fix: 'Pre-check or null-guard the common case instead of catching. Where an exception is genuinely required on a hot path, override fillInStackTrace to return this, or use a preallocated stackless singleton.',
        guide: 'JVM · Throwable.fillInStackTrace',
    },
    {
        id: 'list-contains-in-loop',
        title: 'Linear membership scan (List.contains) on a hot path',
        tags: ['jvm'],
        trace: /^java\.util\.(ArrayList|LinkedList|Arrays\$ArrayList|Collections\$Unmodifiable\w*List)#(contains|indexOf)$/,
        source: /\.contains\s*\(/,
        why: 'List.contains() is an O(n) scan. Called once per iteration of another loop it silently becomes O(n²).',
        fix: 'Use a HashSet/HashMap for membership. If insertion order matters, LinkedHashSet keeps it at the same lookup cost.',
        guide: 'JVM · collection choice',
    },
    {
        id: 'inline-sort',
        title: 'Sorting inline on a hot path',
        tags: ['jvm'],
        trace: /^java\.util\.(Arrays|Collections|TimSort|ComparableTimSort|List|DualPivotQuicksort)#(sort|sort0|binarySort|mergeSort)$|^java\.util\.stream\.SortedOps/,
        source: /\.sort\s*\(|\.toSorted\s*\(|\.sorted\s*\(|\.sort\s*\{/,
        why: 'Re-sorting on every update is O(n log n) each time. It is the classic leaderboard shape.',
        fix: 'Maintain order incrementally with a TreeSet/TreeMap keyed by score, or a PriorityQueue if you only need the top element. A single update becomes O(log n) and reading top-k becomes O(k).',
        guide: 'JVM · algorithmic complexity',
    },
    {
        id: 'boxing-pressure',
        title: 'Boxing / hashing pressure in a hot map',
        tags: ['jvm'],
        trace: /^java\.lang\.(Integer|Long|Double|Float|Character)#valueOf$|^java\.util\.HashMap#(hash|resize|treeifyBin)$/,
        source: /(HashMap|Map|Set)\s*<\s*(Integer|Long|Double|Float)\s*[,>]/,
        why: 'A boxed Map<Integer,V> allocates a wrapper per key outside the -128..127 cache, and every lookup pays an extra indirection plus hashCode. It shows up as allocation pressure and GC time rather than as the map itself.',
        fix: 'Use a primitive-keyed map (fastutil, Eclipse Collections, HPPC) for genuinely hot int/long-keyed data. Cache boxed values you reuse.',
        guide: 'JVM · boxing',
    },
    {
        id: 'cow-append',
        title: 'CopyOnWriteArrayList appended sequentially',
        tags: ['jvm'],
        trace: /^java\.util\.concurrent\.CopyOnWriteArrayList#(add|addAll|set|remove)$/,
        source: /new CopyOnWriteArrayList/,
        why: 'Every mutation copies the entire backing array. Sequential appends are O(n²). It is only the right structure when reads vastly outnumber writes.',
        fix: 'Use ArrayList if single-threaded, or a lock/ConcurrentLinkedQueue if genuinely shared. Reserve CopyOnWriteArrayList for read-mostly listener lists.',
        guide: 'JVM · concurrent collections',
    },
    {
        id: 'collection-resize',
        title: 'Collection growing from default capacity',
        tags: ['jvm'],
        trace: /^java\.util\.Arrays#copyOf$|^java\.util\.(HashMap#resize|ArrayList#grow|HashMap#putMapEntries)$/,
        why: 'Growing from the default capacity repeatedly reallocates and copies. When the final size is already known this is pure waste.',
        fix: 'Pre-size: new ArrayList<>(source.size()), new HashMap<>(expected). Note HashMap resizes at 75% load, so size it above your expected count.',
        guide: 'JVM · collection sizing',
    },
    {
        id: 'regex-recompile',
        title: 'Regex compiled on a hot path',
        tags: ['jvm'],
        trace: /^java\.util\.regex\.Pattern#(compile|<init>)$/,
        source: /Pattern\.compile\s*\(|\.matches\s*\(|\.replaceAll\s*\(|\.split\s*\(/,
        why: 'Pattern.compile re-parses the expression every call. String.matches/replaceAll/split each compile a throwaway Pattern internally.',
        fix: 'Hoist to a static final Pattern and reuse it. For a fixed delimiter prefer indexOf/substring over split.',
        guide: 'JVM · java.util.regex',
    },
    {
        id: 'reflection-hot',
        title: 'Reflective invocation on a hot path',
        tags: ['jvm'],
        trace: /^java\.lang\.reflect\.(Method|Constructor|Field)#(invoke|newInstance|get|set)$|^jdk\.internal\.reflect\./,
        why: 'Reflective dispatch blocks inlining and adds argument boxing plus an access check per call.',
        fix: 'Resolve once and cache a MethodHandle, a LambdaMetafactory-generated functional interface, or a direct typed reference. If the reflection belongs to a framework, the fix is to stop calling the surrounding path per-tick.',
        guide: 'JVM · reflection',
    },
    {
        id: 'gc-pressure',
        title: 'G1 GC pressure from allocation rate or write barriers',
        tags: ['jvm', 'gc'],
        // Symbols verified against openjdk/jdk21u AND jdk-25+36 (unchanged across
        // 21 to 26). The frame SHAPES were then checked against a real JDK 25 dump:
        // modern G1's write barrier samples as AccessInternal::PostRuntimeDispatch<
        // G1BarrierSet::AccessBarrier<…>>::oop_access_barrier, not bare
        // G1BarrierSet::, so that form is matched explicitly. MemAllocator's TLAB
        // slow path is mem_allocate(_inside_tlab_slow); array allocation adds
        // ObjArray/TypeArrayKlass::allocate. SafepointSynchronize::do_call_back
        // and Monitor::lock still do NOT exist, so they are deliberately unmatched.
        trace: /^libjvm\.so#(G1(CardSet|ParScanThreadState|RemSet|CollectedHeap|BarrierSet|BarrierSetRuntime|YoungCollector|CMTask|AllocRegion|DirtyCardQueueSet)::|AccessInternal::PostRuntimeDispatch<G1BarrierSet|MemAllocator::(mem_)?allocate|InstanceKlass::allocate_(instance|objArray)|(ObjArray|TypeArray)Klass::allocate|ObjArrayAllocator::initialize|OptoRuntime::new_instance_C|Runtime1::new_instance)/,
        why: 'These are G1 internals. Card-set and remembered-set work plus copy_to_survivor_space mean objects are surviving young collections, and cross-region reference writes (the oop_access_barrier and dirty-card-queue frames) are flooding the write barrier. Allocation slow-path frames (MemAllocator::mem_allocate, the *Klass::allocate array paths) mean the TLAB is being exhausted: you are allocating faster than G1 can keep up.',
        fix:
            '1. Cut allocation at the source. The stack above names who, and an --alloc profile gives bytes/tick. Every allocation rule below (boxing, string-concat, charset, uuid, itemstack-nms) feeds this.\n' +
            '2. Cache what does not change (a scoreboard line, a parsed Component) and pre-size collections you fill to a known size.\n' +
            "3. If promotion-bound (G1CardSet / copy_to_survivor frames), enlarge young gen with Aikar's flags plus -XX:G1NewSizePercent=40 -XX:G1MaxNewSizePercent=50.\n" +
            '4. Only if pauses rather than throughput hurt, swap to generational ZGC. On JDK 24+ that is -XX:+UseZGC alone, since JEP 490 removed the non-generational mode and obsoleted -XX:+ZGenerational; on 21-23 you still need -XX:+UseZGC -XX:+ZGenerational. Verify: native:gc share drops.',
        guide: 'JVM · G1GC (OpenJDK 21-26) · REMEDIATION.md#gc',
    },
    {
        id: 'jit-churn',
        title: 'JIT compilation or class loading hot, likely warmup rather than steady state',
        tags: ['jvm', 'jit'],
        // C2 (Compile/C2Compiler/Phase*), C1 (Compiler/Compilation), the shared
        // CompileBroker, and JVMCI/Graal (JVMCICompiler/JVMCIRuntime/JVMCIEnv/
        // CompilerToVM). A real JDK 25 dump showed this server on Graal with C1,
        // where the C2-only symbols never appear. Verified vs jdk-25+36.
        // libjvmcicompiler.so is the whole GraalVM compiler shipped as a Substrate
        // native image, so ANY frame in it is compile activity. Match it broadly.
        trace: /^libjvm\.so#(Compile::|Compilation::|C2Compiler::compile_method|Compiler::compile_method|CompileBroker::|JVMCICompiler::|JVMCIRuntime::compile_method|JVMCIEnv::call_HotSpotJVMCIRuntime_compileMethod|CompilerToVM::|PhaseIdealLoop::|PhaseChaitin::Register_Allocate|Matcher::match|SystemDictionary::|ClassFileParser::parse_stream)|^libjvmcicompiler\.so#|^(java\.lang\.ClassLoader|jdk\.internal\.loader\.BuiltinClassLoader|java\.net\.URLClassLoader)#(loadClass|loadClassOrNull|findClass)$/,
        why: 'JIT compilation (C2, C1, or JVMCI/Graal) runs on background compiler threads, and class loading resolves and parses bytecode under a lock. Both are expected immediately after startup or a plugin/script reload. That is the JVM warming up, not your workload.',
        fix:
            "1. Is it warmup? Compile or classload right after boot or a /reload means nothing. Re-profile the background profiler's trailing hour, warm.\n" +
            '2. If sustained an hour in, something generates or loads classes at runtime: script reloads (GroovyShell/eval), dynamic proxies, per-call lambda metafactory, or a classloader leak. Read the frame above to find who.\n' +
            '3. ClassFileParser::parse_stream hot means runtime bytecode generation (ASM/ByteBuddy). Move it to build time or cache the class.\n' +
            '4. If the code cache filled (-Xlog:codecache), the JIT stops and everything runs interpreted. Bump -XX:ReservedCodeCacheSize=512M.',
        guide: 'JVM · JIT and classloading (OpenJDK 21-26, including JVMCI/Graal) · REMEDIATION.md#jit',
    },
    {
        id: 'lock-contention',
        title: 'Lock contention, or a thread parked where it should be working',
        tags: ['jvm'],
        // JDK 24 (JEP 491) renamed the contended slow path EnterI to enter_internal
        // and added enter_with_contention_mark; both are matched here, and EnterI
        // is kept for JDK 21-23. Verified vs jdk-25+36 and seen in a real JDK 25 dump.
        trace: /^libjvm\.so#(ObjectMonitor::(enter|EnterI|enter_internal|enter_with_contention_mark)|Mutex::lock_contended|PlatformEvent::park|Parker::park|Unsafe_Park)|^java\.util\.concurrent\.locks\.AbstractQueuedSynchronizer\$ConditionObject#await$/,
        why: 'ObjectMonitor::enter_internal (EnterI before JDK 24) is the inflated-monitor slow path. It means a synchronized block that is genuinely contended, not merely present. On a tick or region thread this is time spent waiting rather than working, and a lock shared across regions serialises regions that should run in parallel.',
        fix:
            '1. First, sanity-check the thread. Parked worker and scheduler threads (Parker::park) are idle, not contended, so only act on a thread that should be working.\n' +
            '2. Find the shared mutable state above this frame and stop sharing it by scoping it per-region or per-thread. That removes the contention; no flag does.\n' +
            '3. If it must be shared, pick the structure for the access pattern: ConcurrentHashMap over synchronized{HashMap}, LongAdder over AtomicLong for counters.\n' +
            '4. Shrink the critical section. Compute outside the lock and hold it only for the mutation, with no I/O or formatting inside.',
        guide: 'JVM · lock contention (EnterI renamed enter_internal in JDK 24) · REMEDIATION.md#locks',
    },
    {
        id: 'string-concat-hot',
        title: 'String formatting / concatenation on a hot path',
        tags: ['jvm'],
        // StringConcatFactory#makeConcatWithConstants is deliberately excluded. It
        // is bootstrap-only (returns a ConstantCallSite), so it indicates warmup,
        // not concat throughput.
        trace: /^java\.lang\.String#format$|^java\.util\.Formatter#format$|^java\.util\.Formatter\$FormatSpecifier#print$|^java\.lang\.StringConcatHelper#|^java\.lang\.StringBuilder#(append|toString)$/,
        source: /String\.format\s*\(|\.format\s*\(|new StringBuilder/,
        why: 'String.format parses the format string and allocates a Formatter, a StringBuilder and the result on every call, roughly an order of magnitude slower than concatenation. Per-tick per-player text (scoreboards, action bars, holograms) pays it for output nobody re-reads.',
        fix: 'Concatenate directly, or cache the formatted string and rebuild only when the value changes. For numbers hold a DecimalFormat/NumberFormat instance rather than reformatting from scratch. Never build log messages a disabled log level will discard.',
        guide: 'JVM · string formatting',
    },
    {
        id: 'classload-hot',
        title: 'Class loading during steady state',
        tags: ['jvm'],
        trace: /^java\.lang\.ClassLoader#(loadClass|defineClass|findClass)$|^java\.net\.URLClassLoader#findClass$|^jdk\.internal\.loader\./,
        why: 'Classloading during normal operation means classes are being resolved lazily or generated at runtime. Each load takes a lock and hits the filesystem or a jar.',
        fix:
            '1. Expected at startup and after a reload, so re-profile warm before acting.\n' +
            '2. Sustained an hour in means runtime code generation, dynamic proxies, or a classloader leak. Read the frame above to find who. A heap class histogram showing many versions of one class name is the leak tell.',
        guide: 'JVM · classloading · REMEDIATION.md#jit',
    },
    {
        id: 'stream-overhead',
        title: 'Stream pipeline on a hot path',
        tags: ['jvm'],
        trace: /^java\.util\.stream\.(ReferencePipeline|AbstractPipeline|Collectors|StreamSupport|Sink\$)/,
        source: /\.stream\s*\(\s*\)|\.collect\s*\(\s*Collectors/,
        why: 'A stream pipeline allocates the pipeline, a spliterator, and a lambda capture per invocation. Fine once; measurable at per-tick or per-entity frequency.',
        fix: 'Use a plain for loop on genuinely hot paths. Streams stay fine everywhere else, so do not rewrite code that is not hot.',
        guide: 'JVM · java.util.stream',
    },
    {
        id: 'iterator-alloc',
        title: 'Iterator allocation in a tight loop',
        tags: ['jvm'],
        trace: /^java\.util\.(ArrayList\$Itr|LinkedList\$ListItr|HashMap\$(KeyIterator|EntryIterator|ValueIterator)|AbstractList\$Itr)#(next|hasNext)$/,
        why: 'Each enhanced-for over a collection allocates an Iterator. Usually free thanks to escape analysis, but when it shows up hot, escape analysis did not fire.',
        fix: 'Index directly with get(i) on a RandomAccess list, or hoist the iteration out entirely. Only worth doing where the profile actually shows it.',
        guide: 'JVM · iteration',
    },

    // ---- JDK hot-path costs. Frames verified vs OpenJDK 21; the public-API
    // frames below are stable through JDK 25/26. See the per-rule notes for the
    // few internal leaf frames that may drift on newer JDKs. ----
    {
        id: 'temporal-format-hot',
        title: 'Date/time formatting on a hot path',
        tags: ['jvm'],
        trace: /^java\.time\.format\.DateTimeFormatter#format(To)?$|^java\.time\.format\.DateTimeFormatterBuilder\$CompositePrinterParser#format$|^java\.text\.(DateFormat|SimpleDateFormat)#format$|^java\.text\.SimpleDateFormat#(subFormat|parse|subParse)$/,
        source: /new SimpleDateFormat|DateTimeFormatter|\.ofPattern\s*\(/,
        why: 'DateTimeFormatter.format allocates a StringBuilder and a DateTimePrintContext and walks a CompositePrinterParser chain every call. SimpleDateFormat is worse. It is not thread-safe, so a shared instance corrupts output under concurrency, and it re-derives calendar fields and locale symbols on each format or parse. Per-tick timestamps (logs, scoreboards, packet stamps) pay it repeatedly.',
        fix: 'Cache one DateTimeFormatter (immutable, thread-safe) as static final and format only when the displayed value changes. If you only need epoch millis, skip formatting. Never share a SimpleDateFormat across threads. Migrate to java.time.',
        guide: 'JVM · java.time and SimpleDateFormat',
    },
    {
        id: 'atomic-contention',
        title: 'Contended atomic that should be a LongAdder',
        tags: ['jvm'],
        // jdk.internal.misc.Unsafe#getAndAddLong is stable on 25/26. The JEP-471
        // deprecation-for-removal targets public sun.misc.Unsafe, not this.
        trace: /^jdk\.internal\.misc\.Unsafe#getAndAddLong$|^java\.util\.concurrent\.atomic\.Striped64#longAccumulate$/,
        source: /new Atomic(Long|Integer)|\.(incrementAndGet|getAndIncrement|getAndAdd|addAndGet)\s*\(/,
        why: 'AtomicLong.getAndIncrement/getAndAdd bottom out in Unsafe.getAndAddLong, a compare-and-set spin on one shared cache line. Under multi-thread contention the CAS keeps failing and the loop burns CPU. A hot Striped64.longAccumulate means even a LongAdder is contending its cells.',
        fix:
            '1. Summed counter read infrequently → LongAdder/LongAccumulator (per-thread cells, no shared CAS). Keep AtomicLong only where every read needs the exact live value.\n' +
            '2. If Striped64.longAccumulate itself is hot, even a LongAdder is contending its cells. The real fix is lowering update frequency: batch N updates into one, or sample.\n' +
            '3. Better still, make the counter per-region or per-thread so there is nothing to CAS.',
        guide: 'JVM · atomic contention (Unsafe#getAndAddLong, Striped64) · REMEDIATION.md#locks',
    },
    {
        id: 'shared-random-contention',
        title: 'Shared java.util.Random / Math.random() under contention',
        tags: ['jvm'],
        trace: /^java\.util\.Random#next$/,
        source: /new Random\s*\(|Math\.random\s*\(/,
        why: 'Random.next(int) is a compareAndSet loop on a single shared AtomicLong seed. Math.random() routes every caller through one process-wide Random, so N threads fight over one seed. Per-entity or per-tick RNG (loot, spread, particles) makes it hot.',
        fix:
            '1. Use ThreadLocalRandom.current().nextInt(...), which is per-thread state with no CAS. Never call Math.random() on a hot path, since it routes every thread through one shared Random.\n' +
            '2. For reproducible per-object streams, give each object its own non-shared Random/RandomGenerator instead of one global seed.',
        guide: 'JVM · Random vs ThreadLocalRandom · REMEDIATION.md#locks',
    },
    {
        id: 'threadlocal-get-hot',
        title: 'ThreadLocal.get() probed per iteration',
        tags: ['jvm'],
        trace: /^java\.lang\.ThreadLocal#get$|^java\.lang\.ThreadLocal\$ThreadLocalMap#(getEntry|getEntryAfterMiss)$/,
        source: /\bThreadLocal\b/,
        why: "ThreadLocal.get() fetches the thread's ThreadLocalMap and does an open-addressed hash probe. Cheap once, but per iteration of a tight loop it adds up. Many getEntryAfterMiss frames mean a collision-heavy or leaking map, since linear probing goes long.",
        fix: 'Hoist the .get() out of the loop into a local and reuse it. If the map is unexpectedly large (lots of getEntryAfterMiss), suspect a ThreadLocal leak.',
        guide: 'JVM · ThreadLocal',
    },
    {
        id: 'charset-encode-hot',
        title: 'String↔bytes charset encode/decode on a hot path',
        tags: ['jvm'],
        // String#getBytes and java.lang.StringCoding are stable frames. The
        // private encode*/decode* leaf names were verified on JDK 21 and may
        // differ on 25/26; they sit in the alternation as a bonus, so a renamed
        // one simply never matches while the stable frames still fire.
        trace: /^java\.lang\.String#(getBytes|encode|encodeUTF8|encodeASCII|encode8859_1|encodeWithEncoder|decodeWithDecoder|decodeUTF8_UTF16)$|^java\.lang\.StringCoding#/,
        source: /\.getBytes\s*\(|new String\s*\(\s*\w+\s*,|StandardCharsets/,
        why: 'String.getBytes() and new String(bytes) allocate a fresh byte/char array and run a full charset encode or decode every call. On packet serialisation, NBT or network paths that is per-message allocation and GC pressure.',
        fix: 'Encode constant strings once and reuse the byte[]. Prefer an explicit StandardCharsets.UTF_8, which skips a charset-name lookup, and on hot paths reuse a ByteBuffer/CharsetEncoder or write into a shared buffer instead of round-tripping through String.',
        guide: 'JVM · charset encode/decode',
    },
    {
        id: 'uuid-parse-format',
        title: 'UUID.fromString / toString per entity or packet',
        tags: ['jvm'],
        trace: /^java\.util\.UUID#(fromString|fromString1|toString)$/,
        // fromString/randomUUID are the allocating calls; a bare `UUID` mention
        // (a type annotation, an import) is not, so don't match it.
        source: /\bUUID\.fromString\s*\(|\bUUID\.randomUUID\s*\(/,
        why: 'UUID.fromString validates and parses 36 chars, falling to fromString1 for non-canonical input, allocating along the way; toString builds a fresh 36-char string. Doing either per-player or per-packet (map keys, logging) is avoidable allocation.',
        fix: 'Store and pass the UUID object directly. Never keep the string form as a map key. Parse or format only at the true I/O boundary, and cache toString() if you must emit it repeatedly for the same UUID.',
        guide: 'JVM · UUID',
    },
    {
        id: 'enum-values-valueof',
        title: 'Enum.valueOf lookup / values() array clone',
        tags: ['jvm'],
        // The values() clone is JIT-inlined into the enum's synthetic method and
        // won't reliably sample as a JDK frame. The source signal carries that
        // half; the trace covers the valueOf() directory lookup.
        trace: /^java\.lang\.Enum#valueOf$|^java\.lang\.Class#enumConstantDirectory$/,
        // require a capitalised receiver so `SomeEnum.values()` matches but the
        // ubiquitous `map.values()` / lowercase-var.valueOf() does not.
        source: /\b[A-Z]\w*\.values\s*\(\s*\)|\b[A-Z]\w*\.valueOf\s*\(/,
        why: 'Enum.valueOf(cls, name) does a HashMap lookup via enumConstantDirectory, built lazily on first use. Separately, the synthesised MyEnum.values() clones its backing $VALUES array on every call, a hidden allocation inside for (x : MyEnum.values()).',
        fix: 'Cache MyEnum.values() once in a static final array, or use EnumSet/EnumMap. Replace repeated valueOf(name) with a prebuilt Map<String,MyEnum> or a direct reference.',
        guide: 'JVM · enums',
    },
    {
        id: 'linkedlist-random-access',
        title: 'LinkedList indexed access is O(n)',
        tags: ['jvm'],
        trace: /^java\.util\.LinkedList#(get|node|indexOf)$/,
        source: /\bLinkedList\b/,
        why: 'LinkedList.get(i) calls node(i), which walks the chain from the nearest end in O(n). A for (i…) list.get(i) loop is O(n²), and pointer-chasing thrashes cache far worse than an array walk.',
        fix: 'Use ArrayList for indexed access. If you only iterate, use the enhanced-for/Iterator (O(n) total) not get(i). Reserve LinkedList for genuine deque use, and even then ArrayDeque is usually faster.',
        guide: 'JVM · collection choice',
    },
    {
        id: 'class-name-alloc',
        title: 'Class.getSimpleName / getCanonicalName in logging',
        tags: ['jvm'],
        trace: /^java\.lang\.Class#(getSimpleName|getSimpleName0|getCanonicalName|getCanonicalName0)$/,
        source: /getSimpleName\s*\(|getCanonicalName\s*\(|getClass\s*\(\s*\)\s*\.\s*get/,
        why: 'getSimpleName() and getCanonicalName() compute and allocate a new string, parsing the binary name and resolving enclosing or component classes, and are not cached the way getName() is. obj.getClass().getSimpleName() in a per-tick log line allocates every call, even when the log level discards it.',
        fix: 'Cache the class-name string once, or use a constant tag. Guard debug logging with a level check so the name is never computed when disabled. getName() is cheaper (cached) if you need a name at all.',
        guide: 'JVM · Class name reflection',
    },
    {
        id: 'split-hot',
        title: 'String.split compiling a throwaway Pattern',
        tags: ['jvm'],
        trace: /^java\.lang\.String#split$/,
        source: /\.split\s*\(/,
        why: 'String.split has a fast path only for a single non-metacharacter delimiter, plus a 2-char escaped one. Anything else, a multi-char delimiter or a metachar like . | $ \\ (, falls to Pattern.compile(regex).split(...), compiling and discarding a Pattern every call.',
        fix: 'For a fixed single-char separator the fast path is fine; on a truly hot path prefer indexOf/substring. For anything regex-shaped hoist a static final Pattern and call pattern.split(s). Beware split("."). That is "split on any char", almost never intended.',
        guide: 'JVM · String.split fast path',
    },
    {
        id: 'blocking-io-compute-thread',
        title: 'Blocking file I/O on a tick / compute thread',
        tags: ['jvm'],
        // Higher-level Files#*/BufferedReader#readLine frames are stable; the
        // native leaf (FileInputStream#readBytes vs sun.nio.ch.*) is
        // provider/JDK-dependent, so this leans on the API frames.
        trace: /^java\.nio\.file\.Files#(readAllLines|readAllBytes|readString|newBufferedReader|lines)$|^java\.io\.(BufferedReader#readLine|FileInputStream#read(Bytes)?|RandomAccessFile#read)$/,
        source: /Files\.(readAllLines|readAllBytes|readString|newBufferedReader)|new FileReader|new BufferedReader/,
        why: 'These are synchronous blocking syscalls. On a tick, region or compute thread, time here is the thread stalled on the disk, not working, and it does not scale with CPU. Files.readAllLines also allocates the whole file as a List<String>.',
        fix:
            '1. Move it off the thread. Config, data and DB reads belong at startup or on a dedicated async executor that hands the result back. A plugin reading a file every tick is the bug, not the disk.\n' +
            '2. Cache the parsed result in memory and invalidate on change (a file watch), not by re-reading per tick.\n' +
            '3. Batch the syscall to amortise the kernel crossing: many small writes into one buffered flush, fsync-per-record into a group commit.\n' +
            '4. OS side: keep the world on local NVMe (never NFS), and leave the box several GB of RAM for the page cache instead of handing it all to -Xmx.',
        guide: 'JVM · blocking IO off the compute thread · REMEDIATION.md#io',
    },
    {
        id: 'digest-zip-hot',
        title: 'Per-call MessageDigest / Deflater compression',
        tags: ['jvm'],
        // java.util.zip / java.security.MessageDigest frames are stable; the SHA
        // leaf (sun.security.provider.DigestBase#implCompress) is provider-dependent.
        trace: /^java\.util\.zip\.(Deflater|Inflater)#(deflate|inflate|deflateBytes|inflateBytes)$|^java\.security\.MessageDigest(\$Delegate)?#(digest|update|engineDigest)$|^sun\.security\.provider\.DigestBase#(engineUpdate|implCompress(MultiBlock)?)$/,
        source: /MessageDigest\.getInstance|new Deflater|new Inflater|GZIPOutputStream|\.digest\s*\(/,
        why: 'Cryptographic hashing (MessageDigest) and zlib compression (Deflater/Inflater) are CPU-heavy. MessageDigest.getInstance per call also does a provider lookup and allocates state. Hashing every packet or chunk, or gzipping per message, is a large steady-state CPU sink.',
        fix:
            '1. Reuse the object rather than making one per message: one Deflater/Inflater with reset() between uses, one MessageDigest per thread with reset(). Neither is thread-safe.\n' +
            '2. Question the algorithm. A cryptographic hash for a dedup or cache key is overkill; a fast non-crypto hash (xxHash, Murmur3) is far cheaper. Use crypto only where you need crypto.\n' +
            '3. Drop the Deflater level from BEST_COMPRESSION(9) toward BEST_SPEED(1) on CPU-bound network paths, and do not compress payloads under ~1 KB at all.\n' +
            '4. AES/SHA/CRC32 intrinsics are default-on where the CPU supports them. If a hash is unexpectedly slow, confirm with -XX:+PrintFlagsFinal | grep -i sha before assuming.',
        guide: 'JVM · digest and compression · REMEDIATION.md#cpu-native',
    },
];
