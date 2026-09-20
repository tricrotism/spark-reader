import type { Rule } from './shared.ts';

/**
 * Minecraft / Paper server-side costs. Applies to any Bukkit-family server.
 *
 * Every NMS `trace` regex was verified against Mojang's OFFICIAL server mappings
 * (ProGuard format, pulled from piston-meta for 1.21.1 / .2 / .4 / .5 / .8),
 * which is literally the deobfuscation Paper applies at runtime since 1.20.5.
 * CraftBukkit/Paper classes, absent from Mojang mappings, were verified against
 * Paper ver/1.21.4 and ver/1.21.11.
 *
 * Two things this verification changed, which are easy to get wrong:
 *  - Paper 1.21.x has NO versioned relocation. It is `org.bukkit.craftbukkit.CraftWorld`,
 *    not `...craftbukkit.v1_21_R1.CraftWorld`. Spigot still versions its packages.
 *  - JVM frames name the DECLARING class. `getChunk` is declared on Level, so
 *    `ServerLevel#getChunk` would never match no matter how right it looks.
 *
 * Caveat on the libjvm rules in jvm.ts: those symbols only resolve on JDKs that
 * ship them (Corretto, Liberica and Zulu do, and Temurin 25.0.4 was observed to
 * as well, so do not assume from the vendor). And spark's async engine is Linux
 * and macOS only, so a Windows-sourced report has no native frames.
 */
export const PAPER_RULES: Rule[] = [
    // ---- chunks ----
    {
        id: 'chunk-load-on-tick',
        title: 'Chunk load forced synchronously on a tick thread',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.server\.level\.ServerChunkCache#(getChunk|getChunkFutureMainThread)$|^org\.bukkit\.craftbukkit\.CraftWorld#(getChunkAt|loadChunk)$|^ca\.spottedleaf\.moonrise\.patches\.chunk_system\.scheduling\.(ChunkTaskScheduler|ChunkHolderManager|NewChunkHolder)#|^ca\.spottedleaf\.moonrise\.patches\.chunk_system\.scheduling\.task\.(ChunkLoadTask|ChunkFullTask)#/,
        source: /\.getChunkAt\s*\(|\.loadChunk\s*\(|\.getBlockAt\s*\(/,
        why: 'A chunk that is not already resident blocks the calling region thread through the whole load: disk read, deserialise, then upgrade to full status. Bukkit getChunkAt and getBlockAt silently force-load, so one out-of-range coordinate turns a cheap lookup into synchronous I/O.',
        fix: 'Guard with `world.isChunkLoaded(x >> 4, z >> 4)` and skip, or pre-load via getChunkAtAsync(...) and resume in the callback. Never let a per-tick loop touch coordinates it has not proven resident.',
        guide: 'Paper · chunk system (Moonrise) · REMEDIATION.md#io',
    },
    {
        id: 'chunk-generate-on-tick',
        title: 'Terrain generation running on a tick thread',
        tags: ['minecraft', 'paper'],
        trace: /^ca\.spottedleaf\.moonrise\.patches\.chunk_system\.scheduling\.task\.ChunkUpgradeGenericStatusTask#|^net\.minecraft\.world\.level\.levelgen\.NoiseBasedChunkGenerator#|^net\.minecraft\.world\.level\.chunk\.ChunkGenerator#|^net\.minecraft\.world\.level\.chunk\.status\.(ChunkStatus|ChunkStep)#/,
        why: 'Generation is orders of magnitude more expensive than loading, since noise, surface, features and lighting all run before the chunk reaches full status. On a region thread rather than a worker, it means something demanded a chunk that has never existed.',
        fix: 'Pre-generate to the world border with Chunky and cap the border so play cannot outrun generated terrain. If a plugin is probing ungenerated coordinates (border checks, random teleport, map scans), make it async or bound it to generated area.',
        guide: 'Paper · chunk generation · REMEDIATION.md#io',
    },
    {
        id: 'region-file-io-sync',
        title: 'Region file I/O on a tick thread',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.world\.level\.chunk\.storage\.(RegionFile|RegionFileStorage)#|^ca\.spottedleaf\.moonrise\.patches\.chunk_system\.io\.MoonriseRegionFileIO#/,
        why: 'Reading or writing an .mca region means a real disk seek plus zlib inflate or deflate, and RegionFileStorage serialises access per region file. On a tick thread the whole region stalls for the latency of the device.',
        fix: "This belongs on Moonrise's IO threads. If it is on a region thread, find the caller forcing it, usually a synchronous chunk load or a plugin walking chunk data. Also check the disk: this firing constantly on an HDD or a throttled network volume is an infrastructure problem, not a code one.",
        guide: 'Paper · chunk system I/O (Moonrise) · REMEDIATION.md#io',
    },
    {
        id: 'chunk-serialize-cost',
        title: 'Chunk serialisation / deserialisation hot',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.world\.level\.chunk\.storage\.(ChunkSerializer|SerializableChunkData)#(parse|read|write|copyOf|postLoadChunk)$/,
        why: 'Turning a chunk into NBT and back allocates heavily, because every block entity, entity and palette is rebuilt. Sustained cost here usually means chunks are churning in and out of memory rather than staying resident.',
        fix: 'Find the churn: view or simulation distance too low against player spread, tickets added and dropped every tick, or a plugin loading chunks in a loop. Keep hot areas resident with a plugin ticket rather than reloading them.',
        guide: 'Paper · chunk serialisation (ChunkSerializer ≤1.21.1, SerializableChunkData ≥1.21.2) · REMEDIATION.md#chunks',
    },

    // ---- world access ----
    {
        id: 'nearby-entity-scan',
        title: 'AABB entity scan on a hot path',
        tags: ['minecraft', 'paper'],
        trace: /^org\.bukkit\.craftbukkit\.CraftWorld#getNearbyEntities$|^net\.minecraft\.world\.level\.EntityGetter#getEntitiesOfClass$|^ca\.spottedleaf\.moonrise\.patches\.chunk_system\.level\.entity\.(EntityLookup|ChunkEntitySlices)#|^net\.minecraft\.world\.phys\.AABB#/,
        source: /getNearbyEntities\s*\(|getEntitiesByClass(es)?\s*\(|\.getEntities\s*\(\s*\)/,
        why: 'Every scan walks each entity section the box overlaps and allocates a fresh result list plus an AABB per call. Cost scales with the VOLUME of the box, so doubling the radius is roughly 8x the work, paid per caller, per tick.',
        fix: 'Shrink the box to the smallest that is correct, and prefer a typed scan so filtering happens during the walk. Better still, maintain your own index of the entities you care about, updated on spawn and death, and skip the scan entirely.',
        guide: 'Paper · entity lookups (Moonrise EntityLookup) · REMEDIATION.md#entities',
    },
    {
        id: 'block-state-lookup-loop',
        title: 'Block state lookup in a loop',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.world\.level\.Level#(getBlockState|getChunkAt)$|^org\.bukkit\.craftbukkit\.CraftWorld#getBlockAt$|^org\.bukkit\.craftbukkit\.block\.CraftBlock#(getState|getType)$/,
        source: /getBlockAt\s*\(|\.getType\s*\(\s*\)\s*==|getBlockState\s*\(/,
        why: 'Each getBlockAt re-resolves the chunk from coordinates, and CraftBlock#getState snapshots the whole block entity as a fresh copy including its NBT. A cuboid scan pays that per block.',
        fix: 'Hoist the chunk lookup out of the loop and iterate one chunk at a time. Use getType() for identity checks; never call getState() unless you actually need the block entity data.',
        guide: 'Paper · block access',
    },

    // ---- items / data ----
    {
        id: 'itemstack-nms-conversion',
        title: 'ItemStack copied across the Bukkit↔NMS boundary',
        tags: ['minecraft', 'paper'],
        trace: /^org\.bukkit\.craftbukkit\.inventory\.CraftItemStack#(asNMSCopy|asBukkitCopy|asCraftCopy|asCraftMirror)$|^net\.minecraft\.world\.item\.ItemStack#(copy|copyWithCount)$|^net\.minecraft\.core\.component\.PatchedDataComponentMap#/,
        why: 'asNMSCopy and asBukkitCopy deep-copy the stack and its entire data-component map every call. They are not views. A menu that rebuilds its items each tick pays this per slot, per viewer.',
        fix: 'Convert once and hold the result; use asCraftMirror when you genuinely want a view rather than a copy. Rebuild menu items only when the underlying value changes, not on a timer.',
        guide: 'Paper · ItemStack / DataComponents (1.20.5+ components, not NBT)',
    },
    {
        id: 'nbt-serialize-cost',
        title: 'NBT tag copy / serialisation on a hot path',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.nbt\.CompoundTag#(copy|write|put)$|^net\.minecraft\.nbt\.NbtIo#(read|write)$/,
        why: 'CompoundTag#copy is a deep recursive clone of the whole tree, and NbtIo read and write additionally hit a stream. Both allocate proportionally to tag size, so a large tag on a per-tick path is steady GC pressure.',
        fix: 'Keep the parsed form and mutate it rather than serialising to bytes and back as an intermediate. If NBT is being used as a data store, move that data into a real store and cache it in memory.',
        guide: 'Minecraft · NBT',
    },
    {
        id: 'pdc-read-hot',
        title: 'PersistentDataContainer read on a hot path',
        tags: ['minecraft', 'paper'],
        trace: /^io\.papermc\.paper\.persistence\.PaperPersistentDataContainerView#(get|has|getOrDefault)$|^org\.bukkit\.craftbukkit\.persistence\.(CraftPersistentDataContainer|DirtyCraftPersistentDataContainer|CraftPersistentDataTypeRegistry)#/,
        source: /getPersistentDataContainer\s*\(|\bPersistentDataType\./,
        why: 'A PDC read is not a field access. It resolves the adapter from the type registry and decodes the value out of the backing tag on every call. Reading a marker key per entity per tick is a decode per entity per tick.',
        fix: 'Read once at spawn or join and cache in a map keyed by UUID or entity id; write back only when the value changes. For pure marker checks prefer scoreboard tags or an in-memory set.',
        guide: 'Paper · PersistentDataContainer (reads go via PaperPersistentDataContainerView)',
    },

    // ---- entities / AI ----
    {
        id: 'pathfinder-cost',
        title: 'Mob pathfinding dominating the tick',
        tags: ['minecraft'],
        trace: /^net\.minecraft\.world\.level\.pathfinder\.PathFinder#findPath$|^net\.minecraft\.world\.entity\.ai\.navigation\.PathNavigation#(createPath|recomputePath|tick)$|^net\.minecraft\.world\.level\.pathfinder\.WalkNodeEvaluator#(getPathTypeStatic|getCachedPathType|getPathTypeFromState)$|^net\.minecraft\.world\.level\.pathfinder\.NodeEvaluator#getPathType(OfMob)?$/,
        why: 'findPath is an A* search whose node evaluation reads block state around every candidate, and WalkNodeEvaluator#getPathTypeStatic is usually the true hotspot. Cost explodes when a mob cannot reach its target, because the search expands until it exhausts its range.',
        fix: 'Reduce mob density and cap spawn-limits and mobcap. Look for mobs pathing at unreachable targets, classically a farm or an AFK player behind glass. Consider raising despawn-ranges or disabling AI on decorative mobs (setAI(false)).',
        guide: 'Minecraft · pathfinding (PathType, renamed from BlockPathTypes in 1.21) · REMEDIATION.md#entities',
    },
    {
        id: 'mob-ai-goal-cost',
        title: 'Mob AI goal / brain ticking hot',
        tags: ['minecraft'],
        trace: /^net\.minecraft\.world\.entity\.ai\.goal\.GoalSelector#(tick|tickRunningGoals)$|^net\.minecraft\.world\.entity\.ai\.Brain#(tick|tickSensors|tickEachRunningBehavior)$|^net\.minecraft\.world\.entity\.ai\.behavior\.\w+#(tick|tickOrStop|tryStart)$/,
        why: 'Every mob re-evaluates its goal set each tick, and sensor-driven brains, villagers especially, run nearby-entity and POI scans as part of that. Cost is linear in mob count but each mob is individually expensive.',
        fix: "Cut the population first: mobcaps, despawn ranges, culling stacked farm mobs. Paper's per-world activation range and `tick-inactive-villagers: false` cheaply suppress most of this; disable AI outright on decorative mobs.",
        guide: 'Minecraft · entity AI (GoalSelector / Brain) · REMEDIATION.md#entities',
    },
    {
        id: 'entity-tracker-broadcast',
        title: 'Entity tracker / metadata broadcast churn',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.server\.level\.ServerEntity#(sendChanges|sendPairingData|sendDirtyEntityData|broadcastAndSend)$|^net\.minecraft\.server\.level\.ChunkMap\$TrackedEntity#(updatePlayer|updatePlayers|broadcast)$|^net\.minecraft\.network\.syncher\.SynchedEntityData#(packDirty|getNonDefaultValues)$/,
        why: 'Tracking is entities times viewers: each tracked entity re-tests range against every nearby player and packs dirty metadata for each. Marking data dirty every tick, as a display entity whose text or transform is reset unconditionally does, forces a packet per viewer per tick.',
        fix: 'Only write entity metadata when the value actually changed; setting the same value still marks it dirty. Lower entity-tracking-range for the type, and cull far display entities rather than relying on the client.',
        guide: 'Paper · entity tracker (no processTrackQueue in 1.21.x; tracking ticks via ChunkMap#tick) · REMEDIATION.md#packets',
    },

    // ---- server plumbing ----
    {
        id: 'event-dispatch-hot',
        title: 'Event dispatch cost on a high-frequency event',
        tags: ['paper'],
        trace: /^org\.bukkit\.plugin\.SimplePluginManager#callEvent$|^io\.papermc\.paper\.plugin\.manager\.(PaperPluginManagerImpl|PaperEventManager)#callEvent$|^org\.bukkit\.plugin\.RegisteredListener#callEvent$|^co\.aikar\.timings\.TimedEventExecutor#execute$|^io\.papermc\.paper\.event\.executor\.MethodHandleEventExecutorTemplate/,
        why: 'Dispatch walks every registered listener through a fixed chain: SimplePluginManager, PaperPluginManagerImpl, PaperEventManager, RegisteredListener, TimedEventExecutor. On PlayerMoveEvent or BlockPhysicsEvent that runs thousands of times a second, and the event object is allocated whether or not anyone acts on it.',
        fix: 'The frame itself is not the bug, so read the listener above it. Return early on the cheapest possible check; on PlayerMoveEvent, bail unless the block coords changed. Do not register for an event you filter out 99% of; use a more specific event.',
        guide: 'Paper · event dispatch (Timings is disabled, not removed, so the frame is still there)',
    },
    {
        id: 'player-name-lookup',
        title: 'Player looked up by name, potentially a blocking profile fetch',
        tags: ['minecraft', 'paper'],
        trace: /^org\.bukkit\.Bukkit#(getPlayer|getOfflinePlayer)$|^org\.bukkit\.craftbukkit\.CraftServer#(getPlayer|getPlayerExact|getOfflinePlayer)$|^net\.minecraft\.server\.players\.(GameProfileCache|CachedUserNameToIdResolver)#get$|^com\.destroystokyo\.paper\.profile\.PaperGameProfileRepository#findProfilesByNames$|^com\.mojang\.authlib\.yggdrasil\.YggdrasilGameProfileRepository#/,
        // Only the name-based (String) overloads block, so match a string-literal
        // argument. getOfflinePlayer(uuid) and getOfflinePlayer(uuid).name are the
        // cache-only overloads and must NOT match (source-scan false positives).
        source: /\.getOfflinePlayer\s*\(\s*"|\bBukkit\.getPlayer\s*\(\s*"/,
        why: 'On an online-mode server getOfflinePlayer(String) misses the profile cache and makes an HTTP call to Mojang. Paper\'s own source comments it "This is potentially blocking :(". A lock around the cache means you can also stall behind another thread\'s in-flight lookup. getPlayer(String) additionally does prefix matching. The UUID overloads getOfflinePlayer(UUID) and getPlayer(UUID) are cache-only and fine.',
        fix: 'Key everything by UUID and use Bukkit.getPlayer(UUID). For an online player by exact name use getPlayerExact. If a profile really is needed, fetch it off-thread and hand the result back to the owning region thread.',
        guide: 'Paper · profile lookups (GameProfileCache ≤1.21.8, CachedUserNameToIdResolver ≥1.21.9)',
    },
    {
        // same id as the MCHub rule, so the MCHub pack overrides this with its
        // own world.execute{} guidance when that pack is active
        id: 'bukkit-api-async',
        title: 'Bukkit API touched off its owning thread (AsyncCatcher)',
        tags: ['paper'],
        trace: /^org\.spigotmc\.AsyncCatcher#catchOp$/,
        why: 'AsyncCatcher#catchOp throws IllegalStateException when world or entity state is touched from a thread that does not own it. Under regionised threading "the main thread" is not one thread. Ownership is per-region, so code that was safe on vanilla Paper can trip here.',
        fix: 'This is a correctness bug, not a slow path. Do the I/O off-thread, then bounce back to the owning region via the entity or region scheduler before touching the world. A trace hit means it threw, so expect exception cost alongside the crash.',
        guide: 'Paper/Folia · thread ownership (AsyncCatcher#catchOp checks TickThread.isTickThread)',
    },
    {
        id: 'inventory-full-resend',
        title: 'Full inventory contents resent to the client',
        tags: ['minecraft', 'paper'],
        trace: /^org\.bukkit\.craftbukkit\.entity\.CraftPlayer#updateInventory$|^net\.minecraft\.world\.inventory\.AbstractContainerMenu#(broadcastChanges|broadcastFullState)$/,
        source: /updateInventory\s*\(\s*\)/,
        why: 'updateInventory and broadcastFullState serialise every slot into one packet and send it, a full menu redraw. Called per tick or per click it multiplies by viewers, and each slot pays an ItemStack copy on the way out.',
        fix: 'Set the individual slot and let broadcastChanges() send only the delta. Reserve updateInventory() for genuinely desynced clients, such as after cancelling an event, not as a routine refresh.',
        guide: 'Paper · inventory / menu packets · REMEDIATION.md#packets',
    },
    {
        id: 'display-packet-churn',
        title: 'Scoreboard / tablist / bossbar packet churn',
        tags: ['minecraft', 'paper'],
        trace: /^net\.minecraft\.server\.ServerScoreboard#|^org\.bukkit\.craftbukkit\.scoreboard\.CraftScoreboard|^net\.minecraft\.world\.scores\.Scoreboard#(getOrCreatePlayerScore|forAllObjectives)$|^net\.minecraft\.server\.level\.ServerBossEvent#broadcast$|^io\.papermc\.paper\.adventure\.BossBarImplementationImpl#/,
        why: "Paper's ServerScoreboard#broadcastAll loops every online player on each scoreboard mutation, so one score change is O(online). A sidebar rebuilt per tick multiplies that by every line, and each ServerBossEvent setter funnels through a broadcast to all viewers.",
        fix: 'Update only lines whose value changed, and drop the refresh rate. Two to four times a second is indistinguishable from 20. Never unregister and re-register objectives or teams to force a redraw; set the score in place.',
        guide: 'Paper · scoreboard broadcast (broadcastAll is CraftBukkit-injected, not vanilla) · REMEDIATION.md#packets',
    },
    {
        id: 'folia-global-tick-bottleneck',
        title: 'Work funnelled onto the Folia global tick thread',
        tags: ['paper'],
        trace: /^io\.papermc\.paper\.threadedregions\.RegionizedServer#globalTick$|^io\.papermc\.paper\.threadedregions\.RegionizedServer\$GlobalTickTickHandle#tickRegion$/,
        source: /getGlobalRegionScheduler\s*\(|GlobalRegionScheduler/,
        why: 'The global region is a single thread shared by the entire server, the one place regionised threading does not scale. Work scheduled there runs while every region waits, so it becomes the bottleneck that regionising was meant to remove.',
        fix: 'Move world-scoped work to the region scheduler (RegionScheduler or EntityScheduler) so it runs on the owning region thread. Reserve the global scheduler for genuinely server-global state with no world or entity context.',
        guide: 'Folia · regionised threading (RegionizedServer) · REMEDIATION.md#folia',
    },

    // ---- text ----
    {
        id: 'minimessage-per-tick',
        title: 'MiniMessage re-parsed on a repeating path',
        tags: ['paper'],
        trace: /^net\.kyori\.adventure\.text\.minimessage\./,
        source: /MiniMessage[\w.]*\.(deserialize|format)\s*\(/,
        why: 'MiniMessage parses the tag string on every call. On a scoreboard, boss bar or action bar that is once per tick, per viewer.',
        fix: 'Parse once into a Component and cache it; rebuild only when the underlying value changes.',
        guide: 'Adventure · MiniMessage',
    },
];
