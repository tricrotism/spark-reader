#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';

import { analyse, type Hotspot } from './analyze.ts';
import { analyseAllocations } from './alloc.ts';
import { buildClassifier } from './attribute.ts';
import { decode, type Decoded } from './decode.ts';
import { describeEnvironment } from './environment.ts';
import { load } from './fetch.ts';
import { recommendFlags } from './flags.ts';
import { splitTime } from './idle.ts';
import { analyseHeap } from './heap.ts';
import { histogramFromHprof, isHprof } from './hprof.ts';
import { renderAllocation, renderFlags, renderHeap, renderSampler, renderScan } from './report.ts';
import { detectPacks, PACKS, resolveRules } from './rules/index.ts';
import { scanCodebase } from './scan.ts';
import { loadIndex } from './source.ts';
import { detectTickThreads, describeDetection } from './threads.ts';
import { buildModel } from './tree.ts';
import type { Config } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

const USAGE = `
spark-reader · decode spark data and map it onto your codebase

  node src/cli.ts <code|url|file> [options]

  <code|url|file>   a spark code (abc123def), a spark.lucko.me or bytebin URL,
                    or a path to a downloaded profile / heap dump

Defaults are broad: all threads, all frames, and the full micro worklist are
on unless you narrow them. Percentages stay over ACTIVE time (parked threads
excluded), so a wide thread scope doesn't distort them.

Options:
  --thread <regex>  only analyse threads whose name matches
                    e.g. --thread 'Server thread|Region|Async World'
  --tick-threads    auto-scope to the server's tick threads only, so the frame
                    list isn't diluted by async/netty/plugin pools.
  --all-threads     analyse every sampled thread (default on).
  --no-micro        hide the per-method micro-optimisation worklist.
  --micro           list EVERY method you own, no noise floor (default on).
  --ours            only frames attributable to your code.
  --all             include frames not attributable to your code (default on).
  --limit <n>       hotspots per section                     (default 12)
  --bad <n>         how many windows count as "the bad ones"
  --rules <packs>   comma-separated: ${Object.keys(PACKS).join(',')}  (default: auto-detect)
  --scan            skip the profile entirely and STATICALLY scan source for every
                    catalogued anti-pattern (source patterns). ○-confidence:
                    locations, not proof of hotness; cross-check against a profile.
                      node src/cli.ts scan               scan config.json codebases
                      node src/cli.ts scan ./src         scan one directory, no config
                      node src/cli.ts scan ./src --rules kotlin,folia   specific packs
  --flags           recommend JVM flags from THIS profile's runtime statistics
                    (heap, GC pause behaviour, tick budget, CPU) and print the
                    running command line with the changes applied. Every
                    recommendation cites the number behind it; a check with no
                    evidence in the profile prints nothing.
  --stacks          print full stacks for each regression
  --json            emit the analysis as JSON
  --config <path>   codebase config. Resolution order: --config, then
                    $SPARK_READER_CONFIG, then ./config.json (gitignored,
                    per-user; copy config.json.example to start).
  --refresh-index   rebuild the class-to-file index from disk
  --help

Examples:
  node src/cli.ts LeBHWb63vo --tick-threads --thread 'Server thread'
  node src/cli.ts LeBHWb63vo --ours --tick-threads
  node src/cli.ts ./dump.sparkprofile --rules jvm,paper --no-micro
`;

async function loadConfig(path: string): Promise<Config> {
    let text: string;
    try {
        text = await readFile(path, 'utf8');
    } catch {
        throw new Error(
            `no config at ${path}\n` +
                `Copy config.json.example to config.json and set your repo paths, or pass --config <path>.`,
        );
    }
    try {
        return JSON.parse(text) as Config;
    } catch (e) {
        throw new Error(`config at ${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
}

/**
 * Where to find the codebase config, most specific first. config.json is
 * gitignored and per-user: each person copies config.json.example to
 * config.json and points it at their own repos.
 *
 *   1. --config <path>       explicit, one-off
 *   2. $SPARK_READER_CONFIG  set once in your shell
 *   3. ./config.json         your own, gitignored (from config.json.example)
 */
function resolveConfigPath(explicit?: string): string {
    if (explicit) return resolvePath(explicit);
    if (process.env['SPARK_READER_CONFIG']) return resolvePath(process.env['SPARK_READER_CONFIG']);
    return join(HERE, '..', 'config.json');
}

function serialise(h: Hotspot) {
    return {
        method: h.title,
        blame: h.blame,
        path: h.repoPath,
        line: h.location?.line ?? null,
        badShare: h.badShare,
        baselineShare: h.baselineShare,
        deltaShare: h.deltaShare,
        msPerTick: h.badMsPerTick,
        selfTotal: h.selfTotal,
        threads: h.threads,
        contributors: h.contributors,
        findings: h.findings.map((f) => ({
            id: f.rule.id,
            title: f.rule.title,
            tags: f.rule.tags,
            confidence: f.confidence,
            why: f.rule.why,
            fix: f.rule.fix,
            guide: f.rule.guide,
            traceFrame: f.traceFrame ?? null,
            sourceLine: f.sourceLine ?? null,
        })),
        stack: h.stack,
    };
}

async function main(): Promise<void> {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            thread: { type: 'string' },
            'all-threads': { type: 'boolean', default: true },
            'tick-threads': { type: 'boolean', default: false },
            micro: { type: 'boolean', default: true },
            'no-micro': { type: 'boolean', default: false },
            limit: { type: 'string' },
            bad: { type: 'string' },
            all: { type: 'boolean', default: true },
            ours: { type: 'boolean', default: false },
            rules: { type: 'string' },
            scan: { type: 'boolean', default: false },
            flags: { type: 'boolean', default: false },
            stacks: { type: 'boolean', default: false },
            json: { type: 'boolean', default: false },
            config: { type: 'string' },
            'refresh-index': { type: 'boolean', default: false },
            help: { type: 'boolean', default: false },
        },
    });

    // `scan` reads the codebase directly and needs no profile. Two forms:
    //   cli.ts scan                 scan the codebases in config.json
    //   cli.ts scan <dir>           scan an ad-hoc directory, no config needed
    // (`--scan <dir>` works too). An explicit dir wins over config.json.
    const doScan = values.scan || positionals[0] === 'scan';
    const scanPath = positionals[0] === 'scan' ? positionals[1] : values.scan ? positionals[0] : undefined;
    const target = doScan ? undefined : positionals[0];
    if (values.help || (!target && !doScan)) {
        process.stdout.write(`${USAGE}\n`);
        process.exit(target || doScan ? 0 : 1);
    }

    if (doScan) {
        // an explicit directory synthesises a one-file-set codebase so you can
        // point scan at anything without writing a config.json first
        let config: Config;
        if (scanPath) {
            const abs = resolvePath(scanPath);
            config = {
                rulePacks: 'auto',
                codebases: [{ name: basename(abs) || 'scan', path: abs, sourceRoots: ['.'], packages: [], extensions: ['.java', '.kt', '.kts', '.groovy'] }],
            };
            process.stderr.write(`· scanning ${abs}\n`);
        } else {
            const configPath = resolveConfigPath(values.config);
            config = await loadConfig(configPath);
            process.stderr.write(`· config ${configPath} · scanning source\n`);
        }
        const packs = values.rules ? values.rules.split(',').map((s) => s.trim()) : Object.keys(PACKS);
        const report = await scanCodebase(config, resolveRules(packs), packs, values.limit ? { limitPerRule: Number(values.limit) } : {});
        if (values.json) {
            process.stdout.write(
                `${JSON.stringify(
                    {
                        filesScanned: report.filesScanned,
                        codebases: report.codebases,
                        packs: report.packs,
                        suppressed: report.suppressed,
                        results: report.results.map((r) => ({
                            id: r.rule.id,
                            title: r.rule.title,
                            tags: r.rule.tags,
                            why: r.rule.why,
                            fix: r.rule.fix,
                            totalMatches: r.totalMatches,
                            fileCount: r.fileCount,
                            matches: r.matches,
                        })),
                    },
                    null,
                    2,
                )}\n`,
            );
        } else {
            process.stdout.write(`${renderScan(report)}\n`);
        }
        return;
    }

    if (!target) {
        process.stdout.write(`${USAGE}\n`);
        process.exit(1);
    }

    const configPath = resolveConfigPath(values.config);
    const config = await loadConfig(configPath);
    process.stderr.write(`· config ${configPath}\n`);

    // A real binary heap dump (jmap / -XX:+HeapDumpOnOutOfMemoryError /
    // `/spark heapdump`) is far too large to buffer, so stream it into the same
    // flat histogram spark's heap summary yields instead of going through load().
    let decoded: Decoded;
    let code: string;
    if (await isHprof(target)) {
        process.stderr.write('· hprof binary heap dump · streaming class histogram\n');
        const data = await histogramFromHprof(target, (m) => process.stderr.write(m));
        decoded = { type: 'heap', data };
        code = basename(target);
    } else {
        process.stderr.write('· fetching\n');
        const loaded = await load(target);
        process.stderr.write('· decoding\n');
        decoded = await decode(loaded.buffer, loaded.type);
        code = loaded.code;
    }

    if (decoded.type === 'heap') {
        const classifier = buildClassifier(config);
        const report = analyseHeap(decoded.data, classifier);
        process.stdout.write(
            values.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHeap(report, classifier)}\n`,
        );
        return;
    }

    process.stderr.write('· indexing source\n');
    const index = await loadIndex(config, { refresh: values['refresh-index'] });
    if (index.size === 0) {
        process.stderr.write(`! no classes indexed from ${configPath}, check "path" and "sourceRoots"\n`);
    }

    process.stderr.write('· analysing\n');
    const allThreads = decoded.data.threads ?? [];
    let threadFilter: ((name: string) => boolean) | undefined;
    let scope: string;
    let autoScoped = false;

    if (values.thread) {
        let re: RegExp;
        try {
            re = new RegExp(values.thread, 'i');
        } catch (e) {
            throw new Error(`--thread is not a valid regex: ${e instanceof Error ? e.message : String(e)}`);
        }
        threadFilter = (n) => re.test(n);
        scope = `--thread '${values.thread}'`;
    } else if (values['tick-threads']) {
        // opt back into the old default: auto-detect the tick threads so real
        // work isn't divided by a mostly-idle 200-thread denominator
        const detected = detectTickThreads(allThreads);
        if (detected.names.size && detected.names.size < allThreads.length) {
            threadFilter = (n) => detected.names.has(n);
            autoScoped = true;
            scope = `auto-scoped to ${detected.names.size} tick thread(s) (${describeDetection(detected)})`;
            process.stderr.write(`· ${scope}\n`);
        } else if (detected.names.size >= allThreads.length && allThreads.length > 0) {
            // every sampled thread is already a tick thread, so nothing to scope
            scope = `all ${allThreads.length} threads (already all tick threads)`;
        } else {
            // no tick threads recognised: an unusual platform, or a proxy/client
            // profile. Analyse everything rather than silently showing nothing.
            scope = `all ${allThreads.length} threads (no tick threads recognised, unusual platform?)`;
        }
    } else {
        // default: every sampled thread. Percentages are still over ACTIVE time
        // (parked threads excluded from the denominator), so the mostly-idle
        // pool doesn't distort them. Use --tick-threads to narrow the frames.
        scope = `all ${allThreads.length} threads · --tick-threads to auto-scope`;
    }

    const model = buildModel(decoded.data, threadFilter ? { threadFilter } : {});
    if (!model.threads.length) {
        const available = allThreads.map((t) => t.name).slice(0, 20);
        throw new Error(
            `--thread '${values.thread}' matched no threads.\nAvailable (first 20):\n  ${available.join('\n  ')}`,
        );
    }
    if (!model.windowCount) {
        process.stderr.write('! no time windows in this profile, window comparison unavailable\n');
    }

    // --flags asks a question about the runtime, not the code, so it short-circuits
    // before the blame walk and source indexing that the hotspot report needs.
    if (values.flags) {
        const hasNativeSymbols = [...model.frames.values()].some(
            (f) => /libjvm/.test(f.className) && f.methodName !== '' && !f.methodName.startsWith('0x'),
        );
        const env = describeEnvironment(model.metadata, {
            hasNativeSymbols,
            engine: model.metadata.sampler_engine ?? 'JAVA',
        });
        if (!env) {
            throw new Error('this profile carries no runtime statistics, so there are no flags to read');
        }
        const time = splitTime(model);
        const advice = recommendFlags({
            env,
            gcShareOfActive: time.active > 0 ? time.gc / time.active : null,
        });
        process.stdout.write(
            values.json ? `${JSON.stringify({ code, environment: env, advice }, null, 2)}\n` : `${renderFlags(advice, env)}\n`,
        );
        return;
    }

    // --all / --micro default on; --ours / --no-micro opt back out.
    const onlyOurs = values.ours;
    const micro = values.micro && !values['no-micro'];

    const classifier = buildClassifier(config, model.classSources);

    // Allocation profiles are a different question ("what allocates", in bytes)
    // and need per-node attribution, not the execution self-time model.
    if (model.mode === 'ALLOCATION') {
        const packs = values.rules
            ? values.rules.split(',').map((s) => s.trim())
            : config.rulePacks === 'auto' || !config.rulePacks
              ? detectPacks(model)
              : config.rulePacks;
        // Drop the native GC/JIT rules in allocation mode: every alloc stack ends
        // at InstanceKlass::allocate_instance, so gc-pressure would fire on every
        // single site and say nothing. The source-level allocation rules (boxing,
        // GString, defensive copies, MiniMessage, …) are the ones that matter here.
        const allocRules = resolveRules(packs).filter((r) => !r.tags.includes('gc') && !r.tags.includes('jit'));
        const alloc = await analyseAllocations(model, config, index, classifier, allocRules, packs, {
            limit: values.limit ? Number(values.limit) : 25,
        });
        process.stdout.write(
            values.json ? `${JSON.stringify({ code, scope, ...alloc }, null, 2)}\n` : `${renderAllocation(alloc, classifier, { stacks: values.stacks })}\n`,
        );
        return;
    }

    const analysis = await analyse(model, config, index, {
        limit: values.limit ? Number(values.limit) : 12,
        ...(values.bad ? { badCount: Number(values.bad) } : {}),
        ...(values.rules ? { packs: values.rules.split(',').map((s) => s.trim()) } : {}),
        onlyOurs,
        micro,
    });

    if (values.json) {
        process.stdout.write(
            `${JSON.stringify(
                {
                    code,
                    metadata: model.metadata,
                    scope,
                    environment: analysis.environment,
                    threadCount: analysis.threadCount,
                    time: {
                        total: analysis.time.total,
                        waiting: analysis.time.waiting,
                        active: analysis.time.active,
                        gc: analysis.time.gc,
                        jit: analysis.time.jit,
                    },
                    packs: analysis.packs,
                    ruleCount: analysis.ruleCount,
                    windows: analysis.windows.map((w) => ({ id: w.id, start: w.start.toISOString(), stats: w.stats })),
                    worstWindows: analysis.split.bad.map((w) => w.id),
                    rankedBy: analysis.split.metric,
                    oursShare: analysis.oursShare,
                    ownerShares: analysis.ownerShares,
                    regressions: analysis.regressions.map(serialise),
                    hot: analysis.hot.map(serialise),
                    ...(micro ? { ours: analysis.ours.map(serialise) } : {}),
                },
                null,
                2,
            )}\n`,
        );
        return;
    }

    process.stdout.write(
        `${renderSampler(analysis, classifier, { stacks: values.stacks, micro, scope, autoScoped })}\n`,
    );
}

main().catch((err: unknown) => {
    process.stderr.write(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
});
