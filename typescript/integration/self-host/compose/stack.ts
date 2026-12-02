// One Compose stack from the repository's own Compose files, started through
// Testcontainers. Testcontainers waits on each service's own healthcheck, as
// `docker compose up --wait` does, and removes the stack's containers and
// volumes when the run ends, however it ends.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DockerComposeEnvironment, getContainerRuntimeClient, type StartedDockerComposeEnvironment } from 'testcontainers';
import { parse } from 'yaml';

export const REPOSITORY = fileURLToPath(new URL('../../../../', import.meta.url));

// Generous: a cold image build happens inside `up`. CI's job timeout is the real bound.
export const STARTUP_TIMEOUT_MS = 600_000;

export type StackVariables = Readonly<Record<string, string>>;

/** The bare variable names a Compose file's services take from the calling environment. */
function forwardedVariables(file: string): string[] {
  const document = parse(readFileSync(join(REPOSITORY, file), 'utf8')) as { services: Record<string, { environment?: unknown }> };
  return Object.values(document.services).flatMap(({ environment }) =>
    Array.isArray(environment) ? environment.filter((entry): entry is string => typeof entry === 'string' && !entry.includes('=')) : [])
    // The runner's own `CI` reaches the gateway, as it did under `docker compose` in a CI step.
    .filter((name) => name !== 'CI');
}

export class ComposeStack {
  #started: StartedDockerComposeEnvironment | undefined;
  #diagnosed = false;
  readonly #forwarded: readonly string[];

  constructor(
    readonly project: string,
    readonly files: readonly string[],
    readonly variables: StackVariables,
  ) {
    this.#forwarded = [...new Set(files.flatMap(forwardedVariables))];
    // Testcontainers hands Compose this process's environment. The test setup
    // pins keys there for in-process gateways, and a developer's shell may hold
    // provider keys; neither may reach these containers. Every variable the
    // stack forwards comes from `variables` alone.
    for (const name of this.#forwarded) delete process.env[name];
  }

  /** Validate the merged Compose configuration, as an operator's `docker compose config` would. */
  validate(variables: StackVariables = this.variables): void {
    this.compose(['config', '--quiet'], variables);
  }

  /** `docker compose up`, building the gateway image, then wait for every container to be healthy. */
  async up(options: { readonly scale?: number; readonly forceRecreate?: boolean; readonly variables?: StackVariables } = {}): Promise<StartedDockerComposeEnvironment> {
    const commandOptions = [
      // Compose settles the stack first, as an operator's `up --wait` does, so
      // Testcontainers never waits on a replica Compose is replacing.
      '--wait', '--wait-timeout', String(STARTUP_TIMEOUT_MS / 1_000),
      ...(options.scale === undefined ? [] : ['--scale', `gateway=${options.scale}`]),
      ...(options.forceRecreate === true ? ['--force-recreate'] : []),
    ];
    // Testcontainers removes a stack whose `up` fails at once; keep its
    // containers' state and logs first.
    const { compose } = await getContainerRuntimeClient();
    const down = compose.down;
    compose.down = async (...args: Parameters<typeof down>) => {
      this.diagnose();
      return down.apply(compose, args);
    };
    try {
      this.#started = await new DockerComposeEnvironment(REPOSITORY, [...this.files])
        .withProjectName(this.project)
        .withBuild()
        .withEnvironment({ ...(options.variables ?? this.variables) })
        .withStartupTimeout(STARTUP_TIMEOUT_MS)
        .withClientOptions({ commandOptions })
        .up();
    } finally {
      compose.down = down;
    }
    return this.#started;
  }

  get started(): StartedDockerComposeEnvironment {
    if (this.#started === undefined) throw new Error(`Compose stack ${this.project} is not up`);
    return this.#started;
  }

  /** Run `docker compose` against this stack and return its standard output. */
  compose(args: readonly string[], variables: StackVariables = this.variables): string {
    const env: NodeJS.ProcessEnv = { ...process.env, COMPOSE_PROJECT_NAME: this.project };
    for (const name of this.#forwarded) delete env[name];
    Object.assign(env, variables);
    return execFileSync('docker', ['compose', ...this.files.flatMap((file) => ['-f', file]), ...args], {
      cwd: REPOSITORY, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    });
  }

  /** The `host:port` Compose publishes a replica's container port on. */
  port(service: string, containerPort: number, index = 1): string {
    return this.compose(['port', '--index', String(index), service, String(containerPort)]).trim();
  }

  /** Run a command in a service's replica and return its standard output. */
  exec(service: string, command: readonly string[], index = 1): string {
    return this.compose(['exec', '--index', String(index), '-T', service, ...command]);
  }

  /**
   * Keep `docker compose ps` and the full logs where CI uploads them
   * (`TOKEDEX_SELF_HOST_DIAGNOSTICS`), and print the tail of the logs. Only the
   * first failure's state is kept.
   */
  diagnose(): void {
    if (this.#diagnosed) return;
    this.#diagnosed = true;
    const directory = process.env.TOKEDEX_SELF_HOST_DIAGNOSTICS ?? join(tmpdir(), 'tokedex-self-host-diagnostics');
    mkdirSync(directory, { recursive: true });
    const run = (args: string[]) => {
      const result = spawnSync('docker', ['compose', '-p', this.project, ...this.files.flatMap((file) => ['-f', file]), ...args], {
        cwd: REPOSITORY, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      });
      return `${result.stdout}${result.stderr}`;
    };
    const ps = run(['ps', '--all']);
    const logs = run(['logs', '--no-color']);
    writeFileSync(join(directory, `${this.project}-ps.txt`), ps);
    writeFileSync(join(directory, `${this.project}-logs.txt`), logs);
    console.error(`${this.project}: docker compose ps\n${ps}\n${this.project}: last log lines\n${logs.split('\n').slice(-200).join('\n')}`);
  }

  async down(): Promise<void> {
    await this.#started?.down({ removeVolumes: true });
    this.#started = undefined;
  }
}

/**
 * Run a stack's setup, keeping its diagnostics if it fails: a failed `beforeAll`
 * runs no test, so no per-test hook would see the failure.
 */
export async function bringUp(stack: ComposeStack, setup: () => Promise<void>): Promise<void> {
  try {
    await setup();
  } catch (error) {
    stack.diagnose();
    throw error;
  }
}

/** Keep a stack's diagnostics at the first failed test of its file. */
export function diagnoseOnFailure(stack: ComposeStack): (context: { task: { result?: { state?: string } } }) => void {
  return ({ task }) => {
    if (task.result?.state === 'fail') stack.diagnose();
  };
}
