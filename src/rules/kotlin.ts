import type { Rule } from './shared.ts';

/**
 * Kotlin-specific costs. Applies to any Kotlin codebase. Here it matters most
 * for the ArkGroovy runtime and any Kotlin plugins or scripts on the server.
 *
 * The single most important fact about profiling Kotlin: the eager collection
 * operators (`Iterable.map/filter/flatMap/forEach/groupBy/associate/sortedBy`)
 * and the scope functions (`let/run/also/apply/with`) are all declared `inline`
 * in the stdlib. Inlined operators are NOT sampled as their own frames and
 * allocate NO Function object for their lambda, so a rule matching
 * `CollectionsKt#map` would be fake rigor: verified never to fire. The real
 * Kotlin costs live elsewhere, and every `trace` below was confirmed against a
 * real JDK 25 spark dump (UniverseSpigot 1.21.11, kotlinx-coroutines heavy) or
 * the JetBrains/kotlin stdlib source, never written from memory.
 *
 *   - Non-inline: `Sequence.*`, coroutines, `by lazy`, defensive `toList()`,
 *     `kotlin.reflect.*`, `Result`, `Base64`. These DO appear as frames.
 *   - Inlined, so never a frame: the collection operators and scope functions
 *     above, `Intrinsics.checkNotNull*`, `?.`/`?:`/`!!`, `when`/`is`. Those are
 *     either source-only rules here or deliberately absent (see the header of
 *     each source-only rule).
 */
export const KOTLIN_RULES: Rule[] = [
    // ---- coroutines (the dominant cost on a coroutine-heavy server) ----
    {
        id: 'kotlin-runblocking-on-tick',
        title: 'runBlocking on a tick thread stalls the tick',
        tags: ['kotlin', 'coroutines'],
        trace: /^kotlinx\.coroutines\.BuildersKt(?:__\w+)?#runBlocking/,
        source: /\brunBlocking\s*[({]/,
        why: 'runBlocking bridges blocking code to suspend code by BLOCKING the calling thread and pumping an event loop until the coroutine completes. On a tick or region thread that stalls the whole tick for however long the body takes, plus any delay, IO or awaited job inside it. It is the coroutine-shaped version of a synchronous DB call, and just as damaging to MSPT.',
        fix: 'Never runBlocking on a tick thread. Launch into a long-lived scope on a background dispatcher and bounce the result back via the region or entity scheduler, or make the caller suspend all the way up so nothing has to block.',
        guide: 'Kotlin coroutines · runBlocking blocks the caller',
    },
    {
        id: 'kotlin-coroutine-launch-hot',
        title: 'Coroutine launched per tick / per entity',
        tags: ['kotlin', 'coroutines'],
        trace: /^kotlinx\.coroutines\.BuildersKt(?:__\w+)?#(?:launch|async|withContext)(?:\$default)?$|^kotlinx\.coroutines\.AbstractCoroutine#start$|^kotlinx\.coroutines\.CoroutineStart#invoke$/,
        source: /\b(?:launch|async)\s*(?:\(|\{)|\bwithContext\s*\(/,
        why: 'Each launch/async allocates a coroutine (StandaloneCoroutine/DeferredCoroutine), folds a new CoroutineContext from the parent, and schedules it on a dispatcher. Per-tick or per-entity launches become steady allocation plus dispatch overhead for work a direct call would do for free. Coroutines only pay off when something actually suspends.',
        fix: 'Do not spawn a coroutine per tick or per entity. Hoist one long-lived CoroutineScope and feed it batched work; for pure computation call the function directly. Reserve launch/async for genuinely concurrent, suspending work.',
        guide: 'Kotlin coroutines · launch/async allocation and dispatch',
    },
    {
        id: 'kotlin-coroutine-context-fold',
        title: 'CoroutineContext folded / rebuilt per launch',
        tags: ['kotlin', 'coroutines'],
        trace: /^kotlin\.coroutines\.(?:CombinedContext|AbstractCoroutineContextElement|CoroutineContext\$(?:Element\$)?DefaultImpls)#(?:fold|get|plus|minusKey)$|^kotlinx\.coroutines\.CoroutineContextKt#(?:newCoroutineContext|foldCopies|hasCopyableElements)$/,
        why: 'A CoroutineContext is an immutable linked structure. Every launch/withContext that adds an element folds over the entire parent context to build a new CombinedContext, O(elements) per launch, and newCoroutineContext copies any CopyableThreadContextElement. Frequent launches carrying rich contexts (dispatcher plus name plus MDC plus tracing) make this fold hot.',
        fix: 'Reuse one prebuilt context or a single long-lived scope instead of assembling a fresh context per launch. Keep contexts small and avoid per-launch withContext(Dispatcher + extras) when the scope already carries them.',
        guide: 'Kotlin coroutines · CoroutineContext fold cost',
    },
    {
        id: 'kotlin-coroutine-resume-hot',
        title: 'Continuation resume machinery hot',
        tags: ['kotlin', 'coroutines'],
        trace: /^kotlin\.coroutines\.jvm\.internal\.BaseContinuationImpl#resumeWith$|^kotlinx\.coroutines\.(?:AbstractCoroutine|CancellableContinuationImpl|DispatchedTask|DispatchedContinuation)#(?:resumeWith|run|dispatchResume|completeResume)$/,
        source: /\bsuspend\s+fun\b/,
        why: 'Every suspension point resumes through BaseContinuationImpl.resumeWith, which drives the generated state-machine invokeSuspend; dispatched resumes run via DispatchedTask.run on a dispatcher thread and CancellableContinuationImpl carries the cancellation state. Many small suspensions per tick spend real CPU in this plumbing rather than in your logic.',
        fix: 'Cut suspension points on hot paths. Avoid a suspend call per element; await or collect in bulk. If nothing actually blocks, drop the coroutine and call the function directly.',
        guide: 'Kotlin coroutines · continuation resume',
    },
    {
        id: 'kotlin-flow-collect-hot',
        title: 'Flow collected / emitted on a repeating path',
        tags: ['kotlin', 'coroutines'],
        trace: /^kotlinx\.coroutines\.flow\./,
        source: /\.\s*(?:collect|collectLatest|emit|tryEmit)\s*\(|\bMutable(?:State|Shared)Flow\b|\.asFlow\s*\(|\bflow\s*\{/,
        why: 'A Flow collection sets up a per-collector coroutine and runs every operator (map/filter/debounce/…) as a suspending emit down the chain; SharedFlow additionally manages subscriber slots and a replay buffer. Collecting or emitting on a per-tick path pays continuation plus emit overhead per element per operator.',
        fix: 'Keep Flow for genuinely asynchronous streams, not per-tick fan-out. debounce or conflate hot emissions, share one upstream via SharedFlow(replay) instead of re-collecting, and keep heavy operators off the tick dispatcher.',
        guide: 'Kotlin coroutines · Flow collect/emit',
    },

    // ---- sequences & collections ----
    {
        id: 'kotlin-sequence-iteration-hot',
        title: 'Lazy Sequence iteration on a hot path',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.sequences\.(?:Transforming(?:Indexed)?Sequence|FilteringSequence|FlatteningSequence|MergingSequence|DistinctSequence|IndexingSequence)(?:\$iterator\$1)?#(?:next|hasNext|calcNext|ensureItemIterator|iterator)$/,
        source: /\.asSequence\s*\(\s*\)|\bsequenceOf\s*\(|\bgenerateSequence\s*\(/,
        why: 'Unlike the eager collection operators, which are inline, Sequence.map/filter/flatMap are NOT inline. Each builds a TransformingSequence/FilteringSequence holding an allocated Function1, and per-element work runs in an anonymous iterator (next/calcNext state machine) with a virtual invoke per lambda per element. For small collections this is slower than a plain loop and slower than the inline eager operators.',
        fix: 'On hot paths iterate with a plain for loop, or use the inline eager operators (list.map { } / filter { }) which inline the lambda and allocate no per-element machinery. Reserve asSequence() for large inputs with an early-terminating chain (first/take/find).',
        guide: 'Kotlin stdlib · kotlin.sequences lazy operators',
    },
    {
        id: 'kotlin-sequence-terminal-copy',
        title: 'Sequence materialised with toList/toSet',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.sequences\.SequencesKt(?:___SequencesKt)?#(?:toList|toMutableList|toSet|toMutableSet|toHashSet|toCollection|count|sumOf|groupBy\w*|associate\w*|sorted\w*|distinct\w*)$/,
        source: /\.asSequence\s*\(\s*\)/,
        why: 'Terminating a sequence into a collection (.toList() or .toSet()) runs the whole lazy chain and copies every surviving element into a fresh ArrayList/LinkedHashSet. Combined with the per-element iterator overhead, a sequence that is immediately materialised is strictly slower than an eager loop.',
        fix: 'If you materialise right after building the sequence, skip asSequence() and use an eager loop or the inline eager operators. Keep sequences only when you consume lazily or terminate early.',
        guide: 'Kotlin stdlib · sequence terminal copy',
    },
    {
        id: 'kotlin-defensive-copy-hot',
        title: 'Defensive toList/toSet/distinct copy per tick',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.collections\.CollectionsKt(?:___CollectionsKt)?#(?:toList|toMutableList|toSet|toMutableSet|toHashSet|distinct|distinctBy|reversed|sorted|sortedBy|sortedWith|sortedDescending)$/,
        source: /\.(?:toList|toMutableList|toSet|toMutableSet|distinct|reversed|sorted)\s*\(\s*\)/,
        why: 'These operators are NOT inline, so they appear as real CollectionsKt frames. Each allocates a fresh ArrayList/LinkedHashSet and copies every element; distinct hashes every element. A defensive players.toList() before iterating, done per tick, is an O(n) copy plus GC pressure for a snapshot nobody mutates.',
        fix: 'Iterate the original directly when you do not mutate it during iteration. If you need a stable snapshot, take it once outside the loop, and pre-size when a copy is unavoidable.',
        guide: 'Kotlin stdlib · non-inline collection copies',
    },
    {
        id: 'kotlin-collection-plus-copy',
        title: 'Collection `+` / `+=` copying element-by-element',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.collections\.CollectionsKt(?:__\w+)?#(?:plus|addAll|removeAll|retainAll)$/,
        source: /\w\s*\+=\s*\w|\.\s*(?:plus|addAll)\s*\(/,
        why: 'The `list + other` operator allocates a whole new ArrayList and copies both operands (CollectionsKt.plus). `list += other` and addAll(Iterable) route through CollectionsKt.addAll, which iterates the source element-by-element, allocating an iterator, rather than a bulk arraycopy. In a loop that is repeated copying and allocation.',
        fix: "Use the typed collection's own addAll(Collection) for a bulk copy, pre-size the destination, or accumulate once. Never use `+` on collections in a hot loop, since it copies the whole list each time.",
        guide: 'Kotlin stdlib · collection plus/addAll operators',
    },

    // ---- reflection (present and genuinely hot here) ----
    {
        id: 'kotlin-reflection-hot',
        title: 'Kotlin reflection on a hot path (::class / createType / callable.call)',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.reflect\.jvm\.internal\.(?:KClassImpl|KFunctionImpl|KProperty\w*Impl|CachesKt|ClassValueCache|ReflectionFactoryImpl|ReflectKCallableImpl)#|^kotlin\.reflect\.jvm\.internal\.calls\.CallerImpl|^kotlin\.reflect\.full\.(?:KClassifiers|KClasses|KCallables|KTypes)#|^kotlin\.jvm\.internal\.Reflection#(?:getOrCreateKotlinClass|typeOf)/,
        source: /::class\b|\.createType\s*\(|\btypeOf\s*<|\.callBy?\s*\(|\.member(?:Properties|Functions)\b|\.declared(?:Functions|Members)\b/,
        why: 'Kotlin reflection is far heavier than Java reflection. `::class`, `createType()` and `callable.call(...)` build and cache KClass/KType descriptor objects (CachesKt/ClassValueCache), and an invocation goes through CallerImpl reflective dispatch with argument boxing. Doing any of this per tick or per element, usually hidden inside a serialization, mapping or DI helper, is a large and avoidable cost.',
        fix: 'Resolve reflection once at startup and cache the KClass/KType/KFunction, or a plain java.lang.reflect.Method or MethodHandle. For hot serialization, precompute or code-generate the mapping instead of reflecting per object. Prefer a sealed-class `when` or a registry over `::class`-keyed dispatch.',
        guide: 'Kotlin reflection · KClass/KType/KCallable cost',
    },

    // ---- lazy / result / codecs ----
    {
        id: 'kotlin-lazy-getvalue',
        title: 'by lazy access via SynchronizedLazyImpl.getValue',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.(?:SynchronizedLazyImpl|SafePublicationLazyImpl)#getValue$/,
        source: /\bby\s+lazy\s*(?:\(|\{)/,
        why: 'by lazy { } in the default SYNCHRONIZED mode allocates a SynchronizedLazyImpl holding the initializer and a lock, one per property per instance, and its value read compiles to getValue(). Correcting a common myth: it is NOT locked on every access. After init it is a volatile read (double-checked locking). A hot getValue frame therefore means many instances still initialising, lock contention during init, or a megamorphic un-inlined call site, not per-access locking.',
        fix: 'For cheap per-instance properties use a plain val or lateinit. If laziness is needed without thread-safety, lazy(LazyThreadSafetyMode.NONE) drops the lock. Avoid one lazy per short-lived object created per tick.',
        guide: 'Kotlin stdlib · Lazy (SynchronizedLazyImpl)',
    },
    {
        id: 'kotlin-runcatching-result',
        title: 'runCatching / Result on a hot path',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.ResultKt#throwOnFailure$/,
        source: /\brunCatching\s*(?:\(|\{)|\.getOrElse\s*\{|\.getOrNull\s*\(\s*\)|\.getOrThrow\s*\(/,
        why: 'runCatching { } wraps the block in a try/catch over Throwable and boxes the outcome into a Result. A failure allocates a Result.Failure holding the exception, whose construction runs Throwable.fillInStackTrace, a native full-stack walk, and throwOnFailure re-checks it. On a hot path a failing runCatching pays exception-construction cost, and even success boxes through Result.',
        fix: 'Do not use runCatching for control flow on hot paths. Pre-check the condition instead, as in the JVM exception-control-flow rule. Reserve Result and runCatching for genuine, infrequent error boundaries; if an exception is unavoidable there, throw a stackless one.',
        guide: 'Kotlin · runCatching / Result (see also jvm/exception-control-flow)',
    },
    {
        id: 'kotlin-base64-codec-hot',
        title: 'kotlin.io.encoding.Base64 encode/decode per call',
        tags: ['kotlin', 'jvm'],
        trace: /^kotlin\.io\.encoding\.Base64#(?:decode|encode|decodeImpl|encodeToByteArray|encodeIntoByteArray)/,
        source: /\bBase64\b[\s\S]{0,40}\.\s*(?:decode|encode)\s*\(/,
        why: 'Base64 decode and encode allocate a fresh output ByteArray and walk the whole input every call. Decoding the same token every tick, whether a UUID, a texture value or a packet field, is avoidable allocation and CPU.',
        fix: 'Decode once and cache the bytes. For high-volume codecs reuse a buffer, or use java.util.Base64 with a shared, reused encoder or decoder.',
        guide: 'Kotlin stdlib · Base64 codec',
    },

    // ---- structural costs the compiler hides (source-only where inlined) ----
    {
        id: 'kotlin-captured-var-boxing',
        title: 'Captured var mutated by a lambda is boxed into a Ref',
        tags: ['kotlin', 'jvm'],
        // source-only: kotlin.jvm.internal.Ref$IntRef/ObjectRef expose only a
        // public `element` field, so reads/writes are getfield/putfield, never a
        // sampled call. Direct analogue of groovy-reference-boxing. The regex is a
        // deliberate heuristic: a true positive only when the mutated local is
        // captured by a lambda.
        source: /^\s*[A-Za-z_$][\w$]*\s*(?:\+=|-=|\*=|\/=|\+\+|--)/,
        why: 'A var local that a lambda both captures and mutates cannot stay in a JVM local slot, so the compiler rewrites it into a heap-allocated Ref.IntRef/ObjectRef. Every read becomes ref.element, every write a heap store, and a numeric accumulator boxes into the wrapper. A register increment becomes a heap object per closure and breaks escape analysis on the enclosing loop.',
        fix: 'Do not mutate captured locals. Use a value-returning form (sumOf, fold, count { }), or hoist the accumulator into a field or primitive local driven by a plain for loop.',
        guide: 'Kotlin · Ref boxing of captured var',
    },
    {
        id: 'kotlin-noninline-lambda-alloc',
        title: 'Capturing lambda passed to a non-inline function',
        tags: ['kotlin', 'jvm'],
        // source-only: the allocation is one cheap `new Owner$fn$1()` the JIT
        // hides, and the invoke runs under a synthetic user-named class
        // (Owner$fn$1.invoke), not a stable stdlib frame. Stdlib inline HOFs
        // (map/filter/let/…) allocate nothing; only non-inline HOFs do.
        source: /\bfun\s+\w+\s*\([^)]*:\s*(?:suspend\s+)?\([^)]*\)\s*->/,
        why: 'Passing a lambda to a function NOT marked inline (your own callbacks, stored listeners, Sequence operators) materialises a Function0/1/2 object, a subclass of kotlin.jvm.internal.Lambda. A capturing lambda allocates one per call and the invoke is a virtual dispatch. Only stdlib inline higher-order functions avoid this.',
        fix: 'Mark small hot higher-order functions inline so the lambda body is inlined and nothing is allocated. For stored callbacks reuse a single instance or a plain interface. Avoid capturing lambdas created per tick.',
        guide: 'Kotlin · non-inline lambda Function allocation',
    },
    {
        id: 'kotlin-data-class-copy-hot',
        title: 'data class copy() / hashCode churned per tick',
        tags: ['kotlin', 'jvm'],
        // source-only: generated copy/componentN/hashCode/equals live on the
        // user's own data class (MyState#copy), not a stdlib frame, and the
        // componentN accessors are trivial and JIT-inlined.
        source: /\bdata\s+class\b|\.copy\s*\(/,
        why: 'copy() allocates a whole new instance and re-runs <init>, including any Intrinsics checks. A data class used as a per-tick accumulator, state = state.copy(x = …) each frame, churns garbage. Its hashCode() and equals() fan out over every component and box primitive fields when the data class is a hot Map key.',
        fix: 'For per-tick mutable state use a plain class with mutable vars, or primitive fields, not copy(). Do not key a hot Map on a multi-field data class. Key on a single primitive or String id, or exclude volatile fields from equals and hashCode.',
        guide: 'Kotlin · data class generated members',
    },
    {
        id: 'kotlin-boxed-primitive-collection',
        title: 'Primitive boxed in a generic Kotlin collection',
        tags: ['kotlin', 'jvm'],
        // source-only: the boxing surfaces via the generic jvm/boxing-pressure
        // rule's Integer#valueOf / HashMap#hash frames. This adds the Kotlin
        // source locator and the Kotlin-specific fix.
        source: /\b(?:List|Set|MutableList|MutableSet|Collection|Array)\s*<\s*(?:Int|Long|Double|Float|Short|Byte|Char)\s*>|\bMap\s*<\s*(?:Int|Long)\s*,/,
        why: "List<Int>, Map<Int, V> and Array<Int> all store BOXED wrappers. Kotlin's Int is a primitive only when the static type is exactly Int, never as a type argument. Array<Int> is Integer[]; a Map<Int, V> boxes every key. That is allocation plus indirection per element, distinct from the primitive-specialised IntArray.",
        fix: 'Use IntArray/LongArray/DoubleArray for primitive arrays (intArrayOf over arrayOf), and a primitive-keyed map (fastutil, Eclipse Collections, HPPC) for hot int/long-keyed data.',
        guide: 'Kotlin · primitive boxing in generic collections',
    },
    {
        id: 'kotlin-string-template-hot',
        title: 'String template built on a repeating path',
        tags: ['kotlin', 'jvm'],
        // source-only: `"$x"` lowers to invokedynamic StringConcatFactory
        // (bootstrap-only frame, already excluded by jvm/string-concat-hot) or to
        // StringBuilder.append (already covered by jvm/string-concat-hot's trace).
        // There is no new honest trace to add, so this is the Kotlin source locator.
        source: /"(?:[^"\\]|\\.)*\$(?:\{|[A-Za-z_])/,
        why: 'A "…$x…" template with a non-trivial expression builds a fresh string on every evaluation. Per-tick or per-player templated text (scoreboards, action bars, logs) pays it for output nobody re-reads. Unlike Groovy GString there is no lazy-render trap, since Kotlin renders eagerly at the expression, but the per-call build cost is real.',
        fix: 'Hoist constant fragments, cache the result and rebuild only when a value changes, and never build a log or debug string eagerly for a level that may be disabled. Hold a DecimalFormat for numbers.',
        guide: 'Kotlin · string templates and JVM string concatenation',
    },
    {
        id: 'kotlin-eager-operator-chain',
        title: 'Chained eager operators each allocating an intermediate list',
        tags: ['kotlin', 'jvm'],
        // source-only: map/filter/flatMap on Iterable are inline, so the operator
        // is never a frame and the lambda is never allocated. The real cost (a
        // fresh ArrayList materialised at each stage) is inlined into the caller's
        // frame, so no honest trace can isolate it.
        source: /\.(?:map|filter|mapNotNull|flatMap|filterNot)\s*\{[^}]*\}\s*\.(?:map|filter|mapNotNull|flatMap|filterNot|sortedBy|groupBy)\s*[\{(]/,
        why: 'Each eager operator returns a new ArrayList sized to its input. A list.filter{}.map{}.sortedBy{} chain allocates one full intermediate list per stage: three passes and three arrays where one loop would do. The lambdas are free because they inline; the intermediate collections are not.',
        fix: 'Fuse the chain into one pass with a single for loop or buildList { }, or switch to asSequence() when the input is large and the chain terminates early. A single operator is already optimal, so only chains are the problem.',
        guide: 'Kotlin stdlib · eager operator intermediate allocation',
    },
    {
        id: 'kotlin-sequence-builder-hot',
        title: 'sequence { } / iterator { } builder driving a hot loop',
        tags: ['kotlin', 'coroutines'],
        // Verified in JetBrains/kotlin stdlib (SequenceBuilder.kt); the builder is
        // a coroutine, so SequenceBuilderIterator is a Continuation.
        trace: /^kotlin\.sequences\.SequenceBuilderIterator#(?:next|hasNext|nextNotReady)$/,
        source: /\b(?:sequence|iterator)\s*\{/,
        why: 'A sequence { yield(…) } or iterator { } builder is a coroutine. Its SequenceBuilderIterator is a Continuation, and each yield/next() round-trips through the suspend machinery (nextNotReady, then resumeWith). That is far heavier per element than a plain iterator, which matters when the builder drives a per-tick loop.',
        fix: 'For eager or simple generation, build a List/ArrayList directly or implement a plain Iterator. Keep sequence { } for genuinely lazy, large, or infinite streams.',
        guide: 'Kotlin stdlib · sequence { } builder',
    },
];
