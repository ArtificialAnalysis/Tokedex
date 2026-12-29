import { withoutInertFields, type InertFields } from '../../shared/inert-fields.js';

const INERT_FIELDS: InertFields = {
  cache_control: [null], container: [null], context_management: [null, { edits: [] }], fallback_credit_token: [null], fallbacks: [null, []],
  inference_geo: [null], mcp_servers: [[]], metadata: [null, {}], service_tier: [null, 'auto'], speed: [null, 'standard'], top_k: [null],
};

/** What a Messages body asks for, for the checks and translations that refuse a field. Anthropic still gets the body as sent. */
export const askedNativeBody = (body: Readonly<Record<string, unknown>>): Record<string, unknown> => withoutInertFields(body, INERT_FIELDS);
