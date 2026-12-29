import type { JsonObject } from '@tokedex/core/ir';

const CONFIGURED_TOOL_TO_WIRE_KEYS: Readonly<Record<string, string>> = {
  serverLabel: 'server_label',
  containerId: 'container_id',
  approvalRequestId: 'approval_request_id',
  pendingSafetyChecks: 'pending_safety_checks',
  acknowledgedSafetyChecks: 'acknowledged_safety_checks',
  maxOutputLength: 'max_output_length',
  createdBy: 'created_by',
  vectorStoreIds: 'vector_store_ids',
  maxNumResults: 'max_num_results',
  rankingOptions: 'ranking_options',
  userLocation: 'user_location',
  searchContextSize: 'search_context_size',
  displayWidth: 'display_width',
  displayHeight: 'display_height',
  outputFormat: 'output_format',
  outputCompression: 'output_compression',
  inputFidelity: 'input_fidelity',
  serverUrl: 'server_url',
  connectorId: 'connector_id',
  fileIds: 'file_ids',
  encryptedContent: 'encrypted_content',
  allowedTools: 'allowed_tools',
  requireApproval: 'require_approval',
};

const CONFIGURED_TOOL_FROM_WIRE_KEYS = Object.fromEntries(
  Object.entries(CONFIGURED_TOOL_TO_WIRE_KEYS).map(([canonical, wire]) => [wire, canonical]),
) as Readonly<Record<string, string>>;

export function configuredToolConfigToWire(config: JsonObject): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [CONFIGURED_TOOL_TO_WIRE_KEYS[key] ?? key, value]));
}

export function configuredToolConfigFromWire(config: Readonly<Record<string, unknown>>): JsonObject {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [CONFIGURED_TOOL_FROM_WIRE_KEYS[key] ?? key, value])) as JsonObject;
}
