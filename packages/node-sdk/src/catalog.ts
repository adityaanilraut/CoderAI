export class RegistryImportError extends Error {
  constructor(
    message: string,
    readonly phase: 'fetch' | 'empty' | 'apply',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RegistryImportError';
  }
}
