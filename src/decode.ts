import protobuf from 'protobufjs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join } from 'node:path';
import type { HeapData, SamplerData, SparkType } from './types.ts';

const PROTO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'proto');

let rootPromise: Promise<protobuf.Root> | null = null;

function loadRoot(): Promise<protobuf.Root> {
    if (!rootPromise) {
        const root = new protobuf.Root();
        // resolve `import "spark/spark.proto"` against our vendored proto dir.
        // protobufjs runs this for the entry files too, which already carry an
        // absolute path, so leave those alone.
        root.resolvePath = (_origin, target) => (isAbsolute(target) ? target : join(PROTO_DIR, target));
        rootPromise = root.load(
            [join(PROTO_DIR, 'spark', 'spark_sampler.proto'), join(PROTO_DIR, 'spark', 'spark_heap.proto')],
            { keepCase: true },
        );
    }
    return rootPromise;
}

const MESSAGES = {
    sampler: 'spark.SamplerData',
    heap: 'spark.HeapData',
} as const;

export type Decoded =
    | { type: 'sampler'; data: SamplerData }
    | { type: 'heap'; data: HeapData };

/**
 * Decode a raw spark protobuf buffer. When `type` is null (a local file carries
 * no content-type) try each decoder and keep the one that yields a coherent
 * result. Sampler and heap are structurally distinct enough for this to be safe.
 */
export async function decode(buffer: Buffer, type: SparkType | null): Promise<Decoded> {
    const root = await loadRoot();

    const attempt = (kind: keyof typeof MESSAGES): unknown => {
        const Message = root.lookupType(MESSAGES[kind]);
        return Message.toObject(Message.decode(buffer), {
            longs: Number,
            enums: String,
            defaults: true,
            arrays: true,
        });
    };

    if (type === 'health') {
        throw new Error('health reports are not supported yet. Pass a profiler or heap dump.');
    }

    if (type && type in MESSAGES) {
        const kind = type as keyof typeof MESSAGES;
        return kind === 'sampler'
            ? { type: 'sampler', data: attempt(kind) as SamplerData }
            : { type: 'heap', data: attempt(kind) as HeapData };
    }

    for (const kind of ['sampler', 'heap'] as const) {
        try {
            const data = attempt(kind);
            if (kind === 'sampler' && (data as SamplerData).threads?.length) {
                return { type: 'sampler', data: data as SamplerData };
            }
            if (kind === 'heap' && (data as HeapData).entries?.length) {
                return { type: 'heap', data: data as HeapData };
            }
        } catch {
            // try the next decoder
        }
    }

    throw new Error('could not decode buffer as spark sampler or heap data');
}
