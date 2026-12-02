# @tokedex/provider-configuration

Schemas, validation, and compilation for Tokedex provider catalogues and routing
configuration. This package defines the data contracts that connect reviewed
provider capabilities to executable router configuration.

Use it when building catalogue tooling or integrating a host with compiled
configuration. The `tokedex` package already supplies the configuration
needed for application-level routing.

## Install

```sh
npm install @tokedex/provider-configuration
```

## Configuration APIs

- `compileProviderConfiguration` validates and compiles catalogue inputs and
  their trusted registries.
- `@tokedex/provider-configuration/schemas` exports the catalogue,
  deployment, model-group, and compiled-configuration schemas.
- `@tokedex/provider-configuration/catalogue-file` reads the packaged catalogue
  formats.
- `@tokedex/provider-configuration/artifact-digests` supplies artifact sealing
  and digest validation.
- `@tokedex/provider-configuration/strategy` supplies routing-strategy helpers.

Model capabilities, limits, and pricing come from the compiled catalogue.
The installed catalogue data and trusted runtime composition are supplied by
`@tokedex/provider-runtime-assets`.
