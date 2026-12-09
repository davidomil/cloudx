export interface SystemdManagerIO {
  exec(file: string, args: string[]): Promise<string>;
  readFile(file: string): Promise<string>;
  readlink(file: string): Promise<string>;
  writeFile(file: string, bytes: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  uid(): number;
}
export const realIO: SystemdManagerIO;
export function fields(text: string): Record<string, string>;
