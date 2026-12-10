export class ManagedInstallationDirectories {
  #private;
  static validateRoot(root: string): void;
  retain(directory: string): Promise<void>;
  assertCurrent(): Promise<void>;
}
