// Playwright global setup: one fresh built gateway per browser suite (each
// Playwright project) whose cases build on each other, each its own process
// (browser-gateway-process.mjs), all started at once. Playwright's own
// `webServer` starts its servers one after another, which costs a gateway
// boot per suite before the first test, and starts every one of them however
// few projects run. A suite marked `gatewayPerWorker` gets none here: each of
// its workers starts its own (the `gateway` fixture in node-test-context.mjs).
//
// Each gateway's address (and the Playground's model) is set in this
// process's environment, which the workers inherit, as
// TOKEDEX_TEST_URL_<SUITE>. Teardown stops them.
import { startGatewayProcess } from './browser-gateway-process.mjs';

/** The variable holding `suite`'s gateway address. */
export function gatewayUrlVariable(suite) {
  return `TOKEDEX_TEST_URL_${suite.toUpperCase().replaceAll('-', '_')}`;
}

/**
 * The projects `--project` selects on this run's command line, as Playwright
 * reads it (each flag takes one or more names, `*` matching anything), or
 * every project when it selects none. The setup is handed every project.
 */
export function selectedProjects(names, argv = process.argv) {
  const patterns = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index].startsWith('--project=')) patterns.push(argv[index].slice('--project='.length));
    else if (argv[index] === '--project') while (argv[index + 1] !== undefined && !argv[index + 1].startsWith('-')) patterns.push(argv[++index]);
  }
  if (patterns.length === 0) return names;
  const matchers = patterns.map((pattern) => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('.*')}$`, 'iu'));
  return names.filter((name) => matchers.some((matcher) => matcher.test(name)));
}

export default async function globalSetup(config) {
  const suites = config.projects.filter((project) => !project.metadata.gatewayPerWorker).map((project) => project.name);
  const gateways = selectedProjects([...new Set(suites)]).map((suite) => ({ suite, ...startGatewayProcess(suite) }));
  const stop = async () => {
    await Promise.all(gateways.map((gateway) => gateway.stop()));
  };
  try {
    for (const { suite, ready } of gateways) {
      const { url, model } = await ready;
      process.env[gatewayUrlVariable(suite)] = url;
      if (model !== undefined) process.env.TOKEDEX_TEST_PLAYGROUND_MODEL = model;
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
