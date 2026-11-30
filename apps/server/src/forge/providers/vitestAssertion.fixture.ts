// Reduced from run 46357559778, job 141645098571, tested 9ed43173d35dd940e50e7a6fc6b4fdb92989f6f6.
// GitHub rendered the embedded annotation without its diff prefix or opening quote.
export const fixtureSetupTimeout = "##[error]The action 'Free unused runner SDKs before building the verifier' has timed out after 5 minutes.";
export const vitestExpectedObject = [
  " RUN  v4.1.11 /work/repository",
  " FAIL  apps/server/src/forge/providers/ciDiagnostics.test.ts > keeps a runner setup timeout blocked at its producer through the aggregate check",
  "\x1b[31m\x1b[1mAssertionError\x1b[22m: expected { repository: { …(3) }, …(7) } to match object { state: 'blocked', …(4) }",
  "(8 matching properties omitted from actual)\x1b[39m",
  "",
  "\x1b[32m- Expected\x1b[39m",
  "\x1b[31m+ Received\x1b[39m",
  "",
  "\x1b[2m  {\x1b[22m",
  "\x1b[2m    \"jobs\": [\x1b[22m",
  "\x1b[2m      {\x1b[22m",
  "\x1b[32m-       \"classification\": \"infrastructure\",\x1b[39m",
  "\x1b[32m-       \"jobId\": \"521\",\x1b[39m",
  `${fixtureSetupTimeout}\",\x1b[39m`,
  "\x1b[32m-       \"name\": \"Isolated verifier (browser-1)\",\x1b[39m",
  "\x1b[31m+       \"classification\": \"unknown\",\x1b[39m",
  "\x1b[31m+       \"jobId\": \"501\",\x1b[39m",
  "\x1b[31m+       \"log\": \"Process completed with exit code 1.\x1b[39m",
  "\x1b[31m+ \",\x1b[39m",
  "\x1b[2m      },\x1b[22m",
  "\x1b[2m    ],\x1b[22m",
  "\x1b[2m  }\x1b[22m",
  "",
  "\x1b[36m \x1b[2m❯\x1b[22m apps/server/src/forge/providers/ciDiagnostics.test.ts:\x1b[2m888:24\x1b[22m\x1b[39m",
  " Test Files  1 failed | 23 passed (24)",
  "      Tests  1 failed | 874 passed | 1 skipped (876)",
  "",
].join("\n");

export const timestampCiLog = (log: string) => log.split("\n").map(line => `2026-11-30T05:19:26.4284314Z ${line}`).join("\r\n");
