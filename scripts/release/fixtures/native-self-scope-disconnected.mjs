import { NativeSelfScope } from "../native-self-scope.mjs";

let nativeCalls = 0;
const bridge = { async observeService() { nativeCalls++; throw Error("Native manager access must not run."); } };
try {
  await new NativeSelfScope({ bridge }).enter({ allocationId: "11111111-1111-4111-8111-111111111111", role: "broker" });
  process.exitCode = 1;
} catch (failure) {
  process.stdout.write(JSON.stringify({ refused: /IPC/.test(failure.message), nativeCalls }));
}
