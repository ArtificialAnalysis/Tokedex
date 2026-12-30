import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { fixtureCredentials, qualificationAuthority, singletonQualificationAuthority } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway, openGateway } from './gateway-consumer.mjs';
import { nativeOperation, nativeRequest, streams } from './live-cell.mjs';
import { assertLiveDispatch } from './live-support.mjs';
import { closeConsumers, consume } from './parity.mjs';

test('a path selects streaming for Gemini, Bedrock Converse and path-addressed Messages', () => {
  const providerApiOrigin = 'https://fixture.invalid';
  for (const [dialect, requestPath, streamPath] of [
    ['google.generate-content', '/v1beta/models/fixture:generateContent', '/v1beta/models/fixture:streamGenerateContent'],
    ['bedrock.converse', '/model/fixture/converse', '/model/fixture/converse-stream'],
    ['anthropic.messages', '/model/fixture/invoke', '/model/fixture/invoke-with-response-stream'],
  ]) {
    const nativeTransport = dialect === 'google.generate-content' ? undefined : {
      basePath: '', requestPath, streamPath,
      ...(dialect === 'anthropic.messages' && { messagesEnvelope: { model: 'path', stream: 'path' } }),
    };
    const cell = { dialect, nativeTransport, providerApiOrigin, upstreamModelId: 'fixture' };
    for (const streamed of [false, true]) {
      const request = { url: providerApiOrigin + (streamed ? streamPath : requestPath), body: {} };
      assertLiveDispatch(cell, [request], 1, streamed);
      assert.throws(() => assertLiveDispatch(cell, [request], 1, !streamed), /operation path/u);
      request.body.stream = streamed;
      assert.throws(() => assertLiveDispatch(cell, [request], 1, streamed), /stream/u);
    }
  }
});

test('transport reports each upstream read before a consumer returns or is cancelled', async () => {
  onTestFinished(closeConsumers);
  const { authority, cells } = await qualificationAuthority();
  const cell = cells.find((candidate) => candidate.dialect === 'openai.chat-completions' && streams(candidate) && !candidate.tokenEndpoint);
  const base = {
    authority: singletonQualificationAuthority(authority, cell), credentials: fixtureCredentials(authority, 'fixture-key'),
    operation: nativeOperation(cell, 'stream'), input: nativeRequest(cell, 'stream', 64), captureNativeResponse: true,
  };
  // Unlike a disconnect, a deadline can drop Rust's entire read future
  // without ever yielding an error. Tokio's paused clock drives this deadline.
  const dropped = [];
  const expired = await consume('rust', {
    ...base, manualClock: true, timeoutMs: 60_000,
    fixtures: [{ ...nativeFixture(cell, true), stallAtByte: 7, stallMs: 120_000 }],
    onTransport: (phase) => dropped.push(phase),
  });
  assert.equal(expired.error?.subkind, 'Timeout');
  assert.deepEqual(dropped, ['dispatch', 'response', 'waiting', 'progress', 'waiting', 'interrupted']);

  // A reusable gateway must finish the interrupted read before the next
  // command, even when there is no server shutdown between calls.
  const shared = await openGateway({ ...base, transport: 'curl' });
  onTestFinished(() => shared.close());
  for (const surface of ['typescript', 'python', 'rust', 'gateway', 'reused gateway']) {
    const run = (command, signal) => {
      if (surface === 'reused gateway') return shared.consume({ ...command, signal });
      if (surface === 'gateway') return consumeGateway({ ...command, transport: 'curl', signal });
      return consume(surface, command, process.env, { signal });
    };
    // A new command must work after a killed consumer. A stream split after
    // seven bytes proves the first progress event preceded the final result.
    for (const mode of ['cancel', 'disconnect', 'complete']) {
      const events = [];
      const stop = new AbortController();
      const split = mode === 'disconnect' ? { disconnectAtByte: 7 } : { stallAtByte: 7, stallMs: mode === 'cancel' ? 120_000 : 0 };
      const fixture = { ...nativeFixture(cell, true, 'private text'), ...split };
      const command = {
        ...base, fixtures: [fixture],
        onTransport(...event) {
          events.push(event);
          if (mode === 'cancel' && event[0] === 'waiting' && events.at(-2)?.[0] === 'progress') stop.abort(new Error('stop after first chunk'));
        },
      };
      const pending = run(command, stop.signal);
      const prefix = ['dispatch', 'response', 'waiting', 'progress', 'waiting'];
      if (mode === 'cancel') {
        // A killed child cannot send any more progress. In-process aborts
        // interrupt the reader before unwinding the command.
        const killed = surface === 'python' || surface === 'rust';
        if (killed) await assert.rejects(pending, /stop after first chunk/u);
        else assert.equal((await pending).ok, false, surface);
        assert.deepEqual(events, (killed ? prefix : [...prefix, 'interrupted']).map((phase) => [phase, 0]), surface);
      } else if (mode === 'disconnect') {
        const output = await pending;
        assert.equal(output.ok, false, surface);
        assert.equal(output.requests[0].nativeResponse.status, 200, surface);
        assert.equal(output.requests[0].nativeResponse.complete, false, surface);
        assert.deepEqual(events, [...prefix, 'interrupted'].map((phase) => [phase, 0]), surface);
      } else {
        const output = await pending;
        assert.equal(output.ok, true, surface);
        assertLiveDispatch(cell, output.requests, 1, true, base.credentials);
        delete output.requests[0].body.stream;
        assert.throws(() => assertLiveDispatch(cell, output.requests, 1, true, base.credentials), /not asked to stream/u);
        assert.equal(output.requests[0].nativeResponse.text, fixture.text, surface);
        const phases = events.map(([phase]) => phase);
        assert.deepEqual(phases.slice(0, prefix.length), prefix, surface);
        assert.deepEqual(phases.slice(-3), ['progress', 'waiting', 'complete'], surface);
        assert.ok(events.every(([phase, index, ...other]) => ['dispatch', 'response', 'waiting', 'progress', 'complete'].includes(phase)
          && index === 0 && other.length === 0), `${surface}: no payload or header data in progress messages`);
      }
    }
    // The second dispatch needs its own progress even if the first one
    // completed. A buffered fixture may be preloaded by the native client.
    const call = { operation: nativeOperation(cell, 'create'), input: nativeRequest(cell, 'create', 64) };
    const buffered = [];
    const command = { ...base, calls: [call, call], fixtures: [nativeFixture(cell, false), nativeFixture(cell, false)],
      onTransport: (...event) => buffered.push(event) };
    const output = await run(command);
    assert.equal(output.ok, true, surface);
    assertLiveDispatch(cell, output.requests, 2, false, base.credentials);
    output.requests[1].body.stream = true;
    assert.throws(() => assertLiveDispatch(cell, output.requests, 2, false, base.credentials), /stream/u);
    assert.deepEqual(buffered.filter(([phase]) => phase !== 'waiting'), [0, 1].flatMap((index) =>
      ['dispatch', 'response', 'progress', 'complete'].map((phase) => [phase, index])), surface);
  }
});
