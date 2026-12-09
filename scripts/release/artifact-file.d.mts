import type { BigIntStats } from "node:fs";

export function sameFileIdentity(
  before: BigIntStats,
  after: BigIntStats,
): boolean;
export function hashFile(
  file: string,
  expected: { digest: string; size: number; mode?: number } | undefined,
  options?: {
    capture?: boolean;
    maxBytes?: number;
    immutable?: boolean;
  },
): Promise<{ digest: string; size: number; bytes?: Buffer }>;
