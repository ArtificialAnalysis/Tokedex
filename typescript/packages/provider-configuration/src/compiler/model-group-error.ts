/**
 * A refusal about one ModelGroup. Hosts read `modelGroupId` and `detail`
 * instead of parsing the message, which is written for people.
 */
export class ModelGroupError extends Error {
  readonly modelGroupId: string;
  readonly detail: string;

  constructor(modelGroupId: string, detail: string) {
    super(`ModelGroup ${modelGroupId} ${detail}`);
    this.name = 'ModelGroupError';
    this.modelGroupId = modelGroupId;
    this.detail = detail;
  }
}

export function modelGroupUnique<T>(modelGroupId: string, items: readonly T[], id: (item: T) => string, detail: (key: string) => string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = id(item);
    if (seen.has(key)) throw new ModelGroupError(modelGroupId, detail(key));
    seen.add(key);
  }
}
