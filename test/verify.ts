#!/usr/bin/env node
/**
 * Asserts the analyser recovers the regression planted in test/fixture.ts.
 *
 * These numbers are hand-computed from the fixture, not copied from the tool's
 * output — otherwise the test would just agree with whatever the code does.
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
import { buildIndex } from '../src/source.ts';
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

    // hand-computed above — not lifted from the tool's own output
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
        // by tick frame — the fork-agnostic signal
        { name: 'Server thread', children: [{ class_name: 'net.minecraft.server.level.ServerLevel', method_name: 'tick' }] },
        // by name — a per-world thread whose tick frame we don't pattern-match
        { name: 'Async World Thread - world_nether', children: [{ class_name: 'scripts.foo.Bar', method_name: 'doThing' }] },
        // Folia region thread, by name
        { name: 'Folia Region Scheduler Thread #3', children: [] },
        // idle infrastructure — must be excluded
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

    // BukkitRunnable is fine on Paper but throws on Folia — the rule must catch it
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
                'fun a(uuid: UUID) { val n = Bukkit.getOfflinePlayer(uuid).name }', // safe UUID overload — must NOT flag
                'fun b() { Bukkit.getOfflinePlayer("Notch") }', // real blocking name lookup — must flag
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

    // the inline eager operators must NOT be matched (they're never frames) —
    // guards against the fake-rigor rule the pack deliberately avoids.
    const noMatch = ['kotlin.collections.CollectionsKt___CollectionsKt#map', 'kotlin.jvm.internal.Intrinsics#checkNotNullParameter'];
    for (const frame of noMatch) {
        for (const r of KOTLIN_RULES) {
            if (r.trace) assert.ok(!r.trace.test(frame), `no rule should match inlined/negligible frame "${frame}" (matched ${r.id})`);
        }
    }
});
