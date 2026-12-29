# Python SDK Guidelines

## Code Review Rules

- Compare sync and async calls with the same native body and typed input. Check unset versus explicit null through validation and serialization, including nested schemas and partial stream events. Flag a Python-only default, lost field or exception that changes the shared contract.
- Trace an asynchronous credential refresh and cancellation during a pending read. Check callbacks are awaited, the request deadline survives retries, and cleanup releases owned resources without closing the caller's client.

## Package Shape

One `tokedex` distribution with subpackages under `src/tokedex/`: `catalogue`, `core`, `codecs`, `providers`, `engine`, `sdk`, `telemetry`, `stream_utils` and `conformance`. Dependencies run one way, `catalogue` ← `core` ← `codecs` ← `providers` ← `engine` ← `sdk`. `ARCHITECTURE.md` describes the layers and lists the intentional differences from TypeScript (one distribution, `snake_case`, Pydantic, `SyncStream`/`AsyncStream`, borrowed `httpx2` clients); anything else that differs is parity work, closed with shared vectors in `../conformance/`.

The shared tests in `conformance/` use TypeScript as the behavior reference. A change to shared behavior lands in TypeScript first (root `AGENTS.md`, **Testing Guidelines**); a difference this port keeps on purpose is a `python` skip in `typescript/packages/gateway/src/compiled/parity/skips.fixtures.ts`, not a silent divergence.

Apply [capability fidelity](../AGENTS.md#capability-fidelity) to every SDK request, including [coding agent requests](../AGENTS.md#coding-agent-compatibility).

The embedded SDK preserves native hosted search and uses only catalogue-approved translations under `best_effort`. Check each fallback against the original request. Report translations, including any switch from cached to live search. Reject unsupported controls before dispatch. Keep gateway requests intact so the gateway can translate search. Test both modes with the client's usual tools and settings first. Verify documented client changes separately and keep the ordinary result visible.

## Catalogue and Generated Files

`hatch_build.py` builds the catalogue into the wheel: it copies `../typescript/catalogue/sdk-runtime/` (`runtime.v1.json`, `provider-facts.v1.json`, `canonical-ir.v1.json`, and `resolved-routers.v1.json` when the facts bind it) into `tokedex/catalogue/_assets/`, and `../conformance/vectors/` into `tokedex/conformance/_vectors/`, in the built archives only. A source checkout reads the repository's copies directly, so a catalogue delivery reaches the tests without a rebuild. The catalogue itself is never edited here (root `AGENTS.md`, **The Model Catalogue**).

The maintainers' tooling generates `src/tokedex/core/_ir_types.py` from the shared canonical JSON Schema. It also generates the views, models and schema copy under `src/tokedex/codecs/`, the request types and resource methods under `src/tokedex/sdk/`, and signatures in `src/tokedex/sdk/tool_runs.py` from `conformance/native-wire.v1.json`. They are checked for drift and regenerated upstream when the schema changes; never edit them by hand.

The scripts `sdk_consumer.py`, `engine_consumer.py`, `batch_consumer.py` and `consumer_support.py` are the drivers `../scripts/sdk-runtime/` runs for its cross-language checks.

## Toolchain and Commands

`requires-python = ">=3.11"`, and Ruff and Pyright target 3.11; CI tests 3.11 through 3.15. Tools come from `uv.lock` (ruff, pyright, pytest with pytest-asyncio and pytest-xdist). From `python/`:

```sh
uv sync --locked --all-extras
uv run pytest tests/core/test_retry.py::<test_name>   # one test, or drop the name for its file
uv run pytest tests/parity -k '<case id>'             # one case of the parity corpus
uv run ruff check && uv run ruff format --check && uv run pyright
```

CI runs the whole suite, the whole parity corpus, and `tests/distribution`, which builds, installs and exercises the wheel and sdist. A plain `pytest` leaves out `tests/distribution` and `tests/parity` (`collect_ignore` in `tests/conftest.py`): name the directory to run them.

- Ruff allows 100 characters and selects E, F, I, UP, plus the D100–D104 docstring rules under `src/tokedex/sdk` and `src/tokedex/core`. Pyright runs in strict mode over `src` and `tests`.
- Pytest runs with `asyncio_mode = "auto"` and `--import-mode=importlib`. Test directories have no `__init__.py`: a `tests/codecs/__init__.py` would shadow the standard library's `codecs`.
- An autouse fixture refuses any `httpx2` request to a non-loopback host, so a test injects its client or transport; another points the telemetry fingerprint key at `tmp_path`.

`pypi-publish.yml` publishes on a `v*` tag.
