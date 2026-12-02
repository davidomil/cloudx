import { parseDocument } from "yaml";
import { ForgeProviderError } from "./ForgeProvider.js";
import { record, string } from "./validation.js";

const ambiguous = (): never => { throw new ForgeProviderError("The pinned workflow does not prove unambiguous aggregate job dependencies."); };

type MatrixRow = Record<string, string | number | boolean>;
const scalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" && !value.includes("${{") || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);

function jobNames(id: string, job: Record<string, unknown>): string[] {
  const name = job.name === undefined ? id : string(job.name);
  const generated = !name.includes("${{");
  const strategy = job.strategy === undefined ? {} : record(job.strategy);
  if (generated && strategy.matrix === undefined) return [name];
  const matrix = record(strategy.matrix);
  const axes = Object.keys(matrix).filter(key => !["include", "exclude"].includes(key));
  let rows: MatrixRow[] = axes.length ? [{}] : [];
  for (const [key, values] of Object.entries(matrix)) {
    if (key === "include" || key === "exclude") continue;
    if (!Array.isArray(values) || !values.length || rows.length * values.length > 64 || !values.every(scalar)) return ambiguous();
    rows = rows.flatMap(row => values.map(value => ({ ...row, [key]: value })));
    if (rows.length > 64) return ambiguous();
  }
  const extraRows = (key: string): MatrixRow[] => {
    const values = matrix[key] ?? [];
    if (!Array.isArray(values) || values.length > 64) return ambiguous();
    return values.map(value => {
      const row = record(value);
      if (!Object.keys(row).length || !Object.values(row).every(scalar)) return ambiguous();
      return row as MatrixRow;
    });
  };
  const exclusions = extraRows("exclude");
  rows = rows.filter(row => !exclusions.some(excluded => Object.entries(excluded).every(([key, value]) => row[key] === value)));
  const original = rows.map(row => ({ ...row }));
  const displayRows = [...original];
  for (const included of extraRows("include")) {
    let merged = false;
    original.forEach((row, index) => {
      if (Object.entries(included).every(([key, value]) => row[key] === undefined || row[key] === value)) {
        Object.assign(rows[index], included); merged = true;
      }
    });
    if (!merged) {
      const entries = Object.entries(included);
      const row = Object.fromEntries([...entries.filter(([key]) => axes.includes(key)), ...entries.filter(([key]) => !axes.includes(key))]);
      rows.push(row);
      displayRows.push(row);
    }
  }
  if (!rows.length || rows.length > 64) return ambiguous();
  const names = rows.map((row, index) => {
    if (generated) {
      const segments = Object.values(displayRows[index]).map(value => {
        // Actions uses G15 numeric formatting. Keep unproved precision and exponent forms blocked.
        if (typeof value === "number" && (Object.is(value, -0) || Number(value.toPrecision(15)) !== value ||
          value !== 0 && (Math.abs(value) < 0.0001 || Math.abs(value) >= 1e15))) return ambiguous();
        return String(value);
      }).filter(Boolean);
      const expanded = segments.length ? `${name} (${segments.join(", ")})` : name;
      return expanded.length > 100 ? `${expanded.slice(0, 97)}...` : expanded;
    }
    const expanded = name.replace(/\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g, (_expression, key: string) => {
      if (row[key] === undefined) return ambiguous();
      return String(row[key]);
    });
    if (expanded.includes("${{")) return ambiguous();
    return expanded;
  });
  if (new Set(names).size !== names.length) return ambiguous();
  return names;
}

function stepDisplayName(step: Record<string, unknown>): string | undefined {
  const source = step.name ?? step.uses ?? step.run;
  if (typeof source !== "string") return;
  const firstLine = source.replace(/^[ \t\r\n]+/, "").split(/[\r\n]/, 1)[0];
  return firstLine ? `${step.name === undefined ? "Run " : ""}${firstLine}` : "run";
}

/** Resolve Actions job names only from literal, bounded workflow definitions. */
export class GitHubWorkflowDependencies {
  private readonly jobs: Record<string, unknown>;

  constructor(text: string) {
    if (Buffer.byteLength(text) > 1_000_000) ambiguous();
    const document = parseDocument(text, { uniqueKeys: true });
    if (document.errors.length) ambiguous();
    this.jobs = record(record(document.toJS({ maxAliasCount: 0 })).jobs);
    if (Object.keys(this.jobs).length > 200) ambiguous();
  }

  failedDependencies(gate: Record<string, unknown>, runJobs: Record<string, unknown>[], observe?: (job: Record<string, unknown>) => void): Record<string, unknown>[] {
    const [gateId] = this.definition(gate);
    this.validateGraph(gateId, new Set(), new Set());
    const resolved = new Map<string, Record<string, unknown>[]>();
    const resolve = (id: string): Record<string, unknown>[] => {
      const cached = resolved.get(id);
      if (cached) return cached;
      const ids = this.needs(record(this.jobs[id]));
      const failures = ids.flatMap(dependencyId => {
        const definition = record(this.jobs[dependencyId]);
        return jobNames(dependencyId, definition).flatMap(name => {
          const owners = Object.entries(this.jobs).filter(([key, value]) => jobNames(key, record(value)).includes(name));
          const matches = runJobs.filter(job => job.name === name);
          if (owners.length !== 1 || matches.length !== 1) return ambiguous();
          const job = matches[0];
          if (job.status !== "completed") throw new ForgeProviderError("An aggregate dependency is still running.");
          const conclusion = string(job.conclusion);
          if (["action_required", "startup_failure", "cancelled"].includes(conclusion))
            throw new ForgeProviderError("An aggregate dependency needs policy or infrastructure intervention.");
          observe?.(job);
          if (conclusion === "skipped") {
            if (Object.hasOwn(definition, "if")) return ambiguous();
            const ancestors = resolve(dependencyId);
            if (!ancestors.length) return ambiguous();
            return ancestors;
          }
          if (!["success", "failure", "timed_out"].includes(conclusion)) return ambiguous();
          return conclusion === "success" ? [] : [job];
        });
      });
      const unique = [...new Set(failures)];
      resolved.set(id, unique);
      return unique;
    };
    return resolve(gateId);
  }

  isLeaf(job: Record<string, unknown>): boolean {
    const [id, definition] = this.definition(job);
    this.validateGraph(id, new Set(), new Set());
    return this.needs(definition).length === 0;
  }

  pinnedArtifactStep(job: Record<string, unknown>, failedStep: { name: string; number: number }, runJobs: Record<string, unknown>[], observe?: (job: Record<string, unknown>) => void): boolean {
    const [id, definition] = this.definition(job);
    this.validateGraph(id, new Set(), new Set());
    if (definition.needs !== undefined && this.failedDependencies(job, runJobs, observe).length) return false;
    if (!Array.isArray(definition.steps) || !Array.isArray(job.steps)) return false;
    const executed = job.steps.map(record);
    const numbers = executed.map(step => step.number);
    if (numbers.some(number => !Number.isSafeInteger(number) || Number(number) < 1) || new Set(numbers).size !== numbers.length)
      return false;
    const reported = executed.filter(step => step.name === failedStep.name);
    if (reported.length !== 1 || reported[0].number !== failedStep.number || reported[0].status !== "completed" ||
        !["failure", "timed_out"].includes(String(reported[0].conclusion))) return false;
    const steps = definition.steps.map(record);
    const names = steps.map(stepDisplayName);
    if (names.some(name => name === undefined || name.includes("${{") &&
      failedStep.name.startsWith(name.slice(0, name.indexOf("${{"))))) return false;
    const matches = steps.filter((_step, index) => names[index] === failedStep.name);
    return matches.length === 1 && matches[0].run === undefined &&
      typeof matches[0].uses === "string" && /^actions\/(?:download|upload)-artifact@[a-fA-F0-9]{40}$/.test(matches[0].uses);
  }

  private definition(job: Record<string, unknown>): [string, Record<string, unknown>] {
    const name = string(job.name);
    const definitions = Object.entries(this.jobs).filter(([id, value]) => jobNames(id, record(value)).includes(name));
    if (definitions.length !== 1) return ambiguous();
    return [definitions[0][0], record(definitions[0][1])];
  }

  private needs(job: Record<string, unknown>): string[] {
    if (job.needs === undefined) return [];
    const ids = typeof job.needs === "string" ? [job.needs] : job.needs;
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 ||
        !ids.every(id => typeof id === "string" && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) || new Set(ids).size !== ids.length) return ambiguous();
    return ids;
  }

  private validateGraph(id: string, active: Set<string>, completed: Set<string>): void {
    if (active.has(id)) throw new ForgeProviderError("Aggregate dependencies form a cycle.");
    if (completed.has(id)) return;
    if (!Object.hasOwn(this.jobs, id)) return ambiguous();
    active.add(id);
    for (const dependency of this.needs(record(this.jobs[id]))) this.validateGraph(dependency, active, completed);
    active.delete(id);
    completed.add(id);
  }
}
