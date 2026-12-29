import Router from 'next/router';
import { useRef, useState } from 'react';

/**
 * Puts these parameters in the page's address, beside those it has by now:
 * the query a component last drew can be a change behind. An empty value
 * takes its parameter out.
 */
export function replaceQuery(changes: Readonly<Record<string, string>>): Promise<boolean> {
  const query = { ...Router.query, ...changes };
  for (const name of Object.keys(query)) if (!query[name]) delete query[name];
  return Router.replace({ pathname: Router.pathname, query }, undefined, { shallow: true });
}

/**
 * What a box shows whose text also goes in the address. The page draws a
 * change to its address after the box has it, and later still on a busy
 * computer, so by then the person may have typed on. The box takes from the
 * address only what it did not write there itself: a link, or going back.
 */
export function useAddressText(inAddress: string): {
  readonly value: string;
  change(value: string): void;
  /** Its text goes in the address with this navigation. */
  wrote(value: string, navigation: Promise<unknown>): void;
} {
  const [shown, setShown] = useState({ inAddress, value: inAddress });
  const writing = useRef({ values: new Set<string>(), navigations: 0 });
  // While drawing, so the box never shows the address's older text for a moment.
  if (shown.inAddress !== inAddress) setShown({ inAddress, value: writing.current.values.has(inAddress) ? shown.value : inAddress });
  return {
    value: shown.value,
    change: (value) => setShown((current) => ({ ...current, value })),
    wrote(value, navigation) {
      const own = writing.current;
      own.values.add(value);
      own.navigations += 1;
      const settled = () => {
        own.navigations -= 1;
        // An earlier one can still be drawn after a later one began, so they are forgotten together.
        if (own.navigations === 0) own.values.clear();
      };
      navigation.then(settled, settled);
    },
  };
}
