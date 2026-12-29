import { REASONING_EFFORTS } from '@tokedex/core';

/** The levels `output_config.effort` takes. Turning reasoning off is `thinking`'s job, and Claude has no `minimal`. */
export const OUTPUT_EFFORTS = REASONING_EFFORTS.filter((effort) => effort !== 'none' && effort !== 'minimal');
/** Whether a caller's value is one of them. */
export const isOutputEffort = (value: unknown): value is (typeof OUTPUT_EFFORTS)[number] => OUTPUT_EFFORTS.some((effort) => effort === value);
