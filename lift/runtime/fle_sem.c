/* Semaphore objects (Issue #1386 stage 1: the Python DLL's thread locks are semaphores, PyThread_allocate_lock). The model is the one of
 * fle_event.c: a table with one entry per CreateSemaphoreA call, a handle FLE_SEM_HANDLE_BASE + 4 * (i + 1) that is never reused, and the
 * CloseHandle hook (fle_vfs_add_close_hook). Every case the pages leave open stops the run through fle_stop (fle_env.h).
 * WaitForSingleObjectEx is answered here for a semaphore and passed on to fle_imp_WaitForSingleObject (fle_event.c) for any other handle:
 * the first two arguments of both are the same. Nothing here reads the host. */
#include <stdint.h>
#include <stdlib.h>

#include "fle_runtime.h"
#include "fle_env.h"
#include "fle_event.h"
#include "fle_imports.h"
#include "fle_vfs.h"

#define FLE_SEM_HANDLE_BASE UINT64_C(0x7FF900000000)
#define FLE_SEM_REGION_SIZE UINT64_C(0x10000000)
#define FLE_SEM_ERR_INVALID_HANDLE 6u
#define FLE_SEM_ERR_INVALID_PARAMETER 87u
#define FLE_SEM_WAIT_OBJECT_0 0u
#define FLE_SEM_WAIT_TIMEOUT 0x102u

typedef struct {
    int64_t count, max;
    uint8_t live;
} sem_ent;

static sem_ent *sems;
static uint64_t sems_n, sems_cap;
static int sem_hook_registered;

static int in_sem_region(uint64_t h)
{
    return h > FLE_SEM_HANDLE_BASE && h < FLE_SEM_HANDLE_BASE + FLE_SEM_REGION_SIZE;
}

/* The slot index of an issued semaphore handle, or -1 when the value was never issued here. */
static int64_t sem_index(uint64_t h)
{
    uint64_t off, i;

    if (!in_sem_region(h)) return -1;
    off = h - FLE_SEM_HANDLE_BASE;
    if (off % 4u) return -1;
    i = off / 4u - 1u;
    return i < sems_n ? (int64_t)i : -1;
}

static void fail_sem(uint32_t err, uint64_t ret)
{
    fle_set_last_error(err);
    R[0] = ret;
}

static int sem_close_hook(uint64_t h)
{
    int64_t i;

    if (!in_sem_region(h)) return 0;
    i = sem_index(h);
    if (i < 0) fle_stop("CloseHandle", "handle value was not issued as a semaphore by this runtime");
    if (!sems[i].live) {
        fail_sem(FLE_SEM_ERR_INVALID_HANDLE, 0);
        return 1;
    }
    sems[i].live = 0;
    R[0] = 1;
    return 1;
}

static void sem_hook_once(void)
{
    if (sem_hook_registered) return;
    fle_vfs_add_close_hook(sem_close_hook);
    sem_hook_registered = 1;
}

/* kernel32!CreateSemaphoreA: HANDLE f(lpSemaphoreAttributes rcx, lInitialCount edx, lMaximumCount r8d, lpName r9). Learn (CreateSemaphoreA): the
 * count is 0 <= initial <= maximum and the maximum is above 0; otherwise the call fails (the pages give no code for it: ERROR_INVALID_PARAMETER 87
 * is an assumption). The security attributes and a name are not modelled: a name stops (the shared namespace is not here). */
void fle_imp_CreateSemaphoreA(void)
{
    int64_t initial = (int32_t)(uint32_t)R[2], max = (int32_t)(uint32_t)R[8];
    uint64_t i;

    if (R[9] != 0) fle_stop("CreateSemaphoreA", "a named semaphore is not modelled (the shared namespace is not here)");
    if (R[1] != 0) fle_stop("CreateSemaphoreA", "lpSemaphoreAttributes is not modelled");
    if (max <= 0 || initial < 0 || initial > max) {
        fail_sem(FLE_SEM_ERR_INVALID_PARAMETER, 0);
        return;
    }
    sem_hook_once();
    if (sems_n == sems_cap) {
        uint64_t cap = sems_cap ? sems_cap * 2 : 64;
        sem_ent *n = realloc(sems, cap * sizeof *sems);
        if (!n) fle_stop("CreateSemaphoreA", "no memory for the semaphore table");
        sems = n;
        sems_cap = cap;
    }
    i = sems_n++;
    sems[i].count = initial;
    sems[i].max = max;
    sems[i].live = 1;
    R[0] = FLE_SEM_HANDLE_BASE + 4u * (i + 1u);
}

/* kernel32!ReleaseSemaphore: BOOL f(HANDLE hSemaphore rcx, LONG lReleaseCount edx, LPLONG lpPreviousCount r8). The count rises by lReleaseCount;
 * a count below 1, or a count above the maximum, fails by the pages (the code is not named: a stop here, as a case the pages leave open). The
 * previous count is written when lpPreviousCount is not NULL (a 32-bit LONG). */
void fle_imp_ReleaseSemaphore(void)
{
    uint64_t h = R[1];
    int64_t i = sem_index(h), add = (int32_t)(uint32_t)R[2];

    if (i < 0 || !sems[i].live) {
        if (i < 0 && h != 0) fle_stop("ReleaseSemaphore", "handle was not issued as a semaphore by this runtime");
        fail_sem(FLE_SEM_ERR_INVALID_HANDLE, 0);
        return;
    }
    if (add < 1) fle_stop("ReleaseSemaphore", "lReleaseCount below 1 (the pages give no failure code for it)");
    if (sems[i].count + add > sems[i].max) fle_stop("ReleaseSemaphore", "the count would pass the maximum (the pages give no failure code for it)");
    if (R[8] != 0) fle_st(R[8], 4, (uint32_t)(int32_t)sems[i].count);
    sems[i].count += add;
    R[0] = 1;
}

/* kernel32!WaitForSingleObjectEx (the name of this function is not fle_imp_WaitForSingleObjectEx: the VST3 harness, harness/two/wrp1_vst3_imp.c, defines that one): DWORD f(HANDLE hHandle rcx, DWORD dwMilliseconds edx, BOOL bAlertable r8d). A semaphore with a count is taken
 * (WAIT_OBJECT_0); a zero timeout with no count gives WAIT_TIMEOUT; a wait with no count and a timeout would block for a release by another
 * thread, which this runtime does not model here, so it stops. Any other handle is the event path (fle_imp_WaitForSingleObject). */
void fle_imp_sem_WaitForSingleObjectEx(void)
{
    uint64_t h = R[1];
    int64_t i = sem_index(h);

    if (!in_sem_region(h)) {
        fle_imp_WaitForSingleObject();
        return;
    }
    if (i < 0 || !sems[i].live) fle_stop("WaitForSingleObjectEx", "handle was not issued as a semaphore by this runtime, or it is closed (not modelled)");
    if (sems[i].count > 0) {
        sems[i].count--;
        R[0] = FLE_SEM_WAIT_OBJECT_0;
        return;
    }
    if ((uint32_t)R[2] == 0) {
        R[0] = FLE_SEM_WAIT_TIMEOUT;
        return;
    }
    fle_stop("WaitForSingleObjectEx", "a wait on a semaphore with no count and a timeout (a release by another thread is not modelled here)");
}
