export interface RuntimeCompatibilityProducerInput {
  role: "web" | "lifecycle";
  entrypoint: string;
}

export interface ProducedRuntimeCompatibility {
  schema: 1;
  role: "web" | "lifecycle";
  entrypoint: string;
  terminalOutputProtocol: number;
  implementation: { path: string; digest: string }[];
}

export class RuntimeCompatibilityProducer {
  constructor(options: { directory: string });
  generate(
    input: RuntimeCompatibilityProducerInput,
  ): Promise<ProducedRuntimeCompatibility>;
  verify(
    input: RuntimeCompatibilityProducerInput,
  ): Promise<ProducedRuntimeCompatibility>;
}
