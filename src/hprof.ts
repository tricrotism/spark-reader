import { open } from 'node:fs/promises';
import type { HeapData, HeapEntry } from './types.ts';

/**
 * Streaming HPROF (JAVA PROFILE 1.0.x) reader that produces the same flat class
 * histogram spark's heap summary gives — {type, instances, size} per class — so
 * a real binary heap dump can feed the existing heap analysis.
 *
 * It deliberately does NOT build the object graph. A full hprof is far too large
 * to hold in memory (the file that motivated this was 3.6 GB), and the heap
 * report only needs a shallow histogram anyway. We stream the file once and keep
 * bounded state: a symbol table, a class-id→name map, an instance-size per class
 * and per-class running counts. Everything object-sized is skipped, not stored.
 *
 * Format reference: the classic HAT/HPROF binary layout. Records are
 *   u1 tag, u4 time, u4 length, <length bytes body>
 * and the heap-dump body is a stream of sub-records (CLASS/INSTANCE/ARRAY dumps
 * and GC roots). HotSpot's dumpHeap() — what `/spark heapdump`, jcmd
 * GC.heap_dump and -XX:+HeapDumpOnOutOfMemoryError all emit — uses only the
 * standard tag set handled below.
 */

// HPROF basic type codes → element size in bytes (object uses the id size).
const OBJECT = 2;
const TYPE_SIZE: Record<number, number> = {
    4: 1, // boolean
    5: 2, // char
    6: 4, // float
    7: 8, // double
    8: 1, // byte
    9: 2, // short
    10: 4, // int
    11: 8, // long
};
const PRIM_NAME: Record<number, string> = {
    4: 'boolean',
    5: 'char',
    6: 'float',
    7: 'double',
    8: 'byte',
    9: 'short',
    10: 'int',
    11: 'long',
};

// Shallow object arrays and primitive arrays carry no per-class instance_size in
// the dump, so we approximate their header the way HotSpot lays it out with
// compressed oops: 12-byte header + 4-byte length, 8-aligned. Instances use the
// exact instance_size from their CLASS_DUMP, so only array totals are estimates.
const ARRAY_HEADER = 16;

/** Cheap magic-byte check so callers can route a local file without reading it all. */
export async function isHprof(path: string): Promise<boolean> {
    let fh;
    try {
        fh = await open(path, 'r');
    } catch {
        return false; // not a local file (a bytebin code or URL) — let the normal path handle it
    }
    try {
        const buf = Buffer.alloc(13);
        const { bytesRead } = await fh.read(buf, 0, 13, 0);
        return bytesRead === 13 && buf.toString('latin1') === 'JAVA PROFILE ';
    } finally {
        await fh.close();
    }
}

/**
 * A forward-only byte cursor over the file. Reads land in a reusable window that
 * is compacted and refilled on demand; `skip` past the window seeks instead of
 * buffering, so skipping gigabytes of object bytes costs nothing.
 */
class Cursor {
    private buf = Buffer.allocUnsafe(1 << 23); // 8 MiB window
    private start = 0; // file offset of buf[0]
    private len = 0; // valid bytes in buf
    p = 0; // read offset within buf
    private readonly fh: Awaited<ReturnType<typeof open>>;
    readonly size: number;

    constructor(fh: Awaited<ReturnType<typeof open>>, size: number) {
        this.fh = fh;
        this.size = size;
    }

    /** Absolute file offset of the next unread byte. */
    get abs(): number {
        return this.start + this.p;
    }

    get eof(): boolean {
        return this.abs >= this.size;
    }

    /** Guarantee at least `n` contiguous bytes are available at `p`. */
    async need(n: number): Promise<void> {
        if (this.len - this.p >= n) return;
        if (this.p > 0) {
            this.buf.copyWithin(0, this.p, this.len);
            this.len -= this.p;
            this.start += this.p;
            this.p = 0;
        }
        if (n > this.buf.length) {
            const grown = Buffer.allocUnsafe(Math.max(n, this.buf.length * 2));
            this.buf.copy(grown, 0, 0, this.len);
            this.buf = grown;
        }
        while (this.len < n) {
            const { bytesRead } = await this.fh.read(this.buf, this.len, this.buf.length - this.len, this.start + this.len);
            if (bytesRead === 0) throw new Error(`hprof truncated at ${this.start + this.len} (wanted ${n})`);
            this.len += bytesRead;
        }
    }

    /** Advance by `n` bytes, seeking past the window rather than buffering large skips. */
    skip(n: number): void {
        const target = this.abs + n;
        if (target <= this.start + this.len) {
            this.p = target - this.start;
        } else {
            this.start = target;
            this.len = 0;
            this.p = 0;
        }
    }

    u1(): number {
        return this.buf[this.p++]!;
    }
    u2(): number {
        const v = this.buf.readUInt16BE(this.p);
        this.p += 2;
        return v;
    }
    u4(): number {
        const v = this.buf.readUInt32BE(this.p);
        this.p += 4;
        return v;
    }
    /** A 64-bit id as a bigint (used only as a map key, never arithmetic). */
    id(): bigint {
        const v = this.buf.readBigUInt64BE(this.p);
        this.p += 8;
        return v;
    }
    utf8(n: number): string {
        const v = this.buf.toString('utf8', this.p, this.p + n);
        this.p += n;
        return v;
    }
}

// Top-level record tags we care about; everything else is skipped by length.
const TAG_STRING = 0x01;
const TAG_LOAD_CLASS = 0x02;
const TAG_HEAP_DUMP = 0x0c;
const TAG_HEAP_DUMP_SEGMENT = 0x1c;

// Heap-dump sub-record tags.
const SUB_CLASS_DUMP = 0x20;
const SUB_INSTANCE_DUMP = 0x21;
const SUB_OBJECT_ARRAY = 0x22;
const SUB_PRIMITIVE_ARRAY = 0x23;

/**
 * JVM binary name → source name. Plain names swap `/` for `.`; array descriptors
 * (`[Lcom/foo/Bar;`, `[[I`) become `com.foo.Bar[]` / `int[][]`.
 */
function friendlyName(raw: string): string {
    if (!raw.startsWith('[')) return raw.replace(/\//g, '.');
    let dims = 0;
    while (raw[dims] === '[') dims++;
    const base = raw.slice(dims);
    let name: string;
    if (base.startsWith('L') && base.endsWith(';')) {
        name = base.slice(1, -1).replace(/\//g, '.');
    } else {
        name = { B: 'byte', C: 'char', D: 'double', F: 'float', I: 'int', J: 'long', S: 'short', Z: 'boolean', V: 'void' }[base] ?? base;
    }
    return name + '[]'.repeat(dims);
}

export type Progress = (message: string) => void;

/**
 * Stream a binary heap dump into the flat histogram the heap report consumes.
 * Bounded memory: state is per-class, never per-object.
 */
export async function histogramFromHprof(path: string, onProgress?: Progress): Promise<HeapData> {
    const fh = await open(path, 'r');
    try {
        const { size } = await fh.stat();
        const c = new Cursor(fh, size);

        // Header: "JAVA PROFILE 1.0.x\0", u4 id size, u8 timestamp (ms).
        await c.need(64);
        while (c.u1() !== 0) {
            /* consume the version string up to its NUL */
        }
        const idSize = c.u4();
        if (idSize !== 8 && idSize !== 4) throw new Error(`unsupported hprof id size ${idSize}`);
        const tsHigh = c.u4();
        const tsLow = c.u4();
        const generatedTime = tsHigh * 2 ** 32 + tsLow;
        const readId = idSize === 8 ? () => c.id() : () => BigInt(c.u4());

        // Symbol table and class metadata. Sized by distinct classes/symbols, not
        // by live objects, so these stay small even for a multi-GB dump.
        const strings = new Map<bigint, string>();
        const classNameId = new Map<bigint, bigint>(); // class object id → name string id
        const instanceSize = new Map<bigint, number>(); // class object id → shallow instance size
        const instCount = new Map<bigint, number>(); // class object id → live instance count
        const objArr = new Map<bigint, { count: number; elems: number }>(); // array class id → totals
        const primArr = new Map<number, { count: number; elems: number }>(); // basic type → totals

        const bump = (m: Map<bigint, number>, k: bigint) => m.set(k, (m.get(k) ?? 0) + 1);
        const arr = (m: Map<bigint, { count: number; elems: number }>, k: bigint, n: number) => {
            const cur = m.get(k) ?? { count: 0, elems: 0 };
            cur.count++;
            cur.elems += n;
            m.set(k, cur);
        };

        let lastReport = 0;
        while (!c.eof) {
            await c.need(9);
            const tag = c.u1();
            c.u4(); // time delta — unused
            const len = c.u4();
            const bodyEnd = c.abs + len;

            if (tag === TAG_STRING) {
                await c.need(idSize);
                const strId = readId();
                const n = len - idSize;
                await c.need(n);
                strings.set(strId, c.utf8(n));
            } else if (tag === TAG_LOAD_CLASS) {
                await c.need(idSize * 2 + 8);
                c.u4(); // class serial
                const classObjId = readId();
                c.u4(); // stack trace serial
                classNameId.set(classObjId, readId());
            } else if (tag === TAG_HEAP_DUMP || tag === TAG_HEAP_DUMP_SEGMENT) {
                while (c.abs < bodyEnd) {
                    await c.need(1);
                    const sub = c.u1();
                    if (sub === SUB_INSTANCE_DUMP) {
                        await c.need(idSize * 2 + 8);
                        c.skip(idSize + 4); // object id, stack trace serial
                        const classObjId = readId();
                        const nbytes = c.u4();
                        c.skip(nbytes);
                        bump(instCount, classObjId);
                    } else if (sub === SUB_OBJECT_ARRAY) {
                        await c.need(idSize * 2 + 8);
                        c.skip(idSize + 4); // array id, stack trace serial
                        const num = c.u4();
                        const arrClassId = readId();
                        c.skip(num * idSize);
                        arr(objArr, arrClassId, num);
                    } else if (sub === SUB_PRIMITIVE_ARRAY) {
                        await c.need(idSize + 9);
                        c.skip(idSize + 4); // array id, stack trace serial
                        const num = c.u4();
                        const type = c.u1();
                        c.skip(num * (TYPE_SIZE[type] ?? 1));
                        const cur = primArr.get(type) ?? { count: 0, elems: 0 };
                        cur.count++;
                        cur.elems += num;
                        primArr.set(type, cur);
                    } else if (sub === SUB_CLASS_DUMP) {
                        await c.need(idSize * 7 + 8);
                        const classObjId = readId();
                        c.skip(4 + idSize * 6); // stack trace + super/loader/signers/domain/2 reserved
                        instanceSize.set(classObjId, c.u4());
                        // Constant pool, then static fields, then instance fields —
                        // each a counted list whose values we only need to skip.
                        await c.need(2);
                        const cpCount = c.u2();
                        for (let i = 0; i < cpCount; i++) {
                            await c.need(3);
                            c.skip(2); // constant pool index
                            const t = c.u1();
                            c.skip(t === OBJECT ? idSize : (TYPE_SIZE[t] ?? 0));
                        }
                        await c.need(2);
                        const statics = c.u2();
                        for (let i = 0; i < statics; i++) {
                            await c.need(idSize + 1);
                            c.skip(idSize); // field name string id
                            const t = c.u1();
                            c.skip(t === OBJECT ? idSize : (TYPE_SIZE[t] ?? 0));
                        }
                        await c.need(2);
                        const fields = c.u2();
                        c.skip(fields * (idSize + 1)); // name id + type per instance field
                    } else {
                        // A GC root. All standard HotSpot roots are a leading id plus
                        // a fixed number of extra ids and plain bytes; skip exactly
                        // that so the sub-record stream stays aligned.
                        const shape = ROOT_SHAPE[sub];
                        if (shape === undefined) {
                            throw new Error(`unknown hprof heap sub-record 0x${sub.toString(16)} at ${c.abs - 1}`);
                        }
                        c.skip((1 + shape.ids) * idSize + shape.bytes);
                    }
                }
            }

            // Resync to the record boundary — covers skipped tags and any slack.
            if (c.abs !== bodyEnd) c.skip(bodyEnd - c.abs);

            if (onProgress && c.abs - lastReport > 256 * 1024 * 1024) {
                lastReport = c.abs;
                onProgress(`  · ${(c.abs / 1e9).toFixed(2)}/${(size / 1e9).toFixed(2)} GB\n`);
            }
        }

        // Materialise the histogram. Instances use the exact per-class shallow size;
        // arrays use header + elements × element size.
        const nameOf = (classObjId: bigint): string => {
            const nameId = classNameId.get(classObjId);
            const raw = nameId !== undefined ? strings.get(nameId) : undefined;
            return raw ? friendlyName(raw) : `unknown/0x${classObjId.toString(16)}`;
        };

        const entries: HeapEntry[] = [];
        for (const [classObjId, count] of instCount) {
            entries.push({ instances: count, size: count * (instanceSize.get(classObjId) ?? 0), type: nameOf(classObjId) });
        }
        for (const [arrClassId, { count, elems }] of objArr) {
            entries.push({ instances: count, size: count * ARRAY_HEADER + elems * idSize, type: nameOf(arrClassId) });
        }
        for (const [type, { count, elems }] of primArr) {
            entries.push({ instances: count, size: count * ARRAY_HEADER + elems * (TYPE_SIZE[type] ?? 1), type: `${PRIM_NAME[type] ?? 'prim'}[]` });
        }

        entries.sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
        entries.forEach((e, i) => {
            e.order = i + 1;
        });

        return { metadata: { generated_time: generatedTime }, entries };
    } finally {
        await fh.close();
    }
}

// Standard HotSpot GC-root sub-records, as (extra ids, extra bytes) after the
// leading object id. Total skip is (1 + ids) * idSize + bytes.
const ROOT_SHAPE: Record<number, { ids: number; bytes: number }> = {
    0xff: { ids: 0, bytes: 0 }, // ROOT UNKNOWN
    0x01: { ids: 1, bytes: 0 }, // ROOT JNI GLOBAL: + jni global ref id
    0x02: { ids: 0, bytes: 8 }, // ROOT JNI LOCAL: + u4 thread serial, u4 frame number
    0x03: { ids: 0, bytes: 8 }, // ROOT JAVA FRAME: + u4 thread serial, u4 frame number
    0x04: { ids: 0, bytes: 4 }, // ROOT NATIVE STACK: + u4 thread serial
    0x05: { ids: 0, bytes: 0 }, // ROOT STICKY CLASS
    0x06: { ids: 0, bytes: 4 }, // ROOT THREAD BLOCK: + u4 thread serial
    0x07: { ids: 0, bytes: 0 }, // ROOT MONITOR USED
    0x08: { ids: 0, bytes: 8 }, // ROOT THREAD OBJECT: + u4 thread serial, u4 stack trace serial
};
