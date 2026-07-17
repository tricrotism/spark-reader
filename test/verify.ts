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
