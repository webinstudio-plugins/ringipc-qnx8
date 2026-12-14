/*
 * RingIPC-QNX 8.0 — QNX Neutrino 8.0 Capability-Scoped Client Example
 *
 * Demonstrates the QNX-specific zero-pathname shared-memory attach sequence:
 *   1. Open /dev/ringipc0 and request a single-use PID-scoped shm_handle_t via devctl()
 *   2. Convert the handle into an fd via shm_open_handle(handle, O_RDWR) and mmap()
 *   3. Producer calls ringipc_try_push() and invokes MsgSendPulse() ONLY when should_pulse == 1
 *   4. Consumer drains lock-free, calls ringipc_arm_doorbell(), re-checks ringipc_count()
 *      (eliminating the lost-wakeup race), then blocks cleanly in MsgReceivePulse()
 */

#ifdef __QNX__
#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <unistd.h>

#include "ringipc_core.h"

#define RINGIPC_DEV_PATH           "/dev/ringipc0"
#define DCMD_RINGIPC_ATTACH_HANDLE __DIOF(_DCMD_MISC, 0x41, shm_handle_t)
#define RINGIPC_PULSE_DOORBELL     (_PULSE_CODE_MINAVAIL + 2)

static ringipc_shm_t *ringipc_attach_capability(void) {
    int dev_fd = open(RINGIPC_DEV_PATH, O_RDWR);
    if (dev_fd == -1) {
        perror("open(/dev/ringipc0)");
        return NULL;
    }

    shm_handle_t handle = 0;
    int rc = devctl(dev_fd, DCMD_RINGIPC_ATTACH_HANDLE, &handle, sizeof(handle), NULL);
    close(dev_fd);
    if (rc != EOK) {
        errno = rc;
        perror("devctl(DCMD_RINGIPC_ATTACH_HANDLE)");
        return NULL;
    }

    /* Consume single-use PID-scoped QNX capability handle (no /dev/shmem entry exists) */
    int shm_fd = shm_open_handle(handle, O_RDWR);
    if (shm_fd == -1) {
        perror("shm_open_handle");
        return NULL;
    }

    ringipc_shm_t *ring = mmap(NULL, sizeof(ringipc_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd, 0);
    close(shm_fd);
    if (ring == MAP_FAILED) {
        perror("mmap");
        return NULL;
    }
    return ring;
}

int ringipc_qnx_publish_frame(
    ringipc_shm_t *ring,
    int consumer_coid,
    int pulse_prio,
    uint32_t seq,
    uint32_t topic_id,
    uint32_t timestamp_us,
    const uint32_t payload[RINGIPC_PAYLOAD_WORDS])
{
    int should_pulse = 0;
    ringipc_status_t st = ringipc_try_push(ring, seq, topic_id, timestamp_us, payload, &should_pulse);
    if (st != RINGIPC_OK) {
        return (int)st;
    }
    if (should_pulse && consumer_coid >= 0) {
        /* Edge-triggered non-blocking kernel doorbell: fires only on empty->non-empty */
        (void)MsgSendPulse(consumer_coid, pulse_prio, RINGIPC_PULSE_DOORBELL, (int)seq);
    }
    return RINGIPC_OK;
}

int ringipc_qnx_consume_wait(ringipc_shm_t *ring, int chid, ringipc_slot_t *out_slot) {
    for (;;) {
        ringipc_status_t st = ringipc_try_pop(ring, out_slot);
        if (st != RINGIPC_ERR_EMPTY) {
            return (int)st;
        }

        /* Dekker-style arm + re-check closes the empty-check vs. push race completely */
        ringipc_arm_doorbell(ring);
        if (ringipc_count(ring) > 0u) {
            ringipc_disarm_doorbell(ring);
            continue;
        }

        struct _pulse pulse;
        if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) {
            ringipc_disarm_doorbell(ring);
            return -1;
        }
        ringipc_disarm_doorbell(ring);
    }
}

int main(void) {
    ringipc_shm_t *ring = ringipc_attach_capability();
    if (ring == NULL) {
        return EXIT_FAILURE;
    }
    printf("Attached capability-scoped SHM_ANON ring (capacity=%u, count=%u)\n",
           ring->capacity, ringipc_count(ring));
    munmap(ring, sizeof(ringipc_shm_t));
    return EXIT_SUCCESS;
}
#endif
