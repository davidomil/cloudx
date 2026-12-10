export function withoutSqliteExperimentalWarning(stderr) {
  return stderr.replace(
    /^\(node:[1-9]\d*\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n)?/,
    "",
  );
}
