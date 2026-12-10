export function isProcessIdentity(value: unknown): value is string;
export function processIdentity(pid: number): Promise<string | null>;
