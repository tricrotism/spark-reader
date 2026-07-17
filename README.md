# spark-reader

Reads spark profiler and heap data, finds what got worse *at the minute the server got worse*, maps it back to a file and line in your codebase, and cites the rule you broke.

```bash
npm install
node src/cli.ts LeBHWb63vo                     # auto-scopes to the tick threads
node src/cli.ts LeBHWb63vo --micro             # every method you own, ranked
node src/cli.ts LeBHWb63vo --thread 'Server thread'   # scope to one thread
node src/cli.ts ./dump.sparkprofile --rules jvm,paper --all
```

No build step — Node 23.6+ runs the TypeScript directly by stripping types.

## Read this first: the denominator

A real profile samples **every** thread. The one this was built against had **221**, and **99.8% of the entire profile was threads parked in `epoll_wait` / `Unsafe#park` doing nothing**. Divide real work by that and everything rounds to `0.0%`.

Two things the tool does about it:

1. **Parked time is excluded from every percentage.** The report shows total → waiting → **active**, and every share below is over *active*. Parked threads are not a cost — a sleeping thread burns no CPU and no tick time. There is nothing to optimise about it.
2. **It auto-scopes to the tick threads.** By default it detects the server's tick threads — structurally (a thread whose tree contains the NMS `ServerLevel#tick` / `MinecraftServer#tick*` loop, which every Mojang-mapped Paper fork shares) unioned with known tick/region/world thread names. So you don't need to know your fork's thread names. Override with `--thread <regex>`, or see everything with `--all-threads`.

The scope used is printed in the report header, e.g. `auto-scoped to 37 tick thread(s) (1 by tick frame, 36 by thread name)`.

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
| `jvm` | 15 | any JVM program — GC, JIT, locks, collections, reflection, regex |
| `groovy` | 22 | any Groovy codebase |
| `paper` | 19 | any Bukkit-family server |
| `mchub` | 21 | MCHub/ArkGroovy specifics + CLAUDE.md citations |

77 authored, **66 active** once same-id overrides collapse.

`rulePacks: "auto"` (the default) enables a pack only when the profile shows evidence for it — Groovy frames present, Minecraft frames present, and so on. Override with `--rules jvm,paper`.

## Rule confidence

Each rule fires on a **trace** signal (a frame in the live stack — it actually ran) and/or a **source** signal (a regex on the mapped line — locates it).

- `●` the trace proved it ran.
- `○` only the source pattern matched. A hint, not a verdict.

Every `trace` regex is verified against real sources, not written from memory:

- **Groovy pack** — grepped against apache/groovy `GROOVY_4_0_X`.
- **Paper pack** — grepped against **Mojang's official server mappings** (ProGuard format, from piston-meta) for 1.21.1/.2/.4/.5/.8, which is literally the deobfuscation Paper applies at runtime since 1.20.5. CraftBukkit/Paper classes checked against Paper `ver/1.21.4` and `ver/1.21.11`.
- **JVM native symbols** — grepped against `openjdk/jdk21u`.

Where a class exists but would never appear as a frame (JIT-inlined accessors, abstract methods, bootstrap-only factories), the rule is **source-only** rather than carrying a regex that looks rigorous and never fires. Only 3 rules are source-only, and each says why.

### Things that silently disable rules

- **`libjvm.so` symbols only resolve on JDKs shipping debug symbols.** Corretto, Liberica and Zulu embed them; **stock Temurin ships a stripped `libjvm.so`** and collapses them to raw addresses. Whether `gc-pressure` can ever fire is a property of your JDK build, not your workload.
- **spark's async engine is Linux/macOS only.** A Windows-sourced report falls back to the Java sampler and contains *zero* native frames, so every JVM-native rule is dead for it.
- **Folia thread names split inside 1.21.x**: `Region Scheduler Thread #N` (≤1.21.8) vs `Folia Region Scheduler Thread #N` (1.21.11+). Check your `--thread` regex against both. Note `ca.spottedleaf.concurrentutil` is a normal paper-server dependency — it is **not** a Folia signal.
- **Generated event executors are JVM hidden classes** since Paper 1.21.4 (`MethodHandleEventExecutorTemplate/0x<addr>`), with a different address per listener and per restart. Frame keys strip `/0x…` and `$$Lambda…` so these aggregate instead of shattering into hundreds of one-sample frames.

## `--micro`

Drops the noise floor entirely and lists every method you own, ranked, with `ms/tick` and matched rule ids. On a wall-clock profile your code is a fraction of a percent — the point is the tail, not any single row.

## Heap dumps

`HeapEntry` is only `{order, instances, size, type}` — a flat class histogram with **no reference graph**. Nothing here can prove a leak; it shows what is large and what is yours. Retention has to be argued from the code.

## Options

| flag | |
|---|---|
| `--thread <regex>` | scope to matching threads, overriding auto-detection |
| `--all-threads` | analyse every sampled thread, including parked ones |
| `--micro` | list every method you own, no noise floor |
| `--limit <n>` | hotspots per section (default 12) |
| `--bad <n>` | how many windows count as "the bad ones" |
| `--all` | include frames not attributable to your code |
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
