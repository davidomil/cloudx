import { expect, it } from "vitest";
import { withoutSqliteExperimentalWarning } from "./child-probe-stderr.mjs";

const warning =
  "(node:12345) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n";
const hint =
  "(Use `node --trace-warnings ...` to show where the warning was created)\n";

it.each([
  ["empty stderr", ""],
  ["the exact SQLite warning", warning],
  ["the exact SQLite warning and standard hint", warning + hint],
  ["a different child PID", warning.replace("12345", "7") + hint],
])("accepts %s from a successful child probe", (_description, stderr) => {
  expect(withoutSqliteExperimentalWarning(stderr)).toBe("");
});

it.each([
  ["an application error", "Error: child cleanup failed\n"],
  ["another experimental warning", warning.replace("SQLite", "OtherFeature")],
  [
    "a different warning type",
    warning.replace("ExperimentalWarning", "Warning"),
  ],
  [
    "changed SQLite warning text",
    warning.replace("might change", "will change"),
  ],
  [
    "a warning code",
    warning.replace("ExperimentalWarning", "[SQLITE] ExperimentalWarning"),
  ],
  ["a missing PID", warning.replace("12345", "")],
  ["a nonnumeric PID", warning.replace("12345", "child")],
  ["a zero PID", warning.replace("12345", "0")],
  ["a different process name", warning.replace("node:", "other:")],
  ["a truncated warning", warning.trimEnd()],
  ["a standalone hint", hint],
  ["a changed hint", hint.replace("--trace-warnings", "--trace-deprecation")],
  ["a blank line", "\n"],
  ["spaces", "  "],
  ["a warning stack", "    at child (probe.mjs:1:1)\n"],
  ["a NUL byte", "\0"],
])("preserves %s as unexpected stderr", (_description, stderr) => {
  expect(withoutSqliteExperimentalWarning(stderr)).toBe(stderr);
  expect(withoutSqliteExperimentalWarning(warning + hint + stderr)).toBe(
    stderr,
  );
  expect(withoutSqliteExperimentalWarning(stderr + warning + hint)).toBe(
    stderr + warning + hint,
  );
});

it.each([
  ["a duplicate warning", warning + hint + warning],
  ["a duplicate warning and hint", (warning + hint).repeat(2)],
  ["a duplicate hint", warning + hint + hint],
  ["a changed accompanying hint", warning + hint.replace("created", "raised")],
  ["a truncated accompanying hint", warning + hint.trimEnd()],
  ["CRLF output", (warning + hint).replaceAll("\n", "\r\n")],
])("rejects %s instead of suppressing all stderr", (_description, stderr) => {
  expect(withoutSqliteExperimentalWarning(stderr)).not.toBe("");
});
