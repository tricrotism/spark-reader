import { readFile } from 'node:fs/promises';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import type { SparkType } from './types.ts';

const BYTEBIN = 'https://spark-usercontent.lucko.me';

const CONTENT_TYPES: Record<string, SparkType> = {
    'application/x-spark-sampler': 'sampler',
    'application/x-spark-heap': 'heap',
    'application/x-spark-health': 'health',
};

export interface Loaded {
    type: SparkType | null;
    buffer: Buffer;
    code: string;
    contentType?: string;
}

// spark compresses uploads, and depending on the path the original
// Content-Encoding may already have been applied by fetch() or not at all, so
// sniff magic bytes rather than trusting headers.
function decompress(buf: Buffer): Buffer {
    if (buf.length < 2) return buf;
    if (buf[0] === 0x1f && buf[1] === 0x8b) return gunzipSync(buf);
    if (buf[0] === 0x78) return inflateSync(buf); // zlib
    if (buf[0] === 0x1b && buf[1] === 0x2f) return brotliDecompressSync(buf);
    return buf;
}

type Target = { kind: 'url'; url: string; code: string } | { kind: 'file'; path: string; code: string };

function parseTarget(target: string): Target {
    if (/^https?:\/\//.test(target)) {
        const url = new URL(target);
        // accept a viewer link as well as a direct bytebin url
        if (url.hostname === 'spark.lucko.me') {
            const code = url.pathname.replace(/^\/+|\/+$/g, '');
            return { kind: 'url', url: `${BYTEBIN}/${code}`, code };
        }
        return { kind: 'url', url: target, code: url.pathname.replace(/^\/+/, '') };
    }
    if (/^[a-zA-Z0-9]{6,20}$/.test(target)) {
        return { kind: 'url', url: `${BYTEBIN}/${target}`, code: target };
    }
    return { kind: 'file', path: target, code: target };
}

/** Load raw spark data from a bytebin code, a viewer/bytebin URL, or a local file. */
export async function load(target: string): Promise<Loaded> {
    const t = parseTarget(target);

    if (t.kind === 'file') {
        return { type: null, buffer: decompress(await readFile(t.path)), code: t.code };
    }

    const res = await fetch(t.url, {
        headers: { 'User-Agent': 'spark-reader (MCHub internal tooling)' },
    });
    if (!res.ok) {
        throw new Error(`bytebin returned ${res.status} ${res.statusText} for ${t.url}`);
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
    const buffer = decompress(Buffer.from(await res.arrayBuffer()));

    return { type: CONTENT_TYPES[contentType] ?? null, buffer, code: t.code, contentType };
}
