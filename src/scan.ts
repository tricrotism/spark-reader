import { readFile } from 'node:fs/promises';
import { repoRelative, sourceFiles } from './source.ts';
import { SOURCE_LINE_COMMENT, type Rule } from './rules/shared.ts';
import type { Config } from './types.ts';

/**
 * Static source scan.
 *
 * The profiler answers "what actually ran hot". This answers a different
 * question by reading the codebase directly: "where do the catalogued
 * anti-patterns appear at all", with no profile required. It runs each rule's
 * `source` regex (the same verified patterns the profiler uses to confirm a hot
 * frame) over every configured source file.
 *
 * These are `○`-confidence by nature: a match is a place the pattern occurs, not
 * proof it is hot. A `.each {}` in cold startup code is fine. So the scan is a
 * worklist to cross-reference against a profile, not a verdict on its own, and
 * it deliberately drops the broadest heuristic rules (see SCAN_EXCLUDE) that only
 * mean something when a trace also fired.
 */

export interface ScanMatch {
    repoPath: string;
    line: number;
    text: string;
}

export interface ScanRuleResult {
    rule: Rule;
    /** Capped for display. */
    matches: ScanMatch[];
    /** True number of matches before the display cap. */
    totalMatches: number;
    fileCount: number;
}

export interface ScanReport {
    filesScanned: number;
    codebases: string[];
    packs: string[];
    ruleCount: number;
    /** Matches silenced by an inline `spark-reader:ignore` comment. */
    suppressed: number;
    results: ScanRuleResult[];
}

/**
 * Inline suppression for intentional patterns the rules can't reason about (a
 * documented-by-design AtomicInteger, an API helper that IS the global-scope
 * wrapper). A comment `spark-reader:ignore` silences ALL rules; add rule ids to
 * scope it: `// spark-reader:ignore atomic-contention, folia-...`. It covers the
 * comment's own line (trailing) and the next line (comment-above-the-code).
 */
const IGNORE_DIRECTIVE = /spark-reader:ignore\b[ \t]*([a-z0-9,\- \t]*)/i;
const RULE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

function parseIgnores(lines: string[]): Map<number, Set<string> | 'all'> {
    const map = new Map<number, Set<string> | 'all'>();
    for (let i = 0; i < lines.length; i++) {
        const m = IGNORE_DIRECTIVE.exec(lines[i]!);
        if (!m) continue;
        const ids = (m[1] ?? '').split(/[\s,]+/).filter((t) => RULE_ID.test(t));
        const val: Set<string> | 'all' = ids.length ? new Set(ids) : 'all';
        for (const ln of [i + 1, i + 2]) {
            // 1-based lines: this line (trailing comment) and the next (leading comment)
            const cur = map.get(ln);
            if (cur === 'all') continue;
            if (val === 'all') map.set(ln, 'all');
            else {
                const s = cur instanceof Set ? cur : new Set<string>();
                for (const id of val) s.add(id);
                map.set(ln, s);
            }
        }
    }
    return map;
}

// Rules whose `source` pattern is a deliberate broad heuristic. It flags every
// compound assignment and every interpolated string, and is only a true positive
// when a trace also fired. In a pure static scan they are pure noise.
const SCAN_EXCLUDE = new Set(['groovy-reference-boxing', 'kotlin-captured-var-boxing']);

/** A groovy/kotlin-tagged rule only makes sense on that language's files. */
function appliesTo(rule: Rule, file: string): boolean {
    if (rule.tags.includes('groovy') && !file.endsWith('.groovy')) return false;
    if (rule.tags.includes('kotlin') && !(file.endsWith('.kt') || file.endsWith('.kts'))) return false;
    return true;
}

export async function scanCodebase(config: Config, rules: Rule[], packs: string[], opts: { limitPerRule?: number } = {}): Promise<ScanReport> {
    const scannable = rules.filter((r) => r.source && !SCAN_EXCLUDE.has(r.id));
    const acc = new Map<string, { rule: Rule; matches: ScanMatch[]; files: Set<string> }>();
    for (const r of scannable) acc.set(r.id, { rule: r, matches: [], files: new Set() });

    let filesScanned = 0;
    let suppressed = 0;
    for await (const found of sourceFiles(config)) {
        let text: string;
        try {
            text = await readFile(found.file, 'utf8');
        } catch {
            continue;
        }
        filesScanned++;
        const repoPath = repoRelative(config, found.file);
        const lines = text.split(/\r?\n/);
        const ignores = parseIgnores(lines);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (SOURCE_LINE_COMMENT.test(line)) continue;
            const sup = ignores.get(i + 1);
            for (const r of scannable) {
                if (!appliesTo(r, found.file)) continue;
                if (r.source!.test(line)) {
                    if (sup === 'all' || (sup instanceof Set && sup.has(r.id))) {
                        suppressed++;
                        continue;
                    }
                    const entry = acc.get(r.id)!;
                    entry.matches.push({ repoPath, line: i + 1, text: line.trim() });
                    entry.files.add(found.file);
                }
            }
        }
    }

    const limit = opts.limitPerRule ?? 12;
    const results: ScanRuleResult[] = [...acc.values()]
        .filter((e) => e.matches.length > 0)
        // most-frequent first; it is the loudest signal even if not the hottest
        .sort((a, b) => b.matches.length - a.matches.length)
        .map((e) => ({ rule: e.rule, matches: e.matches.slice(0, limit), totalMatches: e.matches.length, fileCount: e.files.size }));

    return { filesScanned, codebases: config.codebases.map((c) => c.name), packs, ruleCount: scannable.length, suppressed, results };
}
