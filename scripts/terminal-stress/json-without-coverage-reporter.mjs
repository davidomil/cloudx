import { JsonReporter } from "vitest/node";

export default class JsonWithoutCoverageReporter extends JsonReporter {
  onCoverage() {}
}
