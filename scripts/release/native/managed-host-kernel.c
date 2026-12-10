#define _GNU_SOURCE
#include "managed-host-kernel.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static int read_text(const char *file, char *output, size_t capacity) {
    int descriptor = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return -errno;
    ssize_t length = read(descriptor, output, capacity);
    int failure = errno;
    close(descriptor);
    if (length < 0) return -failure;
    if (length == 0 || (size_t) length >= capacity) return -EOVERFLOW;
    output[length] = '\0';
    return 0;
}

static int read_link(const char *file, char *output, size_t capacity) {
    ssize_t length = readlink(file, output, capacity);
    if (length < 0) return -errno;
    if (length == 0 || (size_t) length >= capacity) return -EOVERFLOW;
    output[length] = '\0';
    return 0;
}

int managed_host_self_pidfd(void) {
    pid_t self = getpid();
    if (self <= 0) return -EINVAL;
    int descriptor = (int) syscall(SYS_pidfd_open, self, 0);
    return descriptor < 0 ? -errno : descriptor;
}

int managed_host_observe_self(struct managed_host_self *facts) {
    if (!facts) return -EINVAL;
    memset(facts, 0, sizeof(*facts));
    facts->pid = getpid();
    facts->parent_pid = getppid();
    facts->uid = getuid();
    if (facts->pid <= 0 || facts->parent_pid <= 0 || facts->uid != geteuid()) return -EPERM;
    char boot[64];
    int result = read_text("/proc/sys/kernel/random/boot_id", boot, sizeof(boot));
    if (result < 0) return result;
    if (strlen(boot) != 37 || boot[36] != '\n') return -EINVAL;
    memcpy(facts->boot_id, boot, 36);
    facts->boot_id[36] = '\0';
    char status[8192];
    result = read_text("/proc/self/stat", status, sizeof(status));
    if (result < 0) return result;
    char *position = strrchr(status, ')');
    if (!position || position[1] != ' ') return -EINVAL;
    char *cursor = NULL;
    char *field = strtok_r(position + 2, " \n", &cursor);
    for (int number = 3; field; number++, field = strtok_r(NULL, " \n", &cursor)) {
        if (number == 22) {
            size_t length = strlen(field);
            if (!length || length >= sizeof(facts->start_time) || strspn(field, "0123456789") != length) return -EINVAL;
            memcpy(facts->start_time, field, length + 1);
            break;
        }
    }
    if (!facts->start_time[0]) return -EINVAL;
    char groups[8192];
    result = read_text("/proc/self/cgroup", groups, sizeof(groups));
    if (result < 0) return result;
    if (strncmp(groups, "0::/", 4) != 0) return -EPROTONOSUPPORT;
    char *newline = strchr(groups, '\n');
    if (!newline || newline[1] != '\0') return -EINVAL;
    *newline = '\0';
    if (strlen(groups + 3) >= sizeof(facts->control_group)) return -EOVERFLOW;
    strcpy(facts->control_group, groups + 3);
    if ((result = read_link("/proc/self/exe", facts->executable, sizeof(facts->executable))) < 0 ||
        (result = read_link("/proc/self/ns/pid", facts->pid_namespace, sizeof(facts->pid_namespace))) < 0 ||
        (result = read_link("/proc/self/ns/mnt", facts->mount_namespace, sizeof(facts->mount_namespace))) < 0 ||
        (result = read_link("/proc/self/ns/net", facts->network_namespace, sizeof(facts->network_namespace))) < 0)
        return result;
    return facts->pid == getpid() && facts->parent_pid == getppid() ? 0 : -ESTALE;
}
