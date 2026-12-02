// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
export function DisabledEntries({ problems }: { readonly problems: readonly string[] }) {
  if (problems.length === 0) return null;
  return (
    <div className="obs-banner danger" role="status">
      <div>Disabled entries need repair.</div>
      <div>{problems.map((problem) => <div key={problem}>{problem}</div>)}</div>
    </div>
  );
}
