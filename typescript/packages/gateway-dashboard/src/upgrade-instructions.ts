import { stableGatewayVersion } from './client-kit.js';

/** Shared by the dashboard and the restricted recovery listener. Never read host settings here. */
export const installationChoices: readonly { id: string; label: string }[] = [
  { id: 'node', label: 'Terminal (npx)' },
  { id: 'npx-docker', label: 'Terminal with Docker (npx … --docker)' },
  { id: 'docker', label: 'Docker (docker run)' },
  { id: 'compose', label: 'Docker Compose' },
  { id: 'kubernetes', label: 'Kubernetes (Helm)' },
  { id: 'source', label: 'Source checkout (npm start)' },
];

interface Step {
  readonly text: string;
  readonly command?: string;
  readonly copyLabel?: string;
}

interface Instructions {
  readonly steps: readonly Step[];
  readonly prompt: string;
}

function plan(id: string, version: string): readonly Step[] | undefined {
  const image = `tokedex/gateway:${version}`;
  const cli = `npx @tokedex/cli@${version} gateway run`;
  const check = 'Review model, price and access changes. Stop if the check fails, reports a conflict or unexpected result, or asks for a decision.';
  switch (id) {
    case 'node':
      return [
        { text: 'Keep the same account, home directory and port. Use a trusted empty directory outside any project.' },
        { text: 'Check ~/.tokedex. ' + check, copyLabel: 'Copy check command',
          command: `env -i HOME="$HOME" PATH="$PATH" npx --ignore-scripts @tokedex/gateway@${version} catalogue check` },
        { text: 'If the check passes, start Tokedex.', command: cli, copyLabel: 'Copy start command' },
      ];
    case 'npx-docker':
      return [
        { text: 'Confirm the local Docker context, loopback port 4000 and existing tokedex-gateway-data volume. For other settings choose Docker (docker run).' },
        { text: check, copyLabel: 'Copy check command',
          command: `docker run --rm -v tokedex-gateway-data:/home/node/.tokedex ${image} catalogue check` },
        { text: 'If the check passes, stop the old gateway and start Tokedex.', command: cli + ' --docker', copyLabel: 'Copy start command' },
      ];
    case 'docker':
      return [
        { text: 'Move any data inside the container to a persistent volume before replacing it. Download the image in the original Docker context.',
          command: `docker pull ${image}`, copyLabel: 'Copy download command' },
        { text: `Run ${image} catalogue check in a separate container with the same volume, environment and network. Don’t publish ports. ` + check },
        { text: `If the check passes, stop the old gateway. Repeat your docker run with only the image changed to ${image}. Keep all mounts and port bindings.` },
      ];
    case 'compose':
      return [
        { text: `Use the Compose files from v${version}. Keep the same project name, ports, volumes and settings. Set COMPOSE_FILE and COMPOSE_PROJECT_NAME to match your original -f and -p options.` },
        { text: `Pin TOKEDEX_GATEWAY_IMAGE=${image} in the project settings. Check as a one-off gateway service. ` + check,
          command: `(export TOKEDEX_GATEWAY_IMAGE=${image} && docker compose pull gateway && docker compose run --rm --no-deps gateway catalogue check)`, copyLabel: 'Copy check command' },
        { text: 'If the check passes, run docker compose up -d --no-build --wait gateway with the same replica count. Stop all gateway replicas first if migrations are pending.' },
      ];
    case 'kubernetes':
      return [
        { text: `Use the chart from v${version}. Check the cluster. Set release, namespace and values to the existing Helm release, namespace and values file path.` },
        { text: 'Keep the claims, database, ports and values. Set digest to the verified image digest. Only for tag-based installs, set digest="".' },
        { text: 'Keep chart checks on. ReadWriteOncePod defers the catalogue check to startup. ' + check,
          command: 'helm upgrade "${release:?}" ./helm/tokedex -n "${namespace:?}" -f "${values:?}" ' +
            `--set-string image.tag=${version} ` + '--set-string "image.digest=${digest?}" --wait --timeout 10m', copyLabel: 'Copy upgrade command' },
        { text: 'After rollout, run the chart tests with helm test "$release" -n "$namespace" and save both image settings.' },
      ];
    case 'source':
      return [
        { text: 'Build the exact tag in a clean Tokedex checkout. Keep the original state directory, port and settings.',
          command: `git fetch https://github.com/ArtificialAnalysis/Tokedex.git tag v${version} --no-tags && git checkout --detach refs/tags/v${version} && npm install && npm run build`, copyLabel: 'Copy build command' },
        { text: 'Run node --env-file-if-exists=.env typescript/packages/gateway/dist/cli.js catalogue check with the original settings. For a custom directory add --store with its config.json path. ' + check },
        { text: 'If the check passes, run npm start from the repository root.' },
      ];
    default:
      return undefined;
  }
}

export function upgradeInstructions(id: string, intent: 'upgrade' | 'recover', version?: string): Instructions | undefined {
  if (version !== undefined && !stableGatewayVersion(version)) return undefined;
  return instructions(id, intent, version);
}

// Recovery has no dashboard assets. Its restricted page receives only fixed
// templates, then substitutes a validated release into the marked fields.
export function recoveryGuides() {
  return installationChoices.map(({ id, label }) => ({
    id, label, ...instructions(id, 'recover'),
    confirmedPrompt: instructions(id, 'recover', 'X.Y.Z')!.prompt,
  }));
}

function instructions(id: string, intent: 'upgrade' | 'recover', version?: string): Instructions | undefined {
  const installation = installationChoices.find((choice) => choice.id === id);
  const action = plan(id, version ?? 'X.Y.Z');
  if (!installation || !action) return undefined;
  const target = intent === 'recover' ? 'the exact release that upgraded the stored catalogue' : 'the exact stable release to install';
  const steps: Step[] = [
    ...(version === undefined ? [{ text: `Find ${target} in your release records. Replace X.Y.Z before running any command.` }] : []),
    { text: (id === 'node' || id === 'source' ? 'Record the version and stop the gateway. ' : 'Record the version. ') +
      'Verify a complete backup before replacing anything.' },
    ...action,
    { text: 'Check /readyz. Verify readiness, the running version, the active catalogue and settings before resuming traffic. Review the change report.' },
  ];
  const prompt = [
    `Help me ${intent === 'recover' ? 'recover' : 'upgrade'} my Tokedex gateway installed with ${installation.label}.`,
    version === undefined ? `Ask me for ${target}. Never guess a version.` : `Confirm version ${version} is ${target}.`,
    'Confirm my existing settings, storage and ports. Show me the plan and ask before making any changes. Never reveal secrets, delete data or bypass conflicts or checks.',
    ...steps.flatMap(({ text, command }) => command ? [text, command] : [text]),
  ].join('\n');
  return { steps, prompt };
}
