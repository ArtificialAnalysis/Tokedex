# Compiled Node gateway

The Node gateway serves the sealed reviewed catalogue.
Request execution (Groups, ModelGroups, fidelity admission, custody) lives
in the Engine, in `packages/engine/src/catalogue`. This directory is the
gateway around it:

- HTTP framing, authentication, errors and headers;
- a mutable store of operator intent;
- the admin API the dashboard and CLI use;
- operator-declared models.

Background:

- `legacy-boundary.test.ts` prevents retired gateway and engine imports from
  returning to the compiled request path.

## Where to start

- `app.ts`: the compiled HTTP app, with the inference routes, discovery,
  health and readiness, disclosure headers, and the fidelity policy header.
  `errors.ts` maps Engine errors to each dialect's error envelope.
- `node.ts`: the Node entrypoint.
  - `from-store.ts` composes a gateway from a mutable store.
  - `config-file.ts` and `config-server.ts` serve a read-only declarative
    `--config` file with no control plane.
- `controller.ts`: prepare, persist and activate a new authority when
  operator intent changes.
  - `authoring.ts` derives the authority from the installed reviewed
    catalogue plus the operator's sparse intent.
  - `installed-authority.ts` holds the sealed catalogue this gateway serves.
  - `authority-reuse.ts` keeps the resolved authority while its inputs are
    unchanged, so a credential write, or a replica adopting one, does not
    recompile it.

## Operator intent and the admin API

The admin configuration is sparse intent over the reviewed catalogue. Every
edit re-derives and admits the whole authority before anything is saved.

- `admin-configuration.ts`: the intent's shape (what each address serves).
- `admin-addresses.ts`: reviewed Group toggles, the per-dialect address
  table, and operator ModelGroups. `admin-model-groups.ts` compiles each
  (ModelGroup, address) pair.
- `admin-custom-models.ts`: operator-declared models.
- `admin-verbs.ts`: the same edits as CLI verbs.
- `admin-capabilities.ts`: what an operator may edit, in one document the
  dashboard reads.
- `admin-lifecycle.ts`, `admin-groups.ts`, `admin-intent-errors.ts`: setup,
  the Group toggle API, and the 400s for intent the catalogue can't derive.

## `operator/`: operator-declared models

An operator can declare models the reviewed catalogue doesn't have. They
are served unreviewed, under their own tenant, beside the reviewed
authority and never inside it. The Worker never contains any of this.

- `declarations.ts`: the rules every declaration passes, from the admin
  configuration or a `--config` file.
- `authority.ts`: the operator authority built from the admitted
  declarations.
- `address-policy.ts`, `egress.ts`: where an operator model may connect.
  The base URL is checked when a declaration loads and against every DNS
  answer when a connection opens.
- `credentials.ts`: which credential names an operator model may use (a
  dedicated prefix only).
- `hops.ts`: a hop count on every operator egress, so a gateway can't loop
  through itself.
- `projection.ts`, `composition.ts`, `serving.ts`: serving. The reviewed
  Chat projection is reused, and every declared model has a status.
