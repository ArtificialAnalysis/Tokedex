import { mkdir, open, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Capture commands must own their ledger through reservation and settlement.
 * A crashed owner's lock is deliberately not stolen; review it manually.
 * This protects cooperating capture CLIs, not unrelated ledger writers.
 */
export async function withCaptureLedgerLock<T>(
  ledgerPath: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!ledgerPath.trim())
    throw new Error("capture needs an explicit shared spend ledger");
  const absolute = resolve(ledgerPath);
  await mkdir(dirname(absolute), { recursive: true });
  const path = join(
    await realpath(dirname(absolute)),
    `${basename(absolute)}.capture-lock`,
  );
  let lock;
  try {
    lock = await open(path, "wx", 0o600);
  } catch {
    throw new Error(
      "capture ledger is exclusively owned or cannot be locked; do not bypass a pending owner",
    );
  }
  try {
    await lock.writeFile(`${process.pid}\n`);
    return await work();
  } finally {
    await lock.close();
    await unlink(path);
  }
}
