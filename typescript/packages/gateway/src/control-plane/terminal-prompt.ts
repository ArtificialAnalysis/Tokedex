// The readline-backed `PromptIo` shared by first-run setup (the server's
// wizard) and `tokedex-gateway master-key rotate`.

import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { GatewayError } from '@tokedex/engine';
import { canShowMasterKey } from './master-key-provisioning.js';
import type { PromptIo } from './wizard.js';

const WIZARD_INPUT_ENDED =
  'setup input ended before all wizard questions were answered — aborting. Nothing was written. Supply every answer, or run the gateway on a terminal.';

/** The two streams a prompt reads and writes: `process.stdin`/`process.stdout` in practice. */
export interface TerminalStreams {
  readonly stdin: NodeJS.ReadableStream & { readonly isTTY?: boolean | undefined };
  readonly stdout: NodeJS.WritableStream & { readonly isTTY?: boolean | undefined; readonly columns?: number; readonly rows?: number };
}

/**
 * The output stream WITH A MUTE SWITCH — the whole mechanism behind
 * `PromptIo.askHidden`.
 *
 * In terminal mode readline does the echoing itself, writing each keystroke to
 * the stream it was given. Handing it a gate instead of the output stream means
 * "hidden" is one boolean rather than a private-API override or a monkey-patched
 * global — nothing else about the interface changes, so line editing, history
 * and Ctrl-C behave exactly as they always have.
 *
 * `isTTY`/`columns`/`rows` DELEGATE rather than being hardcoded: readline reads
 * them to decide terminal mode and where to wrap. A gate that answered them for
 * itself would silently change how every OTHER prompt in the wizard behaves,
 * which is precisely the blast radius this fix must not have.
 */
class EchoGate extends Writable {
  #muted = false;
  readonly #target: TerminalStreams['stdout'];

  constructor(target: TerminalStreams['stdout']) {
    super();
    this.#target = target;
  }

  get isTTY(): boolean | undefined {
    return this.#target.isTTY;
  }

  get columns(): number | undefined {
    return this.#target.columns;
  }

  get rows(): number | undefined {
    return this.#target.rows;
  }

  mute(): void {
    this.#muted = true;
  }

  unmute(): void {
    this.#muted = false;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (!this.#muted) this.#target.write(chunk);
    callback();
  }
}

/**
 * A readline-backed `PromptIo` over `streams`, plus its `close`.
 *
 * Terminal questions retain readline's editing and echo behaviour. Piped
 * questions use readline's async iterator so lines which arrive before their
 * question are queued rather than discarded.
 *
 * `askHidden` mutes only the echo. The question is written by `rl.question`
 * BEFORE the gate closes (readline emits the query synchronously, then echoes
 * keystrokes as they arrive), so the operator still sees what they are being
 * asked and only their own typing is suppressed. The gate reopens in `finally`,
 * so an answer, a rejection and a Ctrl-C all leave the terminal exactly as they
 * found it — a shell that cannot print is worse than a key that was echoed.
 *
 * MUTING ONLY WORKS IN TERMINAL MODE, which is why `canShowMasterKey` reads
 * `stdout.isTTY` as well as `stdin.isTTY`. With a non-terminal output readline
 * never enables raw mode and never echoes anything itself — the tty driver does,
 * where no gate can reach it. That is not a hole here, it is a hole this
 * function cannot close, so the master-key decision closes it upstream: with
 * stdout redirected there is no interactive arm, hence no re-entry, hence
 * nothing for the driver to echo. `isTerminal` below and `canShowMasterKey`
 * therefore agree by construction, and must keep agreeing.
 */
export function createTerminalPromptIo(streams: TerminalStreams): { readonly io: PromptIo; close(): void } {
  const gate = new EchoGate(streams.stdout);
  // Terminal editing and echo suppression require BOTH ends. In particular,
  // `printf '…' | tokedex-gateway` can still have a TTY stdout; treating that
  // as terminal input would also put its eager pipe consumption on the lossy
  // `question()` path below.
  const isTerminal = canShowMasterKey(streams);
  const rl = createInterface({ input: streams.stdin, output: gate, terminal: isTerminal });

  // `readline.question()` has no backlog for lines which arrive while there is
  // no outstanding question. A pipe commonly delivers the whole here-document
  // in one chunk: readline satisfies the first question, emits every remaining
  // line immediately, and discards them before runWizard asks its next question.
  // Consume readline's async iterator outside terminal mode instead; it queues
  // parsed lines until the sequential wizard is ready for them.
  const pipedLines = !isTerminal ? rl[Symbol.asyncIterator]() : undefined;
  const askPiped = async (question: string): Promise<string> => {
    streams.stdout.write(question);
    const next = await pipedLines!.next();
    if (next.done) throw new GatewayError('Configuration', WIZARD_INPUT_ENDED);
    return next.value;
  };

  const io: PromptIo = {
    ask: isTerminal ? (question) => rl.question(question) : askPiped,
    askHidden: async (question) => {
      if (!isTerminal) throw new GatewayError('Configuration', WIZARD_INPUT_ENDED);
      const answer = rl.question(question);
      gate.mute();
      try {
        return await answer;
      } finally {
        gate.unmute();
        // The newline the operator typed went out with the echo, so the next
        // line would otherwise be written on top of the prompt.
        if (isTerminal) streams.stdout.write('\n');
      }
    },
  };

  return { io, close: () => rl.close() };
}
