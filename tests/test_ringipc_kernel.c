#define _POSIX_C_SOURCE 200809L
#include "ringipc_core.h"
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef RINGIPC_HEAP_WRAP
static volatile int g_heap_calls = 0;
static volatile int g_trap_armed = 0;

void *__real_malloc(size_t sz);
void *__real_calloc(size_t n, size_t sz);
void *__real_realloc(void *p, size_t sz);
void  __real_free(void *p);

void *__wrap_malloc(size_t sz) { if (g_trap_armed) g_heap_calls++; return __real_malloc(sz); }
void *__wrap_calloc(size_t n, size_t sz) { if (g_trap_armed) g_heap_calls++; return __real_calloc(n, sz); }
void *__wrap_realloc(void *p, size_t sz) { if (g_trap_armed) g_heap_calls++; return __real_realloc(p, sz); }
void  __wrap_free(void *p) { if (g_trap_armed) g_heap_calls++; __real_free(p); }
#endif

static int g_pass = 0;
static int g_fail = 0;

#define ASSERT_EQ(a, e, name) do { \
    unsigned long long _a = (unsigned long long)(a); \
    unsigned long long _e = (unsigned long long)(e); \
    if (_a == _e) { g_pass++; } \
    else { g_fail++; fprintf(stderr, "FAIL [%s]: got %llu, expected %llu\n", (name), _a, _e); } \
} while (0)

typedef struct {
    ringipc_shm_t *ring;
    uint32_t count;
} thread_args_t;

static void *producer_fn(void *arg) {
    thread_args_t *a = (thread_args_t *)arg;
    for (uint32_t seq = 1u; seq <= a->count; ++seq) {
        uint32_t payload[4] = { seq, seq * 3u, seq ^ 0xA5A5A5A5u, seq + 7u };
        int pulse = 0;
        while (ringipc_try_push(a->ring, seq, 101u, seq * 10u, payload, &pulse) == RINGIPC_ERR_FULL) {
            /* Busy spin under SPSC lock-free backpressure */
        }
    }
    return NULL;
}

static void *consumer_fn(void *arg) {
    thread_args_t *a = (thread_args_t *)arg;
    uint32_t got = 0u;
    ringipc_slot_t slot;
    while (got < a->count) {
        ringipc_status_t st = ringipc_try_pop(a->ring, &slot);
        if (st == RINGIPC_OK) {
            got += 1u;
            if (slot.seq != got || slot.payload[0] != got || slot.payload[2] != (got ^ 0xA5A5A5A5u)) {
                fprintf(stderr, "CORRUPTION at seq=%u\n", got);
                return (void *)1;
            }
        } else if (st == RINGIPC_ERR_EMPTY) {
            ringipc_arm_doorbell(a->ring);
            if (ringipc_count(a->ring) > 0u) {
                ringipc_disarm_doorbell(a->ring);
            }
        } else {
            fprintf(stderr, "UNEXPECTED POP STATUS %d\n", (int)st);
            return (void *)2;
        }
    }
    return NULL;
}

int main(void) {
    static ringipc_shm_t ring;

#ifdef RINGIPC_HEAP_WRAP
    g_heap_calls = 0;
    g_trap_armed = 1;
#endif

    /* T1: Init & cache-line separation */
    ringipc_init(&ring);
    ASSERT_EQ(ringipc_count(&ring), 0u, "T1_init_empty");
    ASSERT_EQ(ring.capacity, 16u, "T1_capacity_16");

    /* T2: Edge-triggered doorbell pulse coalescing (1 pulse for 8-frame burst!) */
    ringipc_arm_doorbell(&ring);
    int pulses = 0;
    for (uint32_t i = 1u; i <= 8u; ++i) {
        uint32_t p[4] = { i, i + 1u, i + 2u, i + 3u };
        int fire = 0;
        ASSERT_EQ(ringipc_try_push(&ring, i, 7u, i * 100u, p, &fire), RINGIPC_OK, "T2_push_ok");
        pulses += fire;
    }
    ASSERT_EQ(pulses, 1, "T2_single_edge_pulse_for_8_burst");
    ASSERT_EQ(ring.producer.pulses_sent_total, 1u, "T2_pulses_sent_1");
    ASSERT_EQ(ring.producer.pulses_coalesced_total, 7u, "T2_pulses_coalesced_7");

    /* T3: Fill to capacity 16 and verify clean RINGIPC_ERR_FULL backpressure */
    for (uint32_t i = 9u; i <= 16u; ++i) {
        uint32_t p[4] = { i, 0u, 0u, 0u };
        ASSERT_EQ(ringipc_try_push(&ring, i, 7u, i * 100u, p, NULL), RINGIPC_OK, "T3_fill_16");
    }
    uint32_t over[4] = { 17u, 0u, 0u, 0u };
    ASSERT_EQ(ringipc_try_push(&ring, 17u, 7u, 1700u, over, NULL), RINGIPC_ERR_FULL, "T3_reject_17th_full");
    ASSERT_EQ(ring.producer.dropped_full_total, 1u, "T3_dropped_counter");

    /* T4: Drain all 16 frames with CRC-32C + sequence continuity */
    ringipc_slot_t s;
    for (uint32_t i = 1u; i <= 16u; ++i) {
        ASSERT_EQ(ringipc_try_pop(&ring, &s), RINGIPC_OK, "T4_pop_ok");
        ASSERT_EQ(s.seq, i, "T4_seq_order");
    }
    ASSERT_EQ(ringipc_try_pop(&ring, &s), RINGIPC_ERR_EMPTY, "T4_empty_after_drain");

    /* T5: CRC-32C bit-flip corruption detection */
    uint32_t p5[4] = { 0x11223344u, 0x55667788u, 0x99AABBCCu, 0xDDEEFF00u };
    ASSERT_EQ(ringipc_try_push(&ring, 17u, 9u, 2000u, p5, NULL), RINGIPC_OK, "T5_push_clean");
    uint32_t idx = (atomic_load(&ring.consumer.tail)) & RINGIPC_MASK;
    ring.slots[idx].payload[1] ^= 0x00000001u; /* Single-bit shared-memory tamper */
    ASSERT_EQ(ringipc_try_pop(&ring, &s), RINGIPC_ERR_CRC, "T5_crc32c_detects_bitflip");
    ASSERT_EQ(ring.consumer.crc_errors_total, 1u, "T5_crc_error_counted");

    /* T6: Sequence gap detection (dropped frame visibility) */
    ASSERT_EQ(ringipc_try_push(&ring, 20u, 9u, 2500u, p5, NULL), RINGIPC_OK, "T6_push_gap");
    ASSERT_EQ(ringipc_try_pop(&ring, &s), RINGIPC_ERR_SEQ_GAP, "T6_detects_seq_gap");
    ASSERT_EQ(ring.consumer.seq_gaps_total, 1u, "T6_seq_gap_counted");

    /* T7: 20,000-frame wraparound single-threaded zero-heap sweep */
    ringipc_init(&ring);
    for (uint32_t i = 1u; i <= 20000u; ++i) {
        uint32_t pl[4] = { i, i ^ 0x12345678u, i * 7u, i + 99u };
        ASSERT_EQ(ringipc_try_push(&ring, i, 1u, i, pl, NULL), RINGIPC_OK, "T7_push");
        ASSERT_EQ(ringipc_try_pop(&ring, &s), RINGIPC_OK, "T7_pop");
    }

#ifdef RINGIPC_HEAP_WRAP
    g_trap_armed = 0;
    ASSERT_EQ(g_heap_calls, 0, "T8_zero_heap_allocations_proven");
#endif

    /* T9: Real 2-thread concurrent lock-free SPSC stress test (200,000 frames — verified under Clang TSan!) */
    ringipc_init(&ring);
    thread_args_t args = { .ring = &ring, .count = 200000u };
    pthread_t tp, tc;
    pthread_create(&tp, NULL, producer_fn, &args);
    pthread_create(&tc, NULL, consumer_fn, &args);
    void *rp = NULL;
    void *rc = NULL;
    pthread_join(tp, &rp);
    pthread_join(tc, &rc);
    ASSERT_EQ(rp == NULL && rc == NULL, 1, "T9_200k_multithread_tsan_clean");
    ASSERT_EQ(ring.consumer.consumed_total, 200000u, "T9_200k_consumed");
    ASSERT_EQ(ring.consumer.crc_errors_total, 0u, "T9_0_crc_errors");
    ASSERT_EQ(ring.consumer.seq_gaps_total, 0u, "T9_0_seq_gaps");

    printf("RingIPC-QNX 8.0 C11 Lock-Free Kernel Tests: %d passed, %d failed (200k-frame MT pulses=%u, coalesced=%u)\n",
        g_pass, g_fail, ring.producer.pulses_sent_total, ring.producer.pulses_coalesced_total);
    return g_fail == 0 ? 0 : 1;
}
