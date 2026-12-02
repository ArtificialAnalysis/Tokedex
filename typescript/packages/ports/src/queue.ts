// The queue port: at-least-once delivery of JSON messages in bounded batches,
// with per-message retries. A producer sends; a consumer subscribes with a
// batch handler and acknowledges or retries each message. Nothing in the
// gateway consumes a queue yet; the Worker gateway maps this onto its platform
// queue producers.

export interface QueueSendOptions {
  /** Delay before the message becomes deliverable, in milliseconds. */
  readonly delayMs?: number;
}

export interface QueueMessage<T> {
  readonly id: string;
  readonly body: T;
  /** Milliseconds since the epoch at first send. */
  readonly timestamp: number;
  /** Delivery attempts so far, including this one. */
  readonly attempts: number;
  ack(): void;
  retry(options?: QueueSendOptions): void;
}

export interface QueueBatch<T> {
  readonly queue: string;
  readonly messages: ReadonlyArray<QueueMessage<T>>;
  ackAll(): void;
  retryAll(options?: QueueSendOptions): void;
}

export interface QueueProducer<T> {
  readonly name: string;
  send(body: T, options?: QueueSendOptions): Promise<void>;
  sendBatch(bodies: ReadonlyArray<T>, options?: QueueSendOptions): Promise<void>;
}

export type QueueHandler<T> = (batch: QueueBatch<T>) => Promise<void> | void;

export interface QueueSubscription {
  close(): Promise<void>;
}

export interface QueueConsumer<T> {
  readonly name: string;
  subscribe(handler: QueueHandler<T>): QueueSubscription;
}

export interface QueueFactory {
  producer<T>(name: string): QueueProducer<T>;
  consumer<T>(name: string): QueueConsumer<T>;
}

export interface InMemoryQueueOptions {
  readonly now?: () => number;
  readonly maxBatchSize?: number;
  /** Deliveries after which a message is dropped (dead-lettered to `onDeadLetter`). */
  readonly maxAttempts?: number;
  readonly onDeadLetter?: (queue: string, body: unknown, attempts: number) => void;
  /** How often the consumer loop polls, in milliseconds. */
  readonly pollMs?: number;
}

interface Pending {
  readonly id: string;
  readonly body: unknown;
  readonly timestamp: number;
  attempts: number;
  visibleAt: number;
}

/**
 * The reference queue: per-name in-memory lists, batch delivery on a poll
 * timer, explicit ack or retry per message, unacknowledged messages retried
 * automatically, and a dead-letter hook after `maxAttempts`.
 */
export function createInMemoryQueueFactory(options: InMemoryQueueOptions = {}): QueueFactory & { readonly pending: (name: string) => number } {
  const now = options.now ?? Date.now;
  const maxBatchSize = options.maxBatchSize ?? 10;
  const maxAttempts = options.maxAttempts ?? 3;
  const pollMs = options.pollMs ?? 50;
  const queues = new Map<string, Pending[]>();
  let nextId = 0;

  function listFor(name: string): Pending[] {
    let list = queues.get(name);
    if (list === undefined) {
      list = [];
      queues.set(name, list);
    }
    return list;
  }

  function enqueue(name: string, body: unknown, delayMs: number): void {
    nextId += 1;
    listFor(name).push({ id: `${name}-${nextId}`, body, timestamp: now(), attempts: 0, visibleAt: now() + delayMs });
  }

  return {
    pending: (name) => listFor(name).length,
    producer<T>(name: string): QueueProducer<T> {
      return {
        name,
        async send(body, sendOptions) {
          enqueue(name, body, sendOptions?.delayMs ?? 0);
        },
        async sendBatch(bodies, sendOptions) {
          for (const body of bodies) enqueue(name, body, sendOptions?.delayMs ?? 0);
        },
      };
    },
    consumer<T>(name: string): QueueConsumer<T> {
      return {
        name,
        subscribe(handler) {
          let running = false;
          let closed = false;
          const tick = async (): Promise<void> => {
            if (running || closed) return;
            running = true;
            try {
              const list = listFor(name);
              const at = now();
              const ready = list.filter((message) => message.visibleAt <= at).slice(0, maxBatchSize);
              if (ready.length === 0) return;
              for (const message of ready) {
                message.attempts += 1;
                list.splice(list.indexOf(message), 1);
              }
              const outcomes = new Map<Pending, { readonly kind: 'ack' } | { readonly kind: 'retry'; readonly delayMs: number }>();
              const messages: QueueMessage<T>[] = ready.map((message) => ({
                id: message.id,
                body: message.body as T,
                timestamp: message.timestamp,
                attempts: message.attempts,
                ack: () => outcomes.set(message, { kind: 'ack' }),
                retry: (retryOptions) => outcomes.set(message, { kind: 'retry', delayMs: retryOptions?.delayMs ?? 0 }),
              }));
              const batch: QueueBatch<T> = {
                queue: name,
                messages,
                ackAll: () => messages.forEach((message) => message.ack()),
                retryAll: (retryOptions) => messages.forEach((message) => message.retry(retryOptions)),
              };
              try {
                await handler(batch);
              } catch {
                // A throwing handler retries every message it did not settle.
              }
              for (const message of ready) {
                const outcome = outcomes.get(message) ?? { kind: 'retry' as const, delayMs: 0 };
                if (outcome.kind === 'ack') continue;
                if (message.attempts >= maxAttempts) {
                  options.onDeadLetter?.(name, message.body, message.attempts);
                  continue;
                }
                message.visibleAt = now() + outcome.delayMs;
                list.push(message);
              }
            } finally {
              running = false;
            }
          };
          const timer = setInterval(() => void tick(), pollMs);
          timer.unref?.();
          void tick();
          return {
            async close() {
              closed = true;
              clearInterval(timer);
              while (running) await new Promise((resolveWait) => setTimeout(resolveWait, 1));
            },
          };
        },
      };
    },
  };
}
