import fs from "node:fs";
import path from "node:path";
import { selectVerificationShard } from "./shards.mjs";

export default class ExecutionReporter {
  files = new Map();

  onInit(vitest) {
    this.config = vitest.config;
    this.root = this.config.root;
    this.output = path.join(this.root, "test-results/timings/execution.json");
  }

  onTestRunStart(specifications) {
    this.files.clear();
    this.reason = null;
    this.errors = [];
    // Vitest 4 reports the inventory before the pool applies sharding.
    for (const specification of selectVerificationShard(
      specifications,
      this.config,
    )) {
      this.files.set(this.key(specification), {
        project: specification.project.name,
        path: path.relative(this.root, specification.moduleId),
        state: "missing",
        tests: { passed: 0, failed: 0, skipped: 0, pending: 0 },
        pendingTests: [],
      });
    }
    this.write();
  }

  onTestModuleStart(module) {
    this.record(module);
    this.write();
  }

  onTestModuleEnd(module) {
    this.record(module);
    this.write();
  }

  onTestRunEnd(modules, errors, reason) {
    for (const module of modules) this.record(module);
    this.reason = reason;
    this.errors = errors;
    this.write();
  }

  record(module) {
    const file = this.files.get(this.key(module));
    if (!file) throw new Error(`Unscheduled test module: ${module.moduleId}`);
    file.state = module.state();
    file.tests = { passed: 0, failed: 0, skipped: 0, pending: 0 };
    file.pendingTests = [];
    for (const test of module.children.allTests()) {
      const { state } = test.result();
      file.tests[state] += 1;
      if (state === "pending") file.pendingTests.push(test.fullName);
    }
  }

  key(module) {
    return JSON.stringify([module.project.name, module.moduleId]);
  }

  write() {
    fs.mkdirSync(path.dirname(this.output), { recursive: true });
    fs.writeFileSync(
      `${this.output}.tmp`,
      JSON.stringify({
        schema_version: 1,
        reason: this.reason,
        files: [...this.files.values()],
        unhandled_errors: this.errors,
      }),
    );
    fs.renameSync(`${this.output}.tmp`, this.output);
  }
}
