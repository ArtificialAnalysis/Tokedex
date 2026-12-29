// A slow computer and a slow, uneven network, on request, for the browser
// suites. `TOKEDEX_TEST_STRESS=<whole number>` slows every page's thread and
// holds each reply back for a time of its own, so replies reach the page late
// and out of order. The number and the test's title choose the times: each test
// of a run meets another order, and a failure comes back under the number it
// printed. `--repeat-each` counts up from it.
//
//   TOKEDEX_TEST_STRESS=7 pnpm exec playwright test browser-user-management-roles.test.mjs -g "<title>"

/** How many times slower than this computer a page's thread runs. */
export const STRESS_SLOWDOWN = 4;

/** The run's stress number, or null when the run asks for none. */
export function stressSeed(env = process.env) {
  const seed = env.TOKEDEX_TEST_STRESS;
  if (seed === undefined || seed === '') return null;
  if (!/^\d{1,9}$/u.test(seed)) throw new Error('TOKEDEX_TEST_STRESS must be a whole number: it chooses how long each reply is held back');
  return Number(seed);
}

/**
 * Runs in the page before its own scripts. Most replies are held for a few
 * milliseconds, some for a quarter of a second and a few for a second, so a
 * page that reads several things at once sees them arrive in another order.
 */
function holdReplies(seed) {
  const fetch = window.fetch.bind(window);
  // Kept from before a test installs a clock of its own.
  const later = window.setTimeout.bind(window);
  const calls = new Map();
  const chance = (text) => {
    let hash = 0x811c9dc5;
    for (const character of text) hash = Math.imul(hash ^ character.codePointAt(0), 0x01000193);
    hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d);
    return ((hash ^ (hash >>> 13)) >>> 0) / 2 ** 32;
  };
  window.fetch = async (input, init) => {
    const address = new URL(input instanceof Request ? input.url : String(input), location.href);
    const call = `${init?.method ?? 'GET'} ${address.pathname}`;
    const count = (calls.get(call) ?? 0) + 1;
    calls.set(call, count);
    const longest = [40, 40, 40, 250, 250, 1_000][Math.floor(chance(`${seed} ${call} ${count} length`) * 6)];
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const response = await fetch(input, init);
    await new Promise((resolve, reject) => {
      later(resolve, chance(`${seed} ${call} ${count}`) * longest);
      // A reply the page has given up on is not delivered, as on a real network.
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return response;
  };
}

/** Slows `context`'s pages down and holds their replies back, for the times `seed` chooses. */
export async function stress(context, seed) {
  await context.addInitScript(holdReplies, seed);
  const slowed = new WeakMap();
  const slow = (page) => {
    if (!slowed.has(page)) {
      slowed.set(page, context.newCDPSession(page).then((session) => session.send('Emulation.setCPUThrottlingRate', { rate: STRESS_SLOWDOWN })));
    }
    return slowed.get(page);
  };
  // A page the dashboard opens itself; it may close before it is slowed.
  context.on('page', (page) => void slow(page).catch(() => undefined));
  const newPage = context.newPage.bind(context);
  context.newPage = async () => {
    const page = await newPage();
    await slow(page);
    return page;
  };
}
