export type ControlRejectionCode =
  | 'plan-required'
  | 'authorization-required'
  | 'authorization-digest-mismatch'
  | 'authorization-already-budgeted'
  | 'plan-identity-mismatch'
  | 'scenario-contract-registry-mismatch'
  | 'scenario-contract-authority-mismatch'
  | 'executor-registry-required'
  | 'executor-contract-mismatch'
  | 'source-identity-mismatch'
  | 'source-revision-mismatch'
  | 'ordered-cases-mismatch'
  | 'provider-caps-mismatch'
  | 'global-call-cap-mismatch'
  | 'run-identity-mismatch'
  | 'evidence-identity-mismatch'
  | 'evidence-destination-mismatch'
  | 'evidence-input-invalid'
  | 'budget-required'
  | 'budget-finalized'
  | 'budget-identity-mismatch'
  | 'budget-case-order-mismatch'
  | 'budget-call-order-mismatch'
  | 'budget-provider-claim-mismatch';

export class ControlRejection extends Error {
  readonly code: ControlRejectionCode;

  constructor(code: ControlRejectionCode) {
    super(code);
    this.name = 'ControlRejection';
    this.code = code;
  }
}
