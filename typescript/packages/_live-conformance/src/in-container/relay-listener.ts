import { createConnection } from "node:net";
import { setTimeout } from "node:timers/promises";

export type RelayListenerInput = Readonly<{
  host: string;
  port: number;
  deadlineMs?: number;
}>;

export async function main(input: RelayListenerInput): Promise<void> {
  const deadline = input.deadlineMs === undefined ? Infinity : Date.now() + input.deadlineMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("relay listener deadline exceeded");
    const connected = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: input.host, port: input.port });
      const finish = (value: boolean) => {
        clearTimeout(timeout);
        socket.destroy();
        resolve(value);
      };
      const timeout = globalThis.setTimeout(
        () => finish(false),
        Math.min(remaining, 250),
      );
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
    if (connected) return;
    await setTimeout(Math.min(25, Math.max(0, deadline - Date.now())));
  }
}
