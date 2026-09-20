# Remediation playbook

The tool's `fix` line names the change; this is the long form. Every rule that
touches a **systemic** cost (GC, syscalls, locks, the JIT) points its `per`
line here. Read the section for the rule that fired, in order: **diagnose**
(what number in the report proves it), **code** (the change that actually moves
it), **flags** (the JVM baseline, equal-weight with the code), **verify** (the
number that should drop afterwards).

Two rules that apply everywhere below:

- **Fix the code before the flags.** A flag redistributes a cost; the code
  removes it. The one exception is GC *pauses*, not throughput. There a
  collector swap is the real fix and no code change substitutes for it.
- **A flag you can't measure is a guess.** Every section ends with the exact
  report field or `-Xlog` line that tells you it worked. Change one thing,
  re-profile, read that number.

A note that gates half of this document: **`libjvm.so` symbols only resolve on a
JDK that ships them** (Corretto, Liberica, Zulu, Microsoft and SapMachine do).
Temurin is widely described as stripped, but that is not universal: a profile
from **Eclipse Adoptium Temurin 25.0.4+7 on linux-amd64 resolved
`G1ParScanThreadState::trim_queue_to_threshold` and the other G1 symbols by
name**. Check for a named `libjvm.so#` frame in your own report rather than
assuming from the vendor. And **spark's async engine is Linux and macOS only**,
so a Windows-sourced profile has *zero* native frames and every rule in the GC,
lock and JIT sections below is dead for it. If `native:gc` is absent from a report
you expected it in, suspect the JDK build before the workload.

---

## Allocation & GC  <a id="gc"></a>

Fires: `gc-pressure`. Fed by every allocation rule: `boxing-pressure`,
`string-concat-hot`, `charset-encode-hot`, `uuid-parse-format`,
`enum-values-valueof`, `itemstack-nms-conversion`, `minimessage-per-tick`.

**The one thing to internalise:** G1 time is a *symptom*. `G1CardSet::add_card`,
`copy_to_survivor_space`, the `oop_access_barrier` write-barrier frames, and the
`MemAllocator::mem_allocate` TLAB slow path are all the collector reacting to
your allocation rate. You do not tune your way out of a 40 MB/tick allocation
rate. You allocate less. Flags buy headroom; they don't remove the cost.

### Diagnose

- **`native:gc` share** in the report header is your GC tax as a fraction of
  *active* time. Under ~5% on a tick thread is normal; 15%+ is a problem.
- **Run an allocation profile** (`/spark profiler --alloc`) and read
  **bytes/tick per method**. That is the number this whole section exists to
  lower. Young-gen GC frequency is a direct function of allocation rate: halve
  bytes/tick and you roughly halve GC pause *frequency*.
- Which G1 frames dominate tells you *which* problem:
  - `MemAllocator::mem_allocate` / `*Klass::allocate` → **allocation rate** (TLAB
    exhaustion). Go to code fixes 1-3.
  - `G1CardSet` / `G1RemSet` / `copy_to_survivor_space` → **promotion**: objects
    are surviving young collections. Either they genuinely live long (cache them,
    don't re-allocate) or young gen is too small (flag fix 1).
  - `oop_access_barrier` / `DirtyCardQueueSet` → **cross-region reference
    writes** flooding the write barrier. Usually a big long-lived collection
    being mutated with young objects every tick.

### Code

1. **Kill per-tick allocation.** The allocation profile's top method is the
   target. The usual shapes on a server: `String.format` or MiniMessage rebuilt
   for text nobody re-read, `new ItemStack` and NMS copies per inventory redraw,
   boxing into a `Map<Integer,V>`, defensive `new ArrayList<>(other)` copies.
   Each has its own rule, so follow it.
2. **Cache what doesn't change.** A scoreboard line, a parsed `Component`, a
   formatted number: rebuild it only when its input changes, not every tick.
   This is the single highest-leverage change and it needs no flags.
3. **Pre-size collections** you fill to a known size (`new HashMap<>(n)`,
   `new ArrayList<>(n)`) so they don't reallocate-and-copy while growing.
   `collection-resize` covers this.
4. **Reuse buffers** on serialization paths: one `ByteBuffer` / `Deflater` /
   `MessageDigest` per thread with `reset()`, not one per message.
5. **Escape analysis** eliminates short-lived allocations *only when the method
   inlines and the object doesn't escape*. Keep hot methods small. A hot
   `Iterator` or lambda frame (`iterator-alloc`, `stream-overhead`) means EA
   didn't fire, so shrink the method or hand-roll the loop.

### Flags: G1 baseline (Aikar's flags)

The standard, battle-tested young-gen-heavy G1 tune. For a server with `Xg` of
heap; keep `-Xms` == `-Xmx` so the heap never resizes:

```
-Xms10G -Xmx10G
-XX:+UseG1GC -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC
-XX:+AlwaysPreTouch
-XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40
-XX:G1HeapRegionSize=8M -XX:G1ReservePercent=20
-XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4
-XX:InitiatingHeapOccupancyPercent=15
-XX:G1MixedGCLiveThresholdPercent=90 -XX:G1RSetUpdatingPauseTimePercent=5
-XX:SurvivorRatio=32 -XX:MaxTenuringThreshold=1
-XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200
```

Why these move the needle, in priority order:

- **`G1NewSizePercent` / `G1MaxNewSizePercent` (30/40)** is the lever that
  matters most. A larger young gen means short-lived objects die *young*, before
  G1 promotes them and pays remembered-set and card cost. If your `native:gc` is
  promotion-dominated and you can't cut allocation further, push these to
  **40/50**. This is the flag change to make first.
- **`AlwaysPreTouch`** zeroes every heap page at startup so no page fault
  stalls mid-tick. Costs a slower boot; worth it.
- **`Xms == Xmx`** matters because heap resizing mid-run is a full pause. Pin it.
- **`InitiatingHeapOccupancyPercent=15`** starts the concurrent cycle early so
  a mixed collection is never forced under pressure.

### Flags: if pauses are the problem, not throughput

If `MaxGCPauseMillis` can't hold and pause *spikes* rather than average CPU are
what's hurting you, swap the collector. This is the case where the flag *is* the
fix:

```
# Generational ZGC, sub-millisecond pauses, needs headroom.
# On JDK 24+ this is all you need; ZGC is generational and there is no other mode:
-XX:+UseZGC -Xms16G -Xmx16G

# On JDK 21-23 only, generational ZGC is opt-in:
-XX:+UseZGC -XX:+ZGenerational -Xms16G -Xmx16G

# Shenandoah (Corretto/Liberica; lower footprint than ZGC):
-XX:+UseShenandoahGC -XX:ShenandoahGCHeuristics=adaptive
```

**Do not carry `ZGenerational` past JDK 23.** JEP 490 removed non-generational
ZGC in 24, and the flag was obsoleted with it: both `-XX:+ZGenerational` and
`-XX:-ZGenerational` print `Ignoring option ZGenerational; support was removed in
24.0` and are then ignored. The trap is the negative form. A `-XX:-ZGenerational`
inherited from a JDK 21 config does **not** give you the old collector back on
24 or 25, it silently does nothing. The entry expires entirely in JDK 26, at
which point the same line stops the JVM starting.

Trade-off: ZGC and Shenandoah trade a few percent throughput and more RAM for
near-zero pauses. On a memory-constrained box, stay on the tuned G1 above. Do
**not** run these with Aikar's G1 flags; they're G1-specific and either ignored
or warned about under a different collector.

### Verify

- `native:gc` share drops in the next profile.
- Allocation profile bytes/tick on the offending method drops.
- `-Xlog:gc*:file=gc.log:time,uptime:filecount=5,filesize=10M` → pause count and
  duration. Watch **young-gen pause frequency** track your allocation cut, and
  **promotion volume** (`to-space`) fall when you enlarge young gen.

---

## Blocking I/O & syscalls  <a id="io"></a>

Fires: `blocking-io-compute-thread` (JVM), `region-file-io-sync`,
`chunk-load-on-tick`, `chunk-generate-on-tick` (Paper).

A blocking `read`/`write`/`fsync` on a tick or region thread is time the thread
is **stopped in the kernel**, not computing. It does not scale with CPU, faster
cores don't help, and it's invisible until it's in a profile as a `FileInputStream#readBytes` /
`RegionFileStorage` / `sun.nio.ch` frame. The fix is almost never "faster disk".
It is "don't do the syscall on this thread."

### Diagnose

- A `Files.read*` / `BufferedReader#readLine` / `FileInputStream#read` frame on a
  thread that should be ticking → config or data read on the hot path.
- `RegionFileStorage` / `ChunkSerializer` frames on the tick thread →
  synchronous chunk I/O (`region-file-io-sync`, `chunk-load-on-tick`).
- The tell that it's *syscall* time and not CPU: the frame is a leaf in
  `read`/`write`/`force`/`open` with little above it, and it doesn't move when
  you throw cores at it.

### Code

1. **Move it off the thread.** Config, data and DB reads belong at startup or on
   a dedicated async executor that hands the result back to the tick thread. A
   plugin reading a file *every tick* is the bug, and the disk is fine.
2. **Cache in memory.** Read once, keep the parsed result, invalidate on change
   with a file watch, not a re-read per tick.
3. **Batch the syscall.** Many small writes become one buffered flush. `fsync`
   per record becomes a group commit. This is the general syscall lever:
   amortise the fixed kernel-crossing cost over more work per call.
4. **For chunk I/O specifically:** pre-load and keep chunks resident with a
   ticket instead of touching an unloaded chunk on the tick thread
   (`getChunkAt` forcing a synchronous load), and never *generate* terrain on
   the tick thread. `chunk-generate-on-tick` is the worst case, a full
   worldgen pass inside a tick.
5. **Use async APIs where the platform gives them**, such as Paper and Folia's
   `getChunkAtAsync`, async teleport and async scheduler, so the load completes
   off-thread and the callback runs on the owning thread.

### Flags & OS

Code first here, but the kernel side matters for the unavoidable I/O:

- **Use a fast filesystem for the world**: NVMe over SATA over network storage,
  every time. Region-file I/O is random-access; latency, not bandwidth, is what
  a tick stall pays.
- **Never put the world on NFS or a network mount.** A single blocking `read` can
  stall for the network round-trip.
- **Larger page cache helps region I/O for free.** Headroom RAM the OS uses to
  cache region files means fewer real reads. Don't hand *all* the box's RAM to
  `-Xmx`; leave several GB for the page cache and off-heap.
- **`-XX:+AlwaysPreTouch`** (see GC section) also removes first-touch page-fault
  stalls, which look like tiny I/O hitches in a profile.
- Async-profiler's I/O is Linux and macOS only. A Windows profile won't show the
  native read leaf at all, only the Java `Files#*` frame. Diagnose I/O stalls on
  the actual Linux host.

### Verify

- The `Files#*` / `RegionFileStorage` frame leaves the tick-thread stack.
- `mspt_max` in the bad windows drops if the stall was tick-bound.
- On Linux, `strace -f -e trace=read,write,fsync,openat -c -p <pid>` for a few
  seconds shows syscall *count* and time, and batching should cut the count.

---

## Lock & CAS contention  <a id="locks"></a>

Fires: `lock-contention`, `atomic-contention`, `shared-random-contention`.

Contention is *shared mutable state*. `ObjectMonitor::enter_internal` (`EnterI`
before JDK 24) is the inflated-monitor slow path, a `synchronized` block that is
genuinely fought over. `Unsafe#getAndAddLong` / `Striped64#longAccumulate` is a
CAS spin on one cache line. On a regionised server the real damage is that a
shared lock **serialises regions that should run in parallel**, so you lose the
whole point of Folia.

**Read the rule before trusting it:** parked worker and scheduler threads are
*idle*, not contended. `Parker::park` / `Unsafe_Park` on a pool thread with
nothing to do is correct behaviour. Only act on a lock frame on a thread that
*should* be working.

### Diagnose

- `ObjectMonitor::enter*` / `Mutex::lock_contended` on a tick or region thread →
  real contention. Find the shared object above the frame.
- `Unsafe#getAndAddLong` hot → a contended `AtomicLong` counter.
- `Striped64#longAccumulate` hot → even a `LongAdder`'s cells are contending;
  the real problem is update *frequency*.
- `Random#next` hot → a shared `java.util.Random` or `Math.random()` CAS-ing its
  seed across threads (`shared-random-contention`).

### Code

1. **Don't share the state.** Scope it per-region or per-thread. A counter, a
   cache, an RNG that's thread-local has no contention because there's no
   sharing. This is the fix that actually removes the cost.
2. **Right structure for the access pattern:**
   - summed counter read rarely → `LongAdder` (per-thread cells, no shared CAS),
     not `AtomicLong`. Keep `AtomicLong` only when every reader needs the exact
     live value.
   - map → `ConcurrentHashMap` (lock-striped) over `synchronized` around a
     `HashMap`.
   - RNG → `ThreadLocalRandom.current()`, never `Math.random()` on a hot path;
     a dedicated non-shared `Random` for reproducible per-object streams.
   - read-mostly list → keep `CopyOnWriteArrayList`; write-heavy → don't
     (`cow-append`).
3. **Shrink the critical section.** Compute outside the lock, hold it only for
   the state mutation. A `synchronized` method that does I/O or formatting
   inside the lock is holding it for orders of magnitude longer than needed.
4. **Lower update frequency** when `longAccumulate` is hot. Batch N updates
   into one, or sample. Often you don't need to count every event.

### Flags

Contention is a code property; flags only nibble at the edges:

- **`-XX:-UseBiasedLocking`** is already gone, removed in JDK 15+. Don't add
  it, it does nothing on 21-26.
- **`-XX:+UseThreadPriorities`** and pinning are almost never worth it; fix the
  sharing instead.
- Genuinely uncontended-but-inflated monitors are rare on modern JDKs. If you
  see monitor inflation without contention, it's usually `hashCode` or `wait` on
  the locked object forcing inflation, so remove those rather than flagging
  around it.

The honest statement: there is no `-XX` flag that fixes a lock two regions
fight over. Only per-region state does.

### Verify

- The `ObjectMonitor::enter*` / `Unsafe#getAndAddLong` frame drops out of the
  active stack.
- On a regionised server, per-region tick times even out, because the
  serialisation is gone.
- `-Xlog:...` won't show this; the profile itself is the instrument. Re-profile
  and confirm the frame's share fell.

---

## JIT & classloading  <a id="jit"></a>

Fires: `jit-churn`, `classload-hot`.

**First question: is this warmup?** JIT compilation (C2/C1/JVMCI) and class
loading are *expected* immediately after startup or a plugin or script reload.
That is the JVM warming up, not your workload. A profile that covers boot will
show this and it means nothing. Only **sustained** compile or classload on a
long-running server is a bug.

### Diagnose

- `Compile::` / `C2Compiler` / `JVMCICompiler` / any `libjvmcicompiler.so` frame
  → the JIT compiling. On a Graal/JVMCI JIT the compiler runs as a native image
  and *any* frame in `libjvmcicompiler.so` is compile activity.
- `ClassLoader#loadClass` / `defineClass` / `findClass` sustained past warmup →
  runtime code generation, dynamic proxies, script reloads, or a classloader
  leak. Look at what's *above* the frame; that's who's generating classes.
- Cross-check the profile window against server uptime. Compile in the first
  minute after a reload: ignore. Compile an hour in: investigate.

### Code

1. **If it's warmup, re-profile warm.** Use the background profiler's trailing
   hour, not a fresh 30-second run right after `/reload`.
2. **Stop generating classes at runtime.** The usual culprits: repeated script
   engine `parse`/`eval` (Groovy `GroovyShell`, Nashorn), `MethodHandleProxies`
   or dynamic proxy creation per call, per-request lambda metafactory sites in
   generated code. Create them once, cache them.
3. **Kill classloader leaks.** A plugin reloaded repeatedly that leaves old
   classloaders reachable makes each reload load *more* classes and never
   unload. Heap-dump the class histogram (`heap`); many versions of the same
   class name is the tell.
4. **`ClassFileParser::parse_stream` hot** specifically → bytecode being defined
   at runtime (ASM/ByteBuddy code-gen). Move generation to build time or cache
   the generated class.

### Flags

- **`-XX:+TieredCompilation`** (default on) is correct. Do not disable it to
  "reduce compile"; it makes steady state slower.
- **`-XX:ReservedCodeCacheSize=512M`** (bump from the 240M default) if you run
  *many* plugins. A full code cache stops the JIT and everything runs
  interpreted, which looks like a mysterious global slowdown, not a compile
  frame. Check `-Xlog:codecache` for "CodeCache is full".
- **`-XX:+UseEpsilonGC`: never on a real server** (no-op collector, for
  benchmarking only). It is mentioned because people paste it from benchmark
  guides.
- On GraalVM, the JIT itself can allocate in `libjvmcicompiler.so`; that's
  normal for JVMCI and not a leak.
- **AppCDS** (`-XX:+AutoCreateSharedArchive -XX:SharedArchiveFile=app.jsa`) can
  cut *startup* class-load time by memory-mapping pre-parsed classes. Worth it
  if boot or reload time is the pain, irrelevant to steady state.

### Verify

- Re-profile warm: the compile frames should be gone from a steady-state window.
- `-Xlog:class+load:file=classload.log` shows the rate of new loads, which should
  approach zero on a settled server. A steady stream means the leak or codegen is
  real.
- `-Xlog:codecache` confirms the code cache isn't full if you suspected it.

---

## CPU-heavy native calls  <a id="cpu-native"></a>

Fires: `digest-zip-hot`.

Cryptographic hashing (`MessageDigest`) and zlib compression
(`Deflater`/`Inflater`) are genuine CPU sinks. Not a syscall, not GC, just work.
`MessageDigest.getInstance` per call *also* does a provider lookup and allocates
state. Hashing every packet or gzipping per message is a large steady-state
drain that faster I/O won't help.

### Diagnose

- `Deflater#deflate` / `Inflater#inflate` or `DigestBase#implCompress` hot → real
  compression or hash CPU. Ask *how often* and *do you need it*.
- `MessageDigest.getInstance` frequent → per-call provider lookup on top of the
  hash itself.

### Code

1. **Reuse the object.** One `Deflater`/`Inflater` with `reset()` between uses,
   one `MessageDigest` per thread with `reset()`. Neither is thread-safe, and
   neither should be allocated per message.
2. **Question the algorithm.** A cryptographic hash for a dedup key or a cache
   key is overkill. A fast non-crypto hash (xxHash, Murmur3, `Arrays.hashCode`)
   is orders of magnitude cheaper. Use crypto only where you need crypto.
3. **Right compression level.** `Deflater.BEST_COMPRESSION` (9) burns far more
   CPU than `BEST_SPEED` (1) for a few percent size; on a network path where CPU
   is the constraint, drop the level. Or don't compress small payloads at all,
   since below ~1 KB the overhead exceeds the saving.
4. **Do it off the hot thread** if it's bulk and not latency-sensitive, such as
   map rendering or backups. Same move as the I/O section.

### Flags

- **Hardware acceleration is automatic** on modern JDKs: AES-NI and CRC32
  intrinsics are on by default (`-XX:+UseAES -XX:+UseAESIntrinsics`,
  `-XX:+UseCRC32Intrinsics`, all default-on, listed only so you can *confirm*
  they weren't disabled).
- SHA intrinsics likewise (`-XX:+UseSHA -XX:+UseSHA256Intrinsics`), default-on
  where the CPU supports it. If your hash is unexpectedly slow, confirm these
  with `-XX:+PrintFlagsFinal | grep -i sha` rather than assuming.
- There is no flag that makes zlib cheap. The fix is the compression *level*
  and *frequency*, both code.

### Verify

- The `deflate`/`implCompress` frame's share drops after cutting frequency or
  level.
- Reused objects → the allocation profile stops showing `new Deflater` /
  `MessageDigest.getInstance` per message.

---

The sections above are pure JVM and fire anywhere. The four below are
**Paper/Folia server** costs: the CPU sinks that dominate a Minecraft tick.
Their rules already name the right knob; here are the exact config keys, the
values to start from, and the frame that should drop. Config-file note: modern
Paper splits config across `server.properties`, `bukkit.yml`, `spigot.yml`, and
`config/paper-world-defaults.yml` (per-world override in `<world>/paper-world.yml`).
Keys drift between versions, so grep the file for the leaf name rather than
trusting a nesting path, and re-profile after each change; one knob at a time.

## Entity population, AI & pathfinding  <a id="entities"></a>

Fires: `pathfinder-cost`, `mob-ai-goal-cost`, `nearby-entity-scan`.

`PathFinder#findPath` (A\* whose real hotspot is usually
`WalkNodeEvaluator#getPathTypeStatic`), `GoalSelector#tick` / `Brain#tick`, and
AABB `getNearbyEntities` scans all share one root cause: **too many entities
ticking too actively**. Cost is linear in mob count but each mob is individually
expensive, and an unreachable pathfinding target (a mob stuck against glass at a
farm or an AFK player) makes A\* expand until it exhausts its range. Config that
cuts *population* and *active radius* moves all three at once, before any code.

### Diagnose

- `PathFinder#findPath` / `getPathTypeStatic` hot → mobs pathing, often at
  unreachable targets. Look for stacked farm mobs or a boxed-in player.
- `GoalSelector#tick` / `Brain#tickSensors` hot → many active mobs;
  villagers especially, with their POI and nearby-entity sensors.
- `getNearbyEntities` / `EntityLookup` / `AABB` hot → a plugin scanning a large
  box per tick; cost scales with box *volume* (2x radius ≈ 8x work).

### Config: the levers, in order of impact

```properties
# server.properties, the single biggest tick-cost lever:
simulation-distance=4        # entities/mobs/redstone only tick within this many chunks
                             # of a player. 4-6 is plenty; every step down is a large cut.
view-distance=8              # chunks SENT to the client: network/chunk cost, not tick.
                             # Keep it >= simulation-distance; lower it for bandwidth.
```

```yaml
# spigot.yml → world-settings.<world> (or .default), for entity CPU:
entity-activation-range:
  animals: 16                # mobs beyond this range from a player tick minimally
  monsters: 24               # (no AI/pathfinding). Lower = cheaper; too low = mobs
  raiders: 48                # freeze visibly near players. These are good defaults.
  misc: 8
  water: 16
  villagers: 16
  flying-monsters: 48
merge-radius:
  item: 3.5                  # merge dropped items/xp orbs: fewer entities to tick+track
  exp: 4.0
mob-spawn-range: 6           # chunks around a player mobs spawn in; pair with sim-distance
ticks-per:
  monster-spawns: 1          # raise to spawn-attempt less often
```

```yaml
# bukkit.yml → spawn-limits, the hard mob cap (per-player if Paper's
# per-player-mob-spawns is on, which it is by default):
spawn-limits:
  monsters: 70               # lower to cut the ceiling on how many can exist
  animals: 10
  water-animals: 5
  ambient: 15
```

```yaml
# config/paper-world-defaults.yml, Paper-specific:
entities:
  spawning:
    per-player-mob-spawns: true      # cap is per-player, not per-world. Keep it on.
    despawn-ranges:
      monster: { soft: 32, hard: 128 }  # mobs past `hard` despawn immediately;
                                         # lower `hard` to stop farms hoarding mobs
tick-rates:
  # villagers are the classic AI sink. Throttle their sensors and behaviors.
  # (This REPLACED the old `tick-inactive-villagers` boolean; that key is gone
  #  on modern Paper, so grep for `tick-rates` → `sensor`/`behavior` → `villager`.)
  sensor:
    villager:
      secondarypoisensor: 40
      nearestbedsensor: 40
  behavior:
    villager:
      validatenearbypoi: 60
```

### Code

1. **Kill per-tick scans.** Maintain your own index of the entities you care
   about, updated on spawn and death, instead of `getNearbyEntities` every tick.
   If you must scan, shrink the box to the smallest correct size and use a typed
   scan (`getEntitiesByClass`) so filtering happens during the walk, not after.
2. **`setAI(false)`** on decorative or static mobs (holograms-as-mobs, shop
   NPCs) removes them from goal selection and pathfinding entirely.
3. **Fix unreachable-target pathfinding** at the design level: don't build mob
   farms that leave mobs pathing forever, and cull stacked mobs.

### Verify

- `simulation-distance` down → `GoalSelector`/`PathFinder`/`getNearbyEntities`
  shares all drop together, and `mspt_max` in the bad windows falls.
- The entity count in the report header or `/spark tps` should drop after
  despawn-range and merge-radius changes.

---

## Chunk residency & churn  <a id="chunks"></a>

Fires: `chunk-serialize-cost` (and pairs with `chunk-load-on-tick` /
`region-file-io-sync` in the [I/O section](#io)).

`ChunkSerializer` / `SerializableChunkData` (parse/read/write) hot means chunks
are **churning in and out of memory**, loaded, serialised to NBT, dropped and
reloaded, rather than staying resident. Each round trip allocates heavily, since
every block entity, entity and palette is rebuilt, and on the way to disk it hits
the region-file I/O the [syscall section](#io) covers. The fix is to make hot
areas *stay loaded*.

### Diagnose

- `ChunkSerializer#parse` / `SerializableChunkData#read` hot → deserialisation
  churn (chunks reloading).
- `...#write` hot → save churn, often `max-auto-save-chunks-per-tick` too high
  or chunks being unloaded and immediately re-saved.
- Cross-check: if `RegionFileStorage` (I/O section) is *also* hot, it's the same
  churn hitting the disk.

### Config & code

```yaml
# config/paper-world-defaults.yml:
chunks:
  max-auto-save-chunks-per-tick: 8   # lower to spread save cost across more ticks
  prevent-moving-into-unloaded-chunks: true
  delay-chunk-unloads-by: 10s        # keep just-visited chunks resident briefly so a
                                     # player pacing a border doesn't thrash load/unload
```

1. **Match view and simulation distance to player spread.** Chunks churn when
   players are spread thin and distances are high, because each player keeps a
   large ring loaded and moving unloads and reloads the trailing edge. Lower
   `view-distance` and `simulation-distance` (see [Entities](#entities)).
2. **Keep genuinely hot areas resident with a plugin ticket** (`chunk.addPluginChunkTicket`
   or `world.setChunkForceLoaded`) instead of relying on player presence, for a
   spawn hub or an always-running farm. A ticket stops the load, serialise and
   unload cycle dead.
3. **Pre-generate terrain** to the world border with **Chunky** and cap the
   border, so play never forces generation (`chunk-generate-on-tick`, the most
   expensive case) on a tick thread.
4. **Never touch coordinates you haven't proven resident.** Guard with
   `world.isChunkLoaded(x >> 4, z >> 4)` or use `getChunkAtAsync` (see the I/O
   section); a stray `getBlockAt` on an unloaded chunk forces a synchronous load.

### Verify

- `ChunkSerializer` share drops; `RegionFileStorage` in the I/O section drops
  with it.
- `/spark tps` chunk count stabilises instead of oscillating.

---

## Tracker & packet-broadcast churn  <a id="packets"></a>

Fires: `entity-tracker-broadcast`, `display-packet-churn`, `inventory-full-resend`.

These are **O(entities × viewers)** or **O(online players)** costs on the main or
region thread: `ServerEntity#sendChanges` re-tests range and packs metadata per
tracked entity per viewer; `ServerScoreboard` broadcast loops every online player
on each mutation; `updateInventory` reserialises every slot. The common bug is
**writing state that didn't change**, because setting the same metadata value
still marks it dirty and sends a packet.

### Diagnose

- `ServerEntity#sendChanges` / `SynchedEntityData#packDirty` hot → metadata
  marked dirty every tick, such as a display entity whose transform or text is
  reset unconditionally.
- `ServerScoreboard#...` / `ServerBossEvent#broadcast` hot → a sidebar or bossbar
  rebuilt per tick, multiplied by online players.
- `updateInventory` / `broadcastFullState` hot → full menu redraws on a timer.

### Config

```yaml
# spigot.yml → world-settings.<world>.entity-tracking-range: how far each
# entity type is tracked/sent. Lower = fewer viewers per entity = less broadcast:
entity-tracking-range:
  players: 48
  animals: 48
  monsters: 48
  misc: 32
  display: 128        # display entities have their own range (added in 1.19.4);
                      # lower it hard if you spawn many holograms
  other: 64
```

### Code, which is most of the fix here

1. **Only write metadata that changed.** Guard every setter: `if (newValue !=
   current) set(newValue)`. Setting the same value re-marks it dirty and sends a
   packet to every viewer, the single most common cause of tracker churn.
2. **Drop refresh rates.** Scoreboards, action bars and tab lists at 2-4 Hz are
   indistinguishable from 20 Hz. Update only the lines whose value changed, and
   never unregister and re-register an objective or team to force a redraw. Set
   the score in place.
3. **Slot deltas, not full redraws.** Set the individual inventory slot and let
   `broadcastChanges()` send only the delta; reserve `updateInventory()` for a
   genuinely desynced client, such as after cancelling an event.
4. **Cull far display entities** yourself rather than relying on the client to
   ignore them. They still cost tracking until out of range.

### Verify

- `sendChanges`/`packDirty`/`broadcastAll` shares drop after the changed-only
  guards go in.
- Outbound packet rate (`/spark tps` or a packet meter) falls; the change-guard
  and refresh-rate cuts show up as fewer packets per second, not just less CPU.

---

## Folia region model  <a id="folia"></a>

Fires: `folia-global-tick-bottleneck`, `folia-global-region-scheduler-overuse`
(and the correctness rules `folia-legacy-scheduler-unsupported`,
`folia-sync-teleport`, `folia-region-ownership-violation`).

Folia's whole point is that regions tick **in parallel** on separate threads.
The one place that doesn't scale is the **global region**, a single thread
shared by the entire server. `RegionizedServer#globalTick` hot, or work routed
through `getGlobalRegionScheduler()`, means you've funnelled parallelisable work
onto the one serial thread and every region waits on it. There is no config knob
for this; it's purely where you *schedule* work.

### Diagnose

- `RegionizedServer#globalTick` hot → too much on the global thread.
- Scan finds `getGlobalRegionScheduler().run(...)` for per-entity or per-location
  work → the source of it.
- `TickThread.ensureTickThread` / `AsyncCatcher#catchOp` in a trace → a
  correctness violation (cross-region access), not a tuning issue. Fix it per
  the rule.

### Code: scope work to the owning region

1. **Per-entity work → `entity.getScheduler()`**, which hops to the entity's
   owning region automatically and survives the entity changing regions.
2. **Per-location or world work → `Bukkit.getRegionScheduler().run(plugin,
   location, …)`**, which runs on the region that owns that position.
3. **Off-thread I/O → `Bukkit.getAsyncScheduler()`** (TimeUnit-based), then bounce
   back to the owning region before touching world state.
4. **Reserve `getGlobalRegionScheduler()`** for genuinely server-global state
   with no world or entity context: world time, weather, server-wide config. That
   is the *only* thing that belongs on the global thread.
5. **Cross-region access throws.** Use `teleportAsync` rather than `teleport`,
   and re-fetch a captured entity or location via its scheduler rather than using
   it on another region. These are correctness bugs the scan catches statically,
   so fix them before profiling.

### Verify

- `RegionizedServer#globalTick` share drops as work moves to region and entity
  schedulers.
- Per-region tick times even out, because the global serialisation is gone, which
  is the entire reason to run Folia.

---

## Quick index

| Rule id | Section |
|---|---|
| `gc-pressure` | [Allocation & GC](#gc) |
| `boxing-pressure`, `string-concat-hot`, `charset-encode-hot`, `uuid-parse-format`, `collection-resize` | [Allocation & GC](#gc) (allocation sources) |
| `blocking-io-compute-thread`, `region-file-io-sync`, `chunk-load-on-tick`, `chunk-generate-on-tick` | [Blocking I/O & syscalls](#io) |
| `lock-contention`, `atomic-contention`, `shared-random-contention` | [Lock & CAS contention](#locks) |
| `jit-churn`, `classload-hot` | [JIT & classloading](#jit) |
| `digest-zip-hot` | [CPU-heavy native](#cpu-native) |
| `pathfinder-cost`, `mob-ai-goal-cost`, `nearby-entity-scan` | [Entity population, AI & pathfinding](#entities) |
| `chunk-serialize-cost` (+ `chunk-load-on-tick`, `region-file-io-sync`) | [Chunk residency & churn](#chunks) |
| `entity-tracker-broadcast`, `display-packet-churn`, `inventory-full-resend` | [Tracker & packet-broadcast churn](#packets) |
| `folia-global-tick-bottleneck`, `folia-global-region-scheduler-overuse`, `folia-*` | [Folia region model](#folia) |
