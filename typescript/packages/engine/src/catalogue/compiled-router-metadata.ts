/**
 * Admit the small compiled-router metadata envelope before a gateway hands a
 * public request to a dialect decoder.  It is deliberately independent of a
 * Group, model, or routing strategy: `general` is the already-installed
 * default, while every other requested task routing semantics are closed.
 */
export type CompiledRouterMetadataErrorCode = 'InvalidTaskType' | 'UnsupportedTaskType';

export class CompiledRouterMetadataError extends Error {
  readonly code: CompiledRouterMetadataErrorCode;

  constructor(code: CompiledRouterMetadataErrorCode) {
    super(code === 'InvalidTaskType'
      ? 'compiled router task_type must be a string'
      : 'compiled router task_type is unsupported');
    this.name = 'CompiledRouterMetadataError';
    this.code = code;
  }
}

/**
 * Returns an absent-metadata request unchanged.  `general` is consumed so it
 * cannot reach a public codec or native request; all other task declarations
 * are rejected before a gateway can begin credential or provider execution.
 */
export function admitDefaultCompiledRouterMetadata(input: unknown): unknown {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, 'task_type')) return input;

  const taskType = record.task_type;
  if (taskType === 'general') {
    const { task_type: _taskType, ...withoutTaskType } = record;
    return withoutTaskType;
  }
  if (typeof taskType !== 'string') throw new CompiledRouterMetadataError('InvalidTaskType');
  throw new CompiledRouterMetadataError('UnsupportedTaskType');
}
