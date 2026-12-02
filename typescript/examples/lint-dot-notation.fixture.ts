// This fixture sits beside the simple examples, which have no build tsconfig.
// The directives keep the repository-wide lint pass green; eslint's config
// test disables inline configuration and proves the rule still reaches this
// formerly-untyped location.
declare const opaque: Record<string, string>;
declare const dynamic: string;
declare const known: { readonly staticName: string };

opaque['known'];
opaque[dynamic];
process.env[dynamic];
process.env['wire-name'];
// eslint-disable-next-line @typescript-eslint/dot-notation
known['staticName'];
// eslint-disable-next-line no-restricted-syntax
process.env['STATIC_ENV'];
