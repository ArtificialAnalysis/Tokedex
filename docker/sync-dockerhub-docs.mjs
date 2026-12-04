import { readFile } from 'node:fs/promises';
import { isInvokedAsMain } from '../typescript/scripts/invoked-as-main.mjs';

const repositoryUrl = 'https://hub.docker.com/v2/namespaces/tokedex/repositories/gateway';
const description = 'Self-hosted language model gateway with routing, API keys, budgets and an admin dashboard.';

/** Update Docker Hub from the reviewed overview and verify the stored text. */
export async function syncDockerHubDocs({ username, token, overview, fetchImpl = fetch }) {
  if (!username?.trim() || !token?.trim()) {
    throw new Error('Set DOCKERHUB_USERNAME and DOCKERHUB_TOKEN with Repository Edit access to tokedex/gateway');
  }
  if (!overview?.trim() || Buffer.byteLength(overview, 'utf8') > 25_000) {
    throw new Error('The Docker Hub overview must contain between 1 and 25000 UTF-8 bytes');
  }

  async function request(url, options, operation) {
    let response;
    try {
      response = await fetchImpl(url, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(`Docker Hub ${operation} request failed`);
    }
    if (!response.ok) throw new Error(`Docker Hub ${operation} failed with HTTP ${response.status}`);
    return response;
  }

  async function json(response, operation) {
    try {
      return await response.json();
    } catch {
      throw new Error(`Docker Hub ${operation} returned invalid JSON`);
    }
  }

  const authenticated = await json(await request('https://hub.docker.com/v2/auth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: username, secret: token }),
  }, 'authentication'), 'authentication');
  if (typeof authenticated?.access_token !== 'string' || !authenticated.access_token) {
    throw new Error('Docker Hub authentication returned no access token');
  }
  const headers = {
    Authorization: `Bearer ${authenticated.access_token}`,
    'Content-Type': 'application/json',
  };
  await request(repositoryUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ description, full_description: overview }),
  }, 'overview update');
  const stored = await json(await request(repositoryUrl, {
    method: 'GET', headers,
  }, 'overview verification'), 'overview verification');
  if (stored?.description !== description || stored?.full_description !== overview) {
    throw new Error('Docker Hub overview verification did not match the submitted documentation');
  }
}

if (isInvokedAsMain(import.meta.url)) {
  try {
    await syncDockerHubDocs({
      username: process.env.DOCKERHUB_USERNAME,
      token: process.env.DOCKERHUB_TOKEN,
      overview: await readFile(new URL('./README.md', import.meta.url), 'utf8'),
    });
    console.log('Verified Docker Hub description and overview for tokedex/gateway');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
