#define _GNU_SOURCE
#include <node_api.h>
#include <systemd/sd-bus.h>
#include <systemd/sd-daemon.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <linux/magic.h>
#include <time.h>
#include <unistd.h>
#include "managed-host-kernel.h"
#include "managed-host-parent.h"

static const char *manager_path = "/org/freedesktop/systemd1";
static const char *manager_interface = "org.freedesktop.systemd1.Manager";
static const char *unit_interface = "org.freedesktop.systemd1.Unit";
static const char *service_interface = "org.freedesktop.systemd1.Service";

struct service_observation {
    const char *phase;
    struct managed_host_self self;
    pid_t manager_pid;
    uid_t manager_uid;
    char *manager_name;
    int bus_owner_authenticated;
    char manager_start[32];
    char manager_executable[4096];
    char *version;
    char *unit_path;
    char *unit;
    char *control_group;
    char *active_state;
    char *sub_state;
    char *type;
    char *notify_access;
    char *exit_type;
    char *restart;
    char *kill_mode;
    char invocation[33];
    uint32_t main_pid;
    int send_sigkill;
};

static void dispose_observation(struct service_observation *observed) {
    free(observed->manager_name);
    free(observed->version);
    free(observed->unit_path);
    free(observed->unit);
    free(observed->control_group);
    free(observed->active_state);
    free(observed->sub_state);
    free(observed->type);
    free(observed->notify_access);
    free(observed->exit_type);
    free(observed->restart);
    free(observed->kill_mode);
}

static int manager_credentials(sd_bus *bus, pid_t *pid, uid_t *uid, char **name, const char **phase) {
    sd_bus_creds *credentials = NULL;
    const char *unique = NULL;
    uid_t effective;
    *phase = "manager-credentials";
    int result = sd_bus_get_name_creds(bus, "org.freedesktop.systemd1",
        SD_BUS_CREDS_PID | SD_BUS_CREDS_UID | SD_BUS_CREDS_EUID | SD_BUS_CREDS_UNIQUE_NAME | SD_BUS_CREDS_AUGMENT, &credentials);
    if (result >= 0) { *phase = "manager-pid"; result = sd_bus_creds_get_pid(credentials, pid); }
    if (result >= 0) { *phase = "manager-uid"; result = sd_bus_creds_get_uid(credentials, uid); }
    if (result >= 0) { *phase = "manager-effective-uid"; result = sd_bus_creds_get_euid(credentials, &effective); }
    if (result >= 0 && *uid != effective) result = -EPERM;
    if (result >= 0) { *phase = "manager-unique-name"; result = sd_bus_creds_get_unique_name(credentials, &unique); }
    if (result >= 0) {
        *name = strdup(unique);
        if (!*name) result = -ENOMEM;
    }
    sd_bus_creds_unref(credentials);
    return result;
}

static int string_property(sd_bus *bus, struct service_observation *observed,
                           const char *interface, const char *name, char **output) {
    return sd_bus_get_property_string(bus, observed->manager_name, observed->unit_path,
                                     interface, name, NULL, output);
}

static int observe_manager_process(struct service_observation *observed) {
    const struct { const char *name; const char *expected; const char *phase; } namespaces[] = {
        { "pid", observed->self.pid_namespace, "manager-ns-pid" },
        { "mnt", observed->self.mount_namespace, "manager-ns-mnt" },
        { "net", observed->self.network_namespace, "manager-ns-net" },
    };
    char file[96], value[4096];
    for (size_t index = 0; index < sizeof(namespaces) / sizeof(namespaces[0]); index++) {
        snprintf(file, sizeof(file), "/proc/%ld/ns/%s", (long) observed->manager_pid, namespaces[index].name);
        observed->phase = namespaces[index].phase;
        ssize_t length = readlink(file, value, sizeof(value));
        int failure = errno;
        if (length < 0) return -failure;
        if ((size_t) length >= sizeof(value)) return -EOVERFLOW;
        value[length] = '\0';
        if (strcmp(value, namespaces[index].expected) != 0) return -EXDEV;
    }
    snprintf(file, sizeof(file), "/proc/%ld/exe", (long) observed->manager_pid);
    observed->phase = "manager-executable";
    ssize_t length = readlink(file, observed->manager_executable, sizeof(observed->manager_executable));
    int failure = errno;
    if (length < 0) return -failure;
    if ((size_t) length >= sizeof(observed->manager_executable)) return -EOVERFLOW;
    observed->manager_executable[length] = '\0';
    snprintf(file, sizeof(file), "/proc/%ld/stat", (long) observed->manager_pid);
    observed->phase = "manager-stat-open";
    int descriptor = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    failure = errno;
    if (descriptor < 0) return -failure;
    char status[8192];
    observed->phase = "manager-stat-read";
    length = read(descriptor, status, sizeof(status));
    failure = errno;
    close(descriptor);
    if (length < 0) return -failure;
    if (length == 0 || (size_t) length >= sizeof(status)) return -EOVERFLOW;
    status[length] = '\0';
    char *position = strrchr(status, ')'), *cursor = NULL;
    if (!position || position[1] != ' ') return -EINVAL;
    char *field = strtok_r(position + 2, " \n", &cursor);
    for (int number = 3; field; number++, field = strtok_r(NULL, " \n", &cursor)) {
        if (number == 22) {
            size_t size = strlen(field);
            if (!size || size >= sizeof(observed->manager_start) || strspn(field, "0123456789") != size) return -EINVAL;
            memcpy(observed->manager_start, field, size + 1);
            return 0;
        }
    }
    return -EINVAL;
}

static int open_private_bus_until(const struct managed_host_self *self, sd_bus **output, uint64_t deadline) {
    sd_bus *bus = NULL;
    int result;
    char runtime[64], socket_path[80], address[100], canonical[4096];
    snprintf(runtime, sizeof(runtime), "/run/user/%lu", (unsigned long) self->uid);
    snprintf(socket_path, sizeof(socket_path), "%s/bus", runtime);
    snprintf(address, sizeof(address), "unix:path=%s", socket_path);
    struct stat directory, socket_info;
    if (!realpath(runtime, canonical) || strcmp(runtime, canonical) != 0 || lstat(runtime, &directory) < 0 ||
        !S_ISDIR(directory.st_mode) || directory.st_uid != self->uid || (directory.st_mode & 0777) != 0700 ||
        lstat(socket_path, &socket_info) < 0 || !S_ISSOCK(socket_info.st_mode) || socket_info.st_uid != self->uid)
        return -EPERM;
    uint64_t budget = 1000000;
    if (deadline) {
        uint64_t remaining;
        if ((result = managed_host_parent_remaining(deadline, &remaining)) < 0) return result;
        if (remaining < budget) budget = remaining;
    }
    if ((result = sd_bus_new(&bus)) < 0 ||
        (result = sd_bus_set_address(bus, address)) < 0 ||
        (result = sd_bus_set_bus_client(bus, 1)) < 0 ||
        (result = sd_bus_set_allow_interactive_authorization(bus, 0)) < 0 ||
        (result = sd_bus_set_method_call_timeout(bus, budget)) < 0 ||
        (result = sd_bus_start(bus)) < 0) goto failed;
    *output = bus;
    return 0;
failed:
    sd_bus_flush_close_unref(bus);
    return result;
}

static int open_private_bus(const struct managed_host_self *self, sd_bus **output) {
    return open_private_bus_until(self, output, 0);
}

static int service_budget(sd_bus *bus, uint64_t deadline) {
    if (!deadline) return 0;
    uint64_t remaining;
    int result = managed_host_parent_remaining(deadline, &remaining);
    if (result < 0) return result;
    return sd_bus_set_method_call_timeout(bus, remaining < 1000000 ? remaining : 1000000);
}

static int observe_service_until(struct service_observation *observed, uint64_t deadline) {
    sd_bus *bus = NULL;
    sd_bus_message *reply = NULL;
    int descriptor = -1;
    char *current_name = NULL;
    pid_t current_pid = -1;
    uid_t current_uid = (uid_t) -1;
    observed->phase = "self";
    int result = managed_host_observe_self(&observed->self);
    if (result < 0) return result;
    if (observed->self.uid == 0) return -EPERM;
    observed->phase = "private-bus";
    result = open_private_bus_until(&observed->self, &bus, deadline);
    if (result < 0) goto finish;
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    result = manager_credentials(bus, &observed->manager_pid, &observed->manager_uid, &observed->manager_name, &observed->phase);
    if (result < 0) goto finish;
    if (observed->manager_pid <= 1 || observed->manager_uid != observed->self.uid) { result = -EPERM; goto finish; }
    observed->bus_owner_authenticated = 1;
    observed->phase = "manager-process";
    if ((result = observe_manager_process(observed)) < 0) goto finish;
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    observed->phase = "manager-version";
    result = sd_bus_get_property_string(bus, observed->manager_name, manager_path, manager_interface, "Version", NULL, &observed->version);
    if (result < 0) goto finish;
    char *version_end = NULL;
    unsigned long version = strtoul(observed->version, &version_end, 10);
    if (version_end == observed->version || version < 259) { result = -EPROTONOSUPPORT; goto finish; }
    observed->phase = "self-pidfd";
    descriptor = managed_host_self_pidfd();
    if (descriptor < 0) { result = descriptor; goto finish; }
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    observed->phase = "GetUnitByPIDFD";
    result = sd_bus_call_method(bus, observed->manager_name, manager_path, manager_interface,
                               "GetUnitByPIDFD", NULL, &reply, "h", descriptor);
    if (result < 0) goto finish;
    const char *unit_path = NULL;
    result = sd_bus_message_read(reply, "o", &unit_path);
    if (result <= 0) { result = -EBADMSG; goto finish; }
    observed->unit_path = strdup(unit_path);
    if (!observed->unit_path) { result = -ENOMEM; goto finish; }
    sd_bus_message_unref(reply);
    reply = NULL;
    const struct { const char *interface; const char *name; char **output; } properties[] = {
        { unit_interface, "Id", &observed->unit },
        { service_interface, "ControlGroup", &observed->control_group },
        { unit_interface, "ActiveState", &observed->active_state },
        { unit_interface, "SubState", &observed->sub_state },
        { service_interface, "Type", &observed->type },
        { service_interface, "NotifyAccess", &observed->notify_access },
        { service_interface, "ExitType", &observed->exit_type },
        { service_interface, "Restart", &observed->restart },
        { service_interface, "KillMode", &observed->kill_mode },
    };
    for (size_t index = 0; index < sizeof(properties) / sizeof(properties[0]); index++) {
        observed->phase = properties[index].name;
        if ((result = service_budget(bus, deadline)) < 0) goto finish;
        result = string_property(bus, observed, properties[index].interface, properties[index].name, properties[index].output);
        if (result < 0) goto finish;
    }
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    observed->phase = "MainPID";
    result = sd_bus_get_property_trivial(bus, observed->manager_name, observed->unit_path, service_interface, "MainPID", NULL, 'u', &observed->main_pid);
    if (result < 0) goto finish;
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    observed->phase = "SendSIGKILL";
    result = sd_bus_get_property_trivial(bus, observed->manager_name, observed->unit_path, service_interface, "SendSIGKILL", NULL, 'b', &observed->send_sigkill);
    if (result < 0) goto finish;
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    observed->phase = "InvocationID";
    result = sd_bus_get_property(bus, observed->manager_name, observed->unit_path, unit_interface, "InvocationID", NULL, &reply, "ay");
    if (result < 0) goto finish;
    const void *invocation = NULL;
    size_t length = 0;
    result = sd_bus_message_read_array(reply, 'y', &invocation, &length);
    if (result < 0 || length != 16) { result = -EBADMSG; goto finish; }
    for (size_t index = 0; index < length; index++)
        snprintf(observed->invocation + index * 2, 3, "%02x", ((const unsigned char *) invocation)[index]);
    if (strcmp(observed->invocation, "00000000000000000000000000000000") == 0) { result = -ESTALE; goto finish; }
    if ((result = service_budget(bus, deadline)) < 0) goto finish;
    observed->phase = "manager-recheck";
    result = manager_credentials(bus, &current_pid, &current_uid, &current_name, &observed->phase);
    if (result < 0) goto finish;
    if (current_pid != observed->manager_pid || current_uid != observed->manager_uid || strcmp(current_name, observed->manager_name) != 0 ||
        observed->main_pid == 0 || strcmp(observed->self.control_group, observed->control_group) != 0 ||
        strcmp(observed->type, "notify") != 0 || strcmp(observed->exit_type, "main") != 0 ||
        strcmp(observed->restart, "no") != 0 || strcmp(observed->kill_mode, "control-group") != 0 || !observed->send_sigkill)
        result = -ESTALE;
    if (result >= 0 && deadline) {
        uint64_t remaining;
        result = managed_host_parent_remaining(deadline, &remaining);
    }
finish:
    free(current_name);
    if (descriptor >= 0) close(descriptor);
    sd_bus_message_unref(reply);
    sd_bus_flush_close_unref(bus);
    return result < 0 ? result : 0;
}

static int observe_service(struct service_observation *observed) {
    return observe_service_until(observed, 0);
}

static int set_string(napi_env environment, napi_value object, const char *name, const char *text) {
    napi_value value;
    if (napi_create_string_utf8(environment, text, NAPI_AUTO_LENGTH, &value) != napi_ok) return -ENOMEM;
    return napi_set_named_property(environment, object, name, value) == napi_ok ? 0 : -ENOMEM;
}

static int set_number(napi_env environment, napi_value object, const char *name, uint32_t number) {
    napi_value value;
    if (napi_create_uint32(environment, number, &value) != napi_ok) return -ENOMEM;
    return napi_set_named_property(environment, object, name, value) == napi_ok ? 0 : -ENOMEM;
}

static napi_value observation_error(napi_env environment, const struct service_observation *observed,
                                    const char *phase, int failure) {
    char message[256];
    snprintf(message, sizeof(message), "Managed host native operation failed closed at %s: %s",
        phase ? phase : "operation", strerror(-failure));
    napi_value text, error, bus_owner;
    if (napi_create_string_utf8(environment, message, NAPI_AUTO_LENGTH, &text) != napi_ok ||
        napi_create_error(environment, NULL, text, &error) != napi_ok ||
        set_string(environment, error, "phase", phase ? phase : "operation") < 0 ||
        set_number(environment, error, "errno", (uint32_t) -failure) < 0) return NULL;
    if (observed->bus_owner_authenticated &&
        (napi_create_object(environment, &bus_owner) != napi_ok ||
        set_number(environment, bus_owner, "pid", (uint32_t) observed->manager_pid) < 0 ||
        set_number(environment, bus_owner, "uid", (uint32_t) observed->manager_uid) < 0 ||
        set_string(environment, bus_owner, "uniqueName", observed->manager_name) < 0 ||
        napi_set_named_property(environment, error, "busOwner", bus_owner) != napi_ok)) return NULL;
    return error;
}

static napi_value self_object(napi_env environment, const struct managed_host_self *self) {
    napi_value object;
    if (napi_create_object(environment, &object) != napi_ok ||
        set_number(environment, object, "pid", (uint32_t) self->pid) < 0 ||
        set_number(environment, object, "parentPID", (uint32_t) self->parent_pid) < 0 ||
        set_number(environment, object, "uid", (uint32_t) self->uid) < 0 ||
        set_string(environment, object, "bootId", self->boot_id) < 0 ||
        set_string(environment, object, "startTime", self->start_time) < 0 ||
        set_string(environment, object, "controlGroup", self->control_group) < 0 ||
        set_string(environment, object, "executable", self->executable) < 0 ||
        set_string(environment, object, "pidNamespace", self->pid_namespace) < 0 ||
        set_string(environment, object, "mountNamespace", self->mount_namespace) < 0 ||
        set_string(environment, object, "networkNamespace", self->network_namespace) < 0) return NULL;
    return object;
}

static napi_value service_object(napi_env environment, const struct service_observation *observed) {
    napi_value object, manager, unit;
    napi_value self = self_object(environment, &observed->self);
    if (!self || napi_create_object(environment, &object) != napi_ok || napi_create_object(environment, &manager) != napi_ok ||
        napi_create_object(environment, &unit) != napi_ok ||
        napi_set_named_property(environment, object, "self", self) != napi_ok ||
        napi_set_named_property(environment, object, "manager", manager) != napi_ok ||
        napi_set_named_property(environment, object, "unit", unit) != napi_ok ||
        set_number(environment, manager, "pid", (uint32_t) observed->manager_pid) < 0 ||
        set_number(environment, manager, "uid", (uint32_t) observed->manager_uid) < 0 ||
        set_string(environment, manager, "uniqueName", observed->manager_name) < 0 ||
        set_string(environment, manager, "version", observed->version) < 0 ||
        set_string(environment, manager, "startTime", observed->manager_start) < 0 ||
        set_string(environment, manager, "executable", observed->manager_executable) < 0 ||
        set_string(environment, unit, "id", observed->unit) < 0 ||
        set_string(environment, unit, "invocationId", observed->invocation) < 0 ||
        set_string(environment, unit, "controlGroup", observed->control_group) < 0 ||
        set_string(environment, unit, "activeState", observed->active_state) < 0 ||
        set_string(environment, unit, "subState", observed->sub_state) < 0 ||
        set_string(environment, unit, "notifyAccess", observed->notify_access) < 0 ||
        set_number(environment, unit, "mainPID", observed->main_pid) < 0) return NULL;
    return object;
}

enum parent_phase { PARENT_NONE, PARENT_CLAIMING, PARENT_CLAIMED, PARENT_RESTRICTED,
    PARENT_WAITING, PARENT_JOINED, PARENT_READY, PARENT_FAILED };

struct retirement_errors {
    int operation;
    int descriptor_close;
    int notification_close;
    napi_status async_work;
    napi_status work_disposal;
    napi_status cleanup_disposal;
    napi_status settlement;
};

static struct {
    enum parent_phase phase;
    napi_async_cleanup_hook_handle cleanup;
    int active;
    int closing;
    uint64_t deadline;
    struct managed_host_parent parent;
    struct service_observation origin;
    struct retirement_errors errors;
} retirement = { .parent.descriptor = -1 };
static atomic_uintptr_t retirement_environment;

struct retirement_work {
    napi_async_work work;
    napi_deferred deferred;
    struct managed_host_parent parent;
    struct service_observation observed;
    int failure;
    int close_failure;
};

static int retirement_remaining(uint64_t *remaining) {
    return managed_host_parent_remaining(retirement.deadline, remaining);
}

static int original_child_current(const struct managed_host_self *current, pid_t parent) {
    struct managed_host_self expected = retirement.parent.child;
    expected.parent_pid = parent;
    return memcmp(&expected, current, sizeof(expected)) == 0;
}

static int original_service_current(const struct service_observation *current, pid_t parent) {
    const struct service_observation *origin = &retirement.origin;
    return original_child_current(&current->self, parent) && current->manager_pid == origin->manager_pid &&
        current->manager_uid == origin->manager_uid && strcmp(current->manager_name, origin->manager_name) == 0 &&
        strcmp(current->version, origin->version) == 0 && strcmp(current->manager_start, origin->manager_start) == 0 &&
        strcmp(current->manager_executable, origin->manager_executable) == 0 &&
        strcmp(current->unit_path, origin->unit_path) == 0 && strcmp(current->unit, origin->unit) == 0 &&
        strcmp(current->invocation, origin->invocation) == 0 && strcmp(current->control_group, origin->control_group) == 0;
}

static void retirement_dispose(void) {
    if (retirement.active) return;
    if (retirement.parent.descriptor >= 0) {
        int descriptor = retirement.parent.descriptor;
        retirement.parent.descriptor = -1;
        if (close(descriptor) < 0) retirement.errors.descriptor_close = -errno;
    }
    dispose_observation(&retirement.origin);
    memset(&retirement.origin, 0, sizeof(retirement.origin));
    if (retirement.cleanup) {
        napi_async_cleanup_hook_handle cleanup = retirement.cleanup;
        retirement.cleanup = NULL;
        retirement.errors.cleanup_disposal = napi_remove_async_cleanup_hook(cleanup);
    }
}

static void retirement_cleanup(napi_async_cleanup_hook_handle handle, void *data) {
    (void) handle;
    (void) data;
    retirement.closing = 1;
    retirement.phase = PARENT_FAILED;
    if (!retirement.errors.operation) retirement.errors.operation = -ECANCELED;
    retirement_dispose();
}

static napi_value retirement_error(napi_env environment) {
    char message[384];
    const struct retirement_errors *errors = &retirement.errors;
    snprintf(message, sizeof(message),
        "Original parent retirement failed closed: operation=%d, pidfdClose=%d, notificationClose=%d, asyncWork=%d, workDisposal=%d, cleanupDisposal=%d, settlement=%d",
        errors->operation, errors->descriptor_close, errors->notification_close, (int) errors->async_work,
        (int) errors->work_disposal, (int) errors->cleanup_disposal, (int) errors->settlement);
    napi_value text, error;
    if (napi_create_string_utf8(environment, message, NAPI_AUTO_LENGTH, &text) != napi_ok ||
        napi_create_error(environment, NULL, text, &error) != napi_ok) return NULL;
    return error;
}

static int retirement_has_failure(void) {
    const struct retirement_errors *errors = &retirement.errors;
    return errors->operation || errors->descriptor_close || errors->notification_close || errors->async_work != napi_ok ||
        errors->work_disposal != napi_ok || errors->cleanup_disposal != napi_ok || errors->settlement != napi_ok;
}

static int capture_original_parent(struct service_observation *before) {
    int result = managed_host_capture_parent(&retirement.parent);
    if (result < 0) return result;
    if (memcmp(&retirement.parent.child, &before->self, sizeof(before->self)) ||
        retirement.parent.parent.pid != (pid_t) before->main_pid ||
        retirement.parent.parent.parent_pid != before->manager_pid) return -ESTALE;
    retirement.origin = *before;
    memset(before, 0, sizeof(*before));
    struct service_observation current = {0};
    result = observe_service_until(&current, retirement.deadline);
    if (result >= 0 && (!original_service_current(&current, retirement.parent.parent.pid) ||
        current.main_pid != (uint32_t) retirement.parent.parent.pid || strcmp(current.notify_access, "all") ||
        strcmp(current.active_state, "activating") || strcmp(current.sub_state, "start"))) result = -ESTALE;
    dispose_observation(&current);
    return result;
}

static void retirement_execute(napi_env environment, void *data) {
    (void) environment;
    struct retirement_work *work = data;
    work->failure = managed_host_wait_parent(&work->parent, retirement.deadline);
    if (!work->failure) work->failure = observe_service_until(&work->observed, retirement.deadline);
    const struct service_observation *observed = &work->observed;
    if (!work->failure && (!original_service_current(observed, retirement.origin.manager_pid) ||
        observed->main_pid != (uint32_t) observed->self.pid || strcmp(observed->notify_access, "main") ||
        strcmp(observed->active_state, "activating") || strcmp(observed->sub_state, "start"))) work->failure = -ESTALE;
    if (close(work->parent.descriptor) < 0) work->close_failure = -errno;
    work->parent.descriptor = -1;
}

static void retirement_complete(napi_env environment, napi_status status, void *data) {
    struct retirement_work *work = data;
    retirement.active = 0;
    if (work->parent.descriptor >= 0) {
        int descriptor = work->parent.descriptor;
        work->parent.descriptor = -1;
        if (close(descriptor) < 0) work->close_failure = -errno;
    }
    if (!retirement.errors.operation) retirement.errors.operation = work->failure;
    retirement.errors.descriptor_close = work->close_failure;
    if (status != napi_ok) retirement.errors.async_work = status;
    retirement.errors.work_disposal = napi_delete_async_work(environment, work->work);
    uint64_t remaining;
    int result = retirement_remaining(&remaining);
    struct managed_host_self current;
    if (result >= 0) result = managed_host_observe_self(&current);
    if (result >= 0 && (!original_child_current(&current, retirement.origin.manager_pid) ||
        memcmp(&current, &work->observed.self, sizeof(current)))) result = -ESTALE;
    if (!retirement.errors.operation && result < 0) retirement.errors.operation = result;
    if (retirement.phase != PARENT_WAITING || retirement.closing) {
        if (!retirement.errors.operation) retirement.errors.operation = -ECANCELED;
    }
    napi_value object = NULL;
    if (!retirement_has_failure() && !retirement.closing) object = service_object(environment, &work->observed);
    if (!object && !retirement_has_failure()) retirement.errors.operation = -ENOMEM;
    result = retirement_remaining(&remaining);
    if (!retirement.errors.operation && result < 0) retirement.errors.operation = result;
    dispose_observation(&work->observed);
    if (retirement_has_failure()) {
        retirement.phase = PARENT_FAILED;
        retirement_dispose();
        if (!retirement.closing) {
            napi_value error = retirement_error(environment);
            if (error) retirement.errors.settlement = napi_reject_deferred(environment, work->deferred, error);
        }
    } else {
        retirement.phase = PARENT_JOINED;
        retirement.errors.settlement = napi_resolve_deferred(environment, work->deferred, object);
        if (retirement.errors.settlement != napi_ok) {
            retirement.phase = PARENT_FAILED;
            retirement_dispose();
        }
    }
    free(work);
}

static napi_value wait_parent_retirement(napi_env environment, napi_callback_info information) {
    napi_value arguments[1], promise, name;
    size_t count = 1;
    if (napi_get_cb_info(environment, information, &count, arguments, NULL, NULL) != napi_ok || count) {
        napi_throw_type_error(environment, NULL, "Original parent retirement is argument-free and accepts no caller authority.");
        return NULL;
    }
    if (atomic_load(&retirement_environment) != (uintptr_t) environment) {
        napi_throw_error(environment, NULL, "The same process and environment must retain the original claim capture.");
        return NULL;
    }
    struct retirement_work *work = calloc(1, sizeof(*work));
    if (!work) { retirement.errors.operation = -ENOMEM; goto failed; }
    work->parent.descriptor = -1;
    if (retirement.phase != PARENT_RESTRICTED || retirement_has_failure() || retirement.closing) {
        if (!retirement.errors.operation) retirement.errors.operation = -EPERM;
        goto failed;
    }
    uint64_t remaining;
    retirement.errors.operation = retirement_remaining(&remaining);
    if (retirement.errors.operation < 0) goto failed;
    retirement.phase = PARENT_WAITING;
    retirement.errors.async_work = napi_create_promise(environment, &work->deferred, &promise);
    if (retirement.errors.async_work != napi_ok) goto failed;
    retirement.errors.async_work = napi_create_string_utf8(environment, "cloudx:original-parent-retirement", NAPI_AUTO_LENGTH, &name);
    if (retirement.errors.async_work == napi_ok) retirement.errors.async_work = napi_create_async_work(environment, NULL,
        name, retirement_execute, retirement_complete, work, &work->work);
    if (retirement.errors.async_work != napi_ok) goto rejected;
    work->parent = retirement.parent;
    retirement.parent.descriptor = -1;
    retirement.active = 1;
    retirement.errors.async_work = napi_queue_async_work(environment, work->work);
    if (retirement.errors.async_work == napi_ok) return promise;
    retirement.active = 0;
    retirement.parent.descriptor = work->parent.descriptor;
    work->parent.descriptor = -1;
    retirement.errors.work_disposal = napi_delete_async_work(environment, work->work);
rejected:
    retirement.phase = PARENT_FAILED;
    retirement_dispose();
    napi_value error = retirement_error(environment);
    if (error) retirement.errors.settlement = napi_reject_deferred(environment, work->deferred, error);
    free(work);
    return error ? promise : NULL;
failed:
    retirement.phase = PARENT_FAILED;
    retirement_dispose();
    free(work);
    napi_value failure = retirement_error(environment);
    if (failure) napi_throw(environment, failure);
    return NULL;
}

static napi_value operation(napi_env environment, napi_callback_info information) {
    size_t count = 1;
    napi_value arguments[1];
    void *data = NULL;
    if (napi_get_cb_info(environment, information, &count, arguments, NULL, &data) != napi_ok || count != 0) {
        napi_throw_type_error(environment, NULL, "Managed host native operations are self-only and take no arguments.");
        return NULL;
    }
    uintptr_t mode = (uintptr_t) data;
    if (mode == 5) {
        Dl_info systemd_info, libc_info;
        napi_value dependencies;
        if (!dladdr((void *) sd_pid_notify, &systemd_info) || !dladdr((void *) getpid, &libc_info) ||
            !systemd_info.dli_fname || !libc_info.dli_fname || napi_create_object(environment, &dependencies) != napi_ok ||
            set_string(environment, dependencies, "libsystemd.so.0", systemd_info.dli_fname) < 0 ||
            set_string(environment, dependencies, "libc.so.6", libc_info.dli_fname) < 0) {
            napi_throw_error(environment, NULL, "Actual loaded runtime ABI dependencies are unavailable.");
            return NULL;
        }
        return dependencies;
    }
    struct service_observation before = {0}, after = {0};
    napi_value result_object = NULL, failure = NULL;
    uint64_t budget = 0;
    int result = 0;
    if (mode == 2) {
        uintptr_t expected = 0;
        if (!atomic_compare_exchange_strong(&retirement_environment, &expected, (uintptr_t) environment)) {
            napi_throw_error(environment, NULL, "The original parent claim is one-shot and cannot be reconstructed.");
            return NULL;
        }
        retirement.phase = PARENT_CLAIMING;
        if ((result = managed_host_parent_deadline(&retirement.deadline)) < 0) goto finish;
        retirement.errors.async_work = napi_add_async_cleanup_hook(environment, retirement_cleanup, NULL, &retirement.cleanup);
        if (retirement.errors.async_work != napi_ok) { result = -ENOMEM; goto finish; }
    }
    if (mode == 3 || mode == 4) {
        if (atomic_load(&retirement_environment) != (uintptr_t) environment) {
            napi_throw_error(environment, NULL, "Original claim and joined parent retirement are mandatory in this environment.");
            return NULL;
        }
        if (retirement_has_failure() || retirement.closing ||
            (mode == 3 && retirement.phase != PARENT_CLAIMED) ||
            (mode == 4 && retirement.phase != PARENT_JOINED)) { result = -EPERM; goto finish; }
    }
    if (mode >= 2 && (result = retirement_remaining(&budget)) < 0) goto finish;
    result = mode == 0 ? managed_host_observe_self(&before.self) :
        observe_service_until(&before, mode >= 2 ? retirement.deadline : 0);
    if (result < 0) goto finish;
    if (mode == 0) { result_object = self_object(environment, &before.self); goto finish; }
    if (mode == 1) { result_object = service_object(environment, &before); goto finish; }
    if (strcmp(before.active_state, "activating") != 0 || strcmp(before.sub_state, "start") != 0 ||
        (mode == 2 && (before.main_pid != (uint32_t) before.self.parent_pid || strcmp(before.notify_access, "all") != 0)) ||
        (mode >= 3 && before.main_pid != (uint32_t) before.self.pid) ||
        (mode == 4 && (before.self.parent_pid != before.manager_pid || strcmp(before.notify_access, "main") != 0))) {
        result = -EPERM; goto finish;
    }
    if (mode >= 3 && !original_service_current(&before, mode == 4 ? retirement.origin.manager_pid : retirement.parent.parent.pid)) {
        result = -ESTALE; goto finish;
    }
    if (mode == 2) {
        if ((result = capture_original_parent(&before)) < 0) goto finish;
        int descriptor = managed_host_self_pidfd();
        if (descriptor < 0) { result = descriptor; goto finish; }
        result = retirement_remaining(&budget);
        if (result >= 0) result = sd_pid_notify_with_fds(retirement.origin.self.pid, 0, "MAINPIDFD=1", &descriptor, 1);
        if (close(descriptor) < 0) retirement.errors.notification_close = -errno;
    } else {
        if ((result = retirement_remaining(&budget)) < 0) goto finish;
        if (mode == 4) retirement.phase = PARENT_READY;
        result = sd_pid_notify(before.self.pid, 0, mode == 3 ? "NOTIFYACCESS=main" : "READY=1");
    }
    if (result <= 0) { result = result < 0 ? result : -ENOTCONN; goto finish; }
    if ((result = retirement_remaining(&budget)) < 0) goto finish;
    result = sd_pid_notify_barrier(getpid(), 0, budget < 2000000 ? budget : 2000000);
    if (result <= 0) { result = result < 0 ? result : -ETIMEDOUT; goto finish; }
    result = observe_service_until(&after, retirement.deadline);
    if (result < 0) goto finish;
    if (!original_service_current(&after, mode == 4 ? retirement.origin.manager_pid : retirement.parent.parent.pid) ||
        after.main_pid != (uint32_t) getpid() ||
        (mode == 2 && strcmp(after.notify_access, "all") != 0) ||
        (mode == 3 && strcmp(after.notify_access, "main") != 0) ||
        (mode != 4 && (strcmp(after.active_state, "activating") != 0 || strcmp(after.sub_state, "start") != 0)) ||
        (mode == 4 && (strcmp(after.active_state, "active") != 0 || strcmp(after.sub_state, "running") != 0))) { result = -ESTALE; goto finish; }
    if (retirement_has_failure()) { result = -EIO; goto finish; }
    if (mode == 2) retirement.phase = PARENT_CLAIMED;
    if (mode == 3) retirement.phase = PARENT_RESTRICTED;
    result_object = service_object(environment, &after);
    if (mode == 4) {
        retirement_dispose();
        if (retirement_has_failure()) result = -EIO;
    }
    if (result >= 0) result = retirement_remaining(&budget);
finish:
    if ((result < 0 || !result_object) && mode < 2) {
        const char *phase = after.phase ? after.phase : before.phase;
        failure = observation_error(environment, after.phase ? &after : &before, phase, result < 0 ? result : -ENOMEM);
    }
    dispose_observation(&before);
    dispose_observation(&after);
    if (result < 0 || !result_object) {
        if (mode >= 2) {
            if (!retirement.errors.operation) retirement.errors.operation = result < 0 ? result : -ENOMEM;
            retirement.phase = PARENT_FAILED;
            retirement_dispose();
            napi_value failure = retirement_error(environment);
            if (failure) napi_throw(environment, failure);
            return NULL;
        }
        if (failure) napi_throw(environment, failure);
        return NULL;
    }
    return result_object;
}

struct self_scope_record {
    int attempted;
    int ready;
    int failure;
    int pidfd;
    int directory;
    struct stat directory_identity;
    struct service_observation origin;
    struct service_observation scope;
    char parent_start[32];
    char parent_executable[4096];
    char unit[128];
};
static struct self_scope_record self_scope = { .pidfd = -1, .directory = -1 };

struct scope_job {
    const char *unit;
    char path[256];
    int seen;
    int failure;
};

static int scope_job_removed(sd_bus_message *message, void *userdata, sd_bus_error *error) {
    (void) error;
    struct scope_job *job = userdata;
    uint32_t identifier;
    const char *path, *unit, *result;
    int status = sd_bus_message_read(message, "uoss", &identifier, &path, &unit, &result);
    if (status <= 0) { job->failure = status < 0 ? status : -EBADMSG; return 0; }
    if (strcmp(unit, job->unit) != 0) return 0;
    if (!identifier || job->seen || strlen(path) >= sizeof(job->path) || strcmp(result, "done") != 0) {
        job->failure = -ESTALE;
        return 0;
    }
    strcpy(job->path, path);
    job->seen = 1;
    return 0;
}

static int monotonic_usec(uint64_t *output) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) return -errno;
    *output = (uint64_t) now.tv_sec * 1000000 + (uint64_t) now.tv_nsec / 1000;
    return 0;
}

static int append_scope_string(sd_bus_message *message, const char *name, const char *value) {
    int result;
    if ((result = sd_bus_message_open_container(message, 'r', "sv")) < 0 ||
        (result = sd_bus_message_append(message, "s", name)) < 0 ||
        (result = sd_bus_message_open_container(message, 'v', "s")) < 0 ||
        (result = sd_bus_message_append(message, "s", value)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0) return result;
    return 0;
}

static int start_self_scope(sd_bus *bus) {
    sd_bus_message *message = NULL, *reply = NULL;
    sd_bus_slot *slot = NULL;
    struct scope_job job = { .unit = self_scope.unit };
    char match[512];
    snprintf(match, sizeof(match),
        "type='signal',sender='%s',path='/org/freedesktop/systemd1',interface='org.freedesktop.systemd1.Manager',member='JobRemoved'",
        self_scope.origin.manager_name);
    int result = sd_bus_add_match(bus, &slot, match, scope_job_removed, &job);
    if (result < 0) goto finish;
    result = sd_bus_call_method(bus, self_scope.origin.manager_name, manager_path, manager_interface, "Subscribe", NULL, NULL, "");
    if (result < 0) goto finish;
    if ((result = sd_bus_message_new_method_call(bus, &message, self_scope.origin.manager_name,
            manager_path, manager_interface, "StartTransientUnit")) < 0 ||
        (result = sd_bus_message_append(message, "ss", self_scope.unit, "fail")) < 0 ||
        (result = sd_bus_message_open_container(message, 'a', "(sv)")) < 0 ||
        (result = sd_bus_message_open_container(message, 'r', "sv")) < 0 ||
        (result = sd_bus_message_append(message, "s", "PIDFDs")) < 0 ||
        (result = sd_bus_message_open_container(message, 'v', "ah")) < 0 ||
        (result = sd_bus_message_open_container(message, 'a', "h")) < 0 ||
        (result = sd_bus_message_append(message, "h", self_scope.pidfd)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = append_scope_string(message, "Slice", "app.slice")) < 0 ||
        (result = append_scope_string(message, "KillMode", "control-group")) < 0 ||
        (result = sd_bus_message_open_container(message, 'r', "sv")) < 0 ||
        (result = sd_bus_message_append(message, "s", "SendSIGKILL")) < 0 ||
        (result = sd_bus_message_open_container(message, 'v', "b")) < 0 ||
        (result = sd_bus_message_append(message, "b", 1)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0 ||
        (result = sd_bus_message_open_container(message, 'a', "(sa(sv))")) < 0 ||
        (result = sd_bus_message_close_container(message)) < 0) goto finish;
    uint64_t started, now;
    if ((result = monotonic_usec(&started)) < 0 ||
        (result = sd_bus_call(bus, message, 1000000, NULL, &reply)) < 0) goto finish;
    const char *path;
    if ((result = sd_bus_message_read(reply, "o", &path)) <= 0) { result = -EBADMSG; goto finish; }
    while (!job.seen && !job.failure) {
        if ((result = monotonic_usec(&now)) < 0) goto finish;
        if (now - started >= 3000000) { result = -ETIMEDOUT; goto finish; }
        result = sd_bus_process(bus, NULL);
        if (result < 0) goto finish;
        if (result == 0 && (result = sd_bus_wait(bus, 3000000 - (now - started))) < 0) goto finish;
    }
    result = job.failure ? job.failure : strcmp(path, job.path) == 0 ? 0 : -ESTALE;
finish:
    sd_bus_slot_unref(slot);
    sd_bus_message_unref(reply);
    sd_bus_message_unref(message);
    return result;
}

static int read_invocation(sd_bus *bus, struct service_observation *observed) {
    sd_bus_message *reply = NULL;
    int result = sd_bus_get_property(bus, observed->manager_name, observed->unit_path,
        unit_interface, "InvocationID", NULL, &reply, "ay");
    if (result >= 0) {
        const void *bytes = NULL;
        size_t length = 0;
        result = sd_bus_message_read_array(reply, 'y', &bytes, &length);
        if (result >= 0 && length == 16) {
            for (size_t index = 0; index < length; index++)
                snprintf(observed->invocation + index * 2, 3, "%02x", ((const unsigned char *) bytes)[index]);
            if (strcmp(observed->invocation, "00000000000000000000000000000000") == 0) result = -ESTALE;
        } else result = -EBADMSG;
    }
    sd_bus_message_unref(reply);
    return result < 0 ? result : 0;
}

static int same_self_birth(const struct managed_host_self *before, const struct managed_host_self *after) {
    return before->pid == after->pid && before->parent_pid == after->parent_pid && before->uid == after->uid &&
        strcmp(before->boot_id, after->boot_id) == 0 && strcmp(before->start_time, after->start_time) == 0 &&
        strcmp(before->executable, after->executable) == 0 && strcmp(before->pid_namespace, after->pid_namespace) == 0 &&
        strcmp(before->mount_namespace, after->mount_namespace) == 0 && strcmp(before->network_namespace, after->network_namespace) == 0;
}

static int scope_origin_current(sd_bus *bus, const struct managed_host_self *self) {
    struct service_observation current = { .self = *self }, parent = { .self = *self, .manager_pid = self->parent_pid };
    int result = manager_credentials(bus, &current.manager_pid, &current.manager_uid, &current.manager_name, &current.phase);
    if (result < 0) goto finish;
    if (current.manager_pid <= 1 || current.manager_uid != self->uid || self->parent_pid <= 1) {
        result = -EPERM; goto finish;
    }
    if ((result = observe_manager_process(&current)) < 0 || (result = observe_manager_process(&parent)) < 0) goto finish;
    const struct service_observation *origin = &self_scope.origin;
    if (current.manager_pid != origin->manager_pid || current.manager_uid != origin->manager_uid ||
        strcmp(current.manager_name, origin->manager_name) != 0 || strcmp(current.manager_start, origin->manager_start) != 0 ||
        strcmp(current.manager_executable, origin->manager_executable) != 0 ||
        strcmp(parent.manager_start, self_scope.parent_start) != 0 ||
        strcmp(parent.manager_executable, self_scope.parent_executable) != 0) { result = -ESTALE; goto finish; }
    current.unit_path = strdup(origin->unit_path);
    if (!current.unit_path) { result = -ENOMEM; goto finish; }
    const struct { const char *interface; const char *name; char **output; } properties[] = {
        { unit_interface, "Id", &current.unit }, { service_interface, "ControlGroup", &current.control_group },
        { unit_interface, "ActiveState", &current.active_state }, { unit_interface, "SubState", &current.sub_state },
        { service_interface, "Type", &current.type }, { service_interface, "NotifyAccess", &current.notify_access },
        { service_interface, "ExitType", &current.exit_type }, { service_interface, "Restart", &current.restart },
        { service_interface, "KillMode", &current.kill_mode },
    };
    for (size_t index = 0; index < sizeof(properties) / sizeof(properties[0]); index++) {
        result = string_property(bus, &current, properties[index].interface, properties[index].name, properties[index].output);
        if (result < 0) goto finish;
    }
    if ((result = read_invocation(bus, &current)) < 0 ||
        (result = sd_bus_get_property_trivial(bus, current.manager_name, current.unit_path,
            service_interface, "MainPID", NULL, 'u', &current.main_pid)) < 0 ||
        (result = sd_bus_get_property_trivial(bus, current.manager_name, current.unit_path,
            service_interface, "SendSIGKILL", NULL, 'b', &current.send_sigkill)) < 0) goto finish;
    if (strcmp(current.unit, origin->unit) != 0 || strcmp(current.invocation, origin->invocation) != 0 ||
        strcmp(current.control_group, origin->control_group) != 0 || current.main_pid != (uint32_t) self->parent_pid ||
        strcmp(current.type, "notify") != 0 || strcmp(current.notify_access, "main") != 0 ||
        strcmp(current.exit_type, "main") != 0 || strcmp(current.restart, "no") != 0 ||
        strcmp(current.kill_mode, "control-group") != 0 || !current.send_sigkill ||
        !((strcmp(current.active_state, "activating") == 0 && strcmp(current.sub_state, "start") == 0) ||
          (strcmp(current.active_state, "active") == 0 && strcmp(current.sub_state, "running") == 0))) result = -ESTALE;
finish:
    dispose_observation(&current);
    return result < 0 ? result : 0;
}

static int read_scope_observation(sd_bus *bus, struct service_observation *observed) {
    sd_bus_message *reply = NULL;
    int result = managed_host_observe_self(&observed->self);
    if (result < 0) return result;
    result = scope_origin_current(bus, &observed->self);
    if (result < 0) return result;
    observed->manager_name = strdup(self_scope.origin.manager_name);
    if (!observed->manager_name) return -ENOMEM;
    result = sd_bus_call_method(bus, observed->manager_name, manager_path, manager_interface,
        "GetUnitByPIDFD", NULL, &reply, "h", self_scope.pidfd);
    if (result < 0) goto finish;
    const char *path, *unit;
    const void *invocation;
    size_t length = 0;
    if (sd_bus_message_read(reply, "os", &path, &unit) <= 0 ||
        sd_bus_message_read_array(reply, 'y', &invocation, &length) < 0 || length != 16 ||
        strcmp(unit, self_scope.unit) != 0) { result = -EBADMSG; goto finish; }
    observed->unit_path = strdup(path);
    if (!observed->unit_path) { result = -ENOMEM; goto finish; }
    char returned_invocation[33] = {0};
    for (size_t index = 0; index < length; index++)
        snprintf(returned_invocation + index * 2, 3, "%02x", ((const unsigned char *) invocation)[index]);
    const struct { const char *interface; const char *name; char **output; } properties[] = {
        { unit_interface, "Id", &observed->unit }, { "org.freedesktop.systemd1.Scope", "ControlGroup", &observed->control_group },
        { unit_interface, "ActiveState", &observed->active_state }, { unit_interface, "SubState", &observed->sub_state },
        { "org.freedesktop.systemd1.Scope", "KillMode", &observed->kill_mode },
    };
    for (size_t index = 0; index < sizeof(properties) / sizeof(properties[0]); index++) {
        result = string_property(bus, observed, properties[index].interface, properties[index].name, properties[index].output);
        if (result < 0) goto finish;
    }
    if ((result = read_invocation(bus, observed)) < 0 ||
        (result = sd_bus_get_property_trivial(bus, observed->manager_name, observed->unit_path,
            "org.freedesktop.systemd1.Scope", "SendSIGKILL", NULL, 'b', &observed->send_sigkill)) < 0) goto finish;
    if (strcmp(observed->unit, self_scope.unit) != 0 || strcmp(observed->invocation, returned_invocation) != 0 ||
        strcmp(observed->active_state, "active") != 0 || strcmp(observed->sub_state, "running") != 0 ||
        strcmp(observed->kill_mode, "control-group") != 0 || !observed->send_sigkill ||
        strcmp(observed->self.control_group, observed->control_group) != 0 ||
        !same_self_birth(&self_scope.origin.self, &observed->self)) { result = -ESTALE; goto finish; }
    const char *origin = self_scope.origin.control_group, *group = observed->control_group;
    size_t origin_length = strlen(origin), group_length = strlen(group);
    if (strcmp(group, origin) == 0 || (strncmp(group, origin, origin_length) == 0 && group[origin_length] == '/') ||
        (strncmp(origin, group, group_length) == 0 && origin[group_length] == '/')) { result = -EXDEV; goto finish; }
    if (self_scope.ready && (strcmp(observed->unit_path, self_scope.scope.unit_path) != 0 ||
        strcmp(observed->invocation, self_scope.scope.invocation) != 0 ||
        strcmp(group, self_scope.scope.control_group) != 0)) { result = -ESTALE; goto finish; }
    struct managed_host_self after;
    if ((result = managed_host_observe_self(&after)) < 0) goto finish;
    if (!same_self_birth(&observed->self, &after) || strcmp(after.control_group, group) != 0) result = -ESTALE;
finish:
    sd_bus_message_unref(reply);
    return result < 0 ? result : 0;
}

static int read_scope_file(const char *name, char *output, size_t capacity) {
    int descriptor = openat(self_scope.directory, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return -errno;
    ssize_t length = read(descriptor, output, capacity);
    int failure = errno;
    close(descriptor);
    if (length < 0) return -failure;
    if ((size_t) length >= capacity || length == 0) return -EOVERFLOW;
    output[length] = '\0';
    return 0;
}

static int scope_directory_current(const struct service_observation *scope, int initial) {
    char directory[8192], canonical[8192];
    snprintf(directory, sizeof(directory), "/sys/fs/cgroup%s", scope->control_group);
    if (!realpath(directory, canonical) || strcmp(directory, canonical) != 0) return -ESTALE;
    if (initial) {
        self_scope.directory = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (self_scope.directory < 0) return -errno;
        if (fstat(self_scope.directory, &self_scope.directory_identity) < 0) return -errno;
    }
    struct stat current, retained;
    struct statfs filesystem;
    if (fstatfs(self_scope.directory, &filesystem) < 0 || fstat(self_scope.directory, &retained) < 0 ||
        lstat(directory, &current) < 0) return -errno;
    if (filesystem.f_type != CGROUP2_SUPER_MAGIC || !S_ISDIR(current.st_mode) ||
        current.st_dev != self_scope.directory_identity.st_dev || current.st_ino != self_scope.directory_identity.st_ino ||
        retained.st_dev != current.st_dev || retained.st_ino != current.st_ino) return -ESTALE;
    if (initial) {
        char members[8192], statistics[8192], expected[64];
        int result = read_scope_file("cgroup.procs", members, sizeof(members));
        if (result < 0) return result;
        snprintf(expected, sizeof(expected), "%ld\n", (long) scope->self.pid);
        if (strcmp(members, expected) != 0) return -ESTALE;
        result = read_scope_file("cgroup.stat", statistics, sizeof(statistics));
        if (result < 0) return result;
        if (strncmp(statistics, "nr_descendants 0\n", 17) != 0 ||
            !strstr(statistics, "\nnr_dying_descendants 0\n")) return -ESTALE;
    }
    return 0;
}

static napi_value scope_object(napi_env environment, const struct service_observation *scope, const struct stat *identity) {
    napi_value placement, truth;
    char device[32], inode[32];
    snprintf(device, sizeof(device), "%llu", (unsigned long long) identity->st_dev);
    snprintf(inode, sizeof(inode), "%llu", (unsigned long long) identity->st_ino);
    if (napi_create_object(environment, &placement) != napi_ok || napi_get_boolean(environment, 1, &truth) != napi_ok ||
        set_string(environment, placement, "unit", scope->unit) < 0 ||
        set_string(environment, placement, "invocationId", scope->invocation) < 0 ||
        set_string(environment, placement, "controlGroup", scope->control_group) < 0 ||
        set_string(environment, placement, "activeState", scope->active_state) < 0 ||
        set_string(environment, placement, "subState", scope->sub_state) < 0 ||
        set_string(environment, placement, "killMode", scope->kill_mode) < 0 ||
        napi_set_named_property(environment, placement, "sendSIGKILL", truth) != napi_ok ||
        set_string(environment, placement, "device", device) < 0 ||
        set_string(environment, placement, "inode", inode) < 0) return NULL;
    return placement;
}

static napi_value self_scope_object(napi_env environment, const struct service_observation *scope) {
    napi_value object, origin, service = service_object(environment, &self_scope.origin), manager;
    napi_value self = self_object(environment, &scope->self);
    napi_value placement = scope_object(environment, scope, &self_scope.directory_identity);
    if (!service || !self || !placement || napi_get_named_property(environment, service, "manager", &manager) != napi_ok ||
        napi_create_object(environment, &object) != napi_ok || napi_create_object(environment, &origin) != napi_ok ||
        napi_set_named_property(environment, object, "self", self) != napi_ok ||
        napi_set_named_property(environment, object, "manager", manager) != napi_ok ||
        napi_set_named_property(environment, object, "origin", origin) != napi_ok ||
        napi_set_named_property(environment, object, "scope", placement) != napi_ok ||
        set_string(environment, origin, "unit", self_scope.origin.unit) < 0 ||
        set_string(environment, origin, "invocationId", self_scope.origin.invocation) < 0 ||
        set_string(environment, origin, "controlGroup", self_scope.origin.control_group) < 0 ||
        set_number(environment, origin, "parentPID", (uint32_t) self_scope.origin.self.parent_pid) < 0 ||
        set_string(environment, origin, "parentStartTime", self_scope.parent_start) < 0) return NULL;
    return object;
}

static int scope_request(napi_env environment, napi_value input, char allocation[37], char role[10]) {
    napi_value keys, allocation_value, role_value, key;
    uint32_t count;
    size_t length;
    bool present, array;
    if (napi_is_array(environment, input, &array) != napi_ok || array ||
        napi_get_all_property_names(environment, input, napi_key_own_only, napi_key_all_properties,
            napi_key_numbers_to_strings, &keys) != napi_ok ||
        napi_get_array_length(environment, keys, &count) != napi_ok || count != 2) return -EINVAL;
    const char *names[] = { "allocationId", "role" };
    for (size_t index = 0; index < 2; index++) {
        if (napi_create_string_utf8(environment, names[index], NAPI_AUTO_LENGTH, &key) != napi_ok ||
            napi_has_own_property(environment, input, key, &present) != napi_ok || !present) return -EINVAL;
    }
    if (napi_get_named_property(environment, input, "allocationId", &allocation_value) != napi_ok ||
        napi_get_named_property(environment, input, "role", &role_value) != napi_ok ||
        napi_get_value_string_utf8(environment, allocation_value, NULL, 0, &length) != napi_ok || length != 36 ||
        napi_get_value_string_utf8(environment, allocation_value, allocation, 37, &length) != napi_ok) return -EINVAL;
    for (size_t index = 0; index < 36; index++) {
        int separator = index == 8 || index == 13 || index == 18 || index == 23;
        if (separator ? allocation[index] != '-' : !((allocation[index] >= 'a' && allocation[index] <= 'f') ||
            (allocation[index] >= '0' && allocation[index] <= '9'))) return -EINVAL;
    }
    if (napi_get_value_string_utf8(environment, role_value, NULL, 0, &length) != napi_ok || length > 9 ||
        napi_get_value_string_utf8(environment, role_value, role, 10, &length) != napi_ok ||
        (strcmp(role, "web") != 0 && strcmp(role, "lifecycle") != 0 && strcmp(role, "broker") != 0)) return -EINVAL;
    return 0;
}

static int read_role_scope(sd_bus *bus, const struct service_observation *host, const char *unit,
                           struct service_observation *scope) {
    sd_bus_message *reply = NULL;
    char *slice = NULL;
    int transient = 0;
    int result = sd_bus_call_method(bus, host->manager_name, manager_path, manager_interface,
        "GetUnit", NULL, &reply, "s", unit);
    if (result < 0) goto finish;
    const char *unit_path;
    if (sd_bus_message_read(reply, "o", &unit_path) <= 0) { result = -EBADMSG; goto finish; }
    scope->manager_name = strdup(host->manager_name);
    scope->unit_path = strdup(unit_path);
    if (!scope->manager_name || !scope->unit_path) { result = -ENOMEM; goto finish; }
    const char *scope_interface = "org.freedesktop.systemd1.Scope";
    const struct { const char *interface; const char *name; char **output; } properties[] = {
        { unit_interface, "Id", &scope->unit }, { unit_interface, "ActiveState", &scope->active_state },
        { unit_interface, "SubState", &scope->sub_state }, { scope_interface, "ControlGroup", &scope->control_group },
        { scope_interface, "KillMode", &scope->kill_mode }, { scope_interface, "Slice", &slice },
    };
    for (size_t index = 0; index < sizeof(properties) / sizeof(properties[0]); index++) {
        result = string_property(bus, scope, properties[index].interface, properties[index].name, properties[index].output);
        if (result < 0) goto finish;
    }
    if ((result = read_invocation(bus, scope)) < 0 ||
        (result = sd_bus_get_property_trivial(bus, scope->manager_name, scope->unit_path,
            unit_interface, "Transient", NULL, 'b', &transient)) < 0 ||
        (result = sd_bus_get_property_trivial(bus, scope->manager_name, scope->unit_path,
            scope_interface, "SendSIGKILL", NULL, 'b', &scope->send_sigkill)) < 0) goto finish;
    if (strcmp(scope->unit, unit) != 0 || strcmp(scope->active_state, "active") != 0 ||
        strcmp(scope->sub_state, "running") != 0 || strcmp(slice, "app.slice") != 0 ||
        strcmp(scope->kill_mode, "control-group") != 0 || !scope->send_sigkill || !transient ||
        scope->control_group[0] != '/' || strlen(scope->control_group) <= 1 || strlen(scope->control_group) >= 4096) {
        result = -ESTALE; goto finish;
    }
    const char *group = scope->control_group, *origin = host->control_group;
    size_t group_length = strlen(group), origin_length = strlen(origin);
    if (strcmp(group, origin) == 0 || (strncmp(group, origin, origin_length) == 0 && group[origin_length] == '/') ||
        (strncmp(origin, group, group_length) == 0 && origin[group_length] == '/')) result = -EXDEV;
finish:
    free(slice);
    sd_bus_message_unref(reply);
    return result < 0 ? result : 0;
}

static int role_host_current(const struct service_observation *host) {
    return host->main_pid == (uint32_t) host->self.pid && strcmp(host->notify_access, "main") == 0 &&
        ((strcmp(host->active_state, "activating") == 0 && strcmp(host->sub_state, "start") == 0) ||
         (strcmp(host->active_state, "active") == 0 && strcmp(host->sub_state, "running") == 0));
}

static napi_value role_scope_operation(napi_env environment, napi_callback_info information) {
    napi_value arguments[2], object = NULL;
    size_t count = 2;
    char allocation[37], role[10], unit[128], directory[8192], canonical[8192];
    if (napi_get_cb_info(environment, information, &count, arguments, NULL, NULL) != napi_ok ||
        count != 1 || scope_request(environment, arguments[0], allocation, role) < 0) {
        napi_throw_type_error(environment, NULL, "Parent role scope observation requires only its closed allocation and role.");
        return NULL;
    }
    struct service_observation before = {0}, after = {0}, scope = {0}, current = {0};
    struct stat identity, opened, latest;
    struct statfs filesystem;
    sd_bus *bus = NULL;
    int descriptor = -1;
    int result = observe_service(&before);
    if (result < 0) goto finish;
    if (!role_host_current(&before)) { result = -EPERM; goto finish; }
    snprintf(unit, sizeof(unit), "cloudx-role-%s-%s.scope", role, allocation);
    if ((result = open_private_bus(&before.self, &bus)) < 0 ||
        (result = read_role_scope(bus, &before, unit, &scope)) < 0) goto finish;
    snprintf(directory, sizeof(directory), "/sys/fs/cgroup%s", scope.control_group);
    if (!realpath(directory, canonical) || strcmp(directory, canonical) != 0 ||
        lstat(directory, &identity) < 0 || !S_ISDIR(identity.st_mode)) { result = -ESTALE; goto finish; }
    descriptor = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (descriptor < 0) { result = -errno; goto finish; }
    if (fstat(descriptor, &opened) < 0 || fstatfs(descriptor, &filesystem) < 0) { result = -errno; goto finish; }
    if (filesystem.f_type != CGROUP2_SUPER_MAGIC || opened.st_dev != identity.st_dev ||
        opened.st_ino != identity.st_ino) { result = -ESTALE; goto finish; }
    if ((result = observe_service(&after)) < 0) goto finish;
    if (!role_host_current(&after) || !same_self_birth(&before.self, &after.self) ||
        strcmp(before.self.control_group, after.self.control_group) != 0 ||
        before.manager_pid != after.manager_pid || before.manager_uid != after.manager_uid ||
        strcmp(before.manager_name, after.manager_name) != 0 || strcmp(before.version, after.version) != 0 ||
        strcmp(before.manager_start, after.manager_start) != 0 ||
        strcmp(before.manager_executable, after.manager_executable) != 0 ||
        strcmp(before.unit_path, after.unit_path) != 0 || strcmp(before.unit, after.unit) != 0 ||
        strcmp(before.invocation, after.invocation) != 0 ||
        strcmp(before.control_group, after.control_group) != 0) { result = -ESTALE; goto finish; }
    if ((result = read_role_scope(bus, &after, unit, &current)) < 0) goto finish;
    if (strcmp(scope.unit_path, current.unit_path) != 0 || strcmp(scope.invocation, current.invocation) != 0 ||
        strcmp(scope.control_group, current.control_group) != 0 ||
        lstat(directory, &latest) < 0 || fstat(descriptor, &opened) < 0 ||
        latest.st_dev != identity.st_dev || latest.st_ino != identity.st_ino ||
        opened.st_dev != identity.st_dev || opened.st_ino != identity.st_ino) { result = -ESTALE; goto finish; }
    napi_value host_object = service_object(environment, &after), placement = scope_object(environment, &current, &identity);
    if (!host_object || !placement || napi_create_object(environment, &object) != napi_ok ||
        napi_set_named_property(environment, object, "host", host_object) != napi_ok ||
        napi_set_named_property(environment, object, "scope", placement) != napi_ok) object = NULL;
finish:
    if (descriptor >= 0) close(descriptor);
    dispose_observation(&before);
    dispose_observation(&after);
    dispose_observation(&scope);
    dispose_observation(&current);
    sd_bus_flush_close_unref(bus);
    if (result < 0 || !object) {
        char message[160];
        snprintf(message, sizeof(message), "Independent parent role scope observation failed closed: %s",
            strerror(result < 0 ? -result : ENOMEM));
        napi_throw_error(environment, NULL, message);
        return NULL;
    }
    return object;
}

static napi_value scope_operation(napi_env environment, napi_callback_info information) {
    napi_value arguments[2], object = NULL;
    size_t count = 2;
    void *data = NULL;
    char allocation[37], role[10];
    if (napi_get_cb_info(environment, information, &count, arguments, NULL, &data) != napi_ok ||
        (data ? count != 0 : count != 1) || (!data && scope_request(environment, arguments[0], allocation, role) < 0)) {
        napi_throw_type_error(environment, NULL, "Self scope requires its closed role allocation; observation takes no arguments.");
        return NULL;
    }
    sd_bus *bus = NULL;
    struct service_observation observed = {0};
    int result = self_scope.failure;
    if (result < 0) goto finish;
    if (!data) {
        if (self_scope.attempted) { result = -EALREADY; goto finish; }
        self_scope.attempted = 1;
        result = observe_service(&self_scope.origin);
        if (result < 0) goto finish;
        const struct service_observation *origin = &self_scope.origin;
        if (origin->self.pid == (pid_t) origin->main_pid || origin->self.parent_pid <= 1 ||
            origin->main_pid != (uint32_t) origin->self.parent_pid || strcmp(origin->notify_access, "main") != 0) {
            result = -EPERM; goto finish;
        }
        struct service_observation parent = { .self = origin->self, .manager_pid = origin->self.parent_pid };
        if ((result = observe_manager_process(&parent)) < 0) goto finish;
        strcpy(self_scope.parent_start, parent.manager_start);
        strcpy(self_scope.parent_executable, parent.manager_executable);
        snprintf(self_scope.unit, sizeof(self_scope.unit), "cloudx-role-%s-%s.scope", role, allocation);
        self_scope.pidfd = managed_host_self_pidfd();
        if (self_scope.pidfd < 0) { result = self_scope.pidfd; goto finish; }
        if ((result = open_private_bus(&origin->self, &bus)) < 0 ||
            (result = scope_origin_current(bus, &origin->self)) < 0 ||
            (result = start_self_scope(bus)) < 0 ||
            (result = read_scope_observation(bus, &observed)) < 0 ||
            (result = scope_directory_current(&observed, 1)) < 0) goto finish;
        self_scope.scope = observed;
        memset(&observed, 0, sizeof(observed));
        self_scope.ready = 1;
        object = self_scope_object(environment, &self_scope.scope);
    } else {
        if (!self_scope.ready) { result = -ENODATA; goto finish; }
        if ((result = open_private_bus(&self_scope.scope.self, &bus)) < 0 ||
            (result = read_scope_observation(bus, &observed)) < 0 ||
            (result = scope_directory_current(&observed, 0)) < 0) goto finish;
        object = self_scope_object(environment, &observed);
    }
finish:
    dispose_observation(&observed);
    sd_bus_flush_close_unref(bus);
    if (result < 0 || !object) {
        self_scope.failure = result < 0 ? result : -ENOMEM;
        char message[160];
        snprintf(message, sizeof(message), "Original self scope failed closed: %s", strerror(-self_scope.failure));
        napi_throw_error(environment, NULL, message);
        return NULL;
    }
    return object;
}

NAPI_MODULE_INIT() {
    const char *names[] = { "observeSelf", "observeService", "claimMain", "restrictNotifications", "ready", "runtimeDependencies" };
    for (uintptr_t index = 0; index < sizeof(names) / sizeof(names[0]); index++) {
        napi_property_descriptor property = { .utf8name = names[index], .method = operation, .attributes = napi_default, .data = (void *) index };
        if (napi_define_properties(env, exports, 1, &property) != napi_ok) return NULL;
    }
    const char *scope_names[] = { "placeSelfScope", "observeSelfScope" };
    for (uintptr_t index = 0; index < sizeof(scope_names) / sizeof(scope_names[0]); index++) {
        napi_property_descriptor property = { .utf8name = scope_names[index], .method = scope_operation, .attributes = napi_default, .data = (void *) index };
        if (napi_define_properties(env, exports, 1, &property) != napi_ok) return NULL;
    }
    napi_property_descriptor parent_observer = { .utf8name = "observeRoleScope", .method = role_scope_operation, .attributes = napi_default };
    if (napi_define_properties(env, exports, 1, &parent_observer) != napi_ok) return NULL;
    napi_property_descriptor retirement_wait = { .utf8name = "waitParentRetirement", .method = wait_parent_retirement, .attributes = napi_default };
    if (napi_define_properties(env, exports, 1, &retirement_wait) != napi_ok) return NULL;
    if (set_string(env, exports, "contract", "cloudx-managed-host-bridge-v2") < 0) return NULL;
    return exports;
}
