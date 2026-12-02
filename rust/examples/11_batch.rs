//! Native Batch — submit a job through a running gateway, then poll and read it.
//!
//! Needs `TOKEDEX_BATCH_BASE_URL`, `TOKEDEX_API_KEY` and `TOKEDEX_BATCH_MODEL`,
//! a public model with a supported deployment for the native Responses operation.
//! Waits up to `TOKEDEX_BATCH_WAIT_SECONDS` (default 300). An unfinished job keeps
//! running unless `TOKEDEX_BATCH_CANCEL=1` asks to cancel it.

use std::time::{Duration, Instant};

use serde_json::json;
use tokedex::{BatchItem, BatchOperation, BatchResult, BatchSubmission, BatchesResource, Router};

type ExampleResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

// Native statuses vary by provider. These are OpenAI's Batch statuses, so check
// `native` for the provider you use: any other status keeps this example polling.
const RESULTS_READY: &str = "completed";
const ENDED_WITHOUT_RESULTS: [&str; 3] = ["failed", "expired", "cancelled"];
const POLL_INTERVAL: Duration = Duration::from_secs(10);

/// The job's terminal status, or `None` if it is still running after the wait.
async fn wait_for_job(
    batches: &BatchesResource<'_>,
    job_id: &str,
    wait: Duration,
) -> ExampleResult<Option<String>> {
    let deadline = Instant::now() + wait;
    loop {
        let job = batches.retrieve(job_id, Default::default()).await?;
        let status = job.native.get("status").and_then(|value| value.as_str());
        println!("native status: {status:?}");
        if let Some(status) = status
            && (status == RESULTS_READY || ENDED_WITHOUT_RESULTS.contains(&status))
        {
            return Ok(Some(status.to_owned()));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(None);
        }
        tokio::time::sleep(POLL_INTERVAL.min(remaining)).await;
    }
}

#[tokio::main]
async fn main() -> ExampleResult<()> {
    let wait = match std::env::var("TOKEDEX_BATCH_WAIT_SECONDS") {
        Ok(seconds) => Duration::from_secs(seconds.parse()?),
        Err(_) => Duration::from_secs(300),
    };
    let router = Router::new(tokedex::GatewayOptions::new(
        &std::env::var("TOKEDEX_BATCH_BASE_URL")?,
        &std::env::var("TOKEDEX_API_KEY")?,
    ))?;
    let batches = router.batches();
    let job = batches
        .create(
            &BatchSubmission {
                model: std::env::var("TOKEDEX_BATCH_MODEL")?,
                operation: BatchOperation::Responses,
                items: vec![BatchItem {
                    custom_id: "first".into(),
                    body: json!({"input": "Summarize this."}),
                }],
                client_dialect_id: None,
            },
            Default::default(),
        )
        .await?;
    // Keep the router job ID: it is the only way back to this job.
    println!("job: {}", job.id);

    let Some(status) = wait_for_job(&batches, &job.id, wait).await? else {
        println!("still running; retrieve it later with the job ID");
        if std::env::var("TOKEDEX_BATCH_CANCEL").as_deref() == Ok("1") {
            let cancelled = batches.cancel(&job.id, Default::default()).await?;
            println!("cancelling: {:?}", cancelled.native.get("status"));
        }
        return Ok(());
    };
    if status != RESULTS_READY {
        return Err(format!("job ended without results: {status}").into());
    }

    match batches.results(&job.id, Default::default()).await? {
        BatchResult::File { response } => {
            println!("file result, status {}", response.status);
        }
        BatchResult::Inline { data } => println!("{data}"),
        BatchResult::Downloads { urls } => println!("{urls:?}"),
    }
    Ok(())
}
