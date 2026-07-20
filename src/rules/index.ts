import type { Model, Node } from '../types.ts';
import { SOURCE_LINE_COMMENT } from './shared.ts';
import { JVM_RULES } from './jvm.ts';
import { KOTLIN_RULES } from './kotlin.ts';
import { GROOVY_RULES } from './groovy.ts';
import { PAPER_RULES } from './paper.ts';
import { FOLIA_RULES } from './folia.ts';
import { MCHUB_RULES } from './mchub.ts';

export type { Rule } from './shared.ts';
import type { Rule } from './shared.ts';

/**
 * Rule packs.
 *
 * Packs are layered in order and a later pack REPLACES an earlier rule with the
 * same id. That is how the codebase-specific pack works without duplicating
 * everything: `list-contains-in-loop` exists generically in jvm.ts, and mchub.ts
 * overrides just its `fix` and `guide` to cite CLAUDE.md. Point this tool at a
 * different server and you still get the generic rule.
 */
export const PACKS: Record<string, Rule[]> = {
    jvm: JVM_RULES,
    kotlin: KOTLIN_RULES,
    groovy: GROOVY_RULES,
    paper: PAPER_RULES,
    folia: FOLIA_RULES,
    mchub: MCHUB_RULES,
};

/** Order matters — later packs override earlier ones by rule id. */
const PACK_ORDER = ['jvm', 'kotlin', 'groovy', 'paper', 'folia', 'mchub'];

/**
 * Decide which packs apply by looking at what is actually in the profile,
 * so this works on a vanilla server, a Paper server with no Groovy, or MCHub.
 */
export function detectPacks(model: Model): string[] {
    const evidence = { kotlin: false, groovy: false, paper: false, folia: false, mchub: false };

    for (const frame of model.frames.values()) {
        const c = frame.className;
        // Kotlin stdlib / coroutines frames prove Kotlin is running — the user's
        // own Kotlin classes carry their package prefix, not `kotlin.`.
        if (!evidence.kotlin && (c.startsWith('kotlin.') || c.startsWith('kotlinx.'))) {
            evidence.kotlin = true;
        }
        if (!evidence.groovy && (c.startsWith('org.codehaus.groovy.') || c.startsWith('groovy.'))) {
            evidence.groovy = true;
        }
        if (
            !evidence.paper &&
            (c.startsWith('net.minecraft.') || c.startsWith('org.bukkit.') || c.startsWith('io.papermc.'))
        ) {
            evidence.paper = true;
        }
        // Folia's regionised threading package is Folia-only — not in regular Paper
        if (!evidence.folia && c.startsWith('io.papermc.paper.threadedregions.')) {
            evidence.folia = true;
        }
        if (!evidence.mchub && (c.startsWith('scripts.') || c.startsWith('com.ngxdev.'))) {
            evidence.mchub = true;
        }
    }

    return [
        'jvm',
        ...(evidence.kotlin ? ['kotlin'] : []),
        ...(evidence.groovy ? ['groovy'] : []),
        ...(evidence.paper ? ['paper'] : []),
        ...(evidence.folia ? ['folia'] : []),
        ...(evidence.mchub ? ['mchub'] : []),
    ];
}

export function resolveRules(packs: string[]): Rule[] {
    const byId = new Map<string, Rule>();
    for (const name of PACK_ORDER) {
        if (!packs.includes(name)) continue;
        for (const rule of PACKS[name] ?? []) byId.set(rule.id, rule);
    }
    // packs not in PACK_ORDER (user-supplied) layer on last
    for (const name of packs) {
        if (PACK_ORDER.includes(name)) continue;
        for (const rule of PACKS[name] ?? []) byId.set(rule.id, rule);
    }
    return [...byId.values()];
}

/** Where a rule fired, and how much to trust it. */
export interface Finding {
    rule: Rule;
    confidence: 'high' | 'medium';
    /** The frame in the hot stack that matched, if the trace signal fired. */
    traceFrame?: string;
    /** The source line that matched, if the source signal fired. */
    sourceLine?: { n: number; text: string };
}

export function matchTrace(rule: Rule, stack: Node[]): string | null {
    if (!rule.trace) return null;
    for (const node of stack) {
        const key = `${node.className}#${node.methodName}`;
        if (rule.trace.test(key)) return key;
    }
    return null;
}

export function matchSource(rule: Rule, lines: Array<{ n: number; text: string }>): { n: number; text: string } | null {
    if (!rule.source) return null;
    for (const line of lines) {
        if (SOURCE_LINE_COMMENT.test(line.text)) continue; // don't fire on commented-out code
        if (rule.source.test(line.text)) return line;
    }
    return null;
}

/**
 * Run rules against one hot frame's stack and mapped source. A rule needs at
 * least one signal. The trace signal proves it ran; source alone only says the
 * pattern is nearby, which is a hint rather than a verdict.
 */
export function evaluate(
    rules: Rule[],
    stack: Node[],
    sourceLines: Array<{ n: number; text: string }>,
): Finding[] {
    const out: Finding[] = [];
    for (const rule of rules) {
        const traceFrame = matchTrace(rule, stack);
        const sourceLine = matchSource(rule, sourceLines);
        if (!traceFrame && !sourceLine) continue;

        out.push({
            rule,
            confidence: traceFrame ? 'high' : 'medium',
            ...(traceFrame ? { traceFrame } : {}),
            ...(sourceLine ? { sourceLine } : {}),
        });
    }
    return out;
}
