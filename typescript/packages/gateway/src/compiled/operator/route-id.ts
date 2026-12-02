import { contentDigest } from '@tokedex/provider-configuration';

const SUFFIX: Readonly<Record<string, string>> = {
  'openai.chat-completions': 'chat',
  'openai.responses': 'responses',
  'anthropic.messages': 'messages',
  'google.generate-content': 'generate-content',
};

export function operatorPublicRouteId(publicModelId: string, clientDialectId: string): string {
  return `operator-route-${contentDigest('operator-route', { publicModelId }).slice(7, 23)}-${SUFFIX[clientDialectId] ?? 'other'}`;
}

export function isOperatorPublicRouteId(groupId: string): boolean {
  return /^operator-route-[a-f0-9]{16}-(?:chat|responses|messages|generate-content)$/u.test(groupId);
}
