#ifndef CLOUDX_MANAGED_HOST_PARENT_H
#define CLOUDX_MANAGED_HOST_PARENT_H

#include "managed-host-kernel.h"
#include <stdint.h>

struct managed_host_parent {
    int descriptor;
    struct managed_host_self child;
    struct managed_host_self parent;
};

int managed_host_parent_deadline(uint64_t *deadline);
int managed_host_parent_remaining(uint64_t deadline, uint64_t *remaining);
int managed_host_capture_parent(struct managed_host_parent *captured);
int managed_host_wait_parent(const struct managed_host_parent *captured, uint64_t deadline);

#endif
