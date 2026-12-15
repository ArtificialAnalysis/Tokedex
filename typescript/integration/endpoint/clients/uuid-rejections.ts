// Only these fixed diagnostics may cross from the proof to CI.
// A rejection never supplies execution evidence or the program's output.
export const uuidRejections = new Map([
  ["none", "No uuid.uuid4() call observed in proof.py"],
  ["multiple", "Multiple uuid.uuid4() calls observed in proof.py"],
  ["output", "proof.py did not print only the generated UUID"],
]);

export const uuidFailureReasons = new Set([
  "Missing saved proof.py",
  "Missing execution receipt",
  "Executed and saved files must match",
  "Expected a fresh UUID",
  "Missing successful tool output",
  "Missing or incorrect final UUID",
  "UUID appeared in an earlier answer but not in the final submission",
  "Final answer includes the execution UUID and another UUID",
  "Missing completed Cline final submission",
  "Missing completed gateway turn with the UUID tool result",
  "Missing unique matching call before the UUID tool result",
  "Tool choice was not automatic",
  ...uuidRejections.values(),
]);
