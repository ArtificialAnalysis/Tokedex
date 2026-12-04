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
    const guides = ['upgrades.md', 'recover-access.md'].map((name) => readFileSync(join(REPOSITORY, 'docs-website/content/gateway', name), 'utf8'));
    const selectors = guides.flatMap((guide) => [...guide.matchAll(/kubectl -n tokedex wait pod -l (\S+)/gu)].map(([, selector]) => selector!));
    assert.ok(selectors.length >= 3, 'the guides wait for the gateway Pods to go');
    for (const selector of selectors) {
      const labels = Object.fromEntries(selector.split(',').map((pair) => pair.split('=') as [string, string]));
      assert.deepEqual(labels, gateway['spec'].selector.matchLabels, selector);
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
