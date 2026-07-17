#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';

import { analyse, type Hotspot } from './analyze.ts';
import { buildClassifier } from './attribute.ts';
import { decode } from './decode.ts';
import { load } from './fetch.ts';
import { analyseHeap } from './heap.ts';
import { renderHeap, renderSampler } from './report.ts';
import { PACKS } from './rules/index.ts';
import { loadIndex } from './source.ts';
import { detectTickThreads, describeDetection } from './threads.ts';
import { buildModel } from './tree.ts';
import type { Config } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

const USAGE = `
spark-reader — decode spark data and map it onto your codebase

  node src/cli.ts <code|url|file> [options]

  <code|url|file>   a spark code (abc123def), a spark.lucko.me or bytebin URL,
                    or a path to a downloaded profile / heap dump

Options:
  --thread <regex>  only analyse threads whose name matches — overrides the
                    auto-detected tick-thread scope.
                    e.g. --thread 'Server thread|Region|Async World'
  --all-threads     analyse every sampled thread, including parked ones. Off by
                    default: the tool auto-scopes to the server's tick threads
                    so real work isn't divided by a mostly-idle denominator.
  --micro           list EVERY method you own, no noise floor — the
                    micro-optimisation worklist
  --limit <n>       hotspots per section                     (default 12)
  --bad <n>         how many windows count as "the bad ones"
  --all             include frames not attributable to your code
  --rules <packs>   comma-separated: ${Object.keys(PACKS).join(',')}  (default: auto-detect)
  --stacks          print full stacks for each regression
  --json            emit the analysis as JSON
  --config <path>   codebase config. Resolution order: --config, then
                    $SPARK_READER_CONFIG, then ./config.json (gitignored,
                    per-user — copy config.json.example to start).
  --refresh-index   rebuild the class-to-file index from disk
  --help

Examples:
  node src/cli.ts LeBHWb63vo --thread 'Server thread'
  node src/cli.ts LeBHWb63vo --micro --thread 'Region|Server thread'
  node src/cli.ts ./dump.sparkprofile --rules jvm,paper --all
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
 * gitignored and per-user — each person copies config.json.example to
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
            'all-threads': { type: 'boolean', default: false },
            micro: { type: 'boolean', default: false },
            limit: { type: 'string' },
            bad: { type: 'string' },
            all: { type: 'boolean', default: false },
            rules: { type: 'string' },
            stacks: { type: 'boolean', default: false },
            json: { type: 'boolean', default: false },
            config: { type: 'string' },
            'refresh-index': { type: 'boolean', default: false },
            help: { type: 'boolean', default: false },
        },
    });

    const target = positionals[0];
    if (values.help || !target) {
        process.stdout.write(`${USAGE}\n`);
        process.exit(target ? 0 : 1);
    }

    const configPath = resolveConfigPath(values.config);
    const config = await loadConfig(configPath);
    process.stderr.write(`· config ${configPath}\n`);

    process.stderr.write('· fetching\n');
    const loaded = await load(target);

    process.stderr.write('· decoding\n');
    const decoded = await decode(loaded.buffer, loaded.type);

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
        process.stderr.write(`! no classes indexed from ${configPath} — check "path" and "sourceRoots"\n`);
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
    } else if (values['all-threads']) {
        scope = `all ${allThreads.length} threads`;
    } else {
        // default: auto-detect the tick threads so real work isn't divided by
        // a mostly-idle 200-thread denominator
        const detected = detectTickThreads(allThreads);
        if (detected.names.size && detected.names.size < allThreads.length) {
            threadFilter = (n) => detected.names.has(n);
            autoScoped = true;
            scope = `auto-scoped to ${detected.names.size} tick thread(s) (${describeDetection(detected)}) — --all-threads to override`;
            process.stderr.write(`· ${scope}\n`);
        } else if (detected.names.size >= allThreads.length && allThreads.length > 0) {
            // every sampled thread is already a tick thread — nothing to scope
            scope = `all ${allThreads.length} threads (already all tick threads)`;
        } else {
            // no tick threads recognised — an unusual platform, or a proxy/client
            // profile. Analyse everything rather than silently showing nothing.
            scope = `all ${allThreads.length} threads (no tick threads recognised — unusual platform?)`;
        }
    }

    const model = buildModel(decoded.data, threadFilter ? { threadFilter } : {});
    if (!model.threads.length) {
        const available = allThreads.map((t) => t.name).slice(0, 20);
        throw new Error(
            `--thread '${values.thread}' matched no threads.\nAvailable (first 20):\n  ${available.join('\n  ')}`,
        );
    }
    if (!model.windowCount) {
        process.stderr.write('! no time windows in this profile — window comparison unavailable\n');
    }

    const classifier = buildClassifier(config, model.classSources);
    const analysis = await analyse(model, config, index, {
        limit: values.limit ? Number(values.limit) : 12,
        ...(values.bad ? { badCount: Number(values.bad) } : {}),
        ...(values.rules ? { packs: values.rules.split(',').map((s) => s.trim()) } : {}),
        onlyOurs: !values.all,
        micro: values.micro,
    });

    if (values.json) {
        process.stdout.write(
            `${JSON.stringify(
                {
                    code: loaded.code,
                    metadata: model.metadata,
                    scope,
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
                    ...(values.micro ? { ours: analysis.ours.map(serialise) } : {}),
                },
                null,
                2,
            )}\n`,
        );
        return;
    }

    process.stdout.write(
        `${renderSampler(analysis, classifier, { stacks: values.stacks, micro: values.micro, scope, autoScoped })}\n`,
    );
}

main().catch((err: unknown) => {
    process.stderr.write(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
});
