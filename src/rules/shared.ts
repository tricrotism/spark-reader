/**
 * A performance anti-pattern the profiler can catch.
 *
 * Two independent signals:
 *   trace   a frame in the live stack. Strong, because it actually ran.
 *   source  a regex over the mapped source line. Locates and confirms it.
 *
 * A `trace` regex must match a class#method that GENUINELY appears in a JVM
 * stack trace. An invented-but-plausible class name is worse than no rule: it
 * never fires and quietly implies the check was performed.
 */
export interface Rule {
    id: string;
    title: string;
    /** 'jvm' | 'groovy' | 'paper' | 'minecraft' | 'mchub' | 'arkgroovy' | 'gc' | ... */
    tags: string[];
    /** Matched against `${className}#${methodName}` of any frame in the hot stack. */
    trace?: RegExp;
    /** Matched against a single line of source text. */
    source?: RegExp;
    why: string;
    fix: string;
    /** Attribution: a doc section, or the source of the claim. */
    guide: string;
}

/** Lines that are commented out shouldn't fire source rules. */
export const SOURCE_LINE_COMMENT = /^\s*(\/\/|\*|\/\*)/;
