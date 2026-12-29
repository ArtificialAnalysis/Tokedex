export class CompiledBindingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`compiled adapter binding: ${message}`, options);
    this.name = 'CompiledBindingError';
  }
}
