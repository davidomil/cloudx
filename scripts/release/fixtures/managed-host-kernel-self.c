#include "../native/managed-host-kernel.h"
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <unistd.h>

int main(int count, char **arguments) {
    (void) arguments;
    if (count != 1) return 64;
    struct managed_host_self facts;
    int result = managed_host_observe_self(&facts);
    if (result < 0) return 65;
    int descriptor = managed_host_self_pidfd();
    if (descriptor < 0) return 66;
    struct pollfd observed = { .fd = descriptor, .events = POLLIN };
    int valid = (fcntl(descriptor, F_GETFD) & FD_CLOEXEC) != 0 && poll(&observed, 1, 0) == 0;
    close(descriptor);
    if (!valid) return 67;
    printf("%ld\n%ld\n%lu\n%s:%s\n%s\n%s\n%s\n%s\n%s\n", (long) facts.pid,
           (long) facts.parent_pid, (unsigned long) facts.uid, facts.boot_id, facts.start_time,
           facts.control_group, facts.executable, facts.pid_namespace, facts.mount_namespace, facts.network_namespace);
    return 0;
}
