#include "ringipc_core.h"
#include <string.h>

#define RINGIPC_MAGIC   0x52495043u /* "RIPC" */
#define RINGIPC_VERSION 1u

static uint32_t crc32c_feed_u32(uint32_t crc, uint32_t v) {
    for (int b = 0; b < 4; ++b) {
        crc ^= (v >> (uint32_t)(b * 8)) & 0xFFu;
        for (int bit = 0; bit < 8; ++bit) {
            if ((crc & 1u) != 0u) {
                crc = (crc >> 1u) ^ 0x82F63B78u; /* Castagnoli polynomial */
            } else {
                crc >>= 1u;
            }
        }
    }
    return crc;
}

uint32_t ringipc_crc32c(const ringipc_slot_t *slot) {
    if (slot == NULL) {
        return 0u;
    }
    uint32_t crc = 0xFFFFFFFFu;
    crc = crc32c_feed_u32(crc, slot->seq);
    crc = crc32c_feed_u32(crc, slot->topic_id);
    crc = crc32c_feed_u32(crc, slot->timestamp_us);
    for (uint32_t i = 0u; i < RINGIPC_PAYLOAD_WORDS; ++i) {
        crc = crc32c_feed_u32(crc, slot->payload[i]);
    }
    return ~crc;
}

static uint32_t fnv1a_feed_u32(uint32_t h, uint32_t v) {
    for (int i = 0; i < 4; ++i) {
        h ^= (v >> (uint32_t)(i * 8)) & 0xFFu;
        h *= 0x01000193u;
    }
    return h;
}

void ringipc_init(ringipc_shm_t *ring) {
    if (ring == NULL) {
        return;
    }
    memset(ring, 0, sizeof(*ring));
    ring->magic = RINGIPC_MAGIC;
    ring->version = RINGIPC_VERSION;
    ring->capacity = RINGIPC_CAPACITY;
    atomic_init(&ring->producer.head, 0u);
    atomic_init(&ring->consumer.tail, 0u);
    atomic_init(&ring->consumer.consumer_waiting, 0u);
    ring->producer.producer_audit_hash = RINGIPC_AUDIT_FNV_INIT;
    ring->consumer.consumer_audit_hash = RINGIPC_AUDIT_FNV_INIT;
}

ringipc_status_t ringipc_try_push(
    ringipc_shm_t *ring,
    uint32_t seq,
    uint32_t topic_id,
    uint32_t timestamp_us,
    const uint32_t payload[RINGIPC_PAYLOAD_WORDS],
    int *should_pulse)
{
    if (ring == NULL || payload == NULL) {
        return RINGIPC_ERR_INVALID;
    }
    if (should_pulse != NULL) {
        *should_pulse = 0;
    }

    uint32_t head = atomic_load_explicit(&ring->producer.head, memory_order_relaxed);
    uint32_t tail = atomic_load_explicit(&ring->consumer.tail, memory_order_acquire);
    uint32_t used = head - tail;

    if (used >= RINGIPC_CAPACITY) {
        ring->producer.dropped_full_total += 1u;
        ring->producer.producer_audit_hash = fnv1a_feed_u32(ring->producer.producer_audit_hash, 0xFFFF0001u);
        ring->producer.producer_audit_hash = fnv1a_feed_u32(ring->producer.producer_audit_hash, seq);
        return RINGIPC_ERR_FULL;
    }

    ringipc_slot_t *slot = &ring->slots[head & RINGIPC_MASK];
    slot->seq = seq;
    slot->topic_id = topic_id;
    slot->timestamp_us = timestamp_us;
    for (uint32_t i = 0u; i < RINGIPC_PAYLOAD_WORDS; ++i) {
        slot->payload[i] = payload[i];
    }
    slot->crc32c = ringipc_crc32c(slot);

    /* Release-store publishes slot payload before advancing head; seq_cst fence orders doorbell check */
    atomic_store_explicit(&ring->producer.head, head + 1u, memory_order_release);
    atomic_thread_fence(memory_order_seq_cst);

    ring->producer.produced_total += 1u;

    /* Edge-triggered QNX Pulse coalescing: fire pulse ONLY if consumer is actively armed/waiting */
    uint32_t waiting = atomic_load_explicit(&ring->consumer.consumer_waiting, memory_order_acquire);
    if (waiting != 0u) {
        uint32_t expected = 1u;
        if (atomic_compare_exchange_strong_explicit(
                &ring->consumer.consumer_waiting, &expected, 0u,
                memory_order_acq_rel, memory_order_relaxed)) {
            ring->producer.pulses_sent_total += 1u;
            if (should_pulse != NULL) {
                *should_pulse = 1;
            }
        } else {
            ring->producer.pulses_coalesced_total += 1u;
        }
    } else {
        ring->producer.pulses_coalesced_total += 1u;
    }

    uint32_t h = ring->producer.producer_audit_hash;
    h = fnv1a_feed_u32(h, seq);
    h = fnv1a_feed_u32(h, slot->crc32c);
    h = fnv1a_feed_u32(h, (should_pulse != NULL && *should_pulse) ? 1u : 0u);
    ring->producer.producer_audit_hash = h;
    return RINGIPC_OK;
}

ringipc_status_t ringipc_try_pop(ringipc_shm_t *ring, ringipc_slot_t *out_slot) {
    if (ring == NULL || out_slot == NULL) {
        return RINGIPC_ERR_INVALID;
    }

    uint32_t tail = atomic_load_explicit(&ring->consumer.tail, memory_order_relaxed);
    uint32_t head = atomic_load_explicit(&ring->producer.head, memory_order_acquire);
    if (tail == head) {
        return RINGIPC_ERR_EMPTY;
    }

    ringipc_slot_t tmp = ring->slots[tail & RINGIPC_MASK];
    atomic_store_explicit(&ring->consumer.tail, tail + 1u, memory_order_release);

    uint32_t expected_crc = ringipc_crc32c(&tmp);
    *out_slot = tmp;

    if (expected_crc != tmp.crc32c) {
        ring->consumer.crc_errors_total += 1u;
        ring->consumer.consumer_audit_hash = fnv1a_feed_u32(ring->consumer.consumer_audit_hash, 0xFFFF0003u);
        ring->consumer.consumer_audit_hash = fnv1a_feed_u32(ring->consumer.consumer_audit_hash, tmp.seq);
        return RINGIPC_ERR_CRC;
    }

    ringipc_status_t st = RINGIPC_OK;
    if (ring->consumer.has_last_seq && tmp.seq != (ring->consumer.last_seq + 1u)) {
        ring->consumer.seq_gaps_total += 1u;
        st = RINGIPC_ERR_SEQ_GAP;
    }
    ring->consumer.last_seq = tmp.seq;
    ring->consumer.has_last_seq = 1u;
    ring->consumer.consumed_total += 1u;

    uint32_t h = ring->consumer.consumer_audit_hash;
    h = fnv1a_feed_u32(h, tmp.seq);
    h = fnv1a_feed_u32(h, tmp.crc32c);
    h = fnv1a_feed_u32(h, (uint32_t)st);
    ring->consumer.consumer_audit_hash = h;
    return st;
}

void ringipc_arm_doorbell(ringipc_shm_t *ring) {
    if (ring == NULL) return;
    atomic_store_explicit(&ring->consumer.consumer_waiting, 1u, memory_order_release);
    atomic_thread_fence(memory_order_seq_cst);
}

void ringipc_disarm_doorbell(ringipc_shm_t *ring) {
    if (ring == NULL) return;
    atomic_store_explicit(&ring->consumer.consumer_waiting, 0u, memory_order_release);
}

uint32_t ringipc_count(const ringipc_shm_t *ring) {
    if (ring == NULL) return 0u;
    uint32_t head = atomic_load_explicit(&ring->producer.head, memory_order_acquire);
    uint32_t tail = atomic_load_explicit(&ring->consumer.tail, memory_order_acquire);
    return head - tail;
}
