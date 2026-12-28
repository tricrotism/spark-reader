#!/usr/bin/env node
/**
 * Asserts the analyser recovers the regression planted in test/fixture.ts.
 *
 * These numbers are hand-computed from the fixture, not copied from the tool's
 * output. Otherwise the test would just agree with whatever the code does.
 *
 *   baseline window: each 1 + minimessage 2 + closure self 1 + buildLore self 1 = 5
 *                    of 105 sampled  ->  4.76%
 *   bad window (4):  each 20 + minimessage 30 + closure self 5 + buildLore self 5 = 60
 *                    of 160 sampled  ->  37.5%
 *   delta:           +32.74pp, rolled into ONE finding against buildLore
 *
 * Run: node test/fixture.ts && node test/verify.ts
 */
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { analyse } from '../src/analyze.ts';
import { buildClassifier } from '../src/attribute.ts';
import { splitTime } from '../src/idle.ts';
import { decode } from '../src/decode.ts';
import { analyseHeap } from '../src/heap.ts';
import { buildIndex, loadIndex } from '../src/source.ts';
import { buildModel } from '../src/tree.ts';
import type { Config, SamplerData, HeapData } from '../src/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

async function loadConfig(): Promise<Config> {
    return JSON.parse(await readFile(join(HERE, '..', 'config.json'), 'utf8')) as Config;
}

async function sampler() {
    const buf = await readFile(join(HERE, 'fixture.sparkprofile'));
    const decoded = await decode(buf, 'sampler');
    assert.equal(decoded.type, 'sampler');
    return buildModel(decoded.data as SamplerData);
}

test('rebuilds the flat node pool into a tree', async () => {
    const model = await sampler();
    assert.equal(model.windowCount, 6, 'six one-minute windows');
    assert.equal(model.threads.length, 1);
    assert.equal(model.threads[0]?.nodes.length, 5, 'five nodes in the pool');
    // buildLore -> closure -> {each, minimessage}; ServerLevel#tick is a second root
    assert.equal(model.threads[0]?.roots.length, 2);
});

test('computes self time as own minus children', async () => {
    const model = await sampler();
    // buildLore inclusive 60 in the bad window, its closure child takes 55 -> self 5
    const buildLore = model.frames.get('scripts.shared.utils.CustomMenuUtils#buildLore');
    assert.ok(buildLore, 'buildLore frame exists');
    assert.equal(buildLore.selfByWindow[4], 5);
    assert.equal(buildLore.selfByWindow[0], 1);

    // a leaf's self time is its whole time
    const each = model.frames.get('org.codehaus.groovy.runtime.DefaultGroovyMethods#each');
    assert.equal(each?.selfByWindow[4], 20);
});

test('picks the planted bad window by mspt_max', async () => {
    const model = await sampler();
    const config = await loadConfig();
    const index = await buildIndex(config);
    const analysis = await analyse(model, config, index, { badCount: 1 });

    assert.equal(analysis.split.metric, 'mspt_max');
    assert.equal(analysis.split.bad.length, 1);
    assert.equal(analysis.split.bad[0]?.index, 4, 'window index 4 is the planted spike');
    assert.equal(analysis.split.bad[0]?.stats?.mspt_max, 180);
});

test('rolls every contributing leaf frame into one finding against buildLore', async () => {
    const model = await sampler();
    const config = await loadConfig();
    const index = await buildIndex(config);
    const analysis = await analyse(model, config, index, { badCount: 1 });

    const top = analysis.regressions[0];
    assert.ok(top, 'a regression was reported');
    assert.equal(top.title, 'scripts.shared.utils.CustomMenuUtils.buildLore');

    // hand-computed above, not lifted from the tool's own output
    assert.ok(Math.abs(top.baselineShare - 5 / 105) < 1e-6, `baseline ${top.baselineShare}`);
    assert.ok(Math.abs(top.badShare - 60 / 160) < 1e-6, `bad ${top.badShare}`);
    assert.ok(Math.abs(top.deltaShare - (60 / 160 - 5 / 105)) < 1e-6, `delta ${top.deltaShare}`);

    // the whole point of grouping: buildLore appears once, not once per leaf
    const buildLoreRows = analysis.regressions.filter((h) => h.title.endsWith('CustomMenuUtils.buildLore'));
    assert.equal(buildLoreRows.length, 1, 'buildLore is reported exactly once');
    assert.ok(top.contributors.length >= 3, 'the leaf frames are listed as contributors');
});

test('maps the blamed method back to real source', async () => {
    const model = await sampler();
    const config = await loadConfig();
    const index = await buildIndex(config);
    const analysis = await analyse(model, config, index, { badCount: 1 });

    const top = analysis.regressions[0];
    assert.ok(top, 'a regression was reported');
    assert.ok(top.repoPath?.endsWith('scripts/shared/utils/CustomMenuUtils.groovy'), `repoPath was ${top.repoPath}`);
    assert.ok(top.blame?.viaClosure, 'blamed through a synthetic closure class');
    // owner is the configured codebase name, so this works for any repo
    assert.equal(top.blame?.owner, 'mchub2');
    assert.ok(top.source.length > 0, 'source excerpt was read');
});

test('the index cache survives a run with no codebases and notices a file swapped for an older one', async () => {
    const { mkdtemp, rm, stat, utimes, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const cache = join(process.cwd(), '.cache', 'source-index.json');
    const dir = await mkdtemp(join(tmpdir(), 'spark-index-'));
    try {
        const file = join(dir, 'A.java');
        await writeFile(file, 'package d;\nclass A {}\n');
        await writeFile(join(dir, 'B.java'), 'package d;\nclass B {}\n');
        const config: Config = { rulePacks: 'auto', codebases: [{ name: 'd', path: dir, sourceRoots: ['.'], packages: ['d.'], extensions: ['.java'] }] };
        assert.ok((await loadIndex(config)).has('d.A'));

        const before = await readFile(cache, 'utf8');
        assert.equal((await loadIndex({ ...config, codebases: [] })).size, 0);
        assert.equal(await readFile(cache, 'utf8'), before, 'the cache is untouched');

        await writeFile(file, 'package d;\nclass Renamed {}\n');
        const old = new Date((await stat(join(dir, 'B.java'))).mtimeMs - 60_000);
        await utimes(file, old, old);
        assert.ok((await loadIndex(config)).has('d.Renamed'), 'the older file is indexed again');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('fires the CLAUDE.md rules the trace actually proves', async () => {
    const model = await sampler();
    const config = await loadConfig();
    const index = await buildIndex(config);
    const analysis = await analyse(model, config, index, { badCount: 1 });

    const ids = analysis.regressions[0]?.findings.map((f) => f.rule.id) ?? [];
    assert.ok(ids.includes('groovy-closure-hot-path'), `expected closure rule, got ${ids.join(', ')}`);
    assert.ok(ids.includes('minimessage-per-tick'), `expected minimessage rule, got ${ids.join(', ')}`);
    assert.equal(new Set(ids).size, ids.length, 'no rule is reported twice');
});

test('flags the planted heap suspect', async () => {
    const buf = await readFile(join(HERE, 'fixture.sparkheap'));
    const decoded = await decode(buf, 'heap');
    assert.equal(decoded.type, 'heap');
    const report = analyseHeap(decoded.data as HeapData, buildClassifier(await loadConfig()));

    assert.equal(report.rows.length, 7);
    assert.equal(report.rows[0]?.type, 'byte[]', 'sorted by retained size');

    const closures = report.suspects.find((s) => s.row.type.includes('_buildLore_closure3'));
    assert.ok(closures, '640k retained closures should be flagged');
    assert.match(closures.reason, /addUnloadHook|closures/);

    // ownership survives the array/closure decoration
    assert.ok(report.ours.some((r) => r.type.includes('CustomMenuUtils')));
    assert.ok(report.ours.some((r) => r.type.includes('SpawnedMob')));
});

test('decodes without a content-type hint', async () => {
    const buf = await readFile(join(HERE, 'fixture.sparkprofile'));
    const decoded = await decode(buf, null);
    assert.equal(decoded.type, 'sampler', 'sniffed sampler data with no content-type');
});

test('auto-detects tick threads structurally and by name, excluding idle pools', async () => {
    const { detectTickThreads } = await import('../src/threads.ts');
    const threads = [
        // by tick frame, the fork-agnostic signal
        { name: 'Server thread', children: [{ class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick' }] },
        // by name: a per-world thread whose tick frame we don't pattern-match
        { name: 'Async World Thread - world_nether', children: [{ class_name: 'scripts.foo.Bar', method_name: 'doThing' }] },
        // Folia region thread, by name
        { name: 'Folia Region Scheduler Thread #3', children: [] },
        // idle infrastructure, must be excluded
        { name: 'Netty Epoll Server IO #2', children: [{ class_name: 'libc.so.6', method_name: 'epoll_wait' }] },
        { name: 'Craft Scheduler Thread - 12', children: [{ class_name: 'scripts.foo.Async', method_name: 'run' }] },
        { name: 'C2 CompilerThread0', children: [] },
    ];

    const d = detectTickThreads(threads);
    assert.ok(d.names.has('Server thread'));
    assert.ok(d.names.has('Async World Thread - world_nether'));
    assert.ok(d.names.has('Folia Region Scheduler Thread #3'));
    assert.ok(!d.names.has('Netty Epoll Server IO #2'), 'idle IO thread excluded');
    assert.ok(!d.names.has('Craft Scheduler Thread - 12'), 'async plugin scheduler excluded');
    assert.ok(!d.names.has('C2 CompilerThread0'), 'JIT thread excluded');
    assert.equal(d.byFrame, 1, 'exactly one detected by tick frame');
    assert.equal(d.names.size, 3);
});

test('folia pack auto-detects on regionised-threading frames and flags port hazards', async () => {
    const { FOLIA_RULES } = await import('../src/rules/folia.ts');
    const { detectPacks } = await import('../src/rules/index.ts');
    const { buildModel } = await import('../src/tree.ts');
    const byId = new Map(FOLIA_RULES.map((r) => [r.id, r]));

    // BukkitRunnable is fine on Paper but throws on Folia, so the rule must catch it
    assert.ok(byId.get('folia-legacy-scheduler-unsupported')!.source!.test('new BukkitRunnable().runTaskTimer(this, 1L, 1L)'));
    assert.ok(byId.get('folia-sync-teleport')!.source!.test('p.teleport(loc)'));
    assert.ok(!byId.get('folia-sync-teleport')!.source!.test('p.teleportAsync(loc)'), 'teleportAsync is the correct call, not flagged');
    assert.ok(!byId.get('folia-legacy-scheduler-unsupported')!.source!.test('entity.getScheduler().run(plugin, t -> {}, null)'), 'Folia EntityScheduler is fine');
    assert.ok(byId.get('folia-region-ownership-violation')!.trace!.test('ca.spottedleaf.moonrise.common.util.TickThread#ensureTickThread'));

    // the pack only turns on when io.papermc.paper.threadedregions is present
    const foliaProfile = {
        metadata: { platform_metadata: { name: 'Folia' } },
        time_windows: [1],
        threads: [
            {
                name: 'Folia Region Scheduler Thread #1',
                times: [100],
                children_refs: [0],
                children: [{ class_name: 'io.papermc.paper.threadedregions.TickRegionScheduler$RegionScheduleHandle', method_name: 'runTick', times: [100], children_refs: [] }],
            },
        ],
    } as unknown as SamplerData;
    assert.ok(detectPacks(buildModel(foliaProfile)).includes('folia'), 'folia pack enabled on threadedregions frames');

    // a plain Paper profile must NOT enable the folia pack (BukkitRunnable is fine there)
    const paperProfile = {
        metadata: {},
        time_windows: [1],
        threads: [{ name: 'Server thread', times: [100], children_refs: [0], children: [{ class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick', times: [100], children_refs: [] }] }],
    } as unknown as SamplerData;
    assert.ok(!detectPacks(buildModel(paperProfile)).includes('folia'), 'folia pack stays off on regular Paper');
});

test('static scan reads the codebase and flags anti-patterns, language-gated', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { scanCodebase } = await import('../src/scan.ts');
    const { resolveRules } = await import('../src/rules/index.ts');

    const dir = await mkdtemp(join(tmpdir(), 'spark-scan-'));
    try {
        await mkdir(join(dir, 'src'), { recursive: true });
        await writeFile(join(dir, 'src', 'A.kt'), 'package d\nfun f(p: List<Player>) {\n  val s = p.toList()\n  runCatching { g() }\n}\n');
        await writeFile(join(dir, 'src', 'B.groovy'), 'package d\nclass B {\n  void f(l) { l.each { x -> x } }\n}\n');

        const config: Config = { rulePacks: 'auto', codebases: [{ name: 'd', path: dir, sourceRoots: ['src'], packages: ['d.'], extensions: ['.kt', '.groovy'] }] };
        const report = await scanCodebase(config, resolveRules(['jvm', 'kotlin', 'groovy']), ['jvm', 'kotlin', 'groovy']);

        assert.equal(report.filesScanned, 2);
        const ids = new Set(report.results.map((r) => r.rule.id));
        assert.ok(ids.has('kotlin-defensive-copy-hot'), 'flags .toList() in the .kt file');
        assert.ok(ids.has('kotlin-runcatching-result'), 'flags runCatching in the .kt file');
        assert.ok(ids.has('groovy-closure-hot-path'), 'flags .each{} in the .groovy file');

        // language gating: the groovy .each{} rule must not have matched the .kt file
        const groovyRule = report.results.find((r) => r.rule.id === 'groovy-closure-hot-path')!;
        assert.ok(groovyRule.matches.every((m) => m.repoPath.endsWith('.groovy')), 'groovy rule only matches .groovy files');
        // and the kotlin rule must not have matched the .groovy file
        const ktRule = report.results.find((r) => r.rule.id === 'kotlin-defensive-copy-hot')!;
        assert.ok(ktRule.matches.every((m) => m.repoPath.endsWith('.kt')), 'kotlin rule only matches .kt files');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('scan suppresses via spark-reader:ignore and respects source precision', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { scanCodebase } = await import('../src/scan.ts');
    const { resolveRules } = await import('../src/rules/index.ts');

    const dir = await mkdtemp(join(tmpdir(), 'spark-sup-'));
    try {
        await mkdir(join(dir, 'src'), { recursive: true });
        await writeFile(
            join(dir, 'src', 'C.kt'),
            [
                'package d',
                'fun a(uuid: UUID) { val n = Bukkit.getOfflinePlayer(uuid).name }', // safe UUID overload, must NOT flag
                'fun b() { Bukkit.getOfflinePlayer("Notch") }', // real blocking name lookup, must flag
                '// spark-reader:ignore player-name-lookup',
                'fun c() { Bukkit.getOfflinePlayer("Herobrine") }', // silenced by the comment above
            ].join('\n'),
        );
        const config: Config = { rulePacks: 'auto', codebases: [{ name: 'd', path: dir, sourceRoots: ['src'], packages: [], extensions: ['.kt'] }] };
        const report = await scanCodebase(config, resolveRules(['paper']), ['paper']);

        const pn = report.results.find((r) => r.rule.id === 'player-name-lookup');
        assert.ok(pn, 'the real blocking lookup is flagged');
        // exactly one match: line 3 (the "Notch" literal); NOT the uuid overload, NOT the silenced line
        assert.equal(pn.totalMatches, 1, 'uuid overload and ignored line are both excluded');
        assert.ok(pn.matches[0]!.text.includes('Notch'));
        assert.equal(report.suppressed, 1, 'one match silenced by spark-reader:ignore');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('allocation mode attributes JVM alloc-stub bytes up to the owning method', async () => {
    const { analyseAllocations } = await import('../src/alloc.ts');
    const { buildClassifier } = await import('../src/attribute.ts');
    const { buildModel } = await import('../src/tree.ts');

    // A synthetic ALLOCATION profile: app.Foo#bar -> ArrayList.add -> the JVM
    // allocation stub, which carries ALL the bytes (that's how alloc profiles
    // sample). The stub is a child of jdk code which is a child of our method.
    const raw = {
        metadata: { sampler_mode: 'ALLOCATION', platform_metadata: { name: 'Test' } },
        time_windows: [1],
        time_window_statistics: { '1': { ticks: 10 } },
        threads: [
            {
                name: 'Server thread',
                times: [1000],
                children_refs: [0],
                children: [
                    { class_name: 'app.Foo', method_name: 'bar', line_number: 42, times: [1000], children_refs: [1] },
                    { class_name: 'java.util.ArrayList', method_name: 'add', times: [1000], children_refs: [2] },
                    { class_name: 'libjvm.so', method_name: 'InstanceKlass::allocate_instance', times: [1000], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    const model = buildModel(raw);
    assert.equal(model.mode, 'ALLOCATION');
    const config: Config = { rulePacks: 'auto', codebases: [{ name: 'app', path: '/x', sourceRoots: ['.'], packages: ['app.'], extensions: ['.kt'] }] };
    const classifier = buildClassifier(config, {});
    const report = await analyseAllocations(model, config, new Map(), classifier, [], ['jvm'], {});

    assert.equal(report.totalBytes, 1000, 'all sampled bytes counted once');
    // the 1000 bytes on the JVM stub must roll up to app.Foo#bar, NOT stay on the stub
    assert.equal(report.sites.length, 1, 'one owned allocation site');
    const site = report.sites[0]!;
    assert.equal(site.key, 'app.Foo#bar');
    assert.equal(site.bytes, 1000);
    assert.equal(site.bytesPerTick, 100, '1000 bytes / 10 ticks');
    assert.equal(site.via[0]?.frame, 'java.util.ArrayList.add', 'via = what our method called to allocate');
    // owner overview attributes it to our codebase, not to native/jdk
    assert.equal(report.oursShare, 1);
    assert.equal(report.ownerBytes[0]?.owner, 'app');

    // when NO configured codebase matches, fall back to best-effort: blame the
    // nearest application frame (here app.Foo, classified 'other') rather than
    // giving up. Vendored/JDK plumbing is walked through, not blamed.
    const noMatch: Config = { rulePacks: 'auto', codebases: [{ name: 'zzz', path: '/x', sourceRoots: ['.'], packages: ['zzz.'], extensions: ['.kt'] }] };
    const be = await analyseAllocations(model, noMatch, new Map(), buildClassifier(noMatch, {}), [], ['jvm'], {});
    assert.equal(be.attribution, 'best-effort');
    assert.equal(be.sites[0]?.key, 'app.Foo#bar', 'best-effort blames the app frame, not java.util.ArrayList or the JVM stub');
    assert.equal(be.sites[0]?.bytes, 1000);
});

test('kotlin pack fires on real JDK 25 coroutine/reflection frames', async () => {
    const { KOTLIN_RULES } = await import('../src/rules/kotlin.ts');
    const byId = new Map(KOTLIN_RULES.map((r) => [r.id, r]));
    // frames lifted verbatim from a real JDK 25 spark dump (UniverseSpigot
    // 1.21.11, kotlinx-coroutines), each paired with the rule that must catch it.
    const expect: Array<[string, string]> = [
        ['kotlin-runblocking-on-tick', 'kotlinx.coroutines.BuildersKt__Builders_concurrentKt#runBlockingK'],
        ['kotlin-coroutine-launch-hot', 'kotlinx.coroutines.BuildersKt__Builders_commonKt#launch'],
        ['kotlin-coroutine-launch-hot', 'kotlinx.coroutines.AbstractCoroutine#start'],
        ['kotlin-coroutine-context-fold', 'kotlin.coroutines.CombinedContext#fold'],
        ['kotlin-coroutine-resume-hot', 'kotlin.coroutines.jvm.internal.BaseContinuationImpl#resumeWith'],
        ['kotlin-flow-collect-hot', 'kotlinx.coroutines.flow.SharedFlowImpl#tryEmit'],
        ['kotlin-sequence-iteration-hot', 'kotlin.sequences.TransformingSequence$iterator$1#next'],
        ['kotlin-sequence-terminal-copy', 'kotlin.sequences.SequencesKt___SequencesKt#toList'],
        ['kotlin-defensive-copy-hot', 'kotlin.collections.CollectionsKt___CollectionsKt#toMutableList'],
        ['kotlin-reflection-hot', 'kotlin.reflect.jvm.internal.CachesKt#getOrCreateKotlinClass'],
        ['kotlin-reflection-hot', 'kotlin.reflect.full.KClassifiers#createType'],
        ['kotlin-lazy-getvalue', 'kotlin.SynchronizedLazyImpl#getValue'],
        ['kotlin-base64-codec-hot', 'kotlin.io.encoding.Base64#decodeImpl'],
    ];
    for (const [id, frame] of expect) {
        const rule = byId.get(id);
        assert.ok(rule, `rule ${id} exists`);
        assert.ok(rule.trace, `rule ${id} has a trace signal`);
        assert.ok(rule.trace.test(frame), `${id} should match real frame "${frame}"`);
    }

    // the inline eager operators must NOT be matched, since they're never frames.
    // This guards against the fake-rigor rule the pack deliberately avoids.
    const noMatch = ['kotlin.collections.CollectionsKt___CollectionsKt#map', 'kotlin.jvm.internal.Intrinsics#checkNotNullParameter'];
    for (const frame of noMatch) {
        for (const r of KOTLIN_RULES) {
            if (r.trace) assert.ok(!r.trace.test(frame), `no rule should match inlined/negligible frame "${frame}" (matched ${r.id})`);
        }
    }
});

/**
 * Numbers below are lifted from two real UniverseSpigot profiles (spark codes
 * WPZTdaTKIy and tUaoMsDVog), not invented. The pair is the point: the same
 * server, same flags, same JDK, one stuttering and one healthy. The GC verdict
 * must fire on the first and stay silent on the second.
 */
const AIKAR_30G =
    '-Xms30G -Xmx30G -XX:+UseG1GC -XX:MaxGCPauseMillis=200 -XX:+AlwaysPreTouch ' +
    '-XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M ' +
    '-XX:SurvivorRatio=32 -XX:MaxTenuringThreshold=1 -XX:-UseBiasedLocking';

function metadataFrom(o: {
    uptime: number;
    youngTotal: number;
    youngAvg: number;
    youngFreq: number;
    recentYoungAvg: number;
    msptMean: number;
    msptP95: number;
    msptMax: number;
    /** Bytes live in the heap. Defaults to the busy profile's 23.7GB. */
    heapUsed?: number;
}) {
    return {
        sampler_engine: 'ASYNC' as const,
        system_statistics: {
            uptime: o.uptime,
            os: { name: 'Ubuntu 26.04 LTS', arch: 'amd64' },
            cpu: { threads: 32, model_name: 'AMD Ryzen 9 5950X 16-Core Processor', process_usage: { last1m: 0.072 } },
            java: { vendor: 'Eclipse Adoptium', version: '25.0.4', vendor_version: 'Temurin-25.0.4+7', vm_args: AIKAR_30G },
            gc: {
                'G1 Young Generation': { total: o.youngTotal, avg_time: o.youngAvg, avg_frequency: o.youngFreq },
            },
        },
        platform_statistics: {
            player_count: 124,
            memory: { heap: { used: o.heapUsed ?? 23_700_000_000, committed: 32_212_254_720, max: 32_212_254_720 } },
            gc: { 'G1 Young Generation': { total: 18, avg_time: o.recentYoungAvg, avg_frequency: 4_773_272 } },
            mspt: {
                last5m: { mean: o.msptMean, median: o.msptMean, percentile95: o.msptP95, max: o.msptMax, min: 8 },
                game_max_ideal_mspt: 50,
            },
        },
    };
}

test('runtime section names a GC pause the frame list cannot show', async () => {
    const { describeEnvironment, parseVmArgs, parseSize } = await import('../src/environment.ts');

    // flags: value form, boolean +/- form, and heap sizes
    const flags = parseVmArgs(AIKAR_30G);
    assert.equal(flags['Xmx'], '30G');
    assert.equal(flags['G1MaxNewSizePercent'], '40');
    assert.equal(flags['UseG1GC'], 'true');
    assert.equal(flags['UseBiasedLocking'], 'false');
    assert.equal(parseSize('30G'), 30 * 1024 ** 3);
    assert.equal(parseSize('8M'), 8 * 1024 ** 2);
    assert.equal(parseSize('not-a-size'), null);

    // the stuttering profile: 107ms mean pause, p95 tick 16.5ms, worst 194ms
    const bad = describeEnvironment(
        metadataFrom({
            uptime: 85_985_182,
            youngTotal: 3919,
            youngAvg: 72.5,
            youngFreq: 21_868,
            recentYoungAvg: 107.2,
            msptMean: 12.8,
            msptP95: 16.5,
            msptMax: 194.5,
        }),
        { hasNativeSymbols: true, engine: 'ASYNC' },
    );
    assert.ok(bad, 'environment derived');
    const badIds = bad.findings.map((f) => f.id);
    assert.ok(badIds.includes('gc-pause-dominates-mspt'), `expected the GC verdict, got ${badIds.join(', ')}`);
    assert.equal(bad.findings.find((f) => f.id === 'gc-pause-dominates-mspt')?.level, 'high');

    // 3919 * 21868 lands within 20% of uptime, so the interval is trustworthy
    assert.equal(bad.gc[0]?.everyMs, 21_868, 'reconciled interval is reported');
    assert.equal(bad.gc[0]?.avgTimeMs, 72.5, 'lifetime mean comes from system_statistics');
    assert.equal(bad.gc[0]?.recentAvgTimeMs, 107.2, 'window mean comes from platform_statistics');

    // 30G at G1MaxNewSizePercent=40 is a 12GB young gen; 30G/8M is 3840 regions
    assert.ok(badIds.includes('young-gen-oversized'), 'flags checked against the heap size');
    assert.ok(badIds.includes('g1-region-count'), 'region count checked against the heap size');
    assert.match(bad.findings.find((f) => f.id === 'young-gen-oversized')!.title, /12\.0GB/);
    assert.match(bad.findings.find((f) => f.id === 'g1-region-count')!.title, /3,840/);

    // the healthy profile: same flags, 27ms pause, worst tick 71ms on a 50ms budget.
    // The config notes still hold, but nothing is hurting, so no verdict.
    const good = describeEnvironment(
        metadataFrom({
            uptime: 66_218_307,
            youngTotal: 1344,
            youngAvg: 27.0,
            youngFreq: 49_242,
            recentYoungAvg: 28.2,
            msptMean: 7.2,
            msptP95: 10.7,
            msptMax: 70.7,
        }),
        { hasNativeSymbols: true, engine: 'ASYNC' },
    );
    const goodIds = good!.findings.map((f) => f.id);
    assert.ok(!goodIds.includes('gc-pause-dominates-mspt'), `verdict must stay silent, got ${goodIds.join(', ')}`);
    assert.ok(goodIds.includes('young-gen-oversized'), 'the flag note is true regardless of symptoms');
});

test('runtime section refuses an interval that does not reconcile with uptime', async () => {
    const { describeEnvironment } = await import('../src/environment.ts');

    // avg_frequency is milliseconds and both sources derive it as uptime/total,
    // so total*frequency is the check. Reading the unit as microseconds turns a
    // 22-second interval into an 80-minute one, which is how this got caught.
    const env = describeEnvironment(
        metadataFrom({
            uptime: 85_985_182,
            youngTotal: 3919,
            youngAvg: 72.5,
            youngFreq: 21, // 3919 * 21 is nowhere near uptime
            recentYoungAvg: 107.2,
            msptMean: 12.8,
            msptP95: 16.5,
            msptMax: 194.5,
        }),
        { hasNativeSymbols: true, engine: 'ASYNC' },
    );
    assert.equal(env?.gc[0]?.everyMs, null, 'an interval that does not reconcile is withheld, not guessed');
    assert.equal(env?.gc[0]?.avgTimeMs, 72.5, 'the pause mean is still reported');
});

test('runtime section says when the native rules cannot fire at all', async () => {
    const { describeEnvironment } = await import('../src/environment.ts');
    const base = metadataFrom({
        uptime: 85_985_182,
        youngTotal: 3919,
        youngAvg: 72.5,
        youngFreq: 21_868,
        recentYoungAvg: 72.5,
        msptMean: 12.8,
        msptP95: 16.5,
        msptMax: 20,
    });

    const javaEngine = describeEnvironment({ ...base, sampler_engine: 'JAVA' }, { hasNativeSymbols: false, engine: 'JAVA' });
    assert.ok(javaEngine!.findings.some((f) => f.id === 'async-engine-unavailable'));

    const windows = {
        ...base,
        system_statistics: { ...base.system_statistics, os: { name: 'Windows Server 2022', arch: 'amd64' } },
    };
    const win = describeEnvironment(windows, { hasNativeSymbols: false, engine: 'ASYNC' });
    assert.ok(win!.findings.some((f) => f.id === 'async-engine-unavailable'));

    // Linux + async + no resolved symbols is the stripped-JDK case, which is a
    // different message: the engine works, the build has no symbols.
    const stripped = describeEnvironment(base, { hasNativeSymbols: false, engine: 'ASYNC' });
    assert.ok(stripped!.findings.some((f) => f.id === 'native-symbols-unresolved'));
    assert.ok(!stripped!.findings.some((f) => f.id === 'async-engine-unavailable'));

    // and with symbols present, neither fires
    const fine = describeEnvironment(base, { hasNativeSymbols: true, engine: 'ASYNC' });
    assert.ok(!fine!.findings.some((f) => f.id.startsWith('native-') || f.id.startsWith('async-')));
});

test('a profile without statistics degrades to no runtime section', async () => {
    const { describeEnvironment } = await import('../src/environment.ts');
    assert.equal(describeEnvironment({}, { hasNativeSymbols: false, engine: 'ASYNC' }), null);
});

test('flag recommendations rewrite the real command line without touching unrelated args', async () => {
    const { applyEdits, javaMajor } = await import('../src/flags.ts');

    assert.equal(javaMajor('25.0.4'), 25);
    assert.equal(javaMajor('21'), 21);
    assert.equal(javaMajor('1.8.0_452'), 8, 'legacy 1.x version scheme');
    assert.equal(javaMajor('garbage'), null);

    const line = '-Xms8G -Xmx8G --add-opens=java.base/java.net=ALL-UNNAMED -XX:+UseG1GC -XX:MaxGCPauseMillis=200 -XX:G1NewSizePercent=30 -Dfile.encoding=UTF-8';
    const out = applyEdits(line, [
        { kind: 'set', name: 'MaxGCPauseMillis', value: '50' },
        { kind: 'drop', name: 'G1NewSizePercent' },
        { kind: 'add', token: '-XX:+AlwaysPreTouch' },
        { kind: 'set', name: 'Xms', value: '8G' },
    ]);

    // a replaced flag keeps its position so the reader can diff against what they run
    assert.equal(out.indexOf('-XX:MaxGCPauseMillis=50'), 4, 'value replaced in place');
    assert.ok(!out.includes('-XX:MaxGCPauseMillis=200'));
    assert.ok(!out.some((t) => t.startsWith('-XX:G1NewSizePercent')), 'dropped flag is gone');
    assert.ok(out.includes('-XX:+AlwaysPreTouch'), 'added flag appended');
    // everything with nothing to do with GC survives untouched
    assert.ok(out.includes('--add-opens=java.base/java.net=ALL-UNNAMED'));
    assert.ok(out.includes('-Dfile.encoding=UTF-8'));
    assert.ok(out.includes('-XX:+UseG1GC'));

    // a set for a flag that isn't present is appended rather than dropped silently
    const added = applyEdits('-Xmx4G', [{ kind: 'set', name: 'MaxGCPauseMillis', value: '50' }]);
    assert.ok(added.includes('-XX:MaxGCPauseMillis=50'));
});

/**
 * G1's own ergonomic ladder and the dead-flag table, verified against HotSpot at
 * the jdk-21-ga / jdk-24-ga / jdk-25-ga tags and by running those JVMs. These are
 * the numbers a recommender must not get wrong, because "change this flag" is
 * only useful if the default it is being compared against is real.
 */
test('region sizing matches G1 ergonomics rather than a rule of thumb', async () => {
    const { ergonomicRegionSize } = await import('../src/flags.ts');
    const M = 1024 ** 2;
    const G = 1024 ** 3;

    // measured with -XX:+PrintFlagsFinal on 21, 24 and 25; identical on all three
    assert.equal(ergonomicRegionSize(2 * G), 1 * M);
    assert.equal(ergonomicRegionSize(4 * G), 2 * M);
    assert.equal(ergonomicRegionSize(30 * G), 16 * M, '30G is the case in the real profiles');
    assert.equal(ergonomicRegionSize(64 * G), 32 * M);
    assert.equal(ergonomicRegionSize(128 * G), 32 * M, 'the 32M ergonomic cap binds above ~64G');
    assert.equal(Math.round((30 * G) / ergonomicRegionSize(30 * G)), 1920);
});

test('flags HotSpot no longer honours are reported per JDK version', async () => {
    const { describeEnvironment } = await import('../src/environment.ts');
    const { recommendFlags } = await import('../src/flags.ts');

    const on = (version: string, vmArgs: string) =>
        recommendFlags({
            env: describeEnvironment(
                {
                    sampler_engine: 'ASYNC',
                    system_statistics: { uptime: 86_400_000, java: { version, vm_args: vmArgs } },
                    platform_statistics: {},
                },
                { hasNativeSymbols: true, engine: 'ASYNC' },
            )!,
            gcShareOfActive: null,
        }).changes.map((c) => c.id);

    // ZGenerational: a real product flag on 21, obsoleted by JEP 490 in 24
    assert.ok(!on('21.0.5', '-XX:+UseZGC -XX:+ZGenerational').includes('dead-flag-ZGenerational'));
    assert.ok(on('24.0.2', '-XX:+UseZGC -XX:+ZGenerational').includes('dead-flag-ZGenerational'));
    assert.ok(on('25.0.4', '-XX:+UseZGC -XX:+ZGenerational').includes('dead-flag-ZGenerational'));
    // the negative form is the dangerous one: silently ignored, not a downgrade
    assert.ok(on('25.0.4', '-XX:+UseZGC -XX:-ZGenerational').includes('dead-flag-ZGenerational'));

    // expired in 19, so it only appears at all when flag errors are suppressed
    assert.ok(on('25.0.4', '-XX:+IgnoreUnrecognizedVMOptions -XX:+UseBiasedLocking').includes('dead-flag-UseBiasedLocking'));
    assert.ok(on('25.0.4', '-XX:+IgnoreUnrecognizedVMOptions').includes('unrecognized-options-ignored'));

    // and a line with none of them says nothing about any of them
    const clean = on('25.0.4', '-Xms8G -Xmx8G -XX:+UseG1GC -XX:MaxGCPauseMillis=50 -XX:+AlwaysPreTouch');
    assert.ok(!clean.some((id) => id.startsWith('dead-flag-') || id === 'unrecognized-options-ignored'));

    // G1RSetUpdatingPauseTimePercent is ACTIVE on 21-25 and must NOT be flagged.
    // It was on the suspect list until the source said otherwise.
    assert.ok(!on('25.0.4', '-XX:G1RSetUpdatingPauseTimePercent=5').some((id) => id.startsWith('dead-flag-')));
});

test('flag recommendations follow the evidence, and say so when there is none', async () => {
    const { describeEnvironment } = await import('../src/environment.ts');
    const { recommendFlags } = await import('../src/flags.ts');

    const envOf = (o: Parameters<typeof metadataFrom>[0]) =>
        describeEnvironment(metadataFrom(o), { hasNativeSymbols: true, engine: 'ASYNC' })!;

    // the stuttering server: pause past budget, so the target change is a 'change'
    const bad = recommendFlags({
        env: envOf({
            uptime: 85_985_182, youngTotal: 3919, youngAvg: 72.5, youngFreq: 21_868,
            recentYoungAvg: 107.2, msptMean: 12.8, msptP95: 16.5, msptMax: 194.5,
        }),
        gcShareOfActive: 0.071,
    });
    const byId = new Map(bad.changes.map((c) => [c.id, c]));
    assert.equal(byId.get('pause-target-above-tick-budget')?.level, 'change', 'pause past budget is live');
    assert.ok(byId.has('young-gen-pinned-large'));
    // G1 would pick 16M for a 30G heap by itself, so the fix is to stop overriding
    // it rather than to hand-tune a second number that has to track the heap
    assert.ok(byId.has('region-size-override-worse-than-default'));
    assert.match(byId.get('region-size-override-worse-than-default')!.edit, /^drop -XX:G1HeapRegionSize=8M$/);
    assert.match(byId.get('region-size-override-worse-than-default')!.why, /16M and 1,920 regions/);
    assert.equal(bad.jdkMajor, 25);

    // the recommended line carries the changes and drops the pins
    const rec = bad.recommended.join(' ');
    assert.match(rec, /-XX:MaxGCPauseMillis=50\b/);
    assert.ok(!/G1HeapRegionSize/.test(rec), 'the override is removed so ergonomics picks 16M');
    assert.ok(!/G1NewSizePercent|G1MaxNewSizePercent/.test(rec), 'young-gen pins removed from the line');

    // the healthy server: same flags, pause inside budget, so it drops to 'consider'
    const good = recommendFlags({
        env: envOf({
            uptime: 66_218_307, youngTotal: 1344, youngAvg: 27, youngFreq: 49_242,
            recentYoungAvg: 28.2, msptMean: 7.2, msptP95: 10.7, msptMax: 70.7,
            heapUsed: 15_800_000_000,
        }),
        gcShareOfActive: 0.018,
    });
    assert.equal(
        good.changes.find((c) => c.id === 'pause-target-above-tick-budget')?.level,
        'consider',
        'a target above budget that is not yet biting is latent, not live',
    );

    // heap occupancy is one sample of a value that moves with load, so the
    // suggestion is shown but must never be silently folded into a paste-able line
    const heapChange = good.changes.find((c) => c.id === 'heap-above-live-set');
    assert.ok(heapChange, 'a 49% occupied heap is worth raising');
    assert.equal(heapChange.applied, false, 'a one-sample heap resize is never auto-applied');
    assert.match(good.recommended.join(' '), /-Xmx30G\b/, 'the running heap size is left alone in the line');

    // a already-sane line on a small heap should produce no GC-sizing advice at all
    const tidy = recommendFlags({
        env: describeEnvironment(
            {
                sampler_engine: 'ASYNC',
                system_statistics: {
                    uptime: 3_600_000,
                    java: { version: '21.0.5', vm_args: '-Xms8G -Xmx8G -XX:+UseG1GC -XX:MaxGCPauseMillis=50 -XX:+AlwaysPreTouch' },
                },
                platform_statistics: {
                    memory: { heap: { used: 6_000_000_000, committed: 8_589_934_592, max: 8_589_934_592 } },
                    mspt: { last5m: { mean: 8, median: 7, percentile95: 12, max: 30 }, game_max_ideal_mspt: 50 },
                },
            },
            { hasNativeSymbols: true, engine: 'ASYNC' },
        )!,
        gcShareOfActive: 0.01,
    });
    assert.equal(tidy.changes.length, 0, `a sane line should yield nothing, got ${tidy.changes.map((c) => c.id).join(', ')}`);

    // a JVM 24 minutes old has not filled its heap, so occupancy says nothing yet.
    // Taken from a real profile where the server had restarted mid-session.
    const fresh = recommendFlags({
        env: envOf({
            uptime: 1_440_000, youngTotal: 126, youngAvg: 70.4, youngFreq: 10_566,
            recentYoungAvg: 120, msptMean: 11.5, msptP95: 14.8, msptMax: 189,
            heapUsed: 11_144_265_728,
        }),
        gcShareOfActive: 0.0575,
    });
    assert.ok(
        !fresh.changes.some((c) => c.id === 'heap-above-live-set'),
        'a 24-minute-old JVM has not filled its heap, so occupancy proves nothing',
    );
    assert.ok(
        fresh.changes.some((c) => c.id === 'pause-target-above-tick-budget'),
        'GC pause evidence is still valid on a young JVM',
    );

    // no vm_args means no basis for any of this, and it must say so rather than guess
    const blind = recommendFlags({
        env: describeEnvironment(
            { sampler_engine: 'ASYNC', system_statistics: { uptime: 1000 }, platform_statistics: { player_count: 5 } },
            { hasNativeSymbols: true, engine: 'ASYNC' },
        )!,
        gcShareOfActive: null,
    });
    assert.equal(blind.blind, true);
    assert.equal(blind.recommended.length, 0);
    assert.equal(blind.changes.length, 0, 'nothing is recommended without knowing the flags');
});

test('a single-window profile withholds the regression section instead of inventing deltas', async () => {
    const { renderSampler } = await import('../src/report.ts');

    // An on-demand /spark profiler run is one window. Every frame in it is
    // "new" against an empty baseline, which used to print as 0% -> X%.
    const onDemand = {
        metadata: {},
        time_windows: [1],
        time_window_statistics: { 1: { ticks: 1200, tps: 20, mspt_max: 56, players: 93, start_time: 1_700_000_000_000 } },
        threads: [
            {
                name: 'Server thread',
                times: [100],
                children_refs: [0],
                children: [
                    {
                        class_name: 'net.minecraft.server.level.ServerLevel',
                        method_name: 'tick',
                        times: [100],
                        children_refs: [1],
                        children: [
                            { class_name: 'java.util.ArrayList', method_name: 'contains', times: [60], children_refs: [] },
                        ],
                    },
                ],
            },
        ],
    } as unknown as SamplerData;

    const config: Config = { rulePacks: 'auto', codebases: [] };
    const model = buildModel(onDemand);
    const analysis = await analyse(model, config, await buildIndex(config), {});

    assert.equal(analysis.split.baseline.length, 0, 'one window leaves no baseline');
    assert.equal(analysis.regressions.length, 0, 'nothing can be shown to have grown');
    assert.ok(analysis.hot.length > 0, 'the flat ranking still works');

    const text = renderSampler(analysis, buildClassifier(config), {});
    assert.match(text, /Regressions: withheld/);
    assert.ok(!/\(0% → /.test(text), 'no frame is reported as growth from zero');
    assert.match(text, /the only window · nothing to rank it against/);
});

test('a multi-window profile still reports real regressions', async () => {
    const { renderSampler } = await import('../src/report.ts');
    const config = await loadConfig();
    const analysis = await analyse(await sampler(), config, await buildIndex(config), { badCount: 1 });

    assert.ok(analysis.split.baseline.length > 0, 'the fixture has quieter windows to diff against');
    assert.ok(analysis.regressions.length > 0, 'the planted regression is still found');

    const text = renderSampler(analysis, buildClassifier(config), {});
    assert.match(text, /Regressions: what grew when the server got worse/);
    assert.ok(!/Regressions: withheld/.test(text));
});

/**
 * A shared hot leaf must be split across the call paths that ran it.
 *
 * Planted below, hand-computed:
 *   ConcurrentHashMap#get runs 10 under our Cache#read on "Server thread"
 *   and 190 under NMS on "Netty Epoll IO". Self time is 10 and 190.
 *
 * The bug this locks out aggregated the frame globally (200), picked the single
 * heaviest node, and charged the whole 200 to whichever method sat above it,
 * with a thread list taken from the global frame. On a real profile that
 * over-reported one plugin's cache read by ~9x and named threads it never ran on.
 */
test('a hot leaf shared by several callers is split per caller, not blamed wholesale', async () => {
    const { attributeFrames } = await import('../src/blame.ts');

    const shared = {
        metadata: {},
        time_windows: [1],
        threads: [
            {
                name: 'Server thread',
                times: [10],
                children_refs: [0],
                children: [
                    {
                        class_name: 'com.example.plugin.Cache',
                        method_name: 'read',
                        line_number: 42,
                        times: [10],
                        children_refs: [1],
                    },
                    { class_name: 'java.util.concurrent.ConcurrentHashMap', method_name: 'get', times: [10], children_refs: [] },
                ],
            },
            {
                name: 'Netty Epoll IO',
                times: [190],
                children_refs: [0],
                children: [
                    {
                        class_name: 'net.minecraft.network.Connection',
                        method_name: 'doSendPacket',
                        times: [190],
                        children_refs: [1],
                    },
                    { class_name: 'java.util.concurrent.ConcurrentHashMap', method_name: 'get', times: [190], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    const config: Config = {
        rulePacks: 'auto',
        codebases: [{ name: 'mine', path: '.', sourceRoots: [], packages: ['com.example.plugin.'], extensions: ['.java'] }],
    };
    const model = buildModel(shared);
    const frames = attributeFrames(model, buildClassifier(config, model.classSources));

    const mapGets = frames.filter((f) => f.methodName === 'get' && f.className.endsWith('ConcurrentHashMap'));
    assert.equal(mapGets.length, 2, 'one bucket per calling method, not one global bucket');

    const blamed = mapGets.find((f) => f.blame?.className === 'com.example.plugin.Cache');
    assert.ok(blamed, 'the call under our code is blamed to our method');
    assert.equal(blamed.selfTotal, 10, 'our method is charged only the 10 it actually ran');
    assert.deepEqual([...blamed.threads], ['Server thread'], 'and only on the thread it ran on');

    const platform = mapGets.find((f) => f.blame === null);
    assert.ok(platform, 'the call under NMS stays unblamed');
    assert.equal(platform.selfTotal, 190);
    assert.ok(!platform.threads.has('Server thread'));
});

/**
 * Two attribution rules that only matter together:
 *   - time inside the JDK belongs to whoever called it, so a plugin whose whole
 *     cost is a hot map still appears
 *   - spark's class_sources is widened to the package prefix, because it only
 *     names the classes it resolved, but never into a shaded common library
 */
test('called time is charged to the caller, and class sources widen without claiming shaded libs', async () => {
    const { ownerSelfTime } = await import('../src/blame.ts');

    const data = {
        metadata: {},
        time_windows: [1],
        // spark named ONE Leaderboard class, and not the one that runs hot
        class_sources: {
            'me.vendor.board.storage.SqlStore': 'Leaderboard',
            'it.unimi.dsi.fastutil.objects.Object2IntOpenHashMap': 'Leaderboard',
        },
        threads: [
            {
                name: 'Craft Scheduler Thread',
                times: [100],
                children_refs: [0],
                children: [
                    { class_name: 'me.vendor.board.agent.UpdateAgent$2', method_name: 'run', times: [100], children_refs: [1] },
                    { class_name: 'java.util.concurrent.ConcurrentHashMap$EntryIterator', method_name: 'next', times: [100], children_refs: [] },
                ],
            },
            {
                name: 'Server thread',
                times: [40],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick', times: [40], children_refs: [1] },
                    { class_name: 'it.unimi.dsi.fastutil.objects.Object2IntOpenHashMap', method_name: 'getInt', times: [40], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    const config: Config = { rulePacks: 'auto', codebases: [] };
    const model = buildModel(data);
    const shares = ownerSelfTime(model, buildClassifier(config, model.classSources));

    assert.equal(
        shares.get('plugin:Leaderboard'),
        100,
        'UpdateAgent$2 is not in class_sources, but me.vendor.board is unambiguous, and the JDK time it drove is its own',
    );
    assert.equal(
        shares.get('minecraft'),
        40,
        'fastutil under NMS belongs to NMS; the plugin that happened to load fastutil is not responsible for it',
    );
    assert.equal(shares.get('jdk'), undefined, 'no JDK frame is left standing on its own');
});

test('active time is reported per thread, with parked threads excluded', async () => {
    const { activeByThread } = await import('../src/idle.ts');

    const data = {
        metadata: {},
        time_windows: [1],
        threads: [
            {
                name: 'Server thread',
                times: [100],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecraft.server.MinecraftServer', method_name: 'runServer', times: [100], children_refs: [1, 2] },
                    { class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick', times: [30], children_refs: [] },
                    { class_name: 'java.util.concurrent.locks.LockSupport', method_name: 'parkNanos', times: [70], children_refs: [] },
                ],
            },
            {
                name: 'idle-pool',
                times: [500],
                children_refs: [0],
                children: [{ class_name: 'jdk.internal.misc.Unsafe', method_name: 'park', times: [500], children_refs: [] }],
            },
        ],
    } as unknown as SamplerData;

    const rows = activeByThread(buildModel(data));
    assert.deepEqual(
        rows.map((r) => [r.name, r.total, r.active]),
        [
            ['Server thread', 100, 30],
            ['idle-pool', 500, 0],
        ],
        'a thread parked all minute cost nothing, however much of the sample it is',
    );
});

test('a blocking read is idle under the console and work under a region file', async () => {
    const { activeByThread } = await import('../src/idle.ts');

    const data = {
        metadata: {},
        time_windows: [1],
        threads: [
            {
                name: 'Server console handler',
                times: [280],
                children_refs: [0],
                children: [
                    { class_name: 'org.jline.keymap.BindingReader', method_name: 'readCharacter', times: [280], children_refs: [1] },
                    { class_name: 'org.jline.terminal.impl.AbstractPty$PtyInputStream', method_name: 'read', times: [280], children_refs: [2] },
                    { class_name: 'libc.so.6', method_name: 'read', times: [280], children_refs: [] },
                ],
            },
            {
                name: 'RegionFile I/O Thread',
                times: [40],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecraft.world.level.chunk.storage.RegionFile', method_name: 'getChunkDataInputStream', times: [40], children_refs: [1] },
                    { class_name: 'libc.so.6', method_name: 'read', times: [40], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    const model = buildModel(data);
    assert.deepEqual(
        activeByThread(model).map((r) => [r.name, r.total, r.active]),
        [
            ['RegionFile I/O Thread', 40, 40],
            ['Server console handler', 280, 0],
        ],
        'the console thread waits on a human and costs nothing; the same libc leaf under a region file is a real stall',
    );

    assert.equal(
        model.frames.get('libc.so.6#read')?.selfTotal,
        40,
        'only the real read survives into the frame table, so it cannot rank as the hottest frame on the server',
    );
});

test('stdin without jline and a blocking UDP receive are idle', async () => {
    const { activeByThread } = await import('../src/idle.ts');

    const data = {
        metadata: {},
        time_windows: [1],
        threads: [
            {
                name: 'Server console handler',
                times: [300],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecrell.terminalconsole.SimpleTerminalConsole', method_name: 'readCommands', times: [300], children_refs: [1] },
                    { class_name: 'java.io.BufferedReader', method_name: 'readLine', times: [300], children_refs: [2] },
                    { class_name: 'java.lang.System$In', method_name: 'read', times: [300], children_refs: [3] },
                    { class_name: 'java.io.FileInputStream', method_name: 'readBytes', times: [300], children_refs: [4] },
                    { class_name: 'libc.so.6', method_name: 'read', times: [300], children_refs: [] },
                ],
            },
            {
                name: 'VoiceChatServerThread',
                times: [300],
                children_refs: [0],
                children: [
                    { class_name: 'java.net.DatagramSocket', method_name: 'receive', times: [300], children_refs: [1] },
                    { class_name: 'sun.nio.ch.DatagramChannelImpl', method_name: 'blockingReceive', times: [300], children_refs: [2] },
                    { class_name: 'sun.nio.ch.DatagramChannelImpl', method_name: 'receive0', times: [300], children_refs: [3] },
                    { class_name: 'libc.so.6', method_name: 'recvfrom', times: [300], children_refs: [] },
                ],
            },
            {
                name: 'Server thread',
                times: [50],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick', times: [50], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    assert.deepEqual(
        activeByThread(buildModel(data)).map((r) => [r.name, r.total, r.active]),
        [
            ['Server thread', 50, 50],
            ['Server console handler', 300, 0],
            ['VoiceChatServerThread', 300, 0],
        ],
        'stacks copied from a GolemPaper profile: both threads sat in a syscall all hour waiting for input',
    );
});

test('glibc internal futex waits and the io_uring completion wait are idle', async () => {
    const { activeByThread } = await import('../src/idle.ts');

    const data = {
        metadata: {},
        time_windows: [1],
        threads: [
            {
                name: 'ForkJoinPool-4-worker-1',
                times: [300],
                children_refs: [0],
                children: [
                    { class_name: 'jdk.internal.misc.Unsafe', method_name: 'park', times: [300], children_refs: [1] },
                    { class_name: 'libjvm.so', method_name: 'Unsafe_Park', times: [300], children_refs: [2] },
                    { class_name: 'libjvm.so', method_name: 'Parker::park', times: [300], children_refs: [3] },
                    { class_name: 'libc.so.6', method_name: '___pthread_cond_wait', times: [300], children_refs: [4] },
                    { class_name: 'libc.so.6', method_name: '__futex_abstimed_wait_common', times: [300], children_refs: [] },
                ],
            },
            {
                name: 'Netty IO_Uring IO #0',
                times: [300],
                children_refs: [0],
                children: [
                    { class_name: 'io.netty.channel.uring.Native', method_name: 'ioUringEnter', times: [300], children_refs: [1] },
                    { class_name: 'native', method_name: '/tmp/libnetty_transport_native_io_uring42_x86_64.so', times: [300], children_refs: [2] },
                    { class_name: 'libc.so.6', method_name: 'syscall', times: [300], children_refs: [] },
                ],
            },
            {
                name: 'Server thread',
                times: [50],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick', times: [40], children_refs: [1] },
                    { class_name: 'libc.so.6', method_name: 'syscall', times: [10], children_refs: [] },
                ],
            },
            {
                name: 'Server console handler',
                times: [300],
                children_refs: [0],
                children: [
                    { class_name: 'java.lang.System$In', method_name: 'read', times: [300], children_refs: [1] },
                    { class_name: 'java.io.FileInputStream', method_name: 'readBytes', times: [300], children_refs: [2] },
                    { class_name: 'libc.so.6', method_name: '__GI___read', times: [300], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    assert.deepEqual(
        activeByThread(buildModel(data)).map((r) => [r.name, r.total, r.active]),
        [
            ['Server thread', 50, 50],
            ['ForkJoinPool-4-worker-1', 300, 0],
            ['Netty IO_Uring IO #0', 300, 0],
            ['Server console handler', 300, 0],
        ],
        'stacks copied from a GolemPaper profile on glibc 2.34+; a bare syscall outside io_uring stays work',
    );
});

test('a thread stopped at a safepoint is waiting, not burning a bare libc syscall', async () => {
    const { activeByThread } = await import('../src/idle.ts');

    const data = {
        metadata: {},
        time_windows: [1],
        threads: [
            {
                name: 'Netty Epoll IO',
                times: [90],
                children_refs: [0],
                children: [
                    { class_name: 'io.netty.channel.epoll.Native', method_name: 'epollWait0', times: [90], children_refs: [1] },
                    { class_name: 'libjvm.so', method_name: 'JavaThread::check_special_condition_for_native_trans', times: [90], children_refs: [2] },
                    { class_name: 'libjvm.so', method_name: 'SafepointSynchronize::block', times: [90], children_refs: [3] },
                    { class_name: 'libjvm.so', method_name: 'LinuxWaitBarrier::wait', times: [90], children_refs: [4] },
                    { class_name: 'libc.so.6', method_name: 'syscall', times: [90], children_refs: [] },
                ],
            },
            {
                name: 'Server thread',
                times: [20],
                children_refs: [0],
                children: [
                    { class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick', times: [20], children_refs: [1] },
                    { class_name: 'libc.so.6', method_name: 'syscall', times: [20], children_refs: [] },
                ],
            },
        ],
    } as unknown as SamplerData;

    const model = buildModel(data);
    assert.deepEqual(
        activeByThread(model).map((r) => [r.name, r.total, r.active]),
        [
            ['Server thread', 20, 20],
            ['Netty Epoll IO', 90, 0],
        ],
        'the GC pause stalls the thread without it doing any work; a syscall outside a safepoint still counts',
    );
    assert.equal(model.frames.get('libc.so.6#syscall')?.selfTotal, 20, 'the safepoint wait cannot rank as a hotspot');
});

test('inventory-full-resend fires on full resends, not on the per-tick delta it recommends', async () => {
    const { PAPER_RULES } = await import('../src/rules/paper.ts');
    const rule = PAPER_RULES.find((r) => r.id === 'inventory-full-resend')!;

    assert.ok(rule.trace!.test('net.minecraft.world.inventory.AbstractContainerMenu#broadcastFullState'));
    assert.ok(rule.trace!.test('org.bukkit.craftbukkit.entity.CraftPlayer#updateInventory'));
    assert.ok(!rule.trace!.test('net.minecraft.world.inventory.AbstractContainerMenu#broadcastChanges'));
});

test('an async-engine frame with no line number points at the method, not the class header', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { locate } = await import('../src/source.ts');

    const dir = await mkdtemp(join(tmpdir(), 'spark-locate-'));
    try {
        await mkdir(join(dir, 'src'), { recursive: true });
        await writeFile(
            join(dir, 'src', 'S.kt'),
            'package d\nimport java.io.File\nclass S(val f: File) {\n    var lastModified = 0L\n    fun reload() {\n        if (f.lastModified() != lastModified) return\n    }\n    fun lastModified(): Long {\n        return f.lastModified()\n    }\n}\n',
        );
        await writeFile(join(dir, 'src', 'G.groovy'), 'package d\nclass G {\n    static void main(String[] args) {\n        sendInfo(1)\n    }\n    static void sendInfo(int n) {}\n}\n');
        const config: Config = { rulePacks: 'auto', codebases: [{ name: 'd', path: dir, sourceRoots: ['src'], packages: ['d.'], extensions: ['.kt', '.groovy'] }] };
        const index = await buildIndex(config);

        assert.equal((await locate(index, 'd.S', 'lastModified'))!.line, 8, 'skips the property and the call, lands on the fun');
        assert.equal((await locate(index, 'd.S', 'reload$lambda$17'))!.line, 5, 'kotlinc lambda names resolve to their enclosing method');
        assert.equal((await locate(index, 'd.S', 'lambda$reload$3'))!.line, 5, 'javac lambda names resolve too');
        assert.equal((await locate(index, 'd.G', 'sendInfo'))!.line, 6, 'a bare call is not a declaration');
        assert.equal((await locate(index, 'd.S', '<init>'))!.line, 3, 'constructors fall back to the class');
        assert.equal((await locate(index, 'd.S', 'missing'))!.line, 3, 'unknown methods fall back to the class');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
