const maximumEnvironmentBytes = 2 * 1024 * 1024;

export function hasManagedProgramEnvironmentOverrides(environment) {
  return Object.keys(environment).some(key => /^(?:LD_|DYLD_|PYTHON|MALLOC_|NODE_OPTIONS$|NODE_PATH$|BUN_OPTIONS$|GCONV_PATH$|GLIBC_TUNABLES$|LOCPATH$)/u.test(key));
}

export function isManagedProgramEnvironment(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(value);
  let bytes = 2;
  for (const key of keys) {
    if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value") ||
      typeof descriptor.value !== "string" || descriptor.value.includes("\0")) return false;
    bytes += Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(descriptor.value));
    if (bytes + Math.max(0, keys.length - 1) > maximumEnvironmentBytes) return false;
  }
  return !hasManagedProgramEnvironmentOverrides(value);
}
