export function originalRolePlacementSource({
  parentPid = process.pid,
  childPid = 999,
  bootId = "11111111-1111-1111-1111-111111111111",
  processStarted = "10",
  pidNamespace = "pid:[304]",
  recordCommands = true,
} = {}) {
  const groups = new Map([
    [parentPid, "/system.slice/old.service"],
    [childPid, "/system.slice/old.service"],
  ]);
  const starts = new Map([[parentPid, processStarted], [childPid, processStarted]]);
  const namespaces = new Map([[parentPid, pidNamespace], [childPid, pidNamespace]]);
  const units = new Map([["old.service", {
    invocationId: "a".repeat(32), controlGroup: "/system.slice/old.service",
  }]]);
  const commands = [];
  const io = {
    uid: () => 0,
    readlink: async (file) => {
      if (["/proc/self/ns/mnt", "/proc/1/ns/mnt"].includes(file)) return "mnt:[fixture]";
      const namespace = /^\/proc\/(\d+)\/ns\/pid$/.exec(file);
      if (namespace && namespaces.has(Number(namespace[1]))) return namespaces.get(Number(namespace[1]));
      throw Error(`Unplanned inert placement link: ${file}`);
    },
    readFile: async (file) => {
      if (file === "/proc/sys/kernel/random/boot_id") return bootId;
      if (/^\/sys\/fs\/cgroup\/.*\/cgroup.stat$/.test(file)) return "nr_descendants 0\nnr_dying_descendants 0\n";
      const members = /^\/sys\/fs\/cgroup(\/.*)\/cgroup.procs$/.exec(file);
      if (members) return [...groups].filter(([, group]) => group === members[1])
        .map(([pid]) => pid).join("\n");
      const actor = /^\/proc\/(\d+)\/(stat|cgroup)$/.exec(file);
      const pid = actor && Number(actor[1]);
      if (actor && groups.has(pid) && starts.has(pid)) {
        if (actor[2] === "cgroup") return `0::${groups.get(pid)}\n`;
        const fields = Array(20).fill("0");
        fields[0] = "S";
        fields[1] = String(parentPid);
        fields[19] = starts.get(pid);
        return `${pid} (inert original role) ${fields.join(" ")}`;
      }
      throw Error(`Unplanned inert placement read: ${file}`);
    },
    exec: async (file, args) => {
      if (recordCommands) commands.push({ file, args: [...args] });
      if (file === "/usr/bin/busctl" && args[6] === "StartTransientUnit") {
        const unit = args[8], pid = Number(args[14]);
        if (!groups.has(pid) || units.has(unit)) throw Error("Unexpected inert original role placement.");
        const controlGroup = `/system.slice/${unit}`;
        groups.set(pid, controlGroup);
        units.set(unit, { invocationId: "a".repeat(32), controlGroup });
        return 'o "/fixture/job/1"';
      }
      if (file === "/usr/bin/systemctl" && args[1] === "show") {
        if (args[2] === "--property=Version") return "Version=257\n";
        const unit = units.get(args[2]);
        if (unit) return `LoadState=loaded\nActiveState=active\nInvocationID=${unit.invocationId}\nControlGroup=${unit.controlGroup}\nKillMode=control-group\nSendSIGKILL=yes\n`;
      }
      throw Error(`Unplanned inert placement command: ${file} ${args.join(" ")}`);
    },
  };
  return { io, groups, starts, namespaces, units, commands };
}
