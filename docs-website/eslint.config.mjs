import next from "eslint-config-next";

// eslint-config-next 16 ships a native flat config (core-web-vitals + typescript
// + react/react-hooks/jsx-a11y/import). ESLint 10 flat config.
const eslintConfig = [
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts"] },
  ...next,
  {
    rules: {
      // Our client components synchronise with external systems on mount
      // (localStorage theme, matchMedia, window scroll, DOM heading measurement)
      // — the SSR-safe hydration pattern where setState-in-effect is unavoidable
      // short of useSyncExternalStore. Disable this brand-new react-hooks rule.
      "react-hooks/set-state-in-effect": "off",
    },
  },
];

export default eslintConfig;
