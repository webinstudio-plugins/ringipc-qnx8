#ifndef RINGIPC_CORE_H
#define RINGIPC_CORE_H

#include <stdint.h>
#include <stddef.h>
#include <stdatomic.h>
#include <stdalign.h>

#ifdef __cplusplus
extern "C" {
#endif

#define RINGIPC_CACHELINE_BYTES 64u
#define RINGIPC_CAPACITY        16u /* Power of two for lock-free mask indexing */
#define RINGIPC_MASK            (RINGIPC_CAPACITY - 1u)
#define RINGIPC_PAYLOAD_WORDS   4u  /* 16 bytes fixed payload per slot */
#define RINGIPC_AUDIT_FNV_INIT  0x811C9DC5u

typedef enum {
    RINGIPC_OK           = 0,
    RINGIPC_ERR_FULL     = 1,
    RINGIPC_ERR_EMPTY    = 2,
    RINGIPC_ERR_CRC      = 3,
    RINGIPC_ERR_SEQ_GAP  = 4,
    RINGIPC_ERR_INVALID  = 5
} ringipc_status_t;

typedef struct {
    uint32_t seq;
    uint32_t topic_id;
    uint32_t timestamp_us;
    uint32_t payload[RINGIPC_PAYLOAD_WORDS];
    uint32_t crc32c;
} ringipc_slot_t;

typedef struct {
    alignas(RINGIPC_CACHELINE_BYTES) _Atomic uint32_t head;
    uint32_t produced_total;
    uint32_t dropped_full_total;
    uint32_t pulses_sent_total;
    uint32_t pulses_coalesced_total;
    uint32_t producer_audit_hash;
} ringipc_producer_line_t;

typedef struct {
    alignas(RINGIPC_CACHELINE_BYTES) _Atomic uint32_t tail;
    _Atomic uint32_t consumer_waiting;
    uint32_t consumed_total;
    uint32_t crc_errors_total;
    uint32_t seq_gaps_total;
    uint32_t last_seq;
    uint8_t  has_last_seq;
    uint32_t consumer_audit_hash;
} ringipc_consumer_line_t;

typedef struct {
    uint32_t magic;
    uint32_t version;
    uint32_t capacity;
    ringipc_producer_line_t producer;
    ringipc_consumer_line_t consumer;
    alignas(RINGIPC_CACHELINE_BYTES) ringipc_slot_t slots[RINGIPC_CAPACITY];
} ringipc_shm_t;

/* Compile-time proof that producer and consumer hot atomics occupy distinct 64B cache lines */
_Static_assert(offsetof(ringipc_shm_t, consumer) - offsetof(ringipc_shm_t, producer) >= RINGIPC_CACHELINE_BYTES,
               "Producer and consumer lines must not share a 64-byte cache line");
_Static_assert((RINGIPC_CAPACITY & (RINGIPC_CAPACITY - 1u)) == 0u,
               "RINGIPC_CAPACITY must be a power of two");

uint32_t ringipc_crc32c(const ringipc_slot_t *slot);
void     ringipc_init(ringipc_shm_t *ring);

/* Lock-free SPSC push. Sets *should_pulse = 1 ONLY on empty->non-empty edge when consumer is waiting. */
ringipc_status_t ringipc_try_push(
    ringipc_shm_t *ring,
    uint32_t seq,
    uint32_t topic_id,
    uint32_t timestamp_us,
    const uint32_t payload[RINGIPC_PAYLOAD_WORDS],
    int *should_pulse);

/* Lock-free SPSC pop with CRC-32C + sequence continuity check. */
ringipc_status_t ringipc_try_pop(ringipc_shm_t *ring, ringipc_slot_t *out_slot);

/* Consumer sleep/wake doorbell protocol (QNX MsgReceivePulse edge coalescing). */
void     ringipc_arm_doorbell(ringipc_shm_t *ring);
void     ringipc_disarm_doorbell(ringipc_shm_t *ring);
uint32_t ringipc_count(const ringipc_shm_t *ring);

#ifdef __cplusplus
}
#endif

#endif /* RINGIPC_CORE_H */
