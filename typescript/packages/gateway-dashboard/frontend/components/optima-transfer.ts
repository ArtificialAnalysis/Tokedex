export interface OptimaTask {
  source: 'observability';
  prompt: string;
  systemPrompt?: string;
  model?: { releaseSlug: string; effort?: string };
  criteria?: string;
  answer?: string;
}

export type OptimaPayload =
  | { source: 'models' | 'router'; models: Array<{ releaseSlug: string | null; effort?: string }> }
  | OptimaTask;

// Called synchronously from the user's click. The dedicated page gets the
// reviewed fields over a one-time port, never in a URL or browser storage.
export function sendToOptima(payload: OptimaPayload): void {
  const popup = window.open('/optima-transfer', '_blank');
  if (!popup) throw new Error('Allow pop-ups for this gateway and try again.');

  function cleanup() {
    window.removeEventListener('message', ready);
    window.clearTimeout(timeout);
  }
  function ready(event: MessageEvent) {
    if (event.origin !== window.location.origin || event.source !== popup ||
      event.data !== 'tokedex:optima-ready' || !event.ports[0]) return;
    cleanup();
    event.ports[0].postMessage(JSON.stringify(payload));
    event.ports[0].close();
  }
  const timeout = window.setTimeout(cleanup, 30_000);
  window.addEventListener('message', ready);
}
