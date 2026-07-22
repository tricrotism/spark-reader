# spark-reader

Reads spark profiler and heap data, finds what got worse *at the minute the server got worse*, maps it back to a file and line in your codebase, and cites the rule you broke.

```bash
npm install
node src/cli.ts LeBHWb63vo                     # all threads, all frames, full micro worklist
node src/cli.ts LeBHWb63vo --tick-threads      # scope the frames to the server's tick threads
node src/cli.ts LeBHWb63vo --thread 'Server thread'   # scope to one thread
node src/cli.ts LeBHWb63vo --ours --no-micro   # only your code, without the long worklist
node src/cli.ts scan                           # no profile — statically scan the codebase
```

Defaults are broad on purpose — **all threads, all frames, and the full micro
worklist** — and narrow with `--tick-threads` / `--ours` / `--no-micro`.

No build step — Node 23.6+ runs the TypeScript directly by stripping types.

## Read this first: the denominator

A real profile samples **every** thread. The one this was built against had **221**, and **99.8% of the entire profile was threads parked in `epoll_wait` / `Unsafe#park` doing nothing**. Divide real work by that and everything rounds to `0.0%`.

Two things the tool does about it:

1. **Parked time is excluded from every percentage.** The report shows total → waiting → **active**, and every share below is over *active*. Parked threads are not a cost — a sleeping thread burns no CPU and no tick time. There is nothing to optimise about it. This is what lets the thread scope default to **all threads** without distorting the numbers: the idle pool is in the sampled total but never in the denominator the percentages divide by.
2. **It can auto-scope to the tick threads on request.** Pass `--tick-threads` and it detects the server's tick threads — structurally (a thread whose tree contains the NMS `ServerLevel#tick` / `MinecraftServer#tick*` loop, which every Mojang-mapped Paper fork shares) unioned with known tick/region/world thread names. So you don't need to know your fork's thread names. That narrows the *frame list* to tick work; it doesn't change the percentages, which are already over active time. Override with `--thread <regex>` for exact control.

The scope used is printed in the report header, e.g. `all 221 threads — --tick-threads to auto-scope` or `auto-scoped to 37 tick thread(s) (1 by tick frame, 36 by thread name)`.

Native is **not** the same as idle. `libjvm.so#G1CardSet::add_card` is real GC work and is kept in the denominator — it's reported separately as `native:gc`, and you lower it by allocating less.

## What it does

**Slices by minute.** A window id is `unixMillis / 60000`; spark keeps 60, so a background profile is the trailing hour at one-minute resolution. `WindowStatistics` carries per-minute `tps` / `mspt_max` / `players` / `entities` / `chunks`, and each node's `times[]` is positionally indexed against `time_windows`.

So instead of one flame graph averaged over the whole profile, it ranks windows by `mspt_max` and asks which frames *grew* during the bad ones. A method that sits at 2% all hour and jumps to 31% during the spike is invisible in an aggregate flame graph and is the top row here.

**Blames the right method.** The hot leaf is rarely yours — it's `ArrayList.contains` or `MiniMessageImpl.deserialize`. It walks up to the nearest frame in a configured codebase, folds away `invokedynamic` glue, and unmangles Groovy's synthetic names: `CustomMenuUtils$_buildLore_closure3` → `CustomMenuUtils.buildLore`, `Vanish$1` → `Vanish`.

**Scopes rules to your code.** Rules match only the stack from the leaf **up to** the blamed method — the work your method is responsible for. Matching the full stack made every row report `reflection-hot` + `dynamic-dispatch`, because the NMS frames that *called into* your code always contain them.

**Groups by what you'd go fix.** One `lore.each { MiniMessage.format(...) }` appears as three or four separate leaf frames. Reported separately they each look ignorable. They roll into one row against one method.

**Maps to source.** Indexes actual `package` + type declarations (one file can declare several classes, so path-guessing isn't reliable), plus the path-derived name Groovy gives script-body files — `scripts/servers/sun/hotfix.groovy` runs as class `scripts.servers.sun.hotfix`.

## Works on things that aren't MCHub

Nothing about "ours" is hardcoded, and nothing about it is shared between users. **`config.json` is gitignored and per-user** — copy `config.json.example` to `config.json` and point it at your own repos:

```bash
cp config.json.example config.json   # then edit the paths
```

Resolution order: `--config <path>` → `$SPARK_READER_CONFIG` → `./config.json`. The config it loaded is printed on the `· config …` line so you can see which one is in effect.

`config.json` defines codebases by package prefix:

```json
{
  "rulePacks": "auto",
  "codebases": [
    {
      "name": "myplugin",
      "path": "/path/to/repo",
      "sourceRoots": ["src/main/java"],
      "packages": ["com.example.myplugin."],
      "extensions": [".java", ".kt"]
    },
    {
      "name": "mymonorepo",
      "path": "/path/to/monorepo",
      "sourceRoots": ["."],
      "packages": ["com.example.", "net.example."],
      "exclude": ["com.example.balance.deps."],
      "extensions": [".java", ".kt"]
    }
  ]
}
```

- **`sourceRoots: ["."]`** recurses the whole repo — right for multi-module monorepos (build output like `target/`, `build/`, `.gradle/`, nested `.git/` is skipped).
- **`exclude`** drops shaded/vendored third-party code that sits *inside* an owned namespace — e.g. a relocated library under `com.example.balance.deps.` — so it isn't blamed as your code. A more specific `exclude` wins over a broader `packages` prefix.

See `config.json.example` for the fully-commented template.

Rule packs layer, and **a later pack overrides an earlier rule by id**. `list-contains-in-loop` exists generically in `jvm`; the `mchub` pack overrides only its `fix` and `guide` to cite CLAUDE.md. Point it at a vanilla server and you still get the generic rule.

| pack | rules | applies to |
|---|---|---|
| `jvm` | 27 | any JVM program — GC, JIT, locks, collections, reflection, regex, time, atomics, IO |
| `kotlin` | 20 | any Kotlin codebase — coroutines, sequences, reflection, `by lazy`, boxing |
| `groovy` | 22 | any Groovy codebase |
| `paper` | 19 | any Bukkit-family server |
| `folia` | 4 | Folia only — schedulers, teleportAsync, region thread-ownership |
| `mchub` | 21 | MCHub/ArkGroovy specifics + CLAUDE.md citations |

113 authored, **102 active** once same-id overrides collapse.

`rulePacks: "auto"` (the default) enables a pack only when the profile shows evidence for it — Kotlin (`kotlin.`/`kotlinx.`) frames present, Groovy frames present, Minecraft frames present, and so on. Override with `--rules jvm,kotlin,paper`.

Each finding prints a one-line `fix`; the `per` line is its attribution, and for the **systemic** rules (GC, blocking I/O / syscalls, lock & CAS contention, JIT / classloading, CPU-heavy native) it also points at [`REMEDIATION.md`](REMEDIATION.md) — the long form. That's the read-and-act playbook: per category, what number in the report proves it, the code change that moves it, the exact JVM flag baseline, and the number that should drop afterwards. The rule's `fix` is the summary; the doc is the detail.

## Rule confidence

Each rule fires on a **trace** signal (a frame in the live stack — it actually ran) and/or a **source** signal (a regex on the mapped line — locates it).

- `●` the trace proved it ran.
- `○` only the source pattern matched. A hint, not a verdict.

Every `trace` regex is verified against real sources, not written from memory:

- **Groovy pack** — grepped against apache/groovy `GROOVY_4_0_X`.
- **Kotlin pack** — verified against JetBrains/kotlin stdlib **and a real JDK 25 spark dump**: 13 of the 14 trace rules were confirmed firing on actual `kotlinx-coroutines` / `kotlin.reflect` frames from a live server. The eager collection operators (`map`/`filter`/`forEach`) and scope functions (`let`/`run`/…) are `inline` — never frames — so those are deliberately source-only or absent, not fake traces.
- **Paper pack** — grepped against **Mojang's official server mappings** (ProGuard format, from piston-meta) for 1.21.1/.2/.4/.5/.8, which is literally the deobfuscation Paper applies at runtime since 1.20.5. CraftBukkit/Paper classes checked against Paper `ver/1.21.4` and `ver/1.21.11`.
- **JVM native symbols** — grepped against `openjdk/jdk21u`, **re-verified against `jdk-25+36`**, and reconciled with a real JDK 25 dump: the native GC/JIT/lock rules fire on both a C2/Temurin JDK 21 server and a **Graal/JVMCI** JDK 25 one (JVMCI compile frames, `libjvmcicompiler.so`, and the JDK 24 `EnterI`→`enter_internal` monitor rename are all covered).
- **Folia pack** — verified against **PaperMC/Folia** source (the regionised-threading patches, `ver/1.21.8` → `ver/26.2.x`): the `CraftScheduler.handle()` / `ServerPlayer#teleport` `UnsupportedOperationException` throws, the four scheduler APIs, and the `TickThread`/`RegionizedServer` ownership gates. It auto-enables **only** when `io.papermc.paper.threadedregions.` frames are present, so it never fires on a non-Folia server (where `BukkitRunnable` is perfectly fine). Most Folia rules are source-primary — the wrong call throws before running, so it's never a hot frame, but `scan` catches it: a static Folia-portability pass over the code.

Where a class exists but would never appear as a frame (JIT-inlined accessors, abstract methods, bootstrap-only factories), the rule is **source-only** rather than carrying a regex that looks rigorous and never fires — each such rule says why.

**JDK distributions:** the native `libjvm.so` symbols are identical across every HotSpot-family build (Temurin, Corretto, Liberica, Zulu, Microsoft, SapMachine, Oracle) — only stripping differs, so a JDK without debug symbols (stock Temurin) resolves them to raw addresses and the native rules go quiet regardless. GraalVM is the one that adds *different* native frames (`libjvmcicompiler.so`), which the JIT rule now matches.

### Things that silently disable rules

- **`libjvm.so` symbols only resolve on JDKs shipping debug symbols.** Corretto, Liberica and Zulu embed them; **stock Temurin ships a stripped `libjvm.so`** and collapses them to raw addresses. Whether `gc-pressure` can ever fire is a property of your JDK build, not your workload.
- **spark's async engine is Linux/macOS only.** A Windows-sourced report falls back to the Java sampler and contains *zero* native frames, so every JVM-native rule is dead for it.
- **Folia thread names split inside 1.21.x**: `Region Scheduler Thread #N` (≤1.21.8) vs `Folia Region Scheduler Thread #N` (1.21.11+). Check your `--thread` regex against both. Note `ca.spottedleaf.concurrentutil` is a normal paper-server dependency — it is **not** a Folia signal.
- **Generated event executors are JVM hidden classes** since Paper 1.21.4 (`MethodHandleEventExecutorTemplate/0x<addr>`), with a different address per listener and per restart. Frame keys strip `/0x…` and `$$Lambda…` so these aggregate instead of shattering into hundreds of one-sample frames.

## `--micro`

Drops the noise floor entirely and lists every method you own, ranked, with `ms/tick` and matched rule ids. On a wall-clock profile your code is a fraction of a percent — the point is the tail, not any single row. **On by default**; hide it with `--no-micro`.

## Static scan — read the codebase without a profile

`node src/cli.ts scan` (or `--scan`) skips profiling entirely and reads source directly, running every rule's **`source` pattern** over each file. It's the inverse question from the profiler: not *what ran hot*, but *where every catalogued anti-pattern appears in the code* — a perf linter built from the same verified rule set.

```bash
# scan ONE directory for ALL practices — no config.json needed
node src/cli.ts scan ./src

# scan one directory for SPECIFIC practices only
node src/cli.ts scan ./src --rules kotlin,folia     # just Kotlin + Folia rules
node src/cli.ts scan ./plugin/src/main/java --rules jvm,paper

# scan the codebases defined in config.json (multi-repo)
node src/cli.ts scan
node src/cli.ts scan --rules folia --json           # e.g. a CI Folia-portability gate
```

A bare directory argument synthesises a throwaway codebase (recurses it, reads `.java`/`.kt`/`.kts`/`.groovy`, skips `target/`/`build/`/`.gradle/`), so you can point it at anything. With no directory it reads `config.json`. `--rules` picks packs (`${jvm,kotlin,groovy,paper,folia,mchub}`), default all; `--limit` caps matches per rule; `--json` for machine output.

```text
Static source scan
read 812 files across mchub, arkgroovy · 68 rules with source patterns · packs: jvm, kotlin, groovy, paper, mchub

○ Groovy closure iteration on a hot path  groovy   34 matches in 19 files
    why  Every .each{}/.collect{} … instantiates a fresh capturing Closure …
    fix  Rewrite as `for (T x : coll)` on hot paths …
    scripts/servers/sun/mines.groovy:214   blocks.each { Block b -> … }
    …
```

Findings are grouped by rule, most-frequent first, each with `repo/path:line` and the matched line. Everything is **`○`-confidence by definition** — a match is a *location*, not proof it's hot; a `.each {}` in cold startup code is fine. So it's a worklist to cross-reference against a profile, not a verdict.

Details that keep the signal high:

- **Language-gated** — a `groovy`-tagged rule only runs on `.groovy` files, `kotlin` on `.kt`, `jvm`/`paper` on all. No cross-language false hits.
- **Broad heuristics dropped** — rules whose pattern flags *every* compound assignment or interpolated string (the `Ref`-boxing pair) only mean something with a trace, so they're excluded from the static pass.
- **Inline suppression** — for a pattern that's intentional (a documented-by-design `AtomicInteger`, an API helper that *is* the global-scope wrapper), silence it at the site:

  ```kotlin
  // spark-reader:ignore atomic-contention        ← silences that rule on the next line
  val heartbeat = AtomicInteger(0)

  fun globalTick() = Bukkit.getGlobalRegionScheduler().run(plugin) { … }  // spark-reader:ignore  ← bare = all rules, this line
  ```

  A bare `spark-reader:ignore` silences every rule; add comma-separated rule ids to scope it. It covers the comment's own line and the line below. The footer reports how many matches were silenced. (Suppression is a scan concern — in a profile these rules are already gated by a real trace, so an un-hot `AtomicInteger` never fires.)

## Allocation profiles

Point it at a spark **allocation** profile (`/spark profiler --alloc`, or the background allocation profiler) and it switches to allocation analysis automatically — detected from `sampler_mode`, no flag needed. This is the direct complement to every allocation rule in the packs: instead of *what's slow*, it answers *what's allocating*, in bytes.

The catch it handles: async-profiler records each allocation at the JVM primitive that actually allocates (`InstanceKlass::allocate_instance`, `TypeArrayKlass::allocate_common`, …), so on a raw view **~99% of bytes pile onto a handful of native stubs and every method you own shows 0**. So it attributes **per node, not per frame**: each allocating node's bytes are walked up its own call stack to the nearest method you own — the same blame the execution path does for a hot leaf — and summed there.

```text
How much is being allocated
  total sampled   25.7GB over 1,195 ticks
  per tick        22.0MB — allocation rate is GC pressure; lower it and GC pauses shrink

Where the allocation originates
  jdk            35.0%   9.0GB  ██████████████
  plugin:core    30.3%   7.8GB  ████████████
  adventure      20.1%   5.2GB  ████████
  …

Your allocation hotspots — methods ranked by bytes allocated
 1. MainMenu.hardRefresh  2.9GB (11.2%)   2.5MB/tick
    allocates via: Menu.refresh 2.9GB
    ● MiniMessage re-parsed on a repeating path
```

Each hotspot shows the bytes attributed to your method, its **bytes/tick** (allocation rate is what drives young-gen GC frequency — the number to cut), the library call it **allocates via**, and any allocation anti-pattern the packs catch on that stack. The native GC/JIT rules are suppressed here — every allocation stack ends at `allocate_instance`, so they'd fire on everything and say nothing; the source-level rules (boxing, GString, defensive copies, `ItemStack` NMS copies, MiniMessage, kotlinx.serialization, …) are what remain.

**Best-effort attribution.** If the profile is from a server whose code isn't in your `config.json`, it doesn't give up — it falls back to blaming the nearest *application* frame on each stack: a plugin's own class first, then unknown app code, then a platform library, always walking through the JVM stubs, invokedynamic glue and shaded third-party libraries (kotlin stdlib, fastutil, caffeine, …) you can't act on. The header flags this mode, and the point is the same: it still names the method allocating the most, e.g. a localization `Message.get` building Adventure components at 11 MB/tick.

`--json` emits the full `AllocReport`; `--stacks` prints the biggest-allocating stack per hotspot.

## Heap dumps

`HeapEntry` is only `{order, instances, size, type}` — a flat class histogram with **no reference graph**. Nothing here can prove a leak; it shows what is large and what is yours. Retention has to be argued from the code.

## Options

Defaults are broad: `--all-threads`, `--all` and `--micro` are **on** unless you narrow them.

| flag | |
|---|---|
| `--thread <regex>` | scope to matching threads |
| `--tick-threads` | auto-scope the frame list to the server's tick threads |
| `--all-threads` | analyse every sampled thread (default on) |
| `--micro` | list every method you own, no noise floor (default on) |
| `--no-micro` | hide the micro-optimisation worklist |
| `--ours` | only frames attributable to your code |
| `--all` | include frames not attributable to your code (default on) |
| `--limit <n>` | hotspots per section (default 12) |
| `--bad <n>` | how many windows count as "the bad ones" |
| `--rules <packs>` | `jvm,groovy,paper,mchub` (default: auto-detect) |
| `--stacks` | full stacks per regression |
| `--json` | machine-readable output |
| `--config <path>` | default `./config.json` |
| `--refresh-index` | rebuild the class→file index |

## Tests

```bash
npm test
```

`test/fixture.ts` builds a synthetic profile in spark's real wire shape — flat node pool plus `children_refs`, real class names — with a regression planted in a known window. `test/verify.ts` asserts the analyser recovers it against numbers hand-computed in the comments, not copied from the tool's output.

## Wire format notes

Confirmed against spark's source, since getting these wrong silently corrupts every number:

- **`ThreadNode.children` is a flat pool**, not a tree. `children_refs` are indices into it; each pooled node's `children_refs` index the same pool. `StackTraceNode.children` is `reserved` and unused. (`AbstractNodeExporter.java`)
- **`IndexedListBuilder` appends without deduping**, so every node has exactly one parent — a naive walk cannot double-count. (`IndexedListBuilder.java`)
- **`times[i]` pairs positionally with `time_windows[i]`**, always full length, zero-filled for absent windows. (`ProtoTimeEncoder.java`)
- **Window = `unixMillis / 60000`, 60 retained** (`spark.continuousProfilingHistorySize`). (`ProfilingWindowUtils.java`)
- In `ALLOCATION` mode the values are **bytes, not milliseconds**.

Decoding itself was not worth rebuilding — lucko ships `?raw=1&full=true` and [spark2json](https://github.com/lucko/spark2json). We decode locally only so it works offline from a file without a multi-megabyte round-trip.

## Known limits

- `application/x-spark-health` is not parsed.
- `spark_ws.proto` (live WebSocket streaming) is untouched.
- Rules are heuristics over one representative stack per group.
- The window diff needs more than one window — a short manual `/spark profiler` run has nothing to compare against. Use the background profiler's hour.
- The `mspt_max` ranking uses whole-server tick stats even when `--thread` scopes the frames, so on a regionised server the "worst window" is global, not per-region.
