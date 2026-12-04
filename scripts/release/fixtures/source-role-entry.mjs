/** Process-free bootstrap fixture. It is not an application role or ancestry proof. */
export async function startReleaseRole(allocation) {
  return {
    identity: () => ({
      component: allocation.role,
      generation: String(allocation.generation),
      manifestDigest: allocation.manifestDigest.slice(7),
      pid: 999,
      bootId: "11111111-1111-1111-1111-111111111111",
      processStarted: "10",
      instanceId: "22222222-2222-2222-2222-222222222222",
    }),
  };
}
