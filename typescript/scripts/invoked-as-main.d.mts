/**
 * True only when `argv1` and the module at `moduleUrl` are the same file once
 * both are real-pathed. A missing `argv1` is not main, nor is one that does not
 * exist (ENOENT) and resolves to a path other than the module's, such as
 * `[worker eval]` or `-`. Any other failure throws, rather than skipping main:
 * a module path that does not convert or real-path, an `argv1` that names the
 * module's own path but is gone, and any `argv1` error other than ENOENT.
 * Known limit: if a symlinked `argv1` itself disappears mid-run, it is not the
 * module's path, so this returns false.
 */
export function isInvokedAsMain(moduleUrl: string, argv1?: string | undefined): boolean;
