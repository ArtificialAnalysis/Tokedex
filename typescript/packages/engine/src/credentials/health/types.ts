// A provider key scope's health read-model. A snapshot projection:
// `cooledDown` is the cooldown decision resolved against the tracker's clock
// at snapshot time; the raw `cooledDownUntil` says when it ends.
export interface KeyScopeHealth {
  readonly cooledDown?: boolean; // resolved at snapshot: now < cooledDownUntil, or a trial is held
  readonly cooledDownUntil?: number; // unix ms; when the scope's latest cooldown ends or ended
  // An attempt holds the scope's recovery trial, so `cooledDown` is true
  // although no cooldown may be running.
  readonly trialHeld?: boolean;
}

// The read-only snapshot of every provider key scope the tracker holds.
export interface HealthSnapshot {
  get(id: string): KeyScopeHealth | undefined;
}
