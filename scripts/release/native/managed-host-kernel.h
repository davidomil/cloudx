#ifndef CLOUDX_MANAGED_HOST_KERNEL_H
#define CLOUDX_MANAGED_HOST_KERNEL_H

#include <sys/types.h>

struct managed_host_self {
    pid_t pid;
    pid_t parent_pid;
    uid_t uid;
    char boot_id[37];
    char start_time[32];
    char control_group[4096];
    char executable[4096];
    char pid_namespace[64];
    char mount_namespace[64];
    char network_namespace[64];
};

int managed_host_self_pidfd(void);
int managed_host_observe_self(struct managed_host_self *facts);

#endif
