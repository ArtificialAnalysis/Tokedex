// When a page has nothing left to do with what it asked for. A test about
// something that must not appear has nothing to wait for on the page, and a
// fixed wait is too short on a slow computer: it waits for this instead.

/** Runs in the page before its own scripts, after `stress`, so a reply held back still counts as one to come. */
function countReads() {
  const fetch = window.fetch.bind(window);
  let open = 0;
  let turns = 0;
  const counted = async (work) => {
    open += 1;
    turns = 0;
    try {
      return await work();
    } finally {
      open -= 1;
      turns = 0;
    }
  };
  window.fetch = (input, init) => counted(() => fetch(input, init));
  for (const read of ['json', 'text', 'arrayBuffer']) {
    const native = Response.prototype[read];
    Response.prototype[read] = function () {
      return counted(() => native.call(this));
    };
  }
  // The same count on two looks, a turn of the page's own thread apart, says it has also run what the last reply started.
  window.__settled = (held) => document.readyState === 'complete' && open === held && ++turns > 2;
}

/** Lets `settled` ask this context's pages. */
export const watchReads = (context) => context.addInitScript(countReads);

/**
 * Has `setViewportSize` on this context's pages return once the page is that
 * size. On its own it can return first, and a click that follows is aimed at
 * where its button was, and lands on what is there by then.
 */
export function awaitResizes(context) {
  context.on('page', (page) => {
    const resize = page.setViewportSize.bind(page);
    page.setViewportSize = async (size) => {
      await resize(size);
      await page.waitForFunction(({ width, height }) => window.innerWidth === width && window.innerHeight === height, size);
    };
  });
}

/**
 * Waits until the page has read every reply it asked for and drawn what they
 * changed. `held` is how many of its requests the test is holding back: a
 * page never settles while more are open than that.
 */
export async function settled(page, held = 0) {
  await page.waitForFunction((held) => window.__settled(held), held, { polling: 50 });
}
