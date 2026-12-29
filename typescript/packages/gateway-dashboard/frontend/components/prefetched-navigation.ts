import Router from 'next/router';

/**
 * Next gives up on a prefetch after 3.8 seconds, and a navigation that had
 * joined it then waits for ever: the click does nothing, with no error
 * (vercel/next.js issue 102030). Here the navigation loads the page itself
 * once the prefetch it joined has failed.
 */
export function keepNavigationsPastFailedPrefetches(): void {
  Router.ready(() => {
    const loader = Router.router?.pageLoader.routeLoader;
    if (loader === undefined) return;
    const load = loader.loadRoute.bind(loader);
    const prefetches = new Map<string, ReturnType<typeof load>>();
    loader.loadRoute = (route, prefetch) => {
      const started = prefetches.get(route);
      if (prefetch !== true) return started === undefined ? load(route) : started.catch(() => load(route));
      if (started !== undefined) return started;
      const loading = load(route, true);
      prefetches.set(route, loading);
      loading.catch(() => prefetches.delete(route));
      return loading;
    };
  });
}
