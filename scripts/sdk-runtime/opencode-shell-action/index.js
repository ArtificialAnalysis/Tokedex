// OpenCode 2 server plugin for the optional single-command agent.
export default {
  id: 'tokedex-shell-action',
  async setup(ctx) {
    await ctx.session.hook('http.request', async (event) => {
      if (event.kind !== 'primary' || event.agent !== 'tokedex-shell-action') return;
      const request = event.request;
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/chat/completions')) return;

      const body = await request.clone().json().catch(() => undefined);
      if (!Array.isArray(body?.tools) || body.tools.length !== 1) return;
      const [tool] = body.tools;
      if (tool?.type !== 'function' || tool.function?.name !== 'shell') return;
      if (body.tool_choice !== undefined && body.tool_choice !== 'auto') return;
      const role = Array.isArray(body.messages) ? body.messages.at(-1)?.role : undefined;
      if (role !== 'user' && role !== 'tool') return;

      body.tool_choice = role === 'tool' ? 'none' : { type: 'function', function: { name: 'shell' } };
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      event.request = new Request(request, { headers, body: JSON.stringify(body) });
    });
  },
};
