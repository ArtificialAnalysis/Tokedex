import type { CompiledProviderConfiguration } from '../../typescript/packages/provider-configuration/dist/index.js';

export interface NativeCell {
  name: 'chat' | 'responses' | 'messages' | 'fallback' | 'google';
  model: string;
  clientDialect: 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages';
  dialect: string;
  upstreamModelId: string;
  deploymentId: string;
}

export interface NativeAuthority {
  authority: CompiledProviderConfiguration;
  cells: NativeCell[];
  geminiCell: Omit<NativeCell, 'name' | 'clientDialect'> & { name: 'gemini'; clientDialect: 'google.generate-content' };
  primary: string;
  target: string;
  targetModelId: string;
  primaryDeploymentId: string;
  targetDeploymentId: string;
}

export function nativeAuthority(): Promise<NativeAuthority>;

/** The native authority of a validated catalogue file: the installed one, or a test's variant of it. */
export function buildNativeAuthority(source: unknown): Promise<NativeAuthority>;
