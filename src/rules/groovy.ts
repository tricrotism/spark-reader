import type { Rule } from './shared.ts';

/**
 * Groovy-specific costs. Applies to any Groovy codebase; the MCHub pack
 * overrides individual rules by id where CLAUDE.md prescribes a specific fix.
 *
 * Every `trace` regex below was verified against the apache/groovy GROOVY_4_0_X
 * sources rather than from memory. Where a runtime class could not be confirmed,
 * or exists but would be inlined by the JIT and never sampled as a frame, the
 * rule is source-only. See groovy-reference-boxing.
 */
export const GROOVY_RULES: Rule[] = [
    // ---- iteration & dispatch ----
    {
        id: 'groovy-closure-hot-path',
        title: 'Groovy closure iteration on a hot path',
        tags: ['groovy'],
        trace: /^org\.codehaus\.groovy\.runtime\.DefaultGroovyMethods#(each|eachWithIndex|collect|find|findAll|any|every|inject)$|\$_\w+_closure\d+#doCall$/,
        source: /\.(each|eachWithIndex|collect|find|findAll|any|every|removeIf)\s*\{/,
        why: 'Each call allocates a capturing Closure and dispatches through DefaultGroovyMethods rather than iterating directly.',
        fix: 'Use a plain `for (T x : coll)` loop on hot paths. Closures stay fine everywhere else.',
        guide: 'Groovy · DefaultGroovyMethods iteration',
    },
    {
        id: 'dynamic-dispatch',
        title: 'Dynamic Groovy dispatch (untyped code)',
        tags: ['groovy'],
        trace: /^org\.codehaus\.groovy\.vmplugin\.v\d+\.IndyInterface#|^groovy\.lang\.MetaClassImpl#invokeMethod$|^org\.codehaus\.groovy\.runtime\.callsite\./,
        source: /\bdef\s+\w+\s*=/,
        why: 'A frame here means the call site did not resolve statically and fell back to runtime metaclass dispatch.',
        fix: 'Declare explicit types and annotate with @CompileStatic. Type closure parameters, since untyped params resolve to Object.',
        guide: 'Groovy · dynamic dispatch',
    },
    {
        id: 'bigdecimal-divide',
        title: 'Groovy `/` division in hot math',
        tags: ['groovy'],
        trace: /^java\.math\.BigDecimal#(divide|<init>|setScale)$/,
        source: /\bnew BigDecimal\s*\(/,
        why: 'Plain `/` on integers returns a BigDecimal in dynamic Groovy and throws and catches an ArithmeticException internally for non-terminating results.',
        fix: 'Use intdiv() for integer division and BigDecimal.valueOf(long) over new BigDecimal(double).',
        guide: 'Groovy · arithmetic',
    },

    // ---- GString ----
    {
        id: 'gstring-render-hot-path',
        title: 'GString interpolation rendered inside a hot loop',
        tags: ['groovy', 'jvm'],
        trace: /^(?:groovy\.lang\.GString|org\.codehaus\.groovy\.runtime\.GStringImpl)#(?:toString|writeTo|calcInitialCapacity)$|^org\.codehaus\.groovy\.runtime\.GStringUtil#(?:writeToImpl|calcInitialCapacityImpl)$/,
        source: /"(?:[^"\\]|\\.)*\$(?:\{|[A-Za-z_$])/,
        why: 'A "$a/$b" literal is not concatenation. It allocates a GStringImpl holding an Object[] of values plus a String[] of fragments. Every toString() then allocates a StringBuilderWriter and re-walks both arrays through GStringUtil.writeToImpl, so the render cost is paid on each call, not once at construction.',
        fix: 'In hot paths use plain concatenation or an explicit StringBuilder, which @CompileStatic lowers to StringConcatFactory. Hoist constant GStrings out of the loop, and never build log or debug strings eagerly.',
        guide: 'Groovy · GString rendering',
    },
    {
        id: 'gstring-string-method-forwarding',
        title: 'String method called on a GString re-renders the whole GString',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.lang\.GString#invokeMethod$/,
        source: /"(?:[^"\\]|\\.)*\$(?:\{|[A-Za-z_$])(?:[^"\\]|\\.)*"\s*\.\s*(?:substring|split|replace|trim|toLowerCase|toUpperCase|startsWith|endsWith|contains|indexOf|matches)\b/,
        why: 'GString is not a String. GString#invokeMethod tries the call on the GString metaclass, catches the resulting MissingMethodException, and only then invokes it on toString(), so each String-ish call pays a thrown exception plus a full re-render.',
        fix: 'Materialise once and reuse: `String s = "$a/$b"; s.split("/")`. Declare params and fields as String (never def) so @CompileStatic inserts the toString() coercion once at the boundary.',
        guide: 'Groovy · GString method forwarding',
    },
    {
        id: 'gstring-collection-interpolation',
        title: 'Collection or Map interpolated into a GString',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.FormatHelper#(?:write|append|toString|toListString|toMapString|toArrayString)$/,
        why: 'GStringUtil.writeToImpl dispatches every interpolated value through FormatHelper.write, which type-tests it and recursively formats Maps, Collections and arrays. Interpolating a large or nested collection walks the whole structure and toStrings every element.',
        fix: 'Never interpolate a whole collection on a hot path. Interpolate a scalar you already have (${list.size()}), or format explicitly and only when the string is actually consumed.',
        guide: 'Groovy · FormatHelper value formatting',
    },

    // ---- coercion ----
    {
        id: 'groovy-truth-asboolean',
        title: 'Groovy truth coercion dispatching asBoolean() dynamically',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.typehandling\.DefaultTypeTransformation#(?:castToBoolean|booleanUnbox)$/,
        why: 'castToBoolean fast-paths only null and java.lang.Boolean. Every other type falls through to a full dynamic metaclass dispatch of asBoolean(). An `if (someList)` or `while (obj)` in a loop pays this per iteration.',
        fix: 'Write the explicit predicate so @CompileStatic emits a direct call or a bytecode branch: `if (!list.isEmpty())`, `if (str != null && !str.isEmpty())`, `if (obj != null)`. Keep bare Groovy truth for cold code.',
        guide: 'Groovy · Groovy truth coercion',
    },
    {
        id: 'groovy-cast-to-type',
        title: 'Runtime type coercion through castToType',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.typehandling\.DefaultTypeTransformation#(?:castToType|continueCastOnCollection|continueCastOnNumber|continueCastOnSAM|asCollection|castToNumber|primitiveArrayBox)$|^org\.codehaus\.groovy\.runtime\.ScriptBytecodeAdapter#(?:castToType|asType)$|^org\.codehaus\.groovy\.runtime\.typehandling\.GroovyCastException#<init>$/,
        source: /\bas\s+(?:[A-Z][\w.]*(?:<[^>]*>)?|int|long|double|float|boolean|char|byte|short)\s*(?:$|[)\];,])/,
        why: 'An `x as T` coercion is not a checkcast. castToType runs a long type ladder then continueCastOnCollection, Number or SAM. Collection casts copy the whole collection, number casts allocate boxed Numbers, and a miss constructs a GroovyCastException with a full stack fill just to signal failure.',
        fix: 'Use a real cast or a typed declaration when the type is known ((Foo) x, or List<Foo> xs = ...), which @CompileStatic compiles to a plain CHECKCAST. Keep `as` for genuine conversions at API boundaries, and hoist it out of loops.',
        guide: 'Groovy · type coercion',
    },
    {
        id: 'groovy-switch-iscase-dispatch',
        title: 'Groovy switch dispatching isCase() per case label',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.ScriptBytecodeAdapter#is(?:Not)?Case$|^org\.codehaus\.groovy\.runtime\.DefaultGroovyMethods#isCase$/,
        why: 'A Groovy switch over non-constant labels (Class, Range, Pattern, Collection, Closure) is not a tableswitch. Each label is tried in source order via a dynamic isCase dispatch plus a castToBoolean, so O(labels) dynamic calls per switch. DGM.isCase(Collection, Object) is itself a linear contains().',
        fix: 'Switch on a String or int constant so the compiler emits a real lookupswitch, or replace type-dispatch with an EnumMap or Map<Class, Handler>. If the switch must stay, order the hottest labels first.',
        guide: 'Groovy · switch/isCase dispatch',
    },

    // ---- DGM collection operations ----
    {
        id: 'dgm-sum-metaclass-dispatch',
        title: 'Collection.sum() does a metaclass dispatch per element',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.DefaultGroovyMethods#sum$/,
        source: /\.\s*sum\s*\(\s*\)/,
        why: 'DefaultGroovyMethods.sum has no numeric fast path. Its inner loop does a metaclass lookup and a dynamic "plus" dispatch for every element, with the accumulator boxed throughout. @CompileStatic cannot help, because the loop lives inside the Groovy runtime, not your code.',
        fix: 'Sum with a typed loop or a stream: `long total = 0; for (Foo f : list) total += f.count`, or `list.stream().mapToLong(Foo::getCount).sum()`. Both stay primitive and monomorphic.',
        guide: 'Groovy · DefaultGroovyMethods#sum',
    },
    {
        id: 'dgm-unique-quadratic',
        title: 'unique() without a comparator is O(n²)',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.DefaultGroovyMethods#(?:unique|uniqueItems|coercedEquals)$/,
        source: /\.\s*(?:unique|toUnique)\s*\(\s*\)/,
        why: 'unique() does not hash. It linearly rescans every element accepted so far, calling coercedEquals per pair for n²/2 comparisons, and coercedEquals itself type-tests and number-coerces rather than doing a plain equals.',
        fix: 'Use a hash-based dedupe: `new ArrayList<>(new LinkedHashSet<>(list))` preserves order in O(n), or `list.stream().distinct().toList()`. Only use unique(Comparator) when equality is genuinely custom and non-hashable.',
        guide: 'Groovy · DefaultGroovyMethods#unique',
    },
    {
        id: 'groovy-sort-closure-comparator',
        title: 'Groovy sort() comparing through a closure',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.util\.(?:OrderBy|ClosureComparator)#compare$|^org\.codehaus\.groovy\.runtime\.NumberAwareComparator#compare$/,
        source: /\.\s*(?:sort|toSorted|max|min|unique)\s*\(\s*\{/,
        why: 'A 1-arg closure gets wrapped in OrderBy, a 2-arg one in ClosureComparator, so each of the O(n log n) comparisons invokes the closure. OrderBy invokes it twice per comparison, recomputing the key roughly 2n log n times. A no-arg sort() uses NumberAwareComparator, which catches ClassCastException to fall back to hashCode ordering, putting exceptions on the comparison path.',
        fix: 'Pass a typed Comparator so the key is a direct call computed once per element: `list.sort(Comparator.comparingLong(Foo::getCount))`. For expensive keys use decorate-sort-undecorate.',
        guide: 'Groovy · sort comparators',
    },
    {
        id: 'dgm-collectentries-inject-boxing',
        title: 'collectEntries / inject allocating per element',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.DefaultGroovyMethods#(?:collectEntries|inject|addEntry|callClosureForMapEntry)$/,
        source: /\.\s*(?:collectEntries|inject)\s*\(/,
        why: 'collectEntries hands each transform result to addEntry, so the idiomatic `{ [k, v] }` body allocates a List AND a MapEntry per element, and any other return type falls through to a reflective proxy per element. inject dispatches closure.call through the metaclass and boxes the accumulator each step.',
        fix: 'Build the map with a typed loop (`Map<K,V> m = new HashMap<>(); for (Foo f : list) m.put(f.key, f.value)`) or Collectors.toMap. Replace inject with a typed accumulator loop so the running value stays primitive.',
        guide: 'Groovy · DefaultGroovyMethods#collectEntries',
    },

    // ---- closures ----
    {
        id: 'closure-call-metaclass-dispatch',
        title: 'Closure#call routes every invocation through the metaclass',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.lang\.Closure#call$|^org\.codehaus\.groovy\.runtime\.metaclass\.ClosureMetaClass#(?:invokeMethod|pickMethod)$/,
        why: 'Closure#call is not a direct invocation of the closure body. It goes through getMetaClass().invokeMethod(this, "doCall", args), so ClosureMetaClass selects the doCall overload at runtime. call(Object) also wraps the argument in a fresh Object[].',
        fix: 'Prefer a typed java.util.function interface (Predicate/Function/LongConsumer) or a plain method on a hot path, since @CompileStatic emits a direct interface call with no metaclass. If the closure must stay, make its parameter types explicit so only one doCall overload exists.',
        guide: 'Groovy · Closure#call dispatch',
    },
    {
        id: 'closure-delegate-property-resolution',
        title: 'Closure delegate property resolution driven by exceptions',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.lang\.Closure#(?:getProperty|setProperty|getPropertyOwnerFirst|getPropertyDelegateFirst|getPropertyTryThese)$/,
        source: /\.\s*(?:with|identity|tap)\s*\{|resolveStrategy\s*=|delegate\s*=/,
        why: 'Under the default OWNER_FIRST strategy, a property that lives on the delegate is resolved by trying the owner, catching MissingPropertyException, then trying the delegate: a thrown-and-caught exception plus two dynamic lookups per access.',
        fix: 'Set `closure.resolveStrategy = Closure.DELEGATE_FIRST` so the common case hits first, and prefer @DelegatesTo with an explicit receiver (`it.foo`, not bare `foo`) so @CompileStatic can bind directly.',
        guide: 'Groovy · closure delegate resolution',
    },
    {
        id: 'closure-memoize-key-allocation',
        title: 'Closure.memoize() key building costs more than the work',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.memoize\.Memoize#generateKey$|^org\.codehaus\.groovy\.runtime\.memoize\.Memoize\$(?:MemoizeFunction|SoftReferenceMemoizeFunction)#(?:call|doCall)$/,
        source: /\.\s*memoize(?:AtMost|AtLeast|Between)?\s*\(/,
        why: 'memoize() runs Memoize.generateKey(args) on every invocation, allocating a key and hashing all arguments, before it can even probe the cache. For a cheap function the key construction dominates, and the SoftReference variant adds reference wrapping and queue cleanup on top.',
        fix: 'Memoize only genuinely expensive, low-arity, high-hit-rate calls. Otherwise use a typed ConcurrentHashMap keyed on the one value you actually key by, or precompute into a field.',
        guide: 'Groovy · Closure memoization',
    },
    {
        id: 'closure-curry-arg-copy',
        title: 'Curried closure rebuilds its argument array every call',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.CurriedClosure#getUncurriedArguments$/,
        source: /\.\s*(?:curry|rcurry|ncurry)\s*\(/,
        why: 'curry/rcurry/ncurry pre-bind nothing into bytecode. Each invocation allocates a new Object[] and copies the curried plus the call arguments into it, then still dispatches doCall through the metaclass.',
        fix: 'Capture the fixed values in the closure body directly, since closing over a local is free, or use a small typed class or lambda holding the bound values as fields.',
        guide: 'Groovy · closure currying',
    },

    // ---- misc ----
    {
        id: 'groovy-spread-operator',
        title: 'Spread operator (*. or *list) dispatching per element',
        tags: ['groovy', 'jvm'],
        trace: /^org\.codehaus\.groovy\.runtime\.ScriptBytecodeAdapter#(?:despreadList|spreadMap|getPropertySpreadSafe|setPropertySpreadSafe|getGroovyObjectPropertySpreadSafe|invokeMethodNSpreadSafe|invokeMethod0SpreadSafe)$/,
        source: /\*\s*\.\s*[A-Za-z_$]|\(\s*\*[A-Za-z_$]|\[\s*\*:/,
        why: 'Spread never gets a fast path. `list*.name` allocates an ArrayList and does a dynamic property get per element; `list*.foo()` is a dynamic dispatch per element; `f(*args)` rebuilds an ArrayList and an Object[] on every call.',
        fix: 'Use a typed collect or an explicit loop. `list.collect { it.name }` binds statically under @CompileStatic, unlike `*.`. Pass arguments positionally instead of spreading. Keep spread for cold config code.',
        guide: 'Groovy · spread operator',
    },
    {
        id: 'compilestatic-script-binding-fallback',
        title: '@CompileStatic silently falls back to dynamic access for script bindings',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.lang\.(?:Script|Binding)#(?:getProperty|setProperty|getVariable|setVariable)$/,
        why: "This is @CompileStatic's main escape hatch: rather than erroring, it emits a dynamic GroovyObject.getProperty(String) when the receiver is a script variable, a Map, or an outer-class property. For a script variable that becomes Script#getProperty then Binding#getVariable, a HashMap lookup that throws MissingPropertyException on a miss and catches it to retry via the metaclass. It compiles clean and looks static, but every access is dynamic.",
        fix: 'Do not read binding or script variables in hot code. Copy them into typed locals or fields once at entry, or move the logic into a @CompileStatic class where the receiver type is known and the compiler can bind directly.',
        guide: 'Groovy · @CompileStatic dynamic property fallback',
    },
    {
        id: 'groovy-number-iteration-boxing',
        title: 'Range / times / upto iteration boxing every index',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.lang\.IntRange\$IntRangeIterator#next$|^groovy\.lang\.NumberRange\$StepIterator#next$|^org\.codehaus\.groovy\.runtime\.DefaultGroovyMethods#(?:times|upto|downto|step)$/,
        source: /\.\s*(?:times|upto|downto)\s*[({]|\bfor\s*\([^)]*\bin\b[^)]*\.\./,
        why: 'IntRangeIterator boxes an Integer per step. times/upto/downto box the index and pay a metaclass doCall dispatch per iteration. NumberRange$StepIterator is worse, because it steps through NumberMath, so a BigDecimal or mixed-type range allocates a new BigDecimal per element.',
        fix: 'Use a primitive for loop in hot code: `for (int i = 0; i < n; i++)`. @CompileStatic already optimises `for (int i in 0..<n)` over a constant IntRange, but never let a NumberRange drive a hot loop.',
        guide: 'Groovy · range iteration',
    },
    {
        id: 'map-with-default-lookup',
        title: 'withDefault map pays a double lookup per hit',
        tags: ['groovy', 'jvm'],
        trace: /^groovy\.lang\.MapWithDefault#(?:get|getDefaultValue)$/,
        source: /\.\s*withDefault\s*\{/,
        why: 'MapWithDefault#get calls containsKey then get, which is two hash lookups on every hit. On a miss it allocates an Object[] and invokes the init closure through the metaclass, then does a third lookup to put.',
        fix: 'Use ConcurrentHashMap#computeIfAbsent (one lookup, one lambda call, atomic) or Map#getOrDefault for a read-only default. Keep withDefault for configuration code.',
        guide: 'Groovy · Map.withDefault',
    },
    {
        id: 'groovy-reference-boxing',
        title: 'Captured local mutated by a closure is boxed into groovy.lang.Reference',
        tags: ['groovy', 'jvm'],
        // No trace: groovy.lang.Reference#get/set are one-line accessors the JIT
        // inlines, so they'd essentially never be sampled as a frame. A trace
        // regex here would look rigorous and never fire. Source-only, and this
        // regex is a deliberate heuristic: it flags any compound assignment and
        // is only a true positive when the target is captured by a closure.
        source: /^\s*[A-Za-z_$][\w$]*\s*(?:\+=|-=|\*=|\/=|\+\+|--)/,
        why: 'A local that a closure both captures and mutates cannot live in a JVM local slot, so the compiler rewrites it into a heap-allocated groovy.lang.Reference. Every read becomes ref.get(), every write ref.set(v), and a numeric accumulator allocates a fresh boxed Integer or Long per write. That turns a register increment into a heap store plus an allocation, and breaks escape analysis for the enclosing loop.',
        fix: 'Do not mutate captured locals. Use the operation that returns a value (a typed sum loop, collect, or a stream reduction), or hoist the accumulator into a field or primitive local driven by a plain for loop.',
        guide: 'Groovy · Reference boxing of captured locals',
    },
];
