import { checkGatewayReadiness, DEFAULT_HEALTHCHECK_URL } from './healthcheck-probe.js';

const args = process.argv.slice(2);
const failFast = args[0] === '--fail-fast';
const url = args[failFast ? 1 : 0] ?? DEFAULT_HEALTHCHECK_URL;
const target = new URL(url);
const controlStatus = target.pathname === '/control/status';
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
const headers = controlStatus && loopback
  ? { authorization: `Bearer ${process.env.TOKEDEX_MASTER_KEY ?? ''}` }
  : {};
const result = controlStatus && !loopback
  ? { healthy: false as const, retryable: false, reason: `${url} refuses a non-loopback control-status probe` }
  : await checkGatewayReadiness(url, undefined, headers);
if (result.healthy) {
  process.stdout.write('healthy\n');
} else {
  process.stderr.write(`unhealthy: ${result.reason}\n`);
  // Docker healthchecks use only 0/1; the readiness waiter explicitly opts into terminal exit 3.
  process.exitCode = failFast && !result.retryable ? 3 : 1;
}
