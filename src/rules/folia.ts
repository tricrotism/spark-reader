import type { Rule } from './shared.ts';

/**
 * Folia-specific costs and correctness traps under regionised threading.
 *
 * This pack auto-enables ONLY when the profile shows `io.papermc.paper.threadedregions.`
 * frames, because several of these are things that are perfectly fine on regular
 * Paper and only break on Folia. A `BukkitRunnable` is normal on Paper; on Folia
 * it throws. Gating by pack keeps them from firing on a non-Folia server.
 *
 * Every fact here was verified against PaperMC/Folia source: the regionised
 * threading patches under folia-server/{paper,minecraft}-patches, branches
 * ver/1.21.8 through ver/26.2.x. The two Folia rules already in the paper pack,
 * folia-global-tick-bottleneck (RegionizedServer#globalTick) and bukkit-api-async
 * (AsyncCatcher#catchOp), are NOT duplicated here.
 *
 * Most of these are source-primary. On Folia the wrong call throws immediately
 * (CraftScheduler.handle and ServerPlayer#teleport both `throw new
 * UnsupportedOperationException(...)`), so it is never a hot frame, but it IS
 * exactly what `node src/cli.ts scan` catches by reading the code. That is the
 * intended workflow for these: a static Folia-portability pass.
 */
export const FOLIA_RULES: Rule[] = [
    {
        id: 'folia-legacy-scheduler-unsupported',
        title: 'Legacy BukkitScheduler / BukkitRunnable, unsupported on Folia',
        tags: ['folia', 'paper'],
        // No trace: CraftScheduler.handle() throws on the FIRST line before doing
        // any work, so it never samples as a hot frame. It is a scan/source find.
        source: /\bgetScheduler\s*\(\s*\)\s*\.\s*(?:runTask|schedule(?:Sync|Async))|new\s+BukkitRunnable\b|\.\s*runTask(?:Timer|Later|Asynchronously|LaterAsynchronously)?\s*\(/,
        why: 'On Folia every Bukkit-scheduler method throws. CraftScheduler.handle() begins with `if (true) throw new UnsupportedOperationException()`, so runTask, runTaskLater, runTaskTimer and scheduleSyncRepeatingTask, plus the async variants, all fail, and `new BukkitRunnable().runTask*` goes through the same path. Code ported from Paper that schedules this way is simply broken on Folia.',
        fix: "Pick the scheduler that matches the work: `Bukkit.getGlobalRegionScheduler()` for server-global state, `Bukkit.getRegionScheduler()` for a world and location, `entity.getScheduler()` for entity work (it hops to the entity's owning region), or `Bukkit.getAsyncScheduler()` for off-thread I/O, which is TimeUnit-based rather than ticks.",
        guide: 'Folia · schedulers (CraftScheduler.handle throws) · REMEDIATION.md#folia',
    },
    {
        id: 'folia-sync-teleport',
        title: 'Synchronous teleport, must be teleportAsync on Folia',
        tags: ['folia', 'paper'],
        // `\.teleport\s*\(` does not match `teleportAsync(` (the "Async" sits
        // between "teleport" and the paren), so this flags only the sync call.
        source: /\.\s*teleport\s*\(/,
        why: 'On Folia synchronous teleport throws: ServerPlayer#teleport(TeleportTransition) is `throw new UnsupportedOperationException("Must use teleportAsync while in region threading")`. A cross-region or cross-world destination is not owned by the calling region, so it cannot be moved there synchronously.',
        fix: 'Use `entity.teleportAsync(location[, cause])`, which returns a CompletableFuture<Boolean> and loads the destination on the owning region before moving the entity. Chain follow-up work off the future, re-check `isOnline()` and validity in the callback, and never assume the entity moved on the next line.',
        guide: 'Folia · Entity#teleportAsync (sync teleport throws) · REMEDIATION.md#folia',
    },
    {
        id: 'folia-global-region-scheduler-overuse',
        title: 'Global region scheduler used for per-entity / per-location work',
        tags: ['folia', 'paper'],
        source: /getGlobalRegionScheduler\s*\(\s*\)\s*\.\s*(?:run|runDelayed|runAtFixedRate|execute)\b/,
        why: 'The global region is a single thread shared by the whole server. Routing per-entity, per-location or high-frequency work through getGlobalRegionScheduler() serialises it there while every region waits, which is the exact bottleneck the folia-global-tick-bottleneck trace rule detects as a symptom.',
        fix: 'Scope the work to where it belongs: `entity.getScheduler()` for entity work, `Bukkit.getRegionScheduler().run(plugin, location, …)` for a world position. Reserve the global scheduler for genuinely server-global state with no world or entity context, such as world time, weather or server-wide config.',
        guide: 'Folia · RegionScheduler / EntityScheduler over the global scheduler · REMEDIATION.md#folia',
    },
    // NOTE: a `getOnlinePlayers()`-iteration rule was deliberately dropped. It
    // can't tell a safe .name/uuid read (or a message send) from a cross-region
    // mutation on a single source line, so it fired on tab-completers and cold
    // admin commands. The runtime violation is caught by the trace rule below
    // (TickThread.ensureTickThread) with no false positives.
    {
        id: 'folia-region-ownership-violation',
        title: 'Region thread-ownership check firing (cross-region access)',
        tags: ['folia', 'paper'],
        // Low sample probability, since the check is cheap and usually throws
        // rather than spins, so treat a hit as a best-effort correctness signal.
        trace: /^ca\.spottedleaf\.moonrise\.common\.util\.TickThread#(?:ensureTickThread|isTickThreadFor)$|^io\.papermc\.paper\.threadedregions\.RegionizedServer#ensureGlobalTickThread$/,
        why: "These are Folia's region-ownership gates, the region-threading analog of AsyncCatcher#catchOp. TickThread.ensureTickThread throws when you touch an entity or chunk owned by a different region thread; RegionizedServer.ensureGlobalTickThread guards global-only state such as weather, time and force-loaded chunks. A frame here means code is reaching across region boundaries.",
        fix: 'Move the offending access onto the owning region via the right scheduler before touching the state, RegionScheduler for a location and EntityScheduler for an entity, and hand results back through the scheduler rather than a captured reference. Read the caller above this frame: it captured an entity or location on one region and used it on another.',
        guide: 'Folia · thread ownership (TickThread.ensureTickThread, Moonrise) · REMEDIATION.md#folia',
    },
];
