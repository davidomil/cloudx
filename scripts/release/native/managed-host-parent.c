#define _GNU_SOURCE
#include "managed-host-parent.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

static int monotonic(uint64_t *output) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) return -errno;
    *output = (uint64_t) now.tv_sec * 1000000 + (uint64_t) now.tv_nsec / 1000;
    return 0;
}

int managed_host_parent_deadline(uint64_t *deadline) {
    int result = monotonic(deadline);
    if (result < 0) return result;
    if (*deadline > UINT64_MAX - 60000000) return -EOVERFLOW;
    *deadline += 60000000;
    return 0;
}

int managed_host_parent_remaining(uint64_t deadline, uint64_t *remaining) {
    uint64_t now;
    int result = monotonic(&now);
    if (result < 0) return result;
    if (!deadline || now >= deadline) return -ETIMEDOUT;
    *remaining = deadline - now;
    return 0;
}

static int parent_text(pid_t parent, const char *name, char *output, size_t capacity) {
    char file[96];
    snprintf(file, sizeof(file), "/proc/%ld/%s", (long) parent, name);
    int descriptor = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return -errno;
    ssize_t length = read(descriptor, output, capacity);
    int failure = length < 0 ? -errno : 0;
    if (close(descriptor) < 0 && !failure) failure = -errno;
    if (failure) return failure;
    if (length == 0 || (size_t) length >= capacity) return -EOVERFLOW;
    output[length] = '\0';
    return 0;
}

static int parent_link(pid_t parent, const char *name, char *output, size_t capacity) {
    char file[96];
    snprintf(file, sizeof(file), "/proc/%ld/%s", (long) parent, name);
    ssize_t length = readlink(file, output, capacity);
    if (length < 0) return -errno;
    if (length == 0 || (size_t) length >= capacity) return -EOVERFLOW;
    output[length] = '\0';
    return 0;
}

static int observe_parent(const struct managed_host_self *child, struct managed_host_self *parent) {
    memset(parent, 0, sizeof(*parent));
    parent->pid = child->parent_pid;
    if (parent->pid <= 1 || parent->pid != getppid()) return -ESTALE;
    strcpy(parent->boot_id, child->boot_id);
    char text[8192];
    int result = parent_text(parent->pid, "stat", text, sizeof(text));
    if (result < 0) return result;
    char *position = strrchr(text, ')'), *cursor = NULL;
    if (!position || position[1] != ' ') return -EINVAL;
    char *field = strtok_r(position + 2, " \n", &cursor);
    for (int number = 3; field; number++, field = strtok_r(NULL, " \n", &cursor)) {
        if (number == 4) {
            char *end = NULL;
            long value = strtol(field, &end, 10);
            if (!end || *end || value <= 1 || (long) (pid_t) value != value) return -EINVAL;
            parent->parent_pid = (pid_t) value;
        }
        if (number == 22) {
            size_t length = strlen(field);
            if (!length || length >= sizeof(parent->start_time) || strspn(field, "0123456789") != length) return -EINVAL;
            memcpy(parent->start_time, field, length + 1);
            break;
        }
    }
    if (!parent->parent_pid || !parent->start_time[0]) return -EINVAL;
    if ((result = parent_text(parent->pid, "status", text, sizeof(text))) < 0) return result;
    const char *uids = strstr(text, "\nUid:");
    unsigned long real, effective, saved, filesystem;
    if (!uids || sscanf(uids, "\nUid: %lu %lu %lu %lu", &real, &effective, &saved, &filesystem) != 4 ||
        real != child->uid || effective != real || saved != real || filesystem != real) return -EPERM;
    parent->uid = (uid_t) real;
    if ((result = parent_text(parent->pid, "cgroup", text, sizeof(text))) < 0) return result;
    char *newline = strchr(text, '\n');
    if (strncmp(text, "0::/", 4) != 0 || !newline || newline[1] || (size_t) (newline - text - 3) >= sizeof(parent->control_group)) return -EINVAL;
    *newline = '\0';
    strcpy(parent->control_group, text + 3);
    if ((result = parent_link(parent->pid, "exe", parent->executable, sizeof(parent->executable))) < 0 ||
        (result = parent_link(parent->pid, "ns/pid", parent->pid_namespace, sizeof(parent->pid_namespace))) < 0 ||
        (result = parent_link(parent->pid, "ns/mnt", parent->mount_namespace, sizeof(parent->mount_namespace))) < 0 ||
        (result = parent_link(parent->pid, "ns/net", parent->network_namespace, sizeof(parent->network_namespace))) < 0) return result;
    if (strcmp(parent->control_group, child->control_group) || strcmp(parent->pid_namespace, child->pid_namespace) ||
        strcmp(parent->mount_namespace, child->mount_namespace) || strcmp(parent->network_namespace, child->network_namespace)) return -EXDEV;
    return parent->pid == getppid() ? 0 : -ESTALE;
}

int managed_host_capture_parent(struct managed_host_parent *captured) {
    memset(captured, 0, sizeof(*captured));
    captured->descriptor = -1;
    struct managed_host_self before, after, parent_after;
    int result = managed_host_observe_self(&before);
    if (result < 0 || (result = observe_parent(&before, &captured->parent)) < 0) return result;
    captured->descriptor = (int) syscall(SYS_pidfd_open, before.parent_pid, 0);
    if (captured->descriptor < 0) return -errno;
    if ((result = managed_host_observe_self(&after)) < 0 || (result = observe_parent(&after, &parent_after)) < 0) return result;
    if (memcmp(&before, &after, sizeof(before)) || memcmp(&captured->parent, &parent_after, sizeof(parent_after))) return -ESTALE;
    captured->child = before;
    return 0;
}

int managed_host_wait_parent(const struct managed_host_parent *captured, uint64_t deadline) {
    uint64_t budget;
    int result = managed_host_parent_remaining(deadline, &budget);
    if (result < 0) return result;
    if (captured->descriptor < 0) return -EBADF;
    struct pollfd descriptor = { .fd = captured->descriptor, .events = POLLIN };
    struct timespec remaining = { .tv_sec = (time_t) (budget / 1000000), .tv_nsec = (long) (budget % 1000000) * 1000 };
    result = ppoll(&descriptor, 1, &remaining, NULL);
    if (result < 0) return -errno;
    if (!result) return -ETIMEDOUT;
    if ((descriptor.revents & (POLLNVAL | POLLERR)) || !(descriptor.revents & POLLIN) ||
        (descriptor.revents & ~(POLLIN | POLLHUP | POLLRDNORM))) return -EIO;
    return managed_host_parent_remaining(deadline, &budget);
}
