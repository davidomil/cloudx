export function originalInstallerPlacementSource({
  pid = process.pid,
  identity = `11111111-1111-1111-1111-111111111111:${pid}`,
  pidNamespace = "pid:[source]",
  uid = 0,
} = {}) {
  const [bootId, started] = identity.split(":");
  const state = {
    pid, bootId, started, pidNamespace, uid, version: "257",
    callerGroup: "/caller.slice/caller.service",
    currentGroup: "/caller.slice/caller.service",
    scopeGroup: null, unit: null, invocationId: "a".repeat(32),
    members: `${pid}\n`, descendants: 0, active: "active",
    move: true, managerNamespace: "mnt:[source]", namespace: "mnt:[source]",
    managerUid: uid, managerConnection: ":1.304",
  };
  const commands = [];
  const events = [];
  const stat = (processId, start) => `${processId} (source) S ${process.pid} ${Array(17).fill("0").join(" ")} ${start} 0\n`;
  const io = {
    uid: () => state.uid,
    async readlink(file) {
      if (file === `/proc/${pid}/ns/pid`) return state.pidNamespace;
      if (file === "/proc/self/ns/mnt") return state.namespace;
      if (file === "/proc/1/ns/mnt" || file === "/proc/2147483000/ns/mnt") return state.managerNamespace;
      throw new Error(`Unplanned installer readlink: ${file}`);
    },
    async readFile(file) {
      if (file === "/proc/sys/kernel/random/boot_id") return `${state.bootId}\n`;
      if (file === `/proc/${pid}/stat`) return stat(pid, state.started);
      if (file === "/proc/2147483000/stat") return stat(2147483000, "42");
      if (file === `/proc/${pid}/cgroup`) return `0::${state.currentGroup}\n`;
      if (file === `/sys/fs/cgroup${state.scopeGroup}/cgroup.procs`) {
        events.push("membership");
        await state.beforeMembership?.();
        return state.members;
      }
      if (file === `/sys/fs/cgroup${state.scopeGroup}/cgroup.stat`)
        return `nr_descendants ${state.descendants}\nnr_dying_descendants 0\n`;
      throw new Error(`Unplanned installer read: ${file}`);
    },
    async exec(file, args) {
      commands.push({ file, args: [...args] });
      if (file === "/usr/bin/systemctl" && args[1] === "show") {
        if (args.includes("--property=Version")) return `Version=${state.version}\n`;
        const group = args[2] === "caller.service" ? state.callerGroup : args[2] === state.unit ? state.scopeGroup : null;
        if (!group) throw new Error(`Unplanned installer unit: ${args[2]}`);
        return `LoadState=loaded\nActiveState=${state.active}\nInvocationID=${state.invocationId}\nControlGroup=${group}\nKillMode=${state.killMode ?? "control-group"}\nSendSIGKILL=${state.sendSigkill ?? "yes"}\n`;
      }
      if (file === "/usr/bin/busctl") {
        if (args.includes("GetNameOwner")) return `s "${state.managerConnection}"\n`;
        if (args.includes("GetConnectionUnixProcessID")) return "u 2147483000\n";
        if (args.includes("GetConnectionUnixUser")) return `u ${state.managerUid}\n`;
        if (args[6] === "StartTransientUnit") {
          events.push("dispatch");
          state.unit = args[8];
          state.scopeGroup = `/app.slice/${state.unit}`;
          if (state.move) state.currentGroup = state.scopeGroup;
          await state.afterDispatch?.();
          return 'o "/org/freedesktop/systemd1/job/304"\n';
        }
      }
      throw new Error(`Unplanned installer command: ${file} ${args.join(" ")}`);
    },
  };
  return { io, state, commands, events };
}
