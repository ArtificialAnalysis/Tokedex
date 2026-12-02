//! Canonical mapping failures preserve the failed exchange phase and safe issue paths.
use crate::{errors::RouterError, ir::FidelityIssue};
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FidelityPhase {
    Request,
    #[default]
    Response,
}
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct FidelityError {
    pub issues: Vec<FidelityIssue>,
    pub phase: FidelityPhase,
    #[serde(skip)]
    candidate_local: bool,
}
impl FidelityError {
    pub fn new(issues: Vec<FidelityIssue>, phase: FidelityPhase) -> Self {
        Self {
            issues,
            phase,
            candidate_local: false,
        }
    }
}
impl std::fmt::Display for FidelityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Canonical mapping is unsupported")?;
        if !self.issues.is_empty() {
            f.write_str(" (")?;
            for (index, issue) in self.issues.iter().enumerate() {
                if index > 0 {
                    f.write_str(", ")?;
                }
                write!(f, "{}: {}", issue.path, issue.feature)?;
            }
            f.write_str(")")?;
        }
        Ok(())
    }
}
impl std::error::Error for FidelityError {}
pub fn mark_candidate_local_refusal(mut error: FidelityError) -> FidelityError {
    error.candidate_local = true;
    error
}
pub fn is_candidate_local_refusal(error: &RouterError) -> bool {
    matches!(error,RouterError::FidelityError(error)if error.candidate_local)
}
pub fn encoding_provider_request<T>(
    encode: impl FnOnce() -> Result<T, RouterError>,
) -> Result<T, RouterError> {
    encode().map_err(|error| match error {
        RouterError::FidelityError(mut error) => {
            error.phase = FidelityPhase::Request;
            RouterError::FidelityError(error)
        }
        error => error,
    })
}
