// The gateway Helm chart, rendered locally with `helm template`: no cluster,
// registry or credential. CI runs this file once per supported Helm major
// version, each with its own `helm` on PATH.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, it } from 'vitest';
import { parseAllDocuments, stringify } from 'yaml';

const REPOSITORY = fileURLToPath(new URL('../../../../', import.meta.url));
const CHART = join(REPOSITORY, 'helm/tokedex');
const KUBE_VERSION = '1.32.0';
const BASE = ['image.repository=fixture/gateway', 'image.tag=local', 'secrets.existingSecret=fixture-keys'];
const BACKENDS = { postgresql: 'TOKEDEX_DATABASE_URL', redis: 'TOKEDEX_REDIS_URL' } as const;
const MODES = ['disabled', 'bundled', 'external'] as const;
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const DIGEST = `sha256:${'0123456789abcdef'.repeat(4)}`;

type Backend = keyof typeof BACKENDS;
type Mode = (typeof MODES)[number];
// Rendered Kubernetes objects are read by path, as the chart's schema allows.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Manifest = Record<string, any>;
type EnvEntry = { name: string; value?: string; valueFrom?: Manifest };

const scratch = mkdtempSync(join(tmpdir(), 'tokedex-helm-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function helm(...args: string[]): string {
  const result = spawnSync('helm', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`helm ${args.join(' ')} failed\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

const setValues = (values: readonly string[]) => values.flatMap((value) => ['--set', value]);

function template(chart: string, values: readonly string[], ...args: string[]): string[] {
  return ['template', 'chart-ci', chart, '--namespace', 'chart-ci', '--kube-version', KUBE_VERSION, ...setValues(values), ...args];
}

function documents(text: string): Manifest[] {
  return parseAllDocuments(text)
    .map((document) => document.toJS() as Manifest | null)
    .filter((document): document is Manifest => document !== null && document !== undefined);
}

function render(values: readonly string[] = [], chart = CHART): Manifest[] {
  return documents(helm(...template(chart, [...BASE, ...values])));
}

function rejects(message: RegExp, values: readonly string[] = BASE, ...args: string[]): void {
  const result = spawnSync('helm', template(CHART, values, ...args), { encoding: 'utf8' });
  assert.ok(result.status !== 0 && message.test(result.stderr),
    `expected Helm to reject ${values.join(', ')} with ${message}\n${result.stdout}${result.stderr}`);
}

function resource(rendered: readonly Manifest[], kind: string): Manifest {
  const found = rendered.find((document) => document['kind'] === kind);
  assert.ok(found !== undefined, `missing ${kind}`);
  return found;
}

const isCheckJob = (document: Manifest) => document['kind'] === 'Job' && String(document['metadata']?.name).endsWith('-catalogue-check');

function checkJob(rendered: readonly Manifest[]): Manifest {
  const found = rendered.find(isCheckJob);
  assert.ok(found !== undefined, 'missing the catalogue check Job');
  return found;
}

function gatewayEnv(deployment: Manifest): Map<string, EnvEntry> {
  const env = deployment['spec'].template.spec.containers[0].env as EnvEntry[];
  return new Map(env.map((entry) => [entry.name, entry]));
}

function backendValues(backend: Backend, mode: Mode): string[] {
  return mode === 'disabled' ? [`${backend}.mode=${mode}`] : [`${backend}.mode=${mode}`, `${backend}.${mode}.secretName=fixture-${backend}-${mode}`];
}

const POSTGRES = backendValues('postgresql', 'external');

describe('gateway Helm chart', () => {
  it('lints strictly', () => {
    helm('lint', CHART, '--strict', '--kube-version', KUBE_VERSION, ...setValues(BASE));
  });

  it('uses the public gateway image by default without pull credentials', () => {
    const defaults = documents(helm(...template(CHART, ['secrets.existingSecret=fixture-keys'])));
    for (const kind of ['Deployment', 'Pod']) {
      const document = resource(defaults, kind);
      const podSpec = kind === 'Pod' ? document['spec'] : document['spec'].template.spec;
      const container = podSpec.containers[0];
      assert.equal(container.image, 'tokedex/gateway:0.1.1', `${kind} did not use the public gateway image by default`);
      assert.equal(container.imagePullPolicy, 'IfNotPresent', `${kind} changed the default image pull policy`);
      assert.ok(!('imagePullSecrets' in podSpec), `${kind} requires credentials for the public image`);
    }
  });

  for (const postgres of MODES) {
    for (const redis of MODES) {
      it(`renders Postgres ${postgres} with Redis ${redis}`, () => {
        const modes: Record<Backend, Mode> = { postgresql: postgres, redis };
        const rendered = render([...backendValues('postgresql', postgres), ...backendValues('redis', redis)]);
        const env = gatewayEnv(resource(rendered, 'Deployment'));
        assert.equal(env.get('PRODUCTION')?.value, 'true', 'gateway must suppress startup keys in production');
        // The recovery listener's port-forward line names the namespace, even without a ServiceAccount token.
        assert.deepEqual(env.get('POD_NAMESPACE')?.valueFrom, { fieldRef: { fieldPath: 'metadata.namespace' } });
        assert.ok(rendered.every((document) => document['kind'] !== 'Secret'), 'chart rendered a Secret');
        assert.equal(env.get('TOKEDEX_MASTER_KEY')?.valueFrom?.['secretKeyRef']?.name, 'fixture-keys', 'gateway master key did not come from the operator Secret');
        for (const name of ['TOKEDEX_FINGERPRINT_KEY', 'TOKEDEX_VERIFIER_ROOT']) {
          assert.equal(env.has(name), postgres !== 'disabled', `wrong ${name} for ${postgres}`);
        }
        assert.equal(env.get('TOKEDEX_PASSWORD_PEPPER')?.valueFrom?.['secretKeyRef']?.optional, postgres === 'disabled' ? true : undefined, 'wrong password pepper requirement');
        for (const [backend, name] of Object.entries(BACKENDS) as [Backend, string][]) {
          const mode = modes[backend];
          const objects = rendered.filter((document) => document['metadata']?.labels?.['app.kubernetes.io/component'] === backend);
          if (mode === 'bundled') {
            const service = resource(objects, 'Service');
            const statefulSet = resource(objects, 'StatefulSet');
            assert.equal(service['spec'].clusterIP, 'None', `${backend} must be a private headless Service`);
            assert.equal(statefulSet['spec'].serviceName, service['metadata'].name, `${backend} StatefulSet points to the wrong Service`);
            assert.deepEqual(statefulSet['spec'].volumeClaimTemplates?.[0]?.spec?.accessModes, ['ReadWriteOnce'], `${backend} storage is missing`);
            assert.ok(env.get(name)?.value?.includes(`@${service['metadata'].name}:`), `gateway URL points to the wrong ${backend} Service`);
            resource(objects, 'NetworkPolicy');
          } else {
            assert.deepEqual(objects, [], `${backend} emitted bundled resources in ${mode} mode`);
            if (mode === 'external') {
              assert.deepEqual(env.get(name)?.valueFrom?.['secretKeyRef'], { name: `fixture-${backend}-external`, key: 'url' }, `wrong ${backend} external connection reference`);
            } else {
              assert.ok(!env.has(name), `${backend} is configured in disabled mode`);
            }
          }
        }
      });
    }
  }

  it('keeps embedded storage on one retained claim with probes and a readiness test', () => {
    const embedded = render(['persistence.storageClass=']);
    const claim = resource(embedded, 'PersistentVolumeClaim');
    assert.equal(claim['spec'].storageClassName, '', 'an empty storage class must disable dynamic provisioning');
    assert.equal(claim['metadata'].annotations?.['helm.sh/resource-policy'], 'keep', 'Helm must retain the gateway claim');
    const deployment = resource(embedded, 'Deployment');
    assert.equal(deployment['spec'].strategy?.type, 'Recreate', 'embedded stores require a single writer during rollouts');
    const container = deployment['spec'].template.spec.containers[0];
    assert.equal(container.startupProbe?.httpGet?.path, '/healthz', 'startup must accept a live catalogue recovery listener');
    assert.equal(container.readinessProbe?.httpGet?.path, '/readyz', 'wrong readiness probe');
    assert.equal(container.livenessProbe?.httpGet?.path, '/healthz', 'wrong liveness probe');
    assert.equal(resource(embedded, 'Pod')['metadata'].annotations?.['helm.sh/hook'], 'test', 'missing Helm readiness test hook');
  });

  it('gives the readiness test the gateway node scheduling without its pod affinity', () => {
    const nodeMatch = 'affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0]';
    const antiAffinity = 'affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0]';
    const scheduled = render([
      'nodeSelector.pool=arm64', 'tolerations[0].key=dedicated',
      'tolerations[0].operator=Equal', 'tolerations[0].value=gateway', 'tolerations[0].effect=NoSchedule',
      `${nodeMatch}.key=pool`, `${nodeMatch}.operator=In`, `${nodeMatch}.values[0]=arm64`,
      `${antiAffinity}.labelSelector.matchLabels.workload=gateway`, `${antiAffinity}.topologyKey=kubernetes.io/hostname`,
    ]);
    const gatewaySpec = resource(scheduled, 'Deployment')['spec'].template.spec;
    const smokeSpec = resource(scheduled, 'Pod')['spec'];
    for (const field of ['nodeSelector', 'tolerations']) {
      assert.ok(field in gatewaySpec, `Helm readiness test must inherit gateway ${field}`);
      assert.deepEqual(smokeSpec[field], gatewaySpec[field], `Helm readiness test must inherit gateway ${field}`);
    }
    const gatewayAffinity = gatewaySpec.affinity;
    assert.ok('podAntiAffinity' in gatewayAffinity, 'gateway scheduling fixture must include pod anti-affinity');
    assert.deepEqual(smokeSpec.affinity, { nodeAffinity: gatewayAffinity.nodeAffinity },
      'Helm readiness test must inherit node affinity without gateway pod affinity rules');
  });

  it('keeps single-pod claim access', () => {
    const singlePod = render(['persistence.accessMode=ReadWriteOncePod']);
    assert.deepEqual(resource(singlePod, 'PersistentVolumeClaim')['spec'].accessModes, ['ReadWriteOncePod'], 'single-pod claim access was lost');
  });

  it('scales shared state with an existing claim, KMS custody, autoscaling, a disruption budget and TLS ingress', () => {
    const shared = render([
      ...POSTGRES, 'persistence.accessMode=ReadWriteMany', 'persistence.existingClaim=gateway-rwx',
      'custody.mode=kms', 'custody.kmsKeyId=fixture-key', 'autoscaling.enabled=true',
      'podDisruptionBudget.enabled=true', 'publicUrl=https://gateway.example.invalid',
      'ingress.enabled=true', 'ingress.host=gateway.example.invalid', 'ingress.tlsSecretName=gateway-tls',
    ]);
    const deployment = resource(shared, 'Deployment');
    assert.ok(!('replicas' in deployment['spec']), 'Deployment must leave replica count to autoscaling');
    assert.equal(deployment['spec'].strategy?.type, 'RollingUpdate', 'shared state should support rolling updates');
    assert.equal(deployment['spec'].template.spec.volumes?.[0]?.persistentVolumeClaim?.claimName, 'gateway-rwx', 'shared gateway did not mount the existing claim');
    assert.ok(shared.every((document) => document['kind'] !== 'PersistentVolumeClaim'), 'chart rendered an already-existing claim');
    assert.ok(!gatewayEnv(deployment).has('TOKEDEX_KEK_DIR'), 'KMS custody received a file KEK directory');
    assert.equal(resource(shared, 'HorizontalPodAutoscaler')['spec'].scaleTargetRef.name, deployment['metadata'].name, 'autoscaler targets a different Deployment');
    assert.deepEqual(resource(shared, 'PodDisruptionBudget')['spec'].selector, deployment['spec'].selector, 'disruption budget selects different pods');
    assert.equal(resource(shared, 'Ingress')['spec'].tls?.[0]?.secretName, 'gateway-tls', 'Ingress did not use the TLS Secret');
  });

  for (const action of ['apply', 'check']) {
    it(`renders the ${action} migration Job alone`, () => {
      const maintenance = [...BASE, ...POSTGRES, 'replicaCount=0', `migrationJob.action=${action}`];
      const rendered = documents(helm(...template(CHART, maintenance, '--show-only', 'templates/migration-job.yaml')));
      assert.equal(rendered.length, 1, 'migration recipe rendered extra resources');
      const job = resource(rendered, 'Job');
      const container = job['spec'].template.spec.containers[0];
      assert.ok(String(job['metadata'].generateName).endsWith('-migrate-'), 'migration Job must have a generated name');
      assert.deepEqual(container.command, ['node', '/app/dist/cli.js'], 'migration must invoke the gateway CLI directly');
      assert.deepEqual(container.args, action === 'check' ? ['migrate', '--check'] : ['migrate'], `wrong arguments for ${action} migration`);
    });
  }

  it('refuses incomplete or unsafe values', () => {
    rejects(/image\.repository/, [...BASE, 'image.repository=']);
    rejects(/image\.tag or image\.digest/, [...BASE, 'image.tag=', 'image.digest=']);
    rejects(/secrets\.existingSecret/, BASE.slice(0, 2));
    rejects(/external\.secretName/, [...BASE, 'postgresql.mode=external']);
    rejects(/bundled\.secretName/, [...BASE, 'redis.mode=bundled']);
    rejects(/multiple gateway replicas require Postgres/, [...BASE, 'replicaCount=2']);
    rejects(/multiple gateway replicas require persistence\.accessMode/, [...BASE, ...POSTGRES, 'autoscaling.enabled=true']);
    rejects(/podDisruptionBudget\.minAvailable/, [...BASE, 'podDisruptionBudget.enabled=true']);
    rejects(/ingress\.tlsSecretName/, [...BASE, 'ingress.enabled=true', 'ingress.host=gateway.example.invalid']);
    rejects(/custody\.kmsKeyId/, [...BASE, 'custody.mode=kms']);
    rejects(/migration Job requires Postgres and replicaCount/, [...BASE, ...POSTGRES, 'migrationJob.action=apply']);
    rejects(/extraEnv cannot repeat or override TOKEDEX_DATABASE_URL/, BASE, '--set-json', 'extraEnv=[{"name":"TOKEDEX_DATABASE_URL","value":"fixture"}]');
    rejects(/redis\.mode|\/redis\/mode/, [...BASE, 'redis.mode=other']);
  });

  it('renders the release identity only when given, and an overlay cannot replace it', () => {
    const unlabelled = gatewayEnv(resource(render(), 'Deployment'));
    assert.ok(!unlabelled.has('TOKEDEX_ENVIRONMENT') && !unlabelled.has('TOKEDEX_COMMIT_SHA'), 'release identity rendered without values');
    // A later overlay replaces the whole extraEnv list; the release identity must not live in it.
    const environment = join(scratch, 'environment.yaml');
    writeFileSync(environment, stringify({ releaseIdentity: { environment: 'nonprod' } }));
    const overlay = join(scratch, 'overlay.yaml');
    writeFileSync(overlay, stringify({ extraEnv: [
      { name: 'OPENAI_API_KEY', valueFrom: { secretKeyRef: { name: 'fixture-providers', key: 'openai' } } },
      { name: 'TOKEDEX_DATABASE_SCHEMA', value: 'fixture' },
    ] }));
    const rendered = documents(helm(...template(CHART, BASE, '-f', environment, '-f', overlay, '--set-string', `releaseIdentity.commitSha=${COMMIT}`)));
    const env = gatewayEnv(resource(rendered, 'Deployment'));
    assert.equal(env.get('TOKEDEX_ENVIRONMENT')?.value, 'nonprod', 'release environment was lost');
    assert.equal(env.get('TOKEDEX_COMMIT_SHA')?.value, COMMIT, 'release commit was lost');
    assert.deepEqual(env.get('OPENAI_API_KEY')?.valueFrom?.['secretKeyRef'], { name: 'fixture-providers', key: 'openai' }, 'overlay Secret reference was changed');
    assert.equal(env.get('TOKEDEX_DATABASE_SCHEMA')?.value, 'fixture', 'overlay setting was changed');
    for (const name of ['TOKEDEX_ENVIRONMENT', 'TOKEDEX_COMMIT_SHA']) {
      rejects(new RegExp(`extraEnv cannot repeat or override ${name}`), BASE, '--set-json', `extraEnv=[{"name":"${name}","value":"nonprod"}]`);
    }
  });

  it('sets the catalogue upgrade policy, auto by default, refuses other values and keeps it from an overlay', () => {
    assert.equal(gatewayEnv(resource(render(), 'Deployment')).get('TOKEDEX_CATALOGUE_UPGRADE')?.value, 'auto');
    assert.equal(gatewayEnv(resource(render(['catalogue.upgrade=review']), 'Deployment')).get('TOKEDEX_CATALOGUE_UPGRADE')?.value, 'review');
    for (const value of ['always', '']) rejects(/catalogue/, BASE, '--set-string', `catalogue.upgrade=${value}`);
    rejects(/extraEnv cannot repeat or override TOKEDEX_CATALOGUE_UPGRADE/, BASE, '--set-json', 'extraEnv=[{"name":"TOKEDEX_CATALOGUE_UPGRADE","value":"auto"}]');
  });

  it('keeps the master key off the gateway volume unless secrets.saveMasterKey is set', () => {
    assert.equal(gatewayEnv(resource(render(), 'Deployment')).get('TOKEDEX_MASTER_KEY_SAVE')?.value, 'off');
    assert.equal(gatewayEnv(resource(render(['secrets.saveMasterKey=true']), 'Deployment')).get('TOKEDEX_MASTER_KEY_SAVE')?.value, 'on');
    rejects(/extraEnv cannot repeat or override TOKEDEX_MASTER_KEY_SAVE/, BASE, '--set-json', 'extraEnv=[{"name":"TOKEDEX_MASTER_KEY_SAVE","value":"on"}]');
  });

  it('requires the Secret\'s master key while the default image is one that ignores TOKEDEX_MASTER_KEY_SAVE', () => {
    // Gateway 0.1.1 saves any master key it receives and generates and saves one when the Secret has none, so with
    // that image an optional key would put a generated key on the volume. When the pin moves to an image that reads
    // TOKEDEX_MASTER_KEY_SAVE, in the same pull request:
    // - pass "optional" (not $saveMasterKey) for TOKEDEX_MASTER_KEY in templates/_helpers.tpl and assert it here;
    // - drop the sentences that say the default image, 0.1.1, does not read the setting (values.yaml, README.md,
    //   docs/hardening.md, deploy.md, backup-restore.md), so they say the volume keeps no copy of the master key;
    // - say in README.md and deploy.md that the Secret needs the key only on the first start and to rotate it.
    const values = parseAllDocuments(readFileSync(join(CHART, 'values.yaml'), 'utf8'))[0]!.toJS() as Manifest;
    assert.equal(values['image'].tag, '0.1.1', 'the default image moved: see this test before changing the pin');
    for (const save of ['false', 'true']) {
      const masterKey = gatewayEnv(resource(render([`secrets.saveMasterKey=${save}`]), 'Deployment')).get('TOKEDEX_MASTER_KEY');
      assert.equal(masterKey?.valueFrom?.['secretKeyRef']?.optional, undefined, `saveMasterKey=${save}`);
    }
  });

  it('leaves the update check on by default, turns it off with updateCheck.enabled=false, and keeps it from extraEnv', () => {
    assert.equal(gatewayEnv(resource(render(), 'Deployment')).has('TOKEDEX_UPDATE_CHECK'), false);
    assert.equal(gatewayEnv(resource(render(['updateCheck.enabled=false']), 'Deployment')).get('TOKEDEX_UPDATE_CHECK')?.value, 'off');
    rejects(/extraEnv cannot repeat or override TOKEDEX_UPDATE_CHECK/, BASE, '--set-json', 'extraEnv=[{"name":"TOKEDEX_UPDATE_CHECK","value":"off"}]');
  });

  it('renders with the previous release values, as helm upgrade --reuse-values does', () => {
    // --reuse-values replaces the new chart's values.yaml with the previous chart's, so any
    // value added since must be optional. previous-release-values.yaml is the values.yaml
    // of the chart before catalogue.upgrade existed.
    const directory = mkdtempSync(join(scratch, 'reuse-'));
    const chart = join(directory, 'tokedex');
    cpSync(CHART, chart, { recursive: true });
    cpSync(fileURLToPath(new URL('previous-release-values.yaml', import.meta.url)), join(chart, 'values.yaml'));
    const env = gatewayEnv(resource(render([], chart), 'Deployment'));
    assert.equal(env.get('TOKEDEX_CATALOGUE_UPGRADE')?.value, 'auto', 'a release without catalogue values must keep the default policy');
    assert.ok(!env.has('TOKEDEX_CATALOGUE_ACKNOWLEDGE'), 'no approval was given');
    assert.equal(env.get('TOKEDEX_MASTER_KEY_SAVE')?.value, 'off', 'a release without secrets.saveMasterKey must keep the key off the volume');
    const approved = gatewayEnv(resource(render([`catalogue.acknowledge=${DIGEST}`], chart), 'Deployment'));
    assert.equal(approved.get('TOKEDEX_CATALOGUE_ACKNOWLEDGE')?.value, DIGEST, '--reuse-values with --set catalogue.acknowledge must approve');
  });

  it('passes catalogue.acknowledge to the gateway and its check, and refuses anything but a review digest', () => {
    assert.ok(!gatewayEnv(resource(render(), 'Deployment')).has('TOKEDEX_CATALOGUE_ACKNOWLEDGE'), 'an empty value must set nothing');
    const rendered = render([`catalogue.acknowledge=${DIGEST}`]);
    assert.equal(gatewayEnv(resource(rendered, 'Deployment')).get('TOKEDEX_CATALOGUE_ACKNOWLEDGE')?.value, DIGEST);
    const check = checkJob(rendered)['spec'].template.spec.containers[0];
    assert.equal((check.env as EnvEntry[]).find((entry) => entry.name === 'TOKEDEX_CATALOGUE_ACKNOWLEDGE')?.value, DIGEST, 'the check must see the same approval');
    for (const value of ['0123', DIGEST.toUpperCase(), DIGEST.slice(7), `${DIGEST}0`]) rejects(/catalogue/, BASE, '--set-string', `catalogue.acknowledge=${value}`);
    rejects(/extraEnv cannot repeat or override TOKEDEX_CATALOGUE_ACKNOWLEDGE/, BASE, '--set-json', `extraEnv=[{"name":"TOKEDEX_CATALOGUE_ACKNOWLEDGE","value":"${DIGEST}"}]`);
  });

  it('checks the catalogue before an upgrade rolls out, read-only, beside the running gateway', () => {
    const rendered = render();
    const job = checkJob(rendered);
    assert.equal(job['metadata'].annotations['helm.sh/hook'], 'pre-upgrade,pre-rollback', 'the check must run before Helm changes anything');
    assert.equal(job['metadata'].annotations['helm.sh/hook-delete-policy'], 'before-hook-creation,hook-succeeded', 'a failed check must keep its log');
    assert.equal(job['spec'].backoffLimit, 0);
    const pod = job['spec'].template.spec;
    const deployment = resource(rendered, 'Deployment');
    const gateway = deployment['spec'].template.spec;
    const [check] = pod.containers;
    assert.equal(check.image, gateway.containers[0].image, 'the check must run the new image');
    assert.deepEqual(check.env.slice(0, -2), gateway.containers[0].env, 'the check must see the gateway configuration');
    assert.deepEqual(check.resources, { requests: { cpu: '50m', memory: '256Mi' } }, 'the check needs no gateway-sized share of the node');
    // The check reads no Redis, so an upgrade that adds it, or runs while it is down, still checks.
    const withRedis = render([...backendValues('redis', 'bundled'), 'podAnnotations.linkerd\\.io/inject=disabled']);
    const redisCheck = checkJob(withRedis)['spec'].template.spec.containers[0];
    const redisGateway = resource(withRedis, 'Deployment')['spec'].template.spec.containers[0];
    assert.ok((redisGateway.env as EnvEntry[]).some((entry) => entry.name === 'TOKEDEX_REDIS_URL'));
    assert.deepEqual(redisCheck.env.slice(0, -2), (redisGateway.env as EnvEntry[]).filter((entry) => !['TOKEDEX_REDIS_URL', 'TOKEDEX_BUNDLED_REDIS_PASSWORD'].includes(entry.name)));
    assert.deepEqual(checkJob(withRedis)['spec'].template.metadata.annotations, { 'linkerd.io/inject': 'disabled' }, 'a mesh opt-out must reach the hook Pod');
    assert.deepEqual(check.volumeMounts.find((mount: Manifest) => mount['name'] === 'state'), { name: 'state', mountPath: '/home/node/.tokedex', readOnly: true });
    assert.equal(pod.volumes.find((volume: Manifest) => volume['name'] === 'state').persistentVolumeClaim.claimName, gateway.volumes[0].persistentVolumeClaim.claimName);
    assert.deepEqual(pod.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].podAffinityTerm.labelSelector.matchLabels,
      deployment['spec'].selector.matchLabels, 'a ReadWriteOnce claim mounts only beside the running gateway');
    assert.deepEqual(pod.containers.map((container: Manifest) => container['name']), ['check'], 'without bundled Postgres there is nothing to back up');
    // No check where none can run: nothing starts, a single-Pod claim, or the migration Job.
    for (const values of [['replicaCount=0'], ['persistence.accessMode=ReadWriteOncePod'], [...POSTGRES, 'replicaCount=0', 'migrationJob.action=check']]) {
      assert.equal(render(values).find(isCheckJob), undefined, values.join(', '));
    }
    assert.equal(pod.serviceAccountName, gateway.serviceAccountName, 'offline, the hook renders with the gateway ServiceAccount');
    // The hook's own volume and mount cannot collide with an operator's.
    rejects(/extraEnv cannot repeat or override CHECK_POSTGRES_MODE/, BASE, '--set-json', 'extraEnv=[{"name":"CHECK_POSTGRES_MODE","value":"bundled"}]');
  });

  it('tells a ReadWriteOncePod release that upgrades run no check', () => {
    // Helm prints NOTES.txt after install and upgrade. Helm 3's `install --dry-run=client` still needs a cluster,
    // so a copy of the chart renders the real NOTES.txt into a ConfigMap that `helm template` prints.
    const directory = mkdtempSync(join(scratch, 'notes-'));
    const chart = join(directory, 'tokedex');
    cpSync(CHART, chart, { recursive: true });
    writeFileSync(join(chart, 'templates', 'notes-probe.yaml'), [
      'apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: notes-probe', 'data:',
      '  notes: {{ include (print $.Template.BasePath "/NOTES.txt") . | toJson }}', ''].join('\n'));
    const notes = (values: readonly string[]) => {
      const probe = documents(helm(...template(chart, [...BASE, ...values]))).find((document) => document['metadata']?.name === 'notes-probe');
      assert.ok(probe !== undefined, 'the probe renders');
      return String(probe['data'].notes).trim();
    };
    assert.equal(notes([]), '', 'a release the check covers needs no notice');
    assert.match(notes(['persistence.accessMode=ReadWriteOncePod']), /run no catalogue check before the rollout/u);
  });

  it('keeps a POD_NAMESPACE that extraEnv already sets, as releases did before the chart set it', () => {
    const entry = { name: 'POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } };
    const rendered = documents(helm(...template(CHART, BASE, '--set-json', `extraEnv=[${JSON.stringify(entry)}]`)));
    const env = resource(rendered, 'Deployment')['spec'].template.spec.containers[0].env as Manifest[];
    assert.deepEqual(env.filter((variable) => variable['name'] === 'POD_NAMESPACE'), [entry], 'the chart must add POD_NAMESPACE only when absent');
  });

  it('never requires a placement a gateway without a node could leave unschedulable', () => {
    // A ReadWriteOnce claim mounts only beside the gateway Pods that hold it, so the check prefers their
    // node and tolerates its cordon; with no gateway Pod scheduled, it falls back to the values' placement.
    const CORDON = { key: 'node.kubernetes.io/unschedulable', operator: 'Exists', effect: 'NoSchedule' };
    const values = ['nodeSelector.pool=arm64', 'tolerations[0].key=dedicated', 'tolerations[0].operator=Exists'];
    const nodeAffinity = { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'zone', operator: 'In', values: ['a'] }] }] },
      preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 5, preference: { matchExpressions: [{ key: 'disk', operator: 'In', values: ['ssd'] }] } }] };
    const placed = (extra: readonly string[]) => checkJob(documents(helm(...template(CHART, [...BASE, ...values, ...extra], '--set-json', `affinity=${JSON.stringify({ nodeAffinity })}`))))['spec'].template.spec;
    const pod = placed([]);
    const json = JSON.stringify(pod);
    assert.ok(!json.includes('requiredDuring') && pod.nodeSelector === undefined, 'a required placement can leave the check unschedulable');
    assert.deepEqual(pod.tolerations, [{ key: 'dedicated', operator: 'Exists' }, CORDON]);
    assert.equal(pod.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].weight, 100);
    assert.deepEqual(pod.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution, [
      { weight: 1, preference: { matchExpressions: [{ key: 'pool', operator: 'In', values: ['arm64'] }] } },
      { weight: 1, preference: nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0] },
      nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0],
    ], 'the values place the check when no gateway Pod has a node');
    assert.deepEqual(checkJob(render())['spec'].template.spec.tolerations, [CORDON]);
    // A ReadWriteMany claim mounts anywhere, so the check keeps the values' placement as they are.
    const shared = placed([...backendValues('postgresql', 'external'), 'persistence.accessMode=ReadWriteMany']);
    assert.deepEqual(shared.nodeSelector, { pool: 'arm64' });
    assert.deepEqual(shared.tolerations, [{ key: 'dedicated', operator: 'Exists' }]);
    assert.deepEqual(shared.affinity, { nodeAffinity });
  });

  it('takes no backup itself, and tells the check which Postgres the release runs', () => {
    for (const mode of ['bundled', 'external', 'disabled'] as const) {
      const rendered = render(backendValues('postgresql', mode));
      assert.deepEqual(rendered.filter((document) => document['kind'] === 'Job').map((document) => document['metadata'].name), ['chart-ci-tokedex-catalogue-check'], mode);
      assert.equal((checkJob(rendered)['spec'].template.spec.containers[0].env as EnvEntry[]).find((entry) => entry.name === 'CHECK_POSTGRES_MODE')?.value, mode);
    }
  });

  describe('the check script', () => {
    const checkScript = readFileSync(join(CHART, 'files/catalogue-check.mjs'), 'utf8');

    const OLD_HELP = JSON.stringify({ data: { children: ['preview', 'status', 'acknowledge', 'apply', 'rebuild'].map((name) => ({ name })) } });
    const STOPPED = 'Helm stopped before it changed the release: the running gateway is unchanged.\n';

    type Mode = 'bundled' | 'external' | 'disabled';
    type CheckOptions = { help?: string; migrate?: string; postgres?: string; cli?: string; script?: (script: string) => string };

    function runCheck(status: number, check: Manifest | undefined, mode: Mode, options: CheckOptions = {}) {
      const directory = mkdtempSync(join(scratch, 'check-'));
      const cli = join(directory, 'cli.js');
      const output = check === undefined ? '' : JSON.stringify({ data: { check } });
      writeFileSync(cli, options.cli ?? [
        `if (process.argv.includes('--help')) { process.stdout.write(${JSON.stringify(options.help ?? OLD_HELP)}); process.exit(0); }`,
        `process.stderr.write('usage error'); process.stdout.write(${JSON.stringify(output)}); process.exit(${status});`,
      ].join('\n'));
      const script = (options.script ?? ((text) => text))(checkScript.replaceAll("'/app/dist/cli.js'", JSON.stringify(cli)));
      const env = { ...process.env, CHECK_POSTGRES_MODE: mode, CHECK_POSTGRES_HOST: options.postgres ?? '', TOKEDEX_DATABASE_MIGRATE: options.migrate ?? 'auto' };
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    }

    it('lints the script the chart runs', async () => {
      const { ESLint } = await import('eslint');
      const eslint = new ESLint({ cwd: join(REPOSITORY, 'helm') });
      const [report] = await eslint.lintFiles(['tokedex/files/catalogue-check.mjs']);
      assert.deepEqual(report?.messages.map((message) => `${message.line}: ${message.message}`), []);
    });

    it('is the file the chart passes to node', () => {
      const container = checkJob(render())['spec'].template.spec.containers[0];
      assert.deepEqual(container.command, ['node', '--input-type=module', '-e']);
      assert.equal(container.args[0], checkScript);
    });

    it('passes when the gateway will start, and reminds of the backup when the upgrade changes the store', () => {
      const BACKUP = 'This upgrade migrates the database or changes the catalogue: going back to the earlier release needs the backup of your database taken before this upgrade.\n';
      assert.deepEqual(runCheck(0, { outcome: 'unchanged', changes: false, message: '' }, 'bundled'), { status: 0, stdout: '', stderr: '' });
      assert.deepEqual(runCheck(0, { outcome: 'adopts', changes: true, message: 'Adopts the new catalogue.' }, 'bundled'),
        { status: 0, stdout: `Adopts the new catalogue.\n${BACKUP}`, stderr: '' });
      assert.equal(runCheck(0, { outcome: 'acknowledged', changes: true, message: 'Approved.' }, 'external').stdout, `Approved.\n${BACKUP}`);
      assert.deepEqual(runCheck(0, { outcome: 'adopts', changes: true, message: 'Adopts.' }, 'disabled'), { status: 0, stdout: 'Adopts.\n', stderr: '' },
        'a release without Postgres has no database to back up');
    });

    it('fails the upgrade with the gateway message when approval is missing or a person must act', () => {
      const message = `Run helm upgrade with --set catalogue.acknowledge=${DIGEST}`;
      for (const [status, outcome] of [[10, 'needs-approval'], [11, 'refused'], [7, undefined]] as const) {
        const result = runCheck(status, outcome === undefined ? undefined : { outcome, changes: false, message }, 'bundled');
        assert.equal(result.status, status, `exit ${status} must fail the hook`);
        if (outcome !== undefined) assert.equal(result.stdout, `${message}\n${STOPPED}`, 'only the gateway message');
        assert.ok(result.stdout.endsWith(STOPPED));
      }
    });

    it('fails closed when the check crashes, is killed, or passes without its result', () => {
      const killed = runCheck(0, undefined, 'bundled', { cli: "if (!process.argv.includes('--help')) process.kill(process.pid, 'SIGKILL');" });
      assert.equal(killed.status, 1);
      assert.match(killed.stdout, /did not finish: it was ended by SIGKILL/u);
      const silent = runCheck(0, undefined, 'bundled', { cli: "process.stdout.write('not json');" });
      assert.equal(silent.status, 1, 'exit 0 without a result must not pass');
      assert.match(silent.stdout, /not json\n.*without saying whether the upgrade changes the store/u);
    });

    it('leaves migrations and the review to startup when migrations are pending or the image has no check', () => {
      const pending = runCheck(0, { outcome: 'migrates-first', changes: true, message: 'The database has pending migrations.' }, 'bundled');
      assert.equal(pending.status, 0);
      assert.match(pending.stdout, /^The database has pending migrations\.\nThis upgrade migrates the database/u, 'a migration changes stored state');
      assert.deepEqual(runCheck(2, undefined, 'bundled'),
        { status: 0, stdout: 'This image has no catalogue check: the gateway reviews the catalogue as it starts.\n', stderr: '' });
    });

    it('fails pending migrations when the new gateway would refuse to start on them', () => {
      const result = runCheck(12, { outcome: 'migrations-pending', changes: false, message: 'The database has pending migrations.' }, 'bundled', { migrate: 'check' });
      assert.equal(result.status, 12, 'with migrationMode check, Helm must not replace the serving Pod');
      assert.match(result.stdout, /migrationMode is check[^\n]*run the migration Job first[\s\S]*the running gateway is unchanged/u);
    });

    it('fails a usage error from an image that has the check, or whose help cannot be read', () => {
      const withCheck = JSON.stringify({ data: { children: [{ name: 'status' }, { name: 'check' }] } });
      for (const help of [withCheck, 'not json', JSON.stringify({ data: { children: [] } })]) {
        const result = runCheck(2, undefined, 'bundled', { help });
        assert.equal(result.status, 2, `a usage error must fail the hook with help ${help}`);
        assert.equal(result.stdout, `usage error\n${STOPPED}`);
      }
    });

    it('waits for bundled Postgres to answer, and fails when it never does', async () => {
      const { createServer } = await import('node:net');
      const server = createServer((socket) => socket.end());
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const onPort = (text: string) => text.replace('POSTGRES_PORT = 5432', `POSTGRES_PORT = ${port}`);
      try {
        const answering = runCheck(0, { outcome: 'unchanged', changes: false, message: 'Unchanged.' }, 'bundled', { postgres: '127.0.0.1', script: onPort });
        assert.deepEqual([answering.status, answering.stdout], [0, 'Unchanged.\n']);
      } finally {
        server.close();
      }
      // Without its deadline the wait never ends, and the test times out.
      const silent = runCheck(0, { outcome: 'unchanged', changes: false, message: 'Unchanged.' }, 'bundled', {
        postgres: '127.0.0.1',
        script: (text) => onPort(text).replace('POSTGRES_WAIT_MS = 120_000', 'POSTGRES_WAIT_MS = 300').replace('RETRY_MS = 2_000', 'RETRY_MS = 50'),
      });
      assert.equal(silent.status, 7);
      assert.match(silent.stdout, /did not answer[\s\S]*the running gateway is unchanged/u);
    });

  });

  it('refuses release identities outside the gateway grammar', () => {
    // The gateway silently drops values outside its grammar, so the schema must refuse them.
    for (const value of [`releaseIdentity.commitSha=${COMMIT.slice(0, 7)}`, `releaseIdentity.commitSha=${COMMIT}0`, `releaseIdentity.commitSha=${COMMIT.toUpperCase()}`,
      `releaseIdentity.environment=${'a'.repeat(33)}`, 'releaseIdentity.environment=1env', 'releaseIdentity.environment=Not-valid',
      `releaseIdentity.commit=${COMMIT}`]) {
      rejects(/releaseIdentity/, BASE, '--set-string', value);
    }
    const longest = gatewayEnv(resource(render([`releaseIdentity.environment=${'a'.repeat(32)}`]), 'Deployment'));
    assert.equal(longest.get('TOKEDEX_ENVIRONMENT')?.value, 'a'.repeat(32), 'longest valid release environment was refused');
  });

  it('selects only the gateway Pods with the label selector the operations guides wait on', () => {
    const rendered = documents(helm('template', 'tokedex', CHART, '--namespace', 'tokedex', '--kube-version', KUBE_VERSION,
      ...setValues([...BASE, ...backendValues('postgresql', 'bundled'), ...backendValues('redis', 'bundled')])));
    const workloads = rendered.filter((document) => document['kind'] === 'Deployment' || document['kind'] === 'StatefulSet');
    const gateway = resource(rendered, 'Deployment');
    assert.ok(workloads.length >= 3, 'bundled Postgres and Redis render beside the gateway');
    const guides = ['migrations.md', 'backup-restore.md', 'recover-access.md'].map((name) => readFileSync(join(REPOSITORY, 'docs-website/content/gateway', name), 'utf8'));
    // Both flag orders the guides use: `wait pod -l <selector> --for=delete` and `wait --for=delete pod --timeout=… \ -l <selector>`.
    const waits = /kubectl -n tokedex wait (?:pod -l (\S+)|--for=delete pod --timeout=\S+ \\\n\s*-l (\S+))/gu;
    const counts = guides.map((guide) => [...guide.matchAll(waits)].length);
    assert.deepEqual(counts, [1, 1, 2], 'every guide waits for the gateway Pods to go: migrations, backup, access recovery');
    const selectors = guides.flatMap((guide) => [...guide.matchAll(waits)].map(([, first, second]) => (first ?? second)!));
    for (const selector of selectors) {
      const labels = Object.fromEntries(selector.split(',').map((pair) => pair.split('=') as [string, string]));
      for (const [key, value] of Object.entries(labels)) assert.equal(gateway['spec'].selector.matchLabels[key], value, selector);
      const matched = workloads.filter((workload) => Object.entries(labels).every(([key, value]) => workload['spec'].template.metadata.labels[key] === value));
      assert.deepEqual(matched.map((workload) => workload['metadata'].name), [gateway['metadata'].name], selector);
    }
  });

  it('packages without local files and prefers an image digest to the tag', () => {
    const directory = mkdtempSync(join(scratch, 'package-'));
    const copiedChart = join(directory, 'tokedex');
    cpSync(CHART, copiedChart, { recursive: true });
    const localFiles = ['.env', 'values.local.yaml', 'previous-chart.tgz'];
    for (const file of localFiles) writeFileSync(join(copiedChart, file), 'local fixture');
    helm('package', copiedChart, '--destination', directory);
    const archive = readdirSync(directory).find((file) => file.endsWith('.tgz'));
    assert.ok(archive !== undefined, 'Helm wrote no package');
    const entries = execFileSync('tar', ['-tzf', join(directory, archive)], { encoding: 'utf8' }).split('\n').map((line) => line.trim());
    for (const file of localFiles) assert.ok(!entries.includes(`tokedex/${file}`), `Helm package included ${file}`);
    const digest = `sha256:${'a'.repeat(64)}`;
    const image = resource(render([`image.digest=${digest}`], join(directory, archive)), 'Deployment')['spec'].template.spec.containers[0].image;
    assert.equal(image, `fixture/gateway@${digest}`, 'image digest did not take precedence over the tag in the packaged chart');
  });
});
