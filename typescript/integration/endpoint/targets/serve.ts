import { gitSha } from "../clients/versions.ts";
import { TARGET_KINDS, startTarget } from "./index.ts";

/**
 * Serve one Node gateway target for a manual live run:
 *
 *   node --import tsx targets/serve.ts --kind gateway --live [--port N]
 *   node --import tsx targets/serve.ts --kind gateway-compiled --live [--port N]
 *   node --import tsx targets/serve.ts --kind engine --provider-endpoint http://127.0.0.1:PORT
 *
 * With --live the provider keys come from this process's environment and
 * traffic goes upstream; with --provider-endpoint they go to a loopback proxy.
 * The minted bearer is printed once so the suite can be pointed at the
 * target with AA_ROUTER_INTEGRATION_BASE_URL and AA_ROUTER_LOCAL_TEST_KEY.
 */
function usage(message: string): never {
  console.error(
    `${message}\nusage: node --import tsx targets/serve.ts --kind <${TARGET_KINDS.join("|")}> (--live | --provider-endpoint <origin>) [--port <n>]`,
  );
  process.exit(2);
}

const argv = process.argv.slice(2);
let kind;
let live = false;
let providerEndpoint;
let port = 0;
for (let index = 0; index < argv.length; index += 1) {
  const argument = argv[index];
  if (argument === "--kind") {
    kind = argv[index + 1];
    index += 1;
  } else if (argument === "--live") {
    live = true;
  } else if (argument === "--provider-endpoint") {
    providerEndpoint = argv[index + 1];
    index += 1;
  } else if (argument === "--port") {
    port = Number.parseInt(argv[index + 1] ?? "", 10);
    index += 1;
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      usage("--port must be a TCP port number");
    }
  } else {
    usage(`unknown argument ${argument}`);
  }
}
if (kind === undefined) usage("--kind is required");
if (kind === "worker" || kind === "worker-compiled") {
  usage("serve the Worker with the app's own local stack: pnpm local:dev");
}
if (live === (providerEndpoint !== undefined)) {
  usage("pass exactly one of --live or --provider-endpoint");
}

const target = await startTarget(kind, {
  commitSha: await gitSha(),
  live,
  port,
  providerProxyOrigin: providerEndpoint,
});
console.log(
  `${target.kind} target (${target.providerMode}) at ${target.baseUrl}`,
);
console.log("run the suite against it with:");
console.log(`  export AA_ROUTER_INTEGRATION_BASE_URL=${target.baseUrl}`);
console.log(`  export AA_ROUTER_INTEGRATION_TARGET_KIND=${target.kind}`);
console.log(`  export AA_ROUTER_LOCAL_TEST_KEY=${target.bearer}`);
console.log(
  "  export AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR=AA_ROUTER_LOCAL_TEST_KEY",
);
console.log("  pnpm integration:endpoint");
const shutdown = (code: number) => {
  void target.stop().then(
    () => process.exit(code),
    () => process.exit(code),
  );
};
process.once("SIGINT", () => shutdown(130));
process.once("SIGTERM", () => shutdown(143));
await new Promise(() => undefined);
