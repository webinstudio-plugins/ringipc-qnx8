#define _POSIX_C_SOURCE 200809L
#include "ringipc_core.h"
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static int cmp_u64(const void *a, const void *b) {
    uint64_t ua = *(const uint64_t *)a;
    uint64_t ub = *(const uint64_t *)b;
    return (ua > ub) - (ua < ub);
}

typedef struct {
    ringipc_shm_t *ring;
    uint32_t count;
} mt_bench_t;

static void *bench_prod(void *arg) {
    mt_bench_t *b = (mt_bench_t *)arg;
    for (uint32_t seq = 1u; seq <= b->count; ++seq) {
        uint32_t p[4] = { seq, seq + 1u, seq + 2u, seq + 3u };
        int fire = 0;
        while (ringipc_try_push(b->ring, seq, 42u, seq, p, &fire) == RINGIPC_ERR_FULL) {}
    }
    return NULL;
}

static void *bench_cons(void *arg) {
    mt_bench_t *b = (mt_bench_t *)arg;
    uint32_t got = 0u;
    ringipc_slot_t s;
    while (got < b->count) {
        if (ringipc_try_pop(b->ring, &s) == RINGIPC_OK) {
            got += 1u;
        } else {
            ringipc_arm_doorbell(b->ring);
            if (ringipc_count(b->ring) > 0u) ringipc_disarm_doorbell(b->ring);
        }
    }
    return NULL;
}

int main(int argc, char **argv) {
    const char *bench_path = argc > 1 ? argv[1] : "benchmarks/ci_gcc_results.json";
    const char *trace_path = argc > 2 ? argv[2] : "benchmarks/golden_trace.json";
    const char *compiler   = argc > 3 ? argv[3] : "GCC";

    /* 1. 64-step deterministic protocol golden trace (matches docs/lib/ringipc-twin.mjs bit-for-bit) */
    static ringipc_shm_t ring;
    ringipc_init(&ring);

    FILE *tf = fopen(trace_path, "wb");
    if (!tf) { perror("fopen trace"); return 1; }
    fprintf(tf, "{\n  \"compiler\": \"%s\",\n  \"steps\": [\n", compiler);

    uint32_t seq = 0u;
    for (int step = 0; step < 64; ++step) {
        const char *op = "PUSH";
        ringipc_status_t st = RINGIPC_OK;
        int fired_pulse = 0;
        uint32_t slot_crc = 0u;

        if (step == 0 || step == 24) {
            ringipc_arm_doorbell(&ring);
        }

        if (step < 18) {
            /* Fill 16 slots + 2 backpressure drops (steps 16, 17) */
            seq += 1u;
            uint32_t pl[4] = { seq * 11u, seq * 17u, seq ^ 0x5A5A5A5Au, (uint32_t)step };
            st = ringipc_try_push(&ring, seq, 100u, (uint32_t)(step * 50), pl, &fired_pulse);
            if (st == RINGIPC_OK) {
                slot_crc = ring.slots[(atomic_load(&ring.producer.head) - 1u) & RINGIPC_MASK].crc32c;
            }
        } else if (step < 34) {
            /* Drain 16 slots; corrupt slot at step 22 for CRC-32C proof */
            op = "POP";
            if (step == 22) {
                uint32_t idx = atomic_load(&ring.consumer.tail) & RINGIPC_MASK;
                ring.slots[idx].payload[0] ^= 0x1u;
            }
            ringipc_slot_t s;
            st = ringipc_try_pop(&ring, &s);
            slot_crc = s.crc32c;
        } else if (step < 50) {
            /* Second burst with seq gap on step 40 + doorbell re-armed at step 34 */
            if (step == 34) ringipc_arm_doorbell(&ring);
            seq += (step == 40) ? 3u : 1u;
            uint32_t pl[4] = { seq * 7u, seq + 99u, seq ^ 0x13579BDFu, (uint32_t)step };
            st = ringipc_try_push(&ring, seq, 200u, (uint32_t)(step * 50), pl, &fired_pulse);
            if (st == RINGIPC_OK) {
                slot_crc = ring.slots[(atomic_load(&ring.producer.head) - 1u) & RINGIPC_MASK].crc32c;
            }
        } else {
            /* Drain remaining 14 frames */
            op = "POP";
            ringipc_slot_t s;
            st = ringipc_try_pop(&ring, &s);
            slot_crc = s.crc32c;
        }

        fprintf(tf,
            "    {\"step\":%d,\"op\":\"%s\",\"status\":%d,\"count\":%u,\"fired_pulse\":%d,"
            "\"pulses_sent\":%u,\"pulses_coalesced\":%u,\"dropped\":%u,\"crc_errors\":%u,\"seq_gaps\":%u,"
            "\"slot_crc\":\"0x%08x\",\"prod_hash\":\"0x%08x\",\"cons_hash\":\"0x%08x\"}%s\n",
            step + 1, op, (int)st, ringipc_count(&ring), fired_pulse,
            ring.producer.pulses_sent_total, ring.producer.pulses_coalesced_total,
            ring.producer.dropped_full_total, ring.consumer.crc_errors_total, ring.consumer.seq_gaps_total,
            slot_crc, ring.producer.producer_audit_hash, ring.consumer.consumer_audit_hash,
            (step == 63 ? "" : ","));
    }
    fprintf(tf,
        "  ],\n"
        "  \"final_prod_hash\": \"0x%08x\",\n"
        "  \"final_cons_hash\": \"0x%08x\"\n"
        "}\n",
        ring.producer.producer_audit_hash, ring.consumer.consumer_audit_hash);
    fclose(tf);

    uint32_t g_prod_hash = ring.producer.producer_audit_hash;
    uint32_t g_cons_hash = ring.consumer.consumer_audit_hash;

    /* 2. Single-thread push+pop latency (100k samples) */
    enum { SAMPLES = 100000 };
    static uint64_t lat[SAMPLES];
    ringipc_init(&ring);
    ringipc_slot_t s;
    for (uint32_t i = 1u; i <= SAMPLES; ++i) {
        uint32_t p[4] = { i, i * 2u, i * 3u, i * 4u };
        uint64_t t0 = now_ns();
        ringipc_try_push(&ring, i, 1u, i, p, NULL);
        ringipc_try_pop(&ring, &s);
        uint64_t t1 = now_ns();
        lat[i - 1u] = t1 - t0;
    }
    qsort(lat, SAMPLES, sizeof(uint64_t), cmp_u64);

    /* 3. Real 2-thread SPSC throughput benchmark (1,000,000 frames) */
    ringipc_init(&ring);
    mt_bench_t mt = { .ring = &ring, .count = 1000000u };
    pthread_t tp, tc;
    uint64_t mt0 = now_ns();
    pthread_create(&tp, NULL, bench_prod, &mt);
    pthread_create(&tc, NULL, bench_cons, &mt);
    pthread_join(tp, NULL);
    pthread_join(tc, NULL);
    uint64_t mt1 = now_ns();
    double elapsed_s = (double)(mt1 - mt0) / 1e9;
    double mmsg_s = elapsed_s > 0.0 ? (1.0 / elapsed_s) : 0.0;
    double coalesced_pct = (ring.producer.pulses_sent_total + ring.producer.pulses_coalesced_total) > 0u
        ? (100.0 * (double)ring.producer.pulses_coalesced_total /
           (double)(ring.producer.pulses_sent_total + ring.producer.pulses_coalesced_total))
        : 0.0;

    FILE *bf = fopen(bench_path, "wb");
    if (!bf) { perror("fopen bench"); return 1; }
    fprintf(bf,
        "{\n"
        "  \"compiler\": \"%s\",\n"
        "  \"samples\": %d,\n"
        "  \"roundtrip_push_pop_ns\": {\"p50\": %llu, \"p99\": %llu, \"p999\": %llu, \"max\": %llu},\n"
        "  \"mt_1m_frames\": {\n"
        "    \"frames\": 1000000,\n"
        "    \"elapsed_ms\": %.2f,\n"
        "    \"throughput_mmsg_s\": %.3f,\n"
        "    \"pulses_sent\": %u,\n"
        "    \"pulses_coalesced\": %u,\n"
        "    \"pulse_reduction_pct\": %.2f\n"
        "  },\n"
        "  \"golden_prod_hash\": \"0x%08x\",\n"
        "  \"golden_cons_hash\": \"0x%08x\"\n"
        "}\n",
        compiler, SAMPLES,
        (unsigned long long)lat[SAMPLES / 2],
        (unsigned long long)lat[(SAMPLES * 99) / 100],
        (unsigned long long)lat[(SAMPLES * 999) / 1000],
        (unsigned long long)lat[SAMPLES - 1],
        elapsed_s * 1000.0, mmsg_s,
        ring.producer.pulses_sent_total, ring.producer.pulses_coalesced_total, coalesced_pct,
        g_prod_hash, g_cons_hash);
    fclose(bf);

    printf("Benchmark (%s): push+pop p50=%llu ns p99=%llu ns | 1M MT %.2f ms (%.2f M msg/s, %.2f%% pulses coalesced) | prod=0x%08x cons=0x%08x\n",
        compiler, (unsigned long long)lat[SAMPLES / 2], (unsigned long long)lat[(SAMPLES * 99) / 100],
        elapsed_s * 1000.0, mmsg_s, coalesced_pct, g_prod_hash, g_cons_hash);
    return 0;
}
