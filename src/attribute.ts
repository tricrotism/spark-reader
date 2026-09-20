import { isWaiting, nativeWorkKind } from './idle.ts';
import type { Config, Node } from './types.ts';

/**
 * Classifies a stack frame by owner.
 *
 * "Ours" is defined entirely by config, not hardcoded. Point config.json at any
 * repo with any package prefixes and this works on it. The built-in categories
 * below only cover the platform underneath, and are checked AFTER the configured
 * codebases so your own packages always win.
 */

export type Owner = string;

export const PLATFORM_OWNERS: Array<{ owner: Owner; prefixes: string[] }> = [
    { owner: 'groovy', prefixes: ['org.codehaus.groovy.', 'groovy.lang.', 'groovy.util.', 'groovy.transform.'] },
    {
        owner: 'minecraft',
        prefixes: [
            'net.minecraft.',
            'org.bukkit.',
            'io.papermc.',
            'com.destroystokyo.',
            'org.spigotmc.',
            'ca.spottedleaf.', // regionised threading / concurrentutil
            'io.github.togar2.', // common Folia-fork utils
            'gg.pufferfish.',
            'me.jellysquid.',
        ],
    },
    { owner: 'adventure', prefixes: ['net.kyori.'] },
    { owner: 'netty', prefixes: ['io.netty.'] },
    { owner: 'jdk', prefixes: ['java.', 'javax.', 'jdk.', 'sun.', 'com.sun.'] },
];

// async-profiler emits native frames with the shared object as the class name
const NATIVE_CLASS = /^(native|\[unknown\]|.*\.so(\.\d+)*|.*\.dll|.*\.dylib)$/;

export interface Normalised {
    className: string;
    /** For a closure frame, the method it was written inside. */
    declaredIn: string | null;
    synthetic: boolean;
}

/**
 * Groovy compiles a closure written in method `foo` of class `Bar` into
 * `Bar$_foo_closure1`, nesting further for closures inside closures. Peel that
 * back to the declaring class plus the method it was written in.
 */
export function normaliseClass(className: string): Normalised {
    if (!className) return { className: '', declaredIn: null, synthetic: false };

    // closure form: Bar$_foo_closure1 -> Bar, written inside foo()
    const closure = /\$_([A-Za-z0-9]+)_closure\d+/.exec(className);
    if (closure) {
        return { className: className.slice(0, className.indexOf('$_')), declaredIn: closure[1] ?? null, synthetic: true };
    }

    // inner/anonymous class: Vanish$1, Foo$Bar -> the outer class, which is the
    // file you'd actually open
    const dollar = className.indexOf('$');
    if (dollar > 0) return { className: className.slice(0, dollar), declaredIn: null, synthetic: true };

    return { className, declaredIn: null, synthetic: false };
}

// arkgroovy compiles with indy = true, so script frames sit under a layer of
// invokedynamic glue. These frames are the bridge, never the cause, so blame
// walks straight through them to find the code someone actually wrote.
const GLUE_PREFIXES = [
    'java.lang.invoke.',
    'org.codehaus.groovy.runtime.callsite',
    'org.codehaus.groovy.runtime.ScriptBytecodeAdapter',
    'org.codehaus.groovy.vmplugin.',
    'org.codehaus.groovy.reflection.',
    'groovy.lang.MetaClass',
    'groovy.lang.Closure',
    'jdk.internal.reflect.',
];

export function isGlue(className: string): boolean {
    return GLUE_PREFIXES.some((p) => className.startsWith(p));
}

export interface Classifier {
    ownerOf(className: string, methodName?: string): Owner;
    isOurs(owner: Owner): boolean;
    /** Names of the configured codebases, in config order. */
    ourNames: string[];
}

/**
 * Third-party roots that get shaded into plugin jars.
 *
 * spark maps a class to whichever jar loaded it, which is a fact about the
 * classloader and not about responsibility. `it.unimi.dsi.fastutil` credited to
 * one chat plugin is true and useless: the server's fastutil time is almost all
 * NMS calling it. So these never terminate a blame walk and never widen to a
 * package prefix. A row still reads `plugin:X` when spark named it and nothing
 * called it, because at that point spark's answer is the only one there is.
 */
const SHADED_ROOTS = [
    'it.unimi.dsi.',
    'com.google.',
    'org.apache.',
    'kotlin.',
    'kotlinx.',
    'net.kyori.',
    'io.netty.',
    'com.mojang.',
    'org.slf4j.',
    'com.zaxxer.',
    'org.bson.',
    'com.mongodb.',
    'dev.morphia.',
    'org.sqlite.',
    'com.fasterxml.',
    'org.objectweb.',
    'com.github.benmanes.',
];

/** True for a library whose caller, not its classloader, is the responsible party. */
export function isShadedLibrary(className: string): boolean {
    return SHADED_ROOTS.some((r) => className.startsWith(r));
}

/**
 * package prefix -> the one plugin it belongs to, where that is unambiguous.
 *
 * spark only records a source for classes it resolved, ~1,300 on a real profile,
 * so a plugin's hot inner class routinely misses. Exo-Topper printed as 0% of a
 * profile it owned 74% of one thread pool in, purely because the two classes
 * spark happened to name were not the ones that ran hot. Widening a miss to the
 * longest package prefix that maps to exactly one plugin recovers it.
 */
function buildPackageIndex(classSources: Record<string, string>): Map<string, string | null> {
    const seen = new Map<string, string | null>();

    for (const [className, source] of Object.entries(classSources)) {
        if (isShadedLibrary(className)) continue;
        const segments = className.split('.');
        // at least two segments: `com` or `me` alone is shared by everyone
        for (let i = 2; i < segments.length; i++) {
            const prefix = segments.slice(0, i).join('.');
            const current = seen.get(prefix);
            if (current === undefined) seen.set(prefix, source);
            else if (current !== source) seen.set(prefix, null); // ambiguous
        }
    }

    return seen;
}

export function buildClassifier(config: Config, classSources: Record<string, string> = {}): Classifier {
    const packageIndex = buildPackageIndex(classSources);
    const ours = config.codebases.map((c) => ({ name: c.name, prefixes: c.packages, exclude: c.exclude ?? [] }));
    const ourNames = ours.map((o) => o.name);
    const ourSet = new Set(ourNames);
    const cache = new Map<string, Owner>();

    return {
        ourNames,
        isOurs: (owner) => ourSet.has(owner),
        ownerOf(className, methodName = '') {
            const cacheKey = `${className}#${methodName}`;
            const hit = cache.get(cacheKey);
            if (hit !== undefined) return hit;

            const owner = classify(className, methodName);
            cache.set(cacheKey, owner);
            return owner;
        },
    };

    function classify(className: string, methodName: string): Owner {
        if (!className) return 'unknown';

        const { className: base } = normaliseClass(className);

        // configured codebases win over everything, except a more-specific
        // exclude prefix (a shaded/vendored dep inside an owned namespace)
        for (const o of ours) {
            if (o.prefixes.some((p) => base.startsWith(p)) && !o.exclude.some((p) => base.startsWith(p))) {
                return o.name;
            }
        }

        if (NATIVE_CLASS.test(base)) {
            if (methodName && isWaiting(base, methodName)) return 'waiting';
            const kind = methodName ? nativeWorkKind(base, methodName) : null;
            if (kind === 'gc') return 'native:gc';
            if (kind === 'jit') return 'native:jit';
            return 'native';
        }

        if (methodName && isWaiting(base, methodName)) return 'waiting';

        for (const { owner, prefixes } of PLATFORM_OWNERS) {
            if (prefixes.some((p) => base.startsWith(p))) return owner;
        }

        // spark records which plugin/mod each class came from
        const source = classSources[base] ?? classSources[className] ?? inferSource(base);
        return source ? `plugin:${source}` : 'other';
    }

    function inferSource(className: string): string | null {
        if (isShadedLibrary(className)) return null;
        const segments = className.split('.');
        for (let i = segments.length - 1; i >= 2; i--) {
            const hit = packageIndex.get(segments.slice(0, i).join('.'));
            if (hit) return hit;
        }
        return null;
    }
}

/**
 * Walk a stack (innermost first) to the nearest frame we own. A hot
 * `ArrayList.contains` frame is only actionable once you know which of our
 * methods called it.
 */
export function blameFrame(
    stack: Node[],
    classifier: Classifier,
): { node: Node; owner: Owner; depth: number } | null {
    for (let i = 0; i < stack.length; i++) {
        const node = stack[i]!;
        const owner = classifier.ownerOf(node.className, node.methodName);
        if (classifier.isOurs(owner)) return { node, owner, depth: i };
    }
    return null;
}
