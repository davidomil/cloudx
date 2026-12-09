import type { FastifyInstance } from "fastify";
import type { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import type { RuntimeBuild } from "./RuntimeBuild.js";

export type RuntimeMetadataReader = () => Readonly<RuntimeBuild["identity"] | ReturnType<LifecycleRuntime["identity"]>>;

export function registerRuntimeMetadata(app: FastifyInstance, readRuntimeMetadata?: RuntimeMetadataReader): void {
  app.get("/api/runtime", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    if (!readRuntimeMetadata)
      throw Object.assign(new Error("Runtime metadata is not configured."), { statusCode: 503 });
    return readRuntimeMetadata();
  });
}
