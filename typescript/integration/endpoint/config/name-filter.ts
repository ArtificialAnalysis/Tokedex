/**
 * Vitest does not expose the -t / --testNamePattern filter to the test worker,
 * so vitest.live.config.ts captures it from argv and passes it through the
 * environment the way the run id already travels. The parser lives here,
 * side-effect free, because vitest.live.config.ts mints a run id and mutates
 * process.env at import time - unit tests must be able to import the parser
 * without triggering that.
 *
 */
function nameFilterFromArgv(argv: readonly string[]): string | undefined {
  const flag = "--testNamePattern";
  for (const [index, argument] of argv.entries()) {
    if (argument === "-t" || argument === flag) return argv[index + 1];
    if (argument.startsWith(`${flag}=`)) return argument.slice(flag.length + 1);
  }
  return undefined;
}

export { nameFilterFromArgv };
