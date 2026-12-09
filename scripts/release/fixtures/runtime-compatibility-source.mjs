import fs from "node:fs/promises";
import path from "node:path";
import { RuntimeCompatibilityProducer } from "../runtime-compatibility-producer.mjs";
import { canonicalJson, runtimeCompatibilityPath } from "../manifest.mjs";

export async function writeRuntimeRoleFixture({
  directory,
  role,
  marker = "controlled-source-model",
  protocol = 2,
}) {
  if (
    !["web", "lifecycle"].includes(role) ||
    !Number.isSafeInteger(protocol) ||
    protocol <= 0
  )
    throw new Error(
      "A controlled runtime role and protocol source are required.",
    );
  const sourceDirectory = `source-${role}`;
  await fs.mkdir(path.join(directory, sourceDirectory), {
    recursive: true,
    mode: 0o700,
  });
  const write = (relative, source, mode = 0o644) =>
    fs.writeFile(path.join(directory, relative), source, { mode });
  await write(
    `${sourceDirectory}/protocol.mjs`,
    `export const terminalOutputProtocol=${protocol};\n`,
  );
  await write(
    `${sourceDirectory}/identity.mjs`,
    'import {terminalOutputProtocol} from "./protocol.mjs"; export function runtimeIdentity(component,binding){return Object.freeze({terminalOutputProtocol,component,generation:binding.generation});}\n',
  );
  if (role === "web") {
    await write(
      `${sourceDirectory}/runtime.mjs`,
      'import {terminalOutputProtocol} from "./protocol.mjs"; import {runtimeIdentity} from "./identity.mjs"; function readLifecycleIdentity(value){if(value.terminalOutputProtocol!==terminalOutputProtocol)throw new Error("incompatible");return value;} export function buildWebGeneration(options){const identity=runtimeIdentity("web",options);readLifecycleIdentity(options);return identity;}\n',
    );
    await write(
      "web.mjs",
      `import {buildWebGeneration} from "./${sourceDirectory}/runtime.mjs"; export const fixtureMarker=${JSON.stringify(marker)}; export async function startReleaseRole(allocation){return await buildWebGeneration(allocation);}\n`,
      0o755,
    );
  } else {
    await write(
      `${sourceDirectory}/runtime.mjs`,
      'import {runtimeIdentity} from "./identity.mjs"; export class LifecycleRuntime {constructor(options){this.processIdentity=runtimeIdentity("lifecycle",options);}identity(){return {...this.processIdentity,admission:"passive"};}}\n',
    );
    await write(
      "lifecycle.mjs",
      `import {LifecycleRuntime} from "./${sourceDirectory}/runtime.mjs"; export const fixtureMarker=${JSON.stringify(marker)}; export async function startReleaseRole(allocation){const runtime=new LifecycleRuntime(allocation);return {identity:()=>runtime.identity()};}\n`,
      0o755,
    );
  }
  const entrypoint = `${role}.mjs`;
  const metadata = await new RuntimeCompatibilityProducer({
    directory,
  }).generate({ role, entrypoint });
  await fs.mkdir(path.join(directory, "runtime-compatibility"), {
    recursive: true,
    mode: 0o700,
  });
  await write(runtimeCompatibilityPath(role), canonicalJson(metadata) + "\n");
  return { path: entrypoint, runtimeMetadata: runtimeCompatibilityPath(role) };
}
