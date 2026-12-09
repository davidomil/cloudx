import type { NativeArtifactPin } from "./native-artifact-producer.mjs";

export class ClaudeVendorManifest {
  constructor(configuration: { gpgCommand: string; gpgvCommand: string; scratchDirectory: string });
  verify(input: {
    manifestFile: string;
    signatureFile: string;
    keyFile: string;
    version: string;
    platform: "linux-x64" | "linux-arm64" | "linux-x64-musl" | "linux-arm64-musl";
  }): Promise<Readonly<NativeArtifactPin>>;
}
