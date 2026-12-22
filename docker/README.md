# Tokedex Gateway

Tokedex is a self-hosted gateway for language model APIs, built by Artificial Analysis. Connect OpenAI-compatible and Anthropic clients, manage provider credentials and API keys, and inspect usage, cost and traces in the included dashboard.

This image supports `linux/amd64` and `linux/arm64`. Docker selects the architecture for your machine.

## Quick start

For a new installation, run the published image in the foreground on your machine. You only need Docker.

If you already use the `tokedex-data` volume, keep your original volume name and master key. The command below uses a separate volume. See [Upgrades](https://tokedex.artificialanalysis.ai/gateway/upgrades) before changing versions.

```sh
docker run --rm --name tokedex-gateway \
  -p 127.0.0.1:4000:4000 \
  -v tokedex-gateway-data:/home/node/.tokedex \
  -e PRODUCTION=1 -e TOKEDEX_UPDATE_CHECK=off \
  tokedex/gateway:0.1.13
```

Wait for the gateway to start successfully. If port 4000 is busy, identify the other service before retrying. Do not sign in to that service.

The gateway creates a private master key on first start. Read it in another private terminal and sign in to the [dashboard](http://127.0.0.1:4000).

```sh
docker exec tokedex-gateway cat /home/node/.tokedex/master-key
```

The command keeps the key out of container logs. It ignores `.env` and disables the daily release check.

The gateway starts without provider credentials. Use the dashboard's **Quick start** to connect a provider, create an API key and make your first request. The API base URL is `http://127.0.0.1:4000/v1`. The included user manual is available at `http://127.0.0.1:4000/docs/`.

Check the container and its readiness endpoint.

```sh
docker ps --filter name=tokedex-gateway
docker logs --tail 30 tokedex-gateway
curl --fail http://127.0.0.1:4000/readyz
```

For access from other machines, configure HTTPS and the gateway's public URL. [HTTPS and reverse proxies](https://tokedex.artificialanalysis.ai/gateway/https)

## Image tags

| Tag | Meaning |
| --- | --- |
| `0.1.13` | A specific published release |
| `next` | The most recently published prerelease |
| `latest` | The most recently published stable release |
| `amd64-<version>` / `arm64-<version>` | Architecture-specific images |

Use a specific version or image digest to choose exactly which release runs. Release tags follow the GitHub version with the leading `v` removed. [Releases](https://github.com/ArtificialAnalysis/tokedex/releases)

## Persistent state and upgrades

Press Ctrl+C to stop the gateway. Run the same command to start it again. The `tokedex-gateway-data` volume keeps your gateway configuration, accounts, saved credentials and usage data. Keep using your original volume name if you already have an installation.

To upgrade, back up your state, pull the new image, run its read-only catalogue check against the volume, then recreate the container with the same volume and master key. [Upgrades](https://tokedex.artificialanalysis.ai/gateway/upgrades) gives the commands. Changing `TOKEDEX_MASTER_KEY` changes the key used to sign in at the next start. For the volume backup and restore commands, choose **Docker** under **Run with**. [Backup and restore](https://tokedex.artificialanalysis.ai/gateway/backup-restore)

The quick start uses embedded storage for one gateway. Shared Postgres and Redis backends and a Helm chart are available for larger deployments. [Shared-state deployment](https://github.com/ArtificialAnalysis/tokedex/blob/main/docs/self-host.md) · [Kubernetes installation](https://github.com/ArtificialAnalysis/tokedex/blob/main/helm/tokedex/README.md)

## Documentation and support

- [Gateway quickstart](https://tokedex.artificialanalysis.ai/gateway/quickstart)
- [Provider credentials](https://tokedex.artificialanalysis.ai/gateway/provider-credentials)
- [Source code and issue tracker](https://github.com/ArtificialAnalysis/tokedex)
- [MIT license](https://github.com/ArtificialAnalysis/tokedex/blob/main/LICENSE)
