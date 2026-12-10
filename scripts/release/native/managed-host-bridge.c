#define _GNU_SOURCE
#include <node_api.h>
#include <systemd/sd-bus.h>
#include <systemd/sd-daemon.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "managed-host-kernel.h"

static const char *manager_path = "/org/freedesktop/systemd1";
static const char *manager_interface = "org.freedesktop.systemd1.Manager";
static const char *unit_interface = "org.freedesktop.systemd1.Unit";
static const char *service_interface = "org.freedesktop.systemd1.Service";

struct service_observation {
    struct managed_host_self self;
    pid_t manager_pid;
    uid_t manager_uid;
    char *manager_name;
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

static int manager_credentials(sd_bus *bus, pid_t *pid, uid_t *uid, char **name) {
    sd_bus_creds *credentials = NULL;
    const char *unique = NULL;
    int result = sd_bus_get_name_creds(bus, "org.freedesktop.systemd1",
        SD_BUS_CREDS_PID | SD_BUS_CREDS_UID | SD_BUS_CREDS_UNIQUE_NAME, &credentials);
    if (result >= 0) result = sd_bus_creds_get_pid(credentials, pid);
    if (result >= 0) result = sd_bus_creds_get_uid(credentials, uid);
    if (result >= 0) result = sd_bus_creds_get_unique_name(credentials, &unique);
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
    const struct { const char *name; const char *expected; } namespaces[] = {
        { "pid", observed->self.pid_namespace }, { "mnt", observed->self.mount_namespace },
        { "net", observed->self.network_namespace },
    };
    char file[96], value[4096];
    for (size_t index = 0; index < sizeof(namespaces) / sizeof(namespaces[0]); index++) {
        snprintf(file, sizeof(file), "/proc/%ld/ns/%s", (long) observed->manager_pid, namespaces[index].name);
        ssize_t length = readlink(file, value, sizeof(value));
        if (length < 0) return -errno;
        if ((size_t) length >= sizeof(value)) return -EOVERFLOW;
        value[length] = '\0';
        if (strcmp(value, namespaces[index].expected) != 0) return -EXDEV;
    }
    snprintf(file, sizeof(file), "/proc/%ld/exe", (long) observed->manager_pid);
    ssize_t length = readlink(file, observed->manager_executable, sizeof(observed->manager_executable));
    if (length < 0) return -errno;
    if ((size_t) length >= sizeof(observed->manager_executable)) return -EOVERFLOW;
    observed->manager_executable[length] = '\0';
    snprintf(file, sizeof(file), "/proc/%ld/stat", (long) observed->manager_pid);
    int descriptor = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return -errno;
    char status[8192];
    length = read(descriptor, status, sizeof(status));
    int failure = errno;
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

static int observe_service(struct service_observation *observed) {
    sd_bus *bus = NULL;
    sd_bus_message *reply = NULL;
    int descriptor = -1;
    char *current_name = NULL;
    pid_t current_pid = -1;
    uid_t current_uid = (uid_t) -1;
    int result = managed_host_observe_self(&observed->self);
    if (result < 0) return result;
    if (observed->self.uid == 0) return -EPERM;
    char runtime[64], socket_path[80], address[100], canonical[4096];
    snprintf(runtime, sizeof(runtime), "/run/user/%lu", (unsigned long) observed->self.uid);
    snprintf(socket_path, sizeof(socket_path), "%s/bus", runtime);
    snprintf(address, sizeof(address), "unix:path=%s", socket_path);
    struct stat directory, socket_info;
    if (!realpath(runtime, canonical) || strcmp(runtime, canonical) != 0 || lstat(runtime, &directory) < 0 ||
        !S_ISDIR(directory.st_mode) || directory.st_uid != observed->self.uid || (directory.st_mode & 0777) != 0700 ||
        lstat(socket_path, &socket_info) < 0 || !S_ISSOCK(socket_info.st_mode) || socket_info.st_uid != observed->self.uid)
        return -EPERM;
    if ((result = sd_bus_new(&bus)) < 0 ||
        (result = sd_bus_set_address(bus, address)) < 0 ||
        (result = sd_bus_set_bus_client(bus, 1)) < 0 ||
        (result = sd_bus_set_allow_interactive_authorization(bus, 0)) < 0 ||
        (result = sd_bus_set_method_call_timeout(bus, 1000000)) < 0 ||
        (result = sd_bus_start(bus)) < 0) goto finish;
    result = manager_credentials(bus, &observed->manager_pid, &observed->manager_uid, &observed->manager_name);
    if (result < 0) goto finish;
    if (observed->manager_pid <= 1 || observed->manager_uid != observed->self.uid) { result = -EPERM; goto finish; }
    if ((result = observe_manager_process(observed)) < 0) goto finish;
    result = sd_bus_get_property_string(bus, observed->manager_name, manager_path, manager_interface, "Version", NULL, &observed->version);
    if (result < 0) goto finish;
    char *version_end = NULL;
    unsigned long version = strtoul(observed->version, &version_end, 10);
    if (version_end == observed->version || version < 259) { result = -EPROTONOSUPPORT; goto finish; }
    descriptor = managed_host_self_pidfd();
    if (descriptor < 0) { result = descriptor; goto finish; }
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
        { unit_interface, "ControlGroup", &observed->control_group },
        { unit_interface, "ActiveState", &observed->active_state },
        { unit_interface, "SubState", &observed->sub_state },
        { service_interface, "Type", &observed->type },
        { service_interface, "NotifyAccess", &observed->notify_access },
        { service_interface, "ExitType", &observed->exit_type },
        { service_interface, "Restart", &observed->restart },
        { service_interface, "KillMode", &observed->kill_mode },
    };
    for (size_t index = 0; index < sizeof(properties) / sizeof(properties[0]); index++) {
        result = string_property(bus, observed, properties[index].interface, properties[index].name, properties[index].output);
        if (result < 0) goto finish;
    }
    result = sd_bus_get_property_trivial(bus, observed->manager_name, observed->unit_path, service_interface, "MainPID", NULL, 'u', &observed->main_pid);
    if (result < 0) goto finish;
    result = sd_bus_get_property_trivial(bus, observed->manager_name, observed->unit_path, service_interface, "SendSIGKILL", NULL, 'b', &observed->send_sigkill);
    if (result < 0) goto finish;
    result = sd_bus_get_property(bus, observed->manager_name, observed->unit_path, unit_interface, "InvocationID", NULL, &reply, "ay");
    if (result < 0) goto finish;
    const void *invocation = NULL;
    size_t length = 0;
    result = sd_bus_message_read_array(reply, 'y', &invocation, &length);
    if (result < 0 || length != 16) { result = -EBADMSG; goto finish; }
    for (size_t index = 0; index < length; index++)
        snprintf(observed->invocation + index * 2, 3, "%02x", ((const unsigned char *) invocation)[index]);
    if (strcmp(observed->invocation, "00000000000000000000000000000000") == 0) { result = -ESTALE; goto finish; }
    result = manager_credentials(bus, &current_pid, &current_uid, &current_name);
    if (result < 0) goto finish;
    if (current_pid != observed->manager_pid || current_uid != observed->manager_uid || strcmp(current_name, observed->manager_name) != 0 ||
        observed->main_pid == 0 || strcmp(observed->self.control_group, observed->control_group) != 0 ||
        strcmp(observed->type, "notify") != 0 || strcmp(observed->exit_type, "main") != 0 ||
        strcmp(observed->restart, "no") != 0 || strcmp(observed->kill_mode, "control-group") != 0 || !observed->send_sigkill)
        result = -ESTALE;
finish:
    free(current_name);
    if (descriptor >= 0) close(descriptor);
    sd_bus_message_unref(reply);
    sd_bus_flush_close_unref(bus);
    return result < 0 ? result : 0;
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
    napi_value result_object = NULL;
    int result = mode == 0 ? managed_host_observe_self(&before.self) : observe_service(&before);
    if (result < 0) goto finish;
    if (mode == 0) { result_object = self_object(environment, &before.self); goto finish; }
    if (mode == 1) { result_object = service_object(environment, &before); goto finish; }
    if (strcmp(before.active_state, "activating") != 0 || strcmp(before.sub_state, "start") != 0 ||
        (mode == 2 && (before.main_pid != (uint32_t) before.self.parent_pid || strcmp(before.notify_access, "all") != 0)) ||
        (mode >= 3 && before.main_pid != (uint32_t) before.self.pid) ||
        (mode == 4 && (before.self.parent_pid != before.manager_pid || strcmp(before.notify_access, "main") != 0))) {
        result = -EPERM; goto finish;
    }
    if (mode == 2) {
        int descriptor = managed_host_self_pidfd();
        if (descriptor < 0) { result = descriptor; goto finish; }
        result = sd_pid_notify_with_fds(before.self.pid, 0, "MAINPIDFD=1", &descriptor, 1);
        close(descriptor);
    } else result = sd_pid_notify(before.self.pid, 0, mode == 3 ? "NOTIFYACCESS=main" : "READY=1");
    if (result <= 0) { result = result < 0 ? result : -ENOTCONN; goto finish; }
    result = sd_pid_notify_barrier(before.self.pid, 0, 2000000);
    if (result <= 0) { result = result < 0 ? result : -ETIMEDOUT; goto finish; }
    result = observe_service(&after);
    if (result < 0) goto finish;
    if (strcmp(before.manager_name, after.manager_name) != 0 || before.manager_pid != after.manager_pid ||
        strcmp(before.manager_start, after.manager_start) != 0 ||
        strcmp(before.manager_executable, after.manager_executable) != 0 ||
        strcmp(before.self.boot_id, after.self.boot_id) != 0 || strcmp(before.self.start_time, after.self.start_time) != 0 ||
        strcmp(before.invocation, after.invocation) != 0 || strcmp(before.control_group, after.control_group) != 0 ||
        after.main_pid != (uint32_t) before.self.pid ||
        (mode == 3 && strcmp(after.notify_access, "main") != 0) ||
        (mode == 4 && strcmp(after.active_state, "active") != 0)) { result = -ESTALE; goto finish; }
    result_object = service_object(environment, &after);
finish:
    dispose_observation(&before);
    dispose_observation(&after);
    if (result < 0 || !result_object) {
        char message[160];
        snprintf(message, sizeof(message), "Managed host native operation failed closed: %s", strerror(result < 0 ? -result : ENOMEM));
        napi_throw_error(environment, NULL, message);
        return NULL;
    }
    return result_object;
}

NAPI_MODULE_INIT() {
    const char *names[] = { "observeSelf", "observeService", "claimMain", "restrictNotifications", "ready", "runtimeDependencies" };
    for (uintptr_t index = 0; index < sizeof(names) / sizeof(names[0]); index++) {
        napi_property_descriptor property = { .utf8name = names[index], .method = operation, .attributes = napi_default, .data = (void *) index };
        if (napi_define_properties(env, exports, 1, &property) != napi_ok) return NULL;
    }
    if (set_string(env, exports, "contract", "cloudx-managed-host-bridge-v1") < 0) return NULL;
    return exports;
}
