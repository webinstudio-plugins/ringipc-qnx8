/*
 * RingIPC-QNX 8.0 — QNX Neutrino 8.0 Capability-Scoped Shared-Memory Resource Manager
 *
 * Uses flagship QNX-specific low-level technologies:
 *   - shm_open(SHM_ANON) + shm_create_handle() / shm_open_handle()
 *     (zero /dev/shmem pathname exposure; single-PID capability grant!)
 *   - devctl() (DCMD_RINGIPC_ATTACH_HANDLE) for out-of-band handle handoff
 *   - Edge-triggered MsgSendPulse() doorbell coalescing + iofunc_notify()
 *   - SCHED_FIFO + PTHREAD_PRIO_INHERIT (zero discontinued QNX 7.1 APS)
 *   - secpol_transition_type() + procmgr_ability() least-privilege domains
 */

#ifdef __QNX__
#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/resmgr.h>
#include <secpol/secpol.h>
#include <unistd.h>

#include "ringipc_core.h"

#define RINGIPC_DEV_PATH           "/dev/ringipc0"
#define DCMD_RINGIPC_ATTACH_HANDLE __DIOF(_DCMD_MISC, 0x41, shm_handle_t)
#define RINGIPC_PULSE_DOORBELL     (_PULSE_CODE_MINAVAIL + 2)
#define RINGIPC_PRIO_BROKER        56

static int            g_shm_fd = -1;
static ringipc_shm_t *g_ring   = NULL;
static pthread_mutex_t g_broker_lock;

static int ringipc_io_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }
    if ((unsigned)msg->i.dcmd != (unsigned)DCMD_RINGIPC_ATTACH_HANDLE) {
        return ENOTTY;
    }

    /* Issue a one-time QNX capability handle scoped ONLY to the requesting client's PID */
    shm_handle_t handle = 0;
    pthread_mutex_lock(&g_broker_lock);
    int rc = shm_create_handle(g_shm_fd, ctp->info.pid, O_RDWR, &handle, 0);
    pthread_mutex_unlock(&g_broker_lock);
    if (rc == -1) {
        return errno;
    }

    memset(&msg->o, 0, sizeof(msg->o));
    shm_handle_t *out = (shm_handle_t *)_DEVCTL_DATA(msg->o);
    *out = handle;
    msg->o.nbytes = sizeof(shm_handle_t);
    return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(shm_handle_t));
}

static int ringipc_io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (status != EOK) return status;
    if (ocb->offset > 0) {
        _IO_SET_READ_NBYTES(ctp, 0);
        return EOK;
    }

    char buf[256];
    int n = snprintf(buf, sizeof(buf),
        "{\"count\":%u,\"produced\":%u,\"consumed\":%u,\"pulses_sent\":%u,"
        "\"pulses_coalesced\":%u,\"dropped\":%u,\"crc_errors\":%u}\n",
        ringipc_count(g_ring), g_ring->producer.produced_total, g_ring->consumer.consumed_total,
        g_ring->producer.pulses_sent_total, g_ring->producer.pulses_coalesced_total,
        g_ring->producer.dropped_full_total, g_ring->consumer.crc_errors_total);
    if (n < 0) return EIO;
    size_t len = (size_t)n;
    if (len > (size_t)msg->i.nbytes) len = (size_t)msg->i.nbytes;
    MsgReply(ctp->rcvid, (ssize_t)len, buf, len);
    ocb->offset += (off_t)len;
    return _RESMGR_NOREPLY;
}

int main(void) {
    pthread_mutexattr_t mattr;
    pthread_mutexattr_init(&mattr);
    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);
    pthread_mutex_init(&g_broker_lock, &mattr);
    pthread_mutexattr_destroy(&mattr);

    /* Anonymous QNX shared memory object: never visible under /dev/shmem! */
    g_shm_fd = shm_open(SHM_ANON, O_RDWR | O_CREAT, 0600);
    if (g_shm_fd == -1 || ftruncate(g_shm_fd, (off_t)sizeof(ringipc_shm_t)) == -1) {
        perror("shm_open(SHM_ANON)");
        return EXIT_FAILURE;
    }
    g_ring = mmap(NULL, sizeof(ringipc_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, g_shm_fd, 0);
    if (g_ring == MAP_FAILED) {
        perror("mmap");
        return EXIT_FAILURE;
    }
    ringipc_init(g_ring);

    dispatch_t *dpp = dispatch_create_channel(-1, DISPATCH_FLAG_NOLOCK);
    if (dpp == NULL) return EXIT_FAILURE;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t      ifuncs;
    iofunc_attr_t          attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    ifuncs.devctl = ringipc_io_devctl;
    ifuncs.read   = ringipc_io_read;
    iofunc_attr_init(&attr, S_IFCHR | 0660, NULL, NULL);

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max   = 1;
    rattr.msg_max_size = 2048;

    if (resmgr_attach(dpp, &rattr, RINGIPC_DEV_PATH, _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr) == -1) {
        perror("resmgr_attach");
        return EXIT_FAILURE;
    }

    secpol_transition_type(NULL, "ringipc_broker_t", 0);
    procmgr_ability(0,
        PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_PRIORITY,
        PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY  | PROCMGR_AID_SPAWN,
        PROCMGR_AID_EOL);

    struct sched_param sp;
    sp.sched_priority = RINGIPC_PRIO_BROKER;
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    for (;;) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        dispatch_handler(ctp);
    }
    return EXIT_SUCCESS;
}
#endif /* __QNX__ */
