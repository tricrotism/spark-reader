#!/usr/bin/env node
/**
 * Builds a synthetic spark profile with a KNOWN regression planted in it, so the
 * pipeline can be verified without waiting on a real incident.
 *
 * The tree is written in spark's real wire shape, a flat node pool plus
 * children_refs, so this exercises the pool walk, not a convenient fiction.
 * Class names are real mchub2 classes so source resolution is exercised too.
 *
 * Ground truth planted here:
 *   - window index 4 is the bad one (mspt_max 180, tps 12)
 *   - scripts.shared.utils.CustomMenuUtils.buildLore goes 4.8% -> 37.5% there
 *   - it runs .each{} over lore and re-parses MiniMessage inside the closure
 *
 * Expected: the tool ranks window 4 worst, names buildLore the top regression,
 * maps it to CustomMenuUtils.groovy:198, and fires groovy-closure-hot-path and
 * minimessage-per-tick.
 */
import protobuf from 'protobufjs';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROTO_DIR = join(HERE, '..', 'proto');

const BASE_WINDOW = Math.floor(Date.UTC(2026, 6, 17, 14, 0, 0) / 60_000);
const WINDOWS = [0, 1, 2, 3, 4, 5].map((i) => BASE_WINDOW + i);
const BAD = 4;

// pool index -> node. Refs point into this same array, exactly as spark emits.
const POOL = [
    /* 0 */ {
        class_name: 'org.codehaus.groovy.runtime.DefaultGroovyMethods',
        method_name: 'each',
        times: [1, 1, 1, 1, 20, 1],
        children_refs: [],
    },
    /* 1 */ {
        class_name: 'net.kyori.adventure.text.minimessage.MiniMessageImpl',
        method_name: 'deserialize',
        times: [2, 2, 2, 2, 30, 2],
        children_refs: [],
    },
    /* 2 */ {
        class_name: 'scripts.shared.utils.CustomMenuUtils$_buildLore_closure3',
        method_name: 'doCall',
        line_number: 199,
        times: [4, 4, 4, 4, 55, 4],
        children_refs: [0, 1],
    },
    /* 3 */ {
        class_name: 'scripts.shared.utils.CustomMenuUtils',
        method_name: 'buildLore',
        line_number: 198,
        times: [5, 5, 5, 5, 60, 5],
        children_refs: [2],
    },
    /* 4 */ {
        class_name: 'net.minecraft.server.level.ServerLevel',
        method_name: 'tick',
        times: [100, 100, 100, 100, 100, 100],
        children_refs: [],
    },
];

const MSPT = [45, 44, 46, 45, 180, 44];
const TPS = [20, 20, 19.9, 20, 12, 20];
const PLAYERS = [180, 182, 190, 195, 240, 188];

function windowStats(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    WINDOWS.forEach((id, i) => {
        out[String(id)] = {
            ticks: 1200,
            tps: TPS[i],
            mspt_median: (MSPT[i] as number) / 3,
            mspt_max: MSPT[i],
            players: PLAYERS[i],
            entities: 8000,
            chunks: 1500,
            start_time: id * 60_000,
            end_time: (id + 1) * 60_000,
            duration: 60_000,
        };
    });
    return out;
}

async function main(): Promise<void> {
    const root = new protobuf.Root();
    root.resolvePath = (_o, target) => (isAbsolute(target) ? target : join(PROTO_DIR, target));
    await root.load(join(PROTO_DIR, 'spark', 'spark_sampler.proto'), { keepCase: true });

    const SamplerData = root.lookupType('spark.SamplerData');

    const payload = {
        metadata: {
            start_time: BASE_WINDOW * 60_000,
            end_time: (BASE_WINDOW + WINDOWS.length) * 60_000,
            interval: 10_000,
            comment: 'synthetic fixture with a planted regression in window 4',
            number_of_ticks: 7200,
            sampler_mode: 'EXECUTION',
            sampler_engine: 'JAVA',
            platform_metadata: {
                name: 'Paper',
                version: '1.21.1-R0.1',
                minecraft_version: '1.21.1',
                brand: 'Paper',
                type: 'SERVER',
            },
        },
        threads: [
            {
                name: 'Server thread',
                children: POOL,
                children_refs: [3, 4],
                times: [105, 105, 105, 105, 160, 105],
            },
        ],
        time_windows: WINDOWS,
        time_window_statistics: windowStats(),
        class_sources: {},
    };

    // fromObject accepts the string enum names; verify() would demand numbers,
    // so round-trip through a decode instead to prove the bytes are real.
    const message = SamplerData.fromObject(payload);
    const buf = SamplerData.encode(message).finish();

    const roundTripped = SamplerData.toObject(SamplerData.decode(buf), {
        longs: Number,
        enums: String,
        defaults: true,
        arrays: true,
    }) as { threads?: Array<{ children?: unknown[] }>; time_windows?: number[] };
    if (roundTripped.threads?.[0]?.children?.length !== POOL.length) {
        throw new Error('fixture failed to round-trip: node pool did not survive encode/decode');
    }
    if (roundTripped.time_windows?.length !== WINDOWS.length) {
        throw new Error('fixture failed to round-trip: time windows did not survive encode/decode');
    }
    const out = join(HERE, 'fixture.sparkprofile');
    await writeFile(out, buf);
    process.stdout.write(`wrote ${out} (${buf.length} bytes)\n`);
    process.stdout.write(`ground truth: window index ${BAD} (id ${WINDOWS[BAD]}) is the bad one\n`);

    await writeHeap(root);
}

/**
 * A heap histogram with a planted unbounded-collection suspect: a retained
 * closure count that only a leak would produce.
 */
async function writeHeap(root: protobuf.Root): Promise<void> {
    await root.load(join(PROTO_DIR, 'spark', 'spark_heap.proto'), { keepCase: true });
    const HeapData = root.lookupType('spark.HeapData');

    const entries = [
        { order: 1, instances: 4_200_000, size: 268_000_000, type: 'byte[]' },
        { order: 2, instances: 1_800_000, size: 86_000_000, type: 'java.lang.String' },
        { order: 3, instances: 900_000, size: 43_000_000, type: 'java.util.HashMap$Node' },
        { order: 4, instances: 640_000, size: 30_720_000, type: 'scripts.shared.utils.CustomMenuUtils$_buildLore_closure3' },
        { order: 5, instances: 310_000, size: 14_880_000, type: 'scripts.shared.features.pve.entities.SpawnedMob' },
        { order: 6, instances: 12_000, size: 9_600_000, type: 'net.minecraft.world.level.chunk.LevelChunk' },
        { order: 7, instances: 2_400, size: 1_200_000, type: 'com.ngxdev.arkgroovy.helper.scheduler.HelperTask' },
    ];

    const message = HeapData.fromObject({
        metadata: {
            generated_time: Date.UTC(2026, 6, 17, 14, 5, 0),
            platform_metadata: { name: 'Paper', version: '1.21.1-R0.1', minecraft_version: '1.21.1', brand: 'Paper' },
        },
        entries,
    });
    const buf = HeapData.encode(message).finish();
    const out = join(HERE, 'fixture.sparkheap');
    await writeFile(out, buf);
    process.stdout.write(`wrote ${out} (${buf.length} bytes)\n`);
}

main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.stack : String(e)}\n`);
    process.exitCode = 1;
});
