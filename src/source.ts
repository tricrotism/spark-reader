import { createHash } from 'node:crypto';
import { readFile, readdir, stat, mkdir, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Codebase, Config } from './types.ts';

/**
 * Resolves a runtime class name to a file on disk.
 *
 * mchub2 declares real packages (`package scripts.shared.utils`) mirroring the
 * layout under versions/{universal,v1_21_R1}, so a fully-qualified name maps
 * onto a path. But one .groovy file can declare several classes and the file
 * name doesn't always match, so index the declarations instead of guessing paths.
 */

const TYPE_DECL =
    /^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|private|protected|static|final|abstract|sealed|open|data|internal)\s+)*(?:class|interface|enum|trait|object|record)\s+([A-Za-z_]\w*)/;
const PACKAGE_DECL = /^\s*package\s+([\w.]+)/;

export interface Location {
    file: string;
    line: number;
}

export type SourceIndex = Map<string, Location>;

const extsOf = (cb: Codebase): string[] => cb.extensions;

const SKIP = new Set(['.git', 'node_modules', 'target', '.idea', 'build', '.gradle']);

async function* walk(dir: string): AsyncGenerator<string> {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return; // configured root doesn't exist; the caller reports it
    }
    for (const e of entries) {
        if (SKIP.has(e.name)) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) yield* walk(full);
        else yield full;
    }
}

export interface Found {
    file: string;
    /** The source root the file was found under, which is the package root. */
    root: string;
}

export async function* sourceFiles(config: Config): AsyncGenerator<Found> {
    for (const cb of config.codebases) {
        const exts = extsOf(cb);
        for (const sr of cb.sourceRoots) {
            const root = join(cb.path, sr);
            for await (const file of walk(root)) {
                if (exts.some((e) => file.endsWith(e))) yield { file, root };
            }
        }
    }
}

/**
 * A Groovy file with no class declaration still becomes a class: GroovyScriptEngine
 * names it after the script's path relative to the script root, so
 * scripts/servers/sun/hotfix.groovy runs as class `scripts.servers.sun.hotfix`.
 * Those frames are real and common (`hotfix.run`, `fixes.run`), so derive the
 * implicit name from the path rather than only indexing declared types.
 */
function implicitClassName(found: Found): string {
    const rel = relative(found.root, found.file).split(sep).join('/');
    return rel.replace(/\.[^./]+$/, '').split('/').join('.');
}

async function indexFile(found: Found, index: SourceIndex): Promise<void> {
    let text: string;
    try {
        text = await readFile(found.file, 'utf8');
    } catch {
        return;
    }
    const lines = text.split(/\r?\n/);
    let pkg = '';
    let declared = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!pkg) {
            const p = PACKAGE_DECL.exec(line);
            if (p) {
                pkg = p[1]!;
                continue;
            }
        }
        const t = TYPE_DECL.exec(line);
        if (t) {
            declared = true;
            const fqcn = pkg ? `${pkg}.${t[1]}` : t[1]!;
            // first declaration wins; sourceRoots are scanned in config order
            if (!index.has(fqcn)) index.set(fqcn, { file: found.file, line: i + 1 });
        }
    }

    // script-body files, and a path-derived alias for declared ones, registered
    // only if nothing better claimed the name
    const implicit = implicitClassName(found);
    if (!index.has(implicit)) index.set(implicit, { file: found.file, line: declared ? 1 : 1 });
}

export async function buildIndex(config: Config): Promise<SourceIndex> {
    const index: SourceIndex = new Map();
    for await (const found of sourceFiles(config)) await indexFile(found, index);
    return index;
}

const CACHE = join(process.cwd(), '.cache', 'source-index.json');

/** Cheap enough to recompute every run: path, size and mtime of every file across the roots, in scan order. */
async function signature(config: Config): Promise<string> {
    const hash = createHash('sha1');
    for await (const found of sourceFiles(config)) {
        const s = await stat(found.file);
        hash.update(`${found.root}\0${found.file}\0${s.size}\0${s.mtimeMs}\n`);
    }
    return hash.digest('hex');
}

/** With no codebases the index is empty and the cache is left alone, so a metadata-only run does not wipe it. */
export async function loadIndex(config: Config, opts: { refresh?: boolean } = {}): Promise<SourceIndex> {
    if (!config.codebases.length) return new Map();
    const sig = await signature(config);
    if (!opts.refresh) {
        try {
            const cached = JSON.parse(await readFile(CACHE, 'utf8')) as {
                signature: string;
                entries: Array<[string, Location]>;
            };
            if (cached.signature === sig) return new Map(cached.entries);
        } catch {
            // no usable cache, so rebuild
        }
    }
    const index = await buildIndex(config);
    try {
        await mkdir(join(process.cwd(), '.cache'), { recursive: true });
        await writeFile(CACHE, JSON.stringify({ signature: sig, entries: [...index] }));
    } catch {
        // the cache is an optimisation, not a requirement
    }
    return index;
}

export function resolve(index: SourceIndex, className: string): Location | null {
    return index.get(className) ?? null;
}

/**
 * The frame's method name as written in source. JVM synthetic names wrap it:
 * `lambda$reload$3` (javac), `reload$lambda$17` (kotlinc), `access$reload`,
 * `reload$default`. Constructors and static init have no name to search for.
 */
export function sourceMethodName(methodName: string): string | null {
    if (methodName.startsWith('<')) return null;
    const bare = methodName.replace(/^(?:lambda|access)\$/, '');
    return bare.split('$')[0] || null;
}

const DECL_KEYWORDS_NOT_TYPES = '(?!(?:return|new|throw|else|yield|await|case|assert|if|while|for|in|is|as)\\s)';

function methodDecl(name: string): RegExp {
    const n = name.replace(/[$]/g, '\\$');
    return new RegExp(
        '^\\s*(?:@\\w+(?:\\([^)]*\\))?\\s+)*' +
            '(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|suspend|inline|operator|infix|tailrec|native|default)\\s+)*' +
            '(?:<[^>]*>\\s+)?' +
            `(?:fun\\s+(?:<[^>]*>\\s*)?(?:[\\w.<>?]+\\.)?|def\\s+(?:[\\w.<>\\[\\]?]+\\s+)?|${DECL_KEYWORDS_NOT_TYPES}[\\w.<>\\[\\]?,]+\\s+)` +
            `${n}\\s*\\(`,
    );
}

/**
 * Where to point for a blamed method when spark carries no line number, which
 * is every frame from the async engine. The class declaration is the fallback,
 * but it lands on imports and fields, so source rules would scan the wrong code.
 */
export async function locate(index: SourceIndex, className: string, methodName: string): Promise<Location | null> {
    const cls = resolve(index, className);
    if (!cls) return null;
    const name = sourceMethodName(methodName);
    if (!name) return cls;
    let lines: string[];
    try {
        lines = (await readFile(cls.file, 'utf8')).split(/\r?\n/);
    } catch {
        return cls;
    }
    const decl = methodDecl(name);
    // the class's own body first, since one file can declare several classes
    for (let i = cls.line - 1; i < lines.length; i++) if (decl.test(lines[i]!)) return { file: cls.file, line: i + 1 };
    for (let i = 0; i < cls.line - 1; i++) if (decl.test(lines[i]!)) return { file: cls.file, line: i + 1 };
    return cls;
}

export interface SourceLine {
    n: number;
    text: string;
}

/** Read a window of source around a line. */
export async function readAround(file: string, line: number, context = 4): Promise<SourceLine[]> {
    let text: string;
    try {
        text = await readFile(file, 'utf8');
    } catch {
        return [];
    }
    const lines = text.split(/\r?\n/);
    const from = Math.max(0, line - 1 - context);
    const to = Math.min(lines.length, line + context);
    const out: SourceLine[] = [];
    for (let i = from; i < to; i++) out.push({ n: i + 1, text: lines[i]! });
    return out;
}

export function repoRelative(config: Config, file: string): string {
    for (const cb of config.codebases) {
        const rel = relative(cb.path, file);
        if (!rel.startsWith('..')) return `${cb.name}/${rel.split(sep).join('/')}`;
    }
    return file;
}
