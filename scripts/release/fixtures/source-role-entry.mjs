/** Process-free bootstrap fixture. It is not an application role or ancestry proof. */
export async function startReleaseRole(allocation) {
  let admission = "passive";
  return {
    admit: async () => {
      if (admission !== "passive")
        throw new Error("Fixture admission already consumed.");
      admission = "active";
    },
    identity: () => ({
      component: allocation.role,
      admission,
      generation: String(allocation.generation),
      manifestDigest: allocation.manifestDigest.slice(7),
      pid: 999,
      pidNamespace: "pid:[304]",
      bootId: "11111111-1111-1111-1111-111111111111",
      processStarted: "10",
      instanceId: "22222222-2222-2222-2222-222222222222",
    }),
  };
}
