import type { AllocReport, AllocSite } from './alloc.ts';
import type { Analysis, Hotspot } from './analyze.ts';
import type { Classifier } from './attribute.ts';
import type { Environment } from './environment.ts';
import type { FlagAdvice } from './flags.ts';
import { byOwner, type HeapReport } from './heap.ts';
import type { Model } from './types.ts';

const useColour = process.stdout.isTTY && !process.env['NO_COLOR'];
const c = (code: string) => (s: string) => (useColour ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c('1');
const dim = c('2');
const red = c('31');
const yellow = c('33');
const cyan = c('36');

const BARS = '▁▂▃▄▅▆▇█';

function sparkline(values: number[]): string {
    const finite = values.filter((v) => Number.isFinite(v));
    if (!finite.length) return '';
    const min = Math.min(...finite);
    const max = Math.max(...finite);
    const span = max - min || 1;
    return values
        .map((v) => (Number.isFinite(v) ? (BARS[Math.round(((v - min) / span) * (BARS.length - 1))] ?? ' ') : ' '))
        .join('');
}

/**
 * Adaptive precision. On a wall-clock profile with 200+ threads, real code lands
 * in the hundredths of a percent, and a fixed 1-decimal format prints "0.0%" for
 * everything and looks broken (it was).
 */
function pct(v: number): string {
    const p = v * 100;
    if (p === 0) return '0%';
    if (p >= 10) return `${p.toFixed(1)}%`;
    if (p >= 1) return `${p.toFixed(2)}%`;
    if (p >= 0.01) return `${p.toFixed(3)}%`;

    const decimals = Math.min(100, Math.ceil(-Math.log10(p)) + 1);
    return `${p.toFixed(decimals)}%`;
}

/**
 * Render a `label value` field where `value` may span multiple lines (the
 * systemic `fix` fields are numbered steps). Continuation lines are indented to
 * sit flush under the first line's value, so a multi-line fix reads as a list
 * rather than wrapping back to the left margin. `indent` is the leading padding
 * before the label; `label` is the visible (uncoloured) label text.
 */
function labeled(indent: string, label: string, value: string): string {
    const cont = ' '.repeat(indent.length + label.length + 1);
    return value
        .split('\n')
        .map((line, i) => (i === 0 ? `${indent}${dim(label)} ${line}` : `${cont}${line}`))
        .join('\n');
}

const ms = (v: number) => `${v.toFixed(2)}ms`;

/** Wrap prose to a width. Only the runtime findings need it; everything else is tabular. */
function wrap(text: string, width: number, indent: string): string[] {
    const out: string[] = [];
    let line = '';
    for (const word of text.split(' ')) {
        if (line && line.length + word.length + 1 > width) {
            out.push(indent + line);
            line = word;
        } else {
            line = line ? `${line} ${word}` : word;
        }
    }
    if (line) out.push(indent + line);
    return out;
}

function bytes(n: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(i === 0 ? 0 : 1)}${units[i]}`;
}

const clock = (d: Date) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;

function header(analysis: Analysis, scope?: string): string[] {
    const model: Model = analysis.model;
    const md = model.metadata;
    const pm = md.platform_metadata;
    const out: string[] = [];

    out.push(
        bold(
            `${pm?.brand ?? pm?.name ?? 'unknown platform'} ${pm?.version ?? ''}${
                pm?.minecraft_version ? ` (MC ${pm.minecraft_version})` : ''
            }`.trim(),
        ),
    );
    const start = md.start_time ? new Date(md.start_time) : null;
    const end = md.end_time ? new Date(md.end_time) : null;
    const mins = start && end ? Math.round((end.getTime() - start.getTime()) / 60_000) : model.windowCount;
    out.push(
        dim(
            `${model.mode.toLowerCase()} profile · ${mins}min / ${model.windowCount} windows · ${analysis.threadCount} threads · ` +
                `${md.interval ? `${md.interval / 1000}ms interval · ` : ''}${md.sampler_engine ?? 'JAVA'} engine` +
                `${md.comment ? ` · "${md.comment}"` : ''}`,
        ),
    );
    out.push(dim(`rule packs: ${analysis.packs.join(', ')} (${analysis.ruleCount} rules)`));
    if (scope) out.push(cyan(`scope: ${scope}`));

    if (model.mode === 'ALLOCATION') {
        out.push(yellow('allocation profile · values below are bytes allocated, not milliseconds'));
    }
    return out;
}

const hours = (v: number) => `${(v / 3_600_000).toFixed(1)}h`;
const interval = (v: number) => (v < 90_000 ? `${(v / 1000).toFixed(1)}s` : `${(v / 60_000).toFixed(1)}min`);

/**
 * Runs first because a stop-the-world pause is nobody's stack. A profile whose
 * frame list is entirely healthy can still stutter, and the only evidence is
 * here: pause length against tick percentiles. Burying it under the hotspots
 * means the reader finds the wrong answer first.
 */
function runtime(env: Environment | null): string[] {
    if (!env) return [];
    const out: string[] = [bold('Runtime and GC')];
    const row = (label: string, value: string) => out.push(`  ${dim(label.padEnd(8))} ${value}`);

    const server: string[] = [];
    if (env.players !== null) server.push(`${env.players} players`);
    if (env.tps) server.push(`${env.tps.last1m.toFixed(2)} tps${env.tps.target ? ` of ${env.tps.target}` : ''}`);
    if (env.uptimeMs !== null) server.push(`up ${hours(env.uptimeMs)}`);
    if (env.ping) server.push(`ping ${env.ping.median.toFixed(0)}ms median, ${env.ping.p95.toFixed(0)}ms p95`);
    if (server.length) row('server', server.join(' · '));

    if (env.jdk) {
        const os = env.os ? ` · ${env.os.name}${env.os.arch ? ` ${env.os.arch}` : ''}` : '';
        row('jvm', `${env.jdk.build || env.jdk.vendor} (Java ${env.jdk.version})${os}`);
    } else if (env.os) {
        row('os', `${env.os.name} ${env.os.arch}`);
    }

    if (env.cpu) {
        const usage =
            env.cpu.process !== null
                ? ` · ${pct(env.cpu.process)} process${env.cpu.system !== null ? `, ${pct(env.cpu.system)} system` : ''}`
                : '';
        row('cpu', `${env.cpu.model || 'unknown'} · ${env.cpu.threads} threads${usage}`);
    }

    if (env.heap) {
        const max = env.heap.max ? ` of ${bytes(env.heap.max)} max` : '';
        const phys = env.physical ? ` · host ${bytes(env.physical.used)}/${bytes(env.physical.total)}` : '';
        row('heap', `${bytes(env.heap.used)} used, ${bytes(env.heap.committed)} committed${max}${phys}`);
    }

    if (env.mspt) {
        const m = env.mspt;
        const worst = m.ideal && m.max > m.ideal ? red(`${m.max.toFixed(0)}ms`) : `${m.max.toFixed(0)}ms`;
        row(
            'tick',
            `mean ${m.mean.toFixed(1)}ms · median ${m.median.toFixed(1)}ms · ` +
                `${bold(`p95 ${m.p95.toFixed(1)}ms`)} · worst ${worst}${m.ideal ? dim(` (ideal ${m.ideal}ms)`) : ''}`,
        );
    }

    for (const [i, g] of env.gc.entries()) {
        const recent = g.recentAvgTimeMs !== null ? `, ${g.recentAvgTimeMs.toFixed(0)}ms recently` : '';
        const every = g.everyMs !== null ? `, one every ${interval(g.everyMs)}` : '';
        row(i === 0 ? 'gc' : '', `${g.name.padEnd(22)} avg ${g.avgTimeMs.toFixed(0)}ms${recent}${every}`);
    }
    if (env.gc.length) {
        out.push(dim('           pause means are per collector; counts and intervals are JVM lifetime'));
    }

    for (const f of env.findings) {
        out.push('');
        out.push(`  ${f.level === 'high' ? red('●') : yellow('○')} ${bold(f.title)}`);
        out.push(...wrap(f.detail, 84, '    ').map(dim));
    }
    return out;
}

export function renderFlags(advice: FlagAdvice, env: Environment): string {
    const out: string[] = [];
    const push = (lines: string[]) => out.push(...lines, '');

    push([
        bold('JVM flags'),
        dim('Derived from this profile. Every recommendation names the number behind it, and'),
        dim('a check with no evidence in the profile prints nothing at all.'),
    ]);

    if (advice.blind) {
        push([
            yellow('This profile carries no system_statistics.java.vm_args, so the running flags are'),
            dim('unknown and nothing here can be checked against them. Nothing to recommend.'),
        ]);
        return out.join('\n');
    }

    const facts = [
        env.jdk ? `${env.jdk.build || env.jdk.vendor} (Java ${env.jdk.version})` : null,
        advice.heapBytes ? `${bytes(advice.heapBytes)} heap` : null,
        env.cpu ? `${env.cpu.threads} threads` : null,
        env.os ? `${env.os.name} ${env.os.arch}`.trim() : null,
    ].filter((s): s is string => s !== null);
    push([`  ${dim('running')}  ${facts.join(' · ')}`]);

    if (!advice.changes.length) {
        push([
            bold('Nothing to change'),
            dim('No check found evidence in this profile for a different flag. That is a statement'),
            dim('about what this profile shows, not a blessing of the whole command line.'),
        ]);
    }

    // label on the first line, continuations flush under the text, not the label
    const field = (label: string, text: string): string[] =>
        wrap(text, 80, '').map((line, i) => (i === 0 ? `    ${dim(label.padEnd(4))} ${line}` : dim(`         ${line}`)));

    for (const c of advice.changes) {
        const tag = c.level === 'change' ? red('●') : yellow('○');
        out.push(`  ${tag} ${bold(c.title)}`);
        out.push(`    ${cyan(c.edit)}${c.applied ? '' : dim('   (not applied to the line below)')}`);
        out.push(...field('why', c.why));
        out.push(...field('cost', c.cost));
        out.push('');
    }

    if (advice.recommended.length) {
        push([
            bold('Recommended command line'),
            dim('Your line with the applied changes above folded in. Everything unrelated is kept.'),
            dim('Change one thing at a time and re-profile; a line pasted whole teaches you nothing.'),
            '',
            advice.recommended.join(' '),
        ]);
    }

    if (advice.kept.length) {
        const width = Math.max(...advice.kept.map((k) => k.flag.length));
        push([
            bold('Left alone deliberately'),
            ...advice.kept.map((k) => `  ${cyan(k.flag.padEnd(width))}  ${dim(k.why)}`),
        ]);
    }

    return out.join('\n');
}

/**
 * The single most important framing in the report. Without it, every number
 * below looks absurdly small for no visible reason.
 */
function denominator(analysis: Analysis, autoScoped: boolean): string[] {
    const { time } = analysis;
    const waitShare = time.total > 0 ? time.waiting / time.total : 0;
    const out: string[] = [bold('What counts as time')];

    out.push(`  sampled total   ${dim(time.total.toExponential(3))}`);
    out.push(
        `  parked/waiting  ${pct(waitShare).padStart(8)} ${dim('· threads asleep in epoll/park. Not a cost; excluded below.')}`,
    );
    out.push(`  ${bold('active')}          ${bold(pct(1 - waitShare).padStart(8))} ${dim('· every percentage in this report is a share of THIS')}`);

    if (time.gc > 0 || time.jit > 0) {
        const g = time.active > 0 ? time.gc / time.active : 0;
        const j = time.active > 0 ? time.jit / time.active : 0;
        out.push(`    of which GC   ${pct(g).padStart(8)} ${dim('· real work; lower it by allocating less')}`);
        out.push(`    of which JIT  ${pct(j).padStart(8)} ${dim('· normal after startup or reload')}`);
    }

    if (waitShare > 0.9) {
        out.push('');
        if (autoScoped) {
            // we already scoped to tick threads. The high parked figure is the
            // per-world tick threads idling on empty or quiet worlds, and it does
            // NOT distort the percentages, which are over active time
            out.push(dim(`  ${(waitShare * 100).toFixed(1)}% parked across ${analysis.threadCount} tick threads is expected. Per-world`));
            out.push(dim('  threads idle when their world is quiet. The percentages below are over active'));
            out.push(dim("  time, so this doesn't distort them; narrow with --thread 'Server thread' for one thread."));
        } else {
            out.push(dim(`  ${(waitShare * 100).toFixed(1)}% parked is normal for a wall-clock profile of ${analysis.threadCount} threads;`));
            out.push(dim('  most of them have nothing to do. Percentages below are over active time so this'));
            out.push(dim("  doesn't distort them; use --tick-threads or --thread to narrow the frame list."));
        }
    }
    return out;
}

function timeline(analysis: Analysis): string[] {
    const { windows, split } = analysis;
    const withStats = windows.filter((w) => w.stats);
    if (!withStats.length) {
        return [dim('no per-window tick statistics · window ranking fell back to sampled time')];
    }

    const out: string[] = [bold('Per-minute timeline')];
    const tps = withStats.map((w) => w.stats?.tps ?? NaN);
    const mspt = withStats.map((w) => w.stats?.mspt_max ?? NaN);
    const players = withStats.map((w) => w.stats?.players ?? NaN);

    const range = (vals: number[], fmt: (n: number) => string) => {
        const f = vals.filter(Number.isFinite);
        return f.length ? dim(`${fmt(Math.min(...f))} to ${fmt(Math.max(...f))}`) : '';
    };

    out.push(`  tps      ${sparkline(tps)}  ${range(tps, (n) => n.toFixed(1))}`);
    out.push(`  mspt max ${sparkline(mspt)}  ${range(mspt, (n) => `${n.toFixed(0)}ms`)}`);
    out.push(`  players  ${sparkline(players)}  ${range(players, (n) => String(Math.round(n)))}`);

    const first = withStats[0];
    const last = withStats[withStats.length - 1];
    if (first && last) out.push(dim(`  ${clock(first.start)} → ${clock(last.start)} UTC`));

    if (split.bad.length) {
        const label = split.bad
            .map((w) => `${clock(w.start)} (${w.stats?.mspt_max ? `${w.stats.mspt_max.toFixed(0)}ms` : `${w.stats?.tps?.toFixed(1) ?? '?'} tps`})`)
            .join(', ');
        out.push('');
        out.push(`  ${red('worst')}: ${label}`);
        out.push(
            split.baseline.length
                ? dim(`  ranked by ${split.metric}; compared against the other ${split.baseline.length} window(s)`)
                : dim('  the only window · nothing to rank it against'),
        );
    }
    return out;
}

function ownership(analysis: Analysis, classifier: Classifier): string[] {
    const out: string[] = [
        bold('Where the active time goes'),
        dim('Time inside the JDK, netty and unattributed libraries is charged to the code'),
        dim('that called them, so a plugin whose whole cost is a hot HashMap still shows up.'),
    ];
    const width = Math.max(18, ...analysis.ownerShares.map((o) => o.owner.length));
    let accounted = 0;
    for (const { owner, share } of analysis.ownerShares) {
        accounted += share;
        const bar = '█'.repeat(share > 0 ? Math.max(1, Math.round(share * 40)) : 0);
        const tint = classifier.isOurs(owner) ? cyan : dim;
        out.push(`  ${owner.padEnd(width)} ${pct(share).padStart(9)} ${tint(bar)}`);
    }
    out.push('');
    out.push(dim(`  ${analysis.ownerShares.length} owners, nothing truncated. They account for ${pct(accounted)} of active time`));
    out.push(
        analysis.oursShare < 0.02
            ? dim(`  ${pct(analysis.oursShare)} of active time is in code you own. Most of the work is platform, plugins or JDK`)
            : `  ${bold(pct(analysis.oursShare))} of active time is in code you own`,
    );
    return out;
}

/**
 * Which threads burn the active time. The owner table says which code ran; this
 * says where it ran, and they answer different questions. A packet path spread
 * across a dozen plugins is invisible in the owner table and unmissable here.
 */
function threads(analysis: Analysis, limit = 15): string[] {
    const rows = analysis.threadTimes.filter((t) => t.active > 0);
    if (rows.length < 2) return [];

    const total = rows.reduce((a, t) => a + t.active, 0);
    if (total <= 0) return [];

    const shown = rows.slice(0, limit).filter((t) => t.active / total >= 0.002);
    const out: string[] = [
        bold('Which threads burn it'),
        dim('Active time per thread. A thread parked all minute costs nothing and is not here.'),
    ];

    const width = Math.max(18, ...shown.map((t) => t.name.length));
    for (const t of shown) {
        const share = t.active / total;
        const busy = t.total > 0 ? t.active / t.total : 0;
        out.push(
            `  ${t.name.padEnd(width)} ${pct(share).padStart(9)} ${dim('█'.repeat(Math.max(1, Math.round(share * 30))))}` +
                ` ${dim(`${(busy * 100).toFixed(1)}% busy`)}`,
        );
    }

    const rest = rows.length - shown.length;
    if (rest > 0) {
        const restShare = rows.slice(shown.length).reduce((a, t) => a + t.active, 0) / total;
        out.push(dim(`  ${`+ ${rest} more`.padEnd(width)} ${pct(restShare).padStart(9)}`));
    }
    return out;
}

function hotspot(h: Hotspot, i: number, opts: { showDelta: boolean }): string[] {
    const out: string[] = [];

    const title = `${h.title}${h.blame?.viaClosure ? dim(' (in a closure)') : ''}`;
    const headline = opts.showDelta
        ? `${red(`+${pct(h.deltaShare)}`)} ${dim(`(${pct(h.baselineShare)} → ${pct(h.badShare)})`)}`
        : `${pct(h.badShare)} of active`;

    out.push(`${bold(`${String(i + 1).padStart(2)}. ${title}`)}  ${headline}`);

    if (h.repoPath) out.push(`    ${cyan(`${h.repoPath}:${h.location?.line ?? '?'}`)}`);
    else if (h.blame) out.push(dim(`    (no source file indexed for ${h.blame.className})`));
    else out.push(dim('    not attributable to your code · platform, plugin or JDK frame'));

    if (h.badMsPerTick !== null && h.badMsPerTick > 0.0005) {
        const base = h.baselineMsPerTick !== null && opts.showDelta ? dim(` (baseline ${ms(h.baselineMsPerTick)})`) : '';
        out.push(`    ${bold(ms(h.badMsPerTick))}/tick${base}`);
    }

    const inner = h.contributors.filter((cb) => cb.frame !== h.title);
    if (inner.length) {
        const shown = inner.slice(0, 3).map((cb) => `${cb.frame} ${pct(cb.share)}`);
        out.push(dim(`    spent in: ${shown.join(' · ')}${inner.length > 3 ? ` · +${inner.length - 3} more` : ''}`));
    }
    out.push(dim(`    thread: ${h.threads.slice(0, 2).join(', ')}${h.threads.length > 2 ? ` +${h.threads.length - 2}` : ''}`));

    for (const f of h.findings) {
        const tag = f.confidence === 'high' ? red('●') : yellow('○');
        out.push('');
        out.push(`    ${tag} ${bold(f.rule.title)}  ${dim(f.rule.tags.join('/'))}`);
        out.push(labeled('      ', 'why ', f.rule.why));
        out.push(labeled('      ', 'fix ', f.rule.fix));
        out.push(`      ${dim('per ')} ${dim(f.rule.guide)}`);
        if (f.traceFrame) out.push(`      ${dim('trace')} ${dim(f.traceFrame)}`);
        if (f.sourceLine) out.push(`      ${dim('line ')} ${dim(`${f.sourceLine.n}:`)} ${f.sourceLine.text.trim()}`);
    }

    if (!h.findings.length && h.blame) {
        out.push(dim('    no catalogued anti-pattern matched · may just be genuinely hot work'));
    }
    return out;
}

/** Compact one-liner per method, for the micro-optimisation worklist. */
function microRow(h: Hotspot, i: number): string {
    const rules = h.findings.length ? red(` ${h.findings.map((f) => f.rule.id).join(',')}`) : '';
    const perTick = h.badMsPerTick !== null && h.badMsPerTick > 0 ? `${h.badMsPerTick.toFixed(3)}ms/t` : '-';
    return (
        `  ${String(i + 1).padStart(3)}. ${pct(h.badShare).padStart(9)} ${dim(perTick.padStart(10))}  ` +
        `${h.title}${h.repoPath ? dim(` · ${h.repoPath}:${h.location?.line ?? '?'}`) : ''}${rules}`
    );
}

export function renderSampler(
    analysis: Analysis,
    classifier: Classifier,
    opts: { stacks?: boolean; micro?: boolean; scope?: string; autoScoped?: boolean } = {},
): string {
    const out: string[] = [];
    const push = (lines: string[]) => {
        out.push(...lines, '');
    };

    push(header(analysis, opts.scope));
    if (analysis.environment) push(runtime(analysis.environment));
    push(denominator(analysis, opts.autoScoped ?? false));
    push(timeline(analysis));
    push(ownership(analysis, classifier));
    const threadRows = threads(analysis);
    if (threadRows.length) push(threadRows);

    if (analysis.regressions.length) {
        push([
            bold('Regressions: what grew when the server got worse'),
            dim('The flame graph averages the whole profile and hides these. Ranked by increase'),
            dim('in share of active time during the worst windows versus the rest.'),
        ]);
        analysis.regressions.forEach((h, i) => push(hotspot(h, i, { showDelta: true })));
    } else if (analysis.split.baseline.length) {
        push([bold('Regressions'), dim('nothing grew meaningfully during the worst windows · load looks flat')]);
    } else {
        push([
            bold('Regressions: withheld'),
            dim(`${analysis.split.bad.length} window of data, so there is no quieter minute to diff against and`),
            dim('no frame can be shown to have grown. Read the flat ranking below instead. A'),
            dim('background profile (/spark profiler --background) keeps 60 one-minute windows'),
            dim('and does support this section.'),
        ]);
    }

    push([
        bold('Hottest overall'),
        dim('Ranked by self time across the whole profile, for reference. A frame shared by'),
        dim('several callers is split between them, so a row is one frame under one caller.'),
    ]);
    analysis.hot.forEach((h, i) => push(hotspot(h, i, { showDelta: false })));

    if (opts.micro && analysis.ours.length) {
        push([
            bold(`Micro-optimisation worklist: every method you own (${analysis.ours.length})`),
            dim('Ranked by absolute self time, no noise floor. Rule ids flagged on the right.'),
            dim('Most of these are individually negligible; the point is the tail, not any one row.'),
        ]);
        out.push(...analysis.ours.map((h, i) => microRow(h, i)));
        out.push('');

        const withFindings = analysis.ours.filter((h) => h.findings.length);
        push([
            dim(`${withFindings.length} of ${analysis.ours.length} matched at least one catalogued anti-pattern.`),
            dim('Run with --json for the full detail on each.'),
        ]);
    }

    if (opts.stacks) {
        const subjects = analysis.regressions.length ? analysis.regressions : analysis.hot;
        push([
            bold('Stacks'),
            dim(`Hottest contributor per ${analysis.regressions.length ? 'regression' : 'hot frame'}, innermost first.`),
        ]);
        for (const h of subjects) {
            out.push(bold(h.title));
            for (const line of h.stack) out.push(dim(`    ${line}`));
            out.push('');
        }
    }

    return out.join('\n');
}

/** One method's allocation row, with the library call it allocates through and any rules. */
function allocSite(s: AllocSite, i: number, totalBytes: number): string[] {
    const out: string[] = [];
    const share = totalBytes > 0 ? s.bytes / totalBytes : 0;
    const title = `${s.title}${s.blame.viaClosure ? dim(' (in a closure)') : ''}`;
    out.push(`${bold(`${String(i + 1).padStart(2)}. ${title}`)}  ${bold(bytes(s.bytes))} ${dim(`(${pct(share)} of allocation)`)}`);

    if (s.repoPath) out.push(`    ${cyan(`${s.repoPath}:${s.location?.line ?? '?'}`)}`);
    else out.push(dim(`    ${s.blame.owner} · (no source file indexed for ${s.blame.className})`));

    if (s.bytesPerTick !== null) out.push(`    ${bold(`${bytes(s.bytesPerTick)}/tick`)}`);

    const via = s.via.filter((v) => v.frame !== s.title);
    if (via.length) {
        const shown = via.slice(0, 3).map((v) => `${v.frame} ${bytes(v.bytes)}`);
        out.push(dim(`    allocates via: ${shown.join(' · ')}${via.length > 3 ? ` · +${via.length - 3} more` : ''}`));
    }
    out.push(dim(`    thread: ${s.threads.slice(0, 2).join(', ')}${s.threads.length > 2 ? ` +${s.threads.length - 2}` : ''}`));

    for (const f of s.findings) {
        const tag = f.confidence === 'high' ? red('●') : yellow('○');
        out.push('');
        out.push(`    ${tag} ${bold(f.rule.title)}  ${dim(f.rule.tags.join('/'))}`);
        out.push(labeled('      ', 'why ', f.rule.why));
        out.push(labeled('      ', 'fix ', f.rule.fix));
        out.push(`      ${dim('per ')} ${dim(f.rule.guide)}`);
        if (f.traceFrame) out.push(`      ${dim('trace')} ${dim(f.traceFrame)}`);
    }
    if (!s.findings.length) out.push(dim('    no catalogued allocation anti-pattern matched · may be genuinely necessary allocation'));
    return out;
}

export function renderAllocation(report: AllocReport, classifier: Classifier, opts: { stacks?: boolean } = {}): string {
    const out: string[] = [];
    const push = (lines: string[]) => out.push(...lines, '');
    const md = report.metadata;
    const pm = md.platform_metadata;

    push([
        bold(`${pm?.brand ?? pm?.name ?? 'unknown platform'} ${pm?.version ?? ''}${pm?.minecraft_version ? ` (MC ${pm.minecraft_version})` : ''}`.trim()),
        dim(`allocation profile · ${report.windowCount} window(s) · ${report.threadCount} threads · ${md.sampler_engine ?? 'JAVA'} engine`),
        dim(`rule packs: ${report.packs.join(', ')} (${report.ruleCount} rules)`),
    ]);

    push([
        bold('How much is being allocated'),
        `  total sampled   ${bold(bytes(report.totalBytes))}${report.bytesPerTick !== null ? dim(` over ${report.ticks?.toLocaleString()} ticks`) : ''}`,
        ...(report.bytesPerTick !== null ? [`  ${bold('per tick')}        ${bold(bytes(report.bytesPerTick))} ${dim('· allocation rate is GC pressure; lower it and GC pauses shrink')}`] : []),
        dim('  Bytes here are objects allocated, not live heap. Allocation rate drives young-gen'),
        dim('  GC frequency, so the cure for GC pauses is almost always allocating less, not tuning.'),
    ]);

    const ownerLines = [bold('Where the allocation originates')];
    for (const { owner, bytes: b, share } of report.ownerBytes.slice(0, 10)) {
        if (share < 0.005) continue;
        const bar = '█'.repeat(Math.max(1, Math.round(share * 40)));
        const tint = classifier.isOurs(owner) ? cyan : dim;
        ownerLines.push(`  ${owner.padEnd(18)} ${pct(share).padStart(9)}  ${bytes(b).padStart(9)}  ${tint(bar)}`);
    }
    ownerLines.push('');
    ownerLines.push(
        report.oursShare < 0.02
            ? dim(`  ${pct(report.oursShare)} of allocation is in code you own. Most of it is platform, plugins or JDK`)
            : `  ${bold(pct(report.oursShare))} of allocation is in code you own`,
    );
    push(ownerLines);

    if (report.sites.length && report.attribution === 'owned') {
        push([
            bold(`Your allocation hotspots, ranked by bytes allocated (${report.sites.length})`),
            dim('Each byte is attributed to the nearest method you own on its own call stack, so'),
            dim('the JVM allocation stubs roll up into the code that drove them.'),
        ]);
        report.sites.forEach((s, i) => push(allocSite(s, i, report.totalBytes)));
    } else if (report.sites.length) {
        push([
            bold(`Top allocators, best effort (${report.sites.length})`),
            yellow('No configured codebase matched this profile, so these are the nearest application'),
            dim('or library method on each allocation stack: plugins and platform code you did not'),
            dim('configure. Point config.json at the relevant repo to blame your own methods precisely.'),
        ]);
        report.sites.forEach((s, i) => push(allocSite(s, i, report.totalBytes)));
    } else {
        push([bold('Allocation hotspots'), dim('no application frame found on any allocation stack · it is all JVM/JDK plumbing')]);
    }

    if (opts.stacks) {
        push([bold('Stacks'), dim('Biggest-allocating stack per hotspot, innermost first.')]);
        for (const s of report.sites) {
            out.push(bold(s.title));
            for (const line of s.stack) out.push(dim(`    ${line}`));
            out.push('');
        }
    }

    return out.join('\n');
}

export function renderScan(report: import('./scan.ts').ScanReport): string {
    const out: string[] = [];
    const push = (lines: string[]) => out.push(...lines, '');

    push([
        bold('Static source scan'),
        dim(`read ${report.filesScanned} files across ${report.codebases.join(', ') || '(no codebases)'} · ${report.ruleCount} rules with source patterns · packs: ${report.packs.join(', ')}`),
        yellow('These are places a catalogued anti-pattern appears in the code, not proof any is'),
        dim('hot. Cross-reference the top ones against a profile; a match in cold code is fine.'),
    ]);

    if (!report.filesScanned) {
        push([red('No source files read. Check "path", "sourceRoots" and "extensions" in your config.json.')]);
        return out.join('\n');
    }
    if (!report.results.length) {
        push([bold('Clean'), dim('no catalogued source pattern matched. Either the codebase is tidy or the packs need widening.')]);
        return out.join('\n');
    }

    for (const r of report.results) {
        const tags = dim(r.rule.tags.join('/'));
        const more = r.totalMatches > r.matches.length ? dim(` (showing ${r.matches.length} of ${r.totalMatches})`) : '';
        push([
            `${yellow('○')} ${bold(r.rule.title)}  ${tags}  ${bold(`${r.totalMatches}`)} ${dim(`match${r.totalMatches === 1 ? '' : 'es'} in ${r.fileCount} file${r.fileCount === 1 ? '' : 's'}`)}${more}`,
            labeled('    ', 'why ', r.rule.why),
            labeled('    ', 'fix ', r.rule.fix),
            ...r.matches.map((m) => `    ${cyan(`${m.repoPath}:${m.line}`)}  ${dim(m.text.length > 100 ? `${m.text.slice(0, 100)}…` : m.text)}`),
        ]);
    }

    const total = report.results.reduce((a, r) => a + r.totalMatches, 0);
    const supNote = report.suppressed ? ` · ${report.suppressed} silenced by spark-reader:ignore` : '';
    push([dim(`${total} total matches across ${report.results.length} rules${supNote}. Run a profile to see which of these actually ran hot.`)]);
    return out.join('\n');
}

export function renderHeap(report: HeapReport, classifier: Classifier, limit = 25): string {
    const out: string[] = [];
    out.push(bold(`Heap dump${report.generated ? ` · ${report.generated.toISOString()}` : ''}`));
    out.push(dim(`${bytes(report.totalSize)} across ${report.totalInstances.toLocaleString()} instances in ${report.rows.length} types`));
    out.push('');
    out.push(dim("spark's heap format is a flat class histogram with no reference graph, so nothing here"));
    out.push(dim('proves a leak. It shows what is large. Retention has to be argued from the code.'));
    out.push('');

    out.push(bold('By owner'));
    for (const g of byOwner(report)) {
        if (g.share < 0.005) continue;
        const tint = classifier.isOurs(g.owner) ? cyan : dim;
        out.push(
            `  ${g.owner.padEnd(18)} ${pct(g.share).padStart(8)}  ${bytes(g.size).padStart(9)}  ${tint('█'.repeat(Math.max(1, Math.round(g.share * 40))))}`,
        );
    }
    out.push('');

    if (report.suspects.length) {
        out.push(bold('Worth a look'));
        for (const { row, reason } of report.suspects.slice(0, 10)) {
            out.push(`  ${red('●')} ${bold(row.type)}`);
            out.push(`    ${bytes(row.size)} · ${row.instances.toLocaleString()} instances · ${bytes(row.avgSize)} avg`);
            out.push(`    ${reason}`);
            out.push('');
        }
    }

    if (report.ours.length) {
        out.push(bold('Your types by retained size'));
        for (const row of report.ours.slice(0, limit)) {
            out.push(`  ${bytes(row.size).padStart(9)}  ${String(row.instances).padStart(9)}  ${pct(row.share).padStart(8)}  ${row.type}`);
        }
        out.push('');
    } else {
        out.push(yellow('No types from your configured packages in the histogram.'));
        out.push(dim('Script classes usually hold their data in framework collections, so the bytes'));
        out.push(dim('land under java.util.* rather than under your class names.'));
        out.push('');
    }

    out.push(bold('Largest types overall'));
    for (const row of report.rows.slice(0, limit)) {
        const tint = classifier.isOurs(row.owner) ? cyan : (s: string) => s;
        out.push(`  ${bytes(row.size).padStart(9)}  ${String(row.instances).padStart(9)}  ${pct(row.share).padStart(8)}  ${tint(row.type)}`);
    }

    return out.join('\n');
}
