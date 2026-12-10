process.on("disconnect", () => process.exit(0));
process.on("message", frame => {
  if (frame?.type === "cloudx-role-place")
    process.send({ ...frame, type: "cloudx-role-placed" });
  if (frame?.type === "cloudx-role-start")
    process.send({ type: "cloudx-role-ready", allocationDigest: frame.allocation.allocationDigest,
      endpoint: frame.allocation.endpoint, instanceId: "44444444-4444-4444-4444-444444444444",
      pid: process.pid, processIdentity: frame.execution.identity });
});
process.send({ type: "managed-role-listening", schema: 1 });
