//! Native Batch jobs through a Tokedex gateway's HTTP boundary.
use futures::StreamExt;
use reqwest::Url;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use thiserror::Error;
use tokedex_core::{
    errors::RouterError,
    provider::RequestContext,
    transport::{HttpMethod, HttpResponse, RequestDeadline},
};

/// Native API operation to run for each item.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum BatchOperation {
    /// Native Chat Completions.
    #[serde(rename = "chat.completions")]
    ChatCompletions,
    /// Native Responses.
    #[serde(rename = "responses")]
    Responses,
    /// Native Anthropic Messages.
    #[serde(rename = "messages")]
    Messages,
    /// Native Gemini `generateContent`.
    #[serde(rename = "generateContent")]
    GenerateContent,
}
/// One independent request in a job.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItem {
    /// Unique ID that labels this item's result.
    pub custom_id: String,
    /// The provider's native inference parameters.
    pub body: Value,
}
/// A job to submit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSubmission {
    /// The public model to serve the job.
    pub model: String,
    /// The native operation to run.
    pub operation: BatchOperation,
    /// The job's items.
    pub items: Vec<BatchItem>,
    /// The public dialect the model is published under, when it isn't the operation's default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_dialect_id: Option<String>,
}
/// A submitted job.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BatchJob {
    /// The opaque router job ID. Keep it: it's the only way back to this job.
    pub id: String,
    /// The provider's native response, with its status and result metadata.
    pub native: Map<String, Value>,
}
/// Which result file to read.
#[derive(Debug, Clone, Copy)]
pub enum BatchFile {
    /// The output file.
    Output,
    /// The error file.
    Errors,
}
/// Cancellation and timeout policy for one Batch request, including its result body.
#[derive(Clone, Debug, Default)]
pub struct BatchCallOptions {
    /// Cancel this call in addition to the scoped Router's cancellation token.
    pub cancel: Option<crate::CancellationToken>,
    /// Bound this call. The shorter of this timeout and the Router's timeout wins.
    pub timeout: Option<std::time::Duration>,
    /// The providers allowed to serve a new job, overriding the Router's
    /// provider list for this submission. Other operations follow the job's
    /// recorded deployment.
    pub providers: Option<Vec<String>>,
    /// On `create`: the providers the job prefers, most preferred first, as a
    /// call's [`crate::RequestOptions::provider_order`]. It replaces the Router's
    /// order for the submission's model; the other calls take none.
    pub provider_order: Option<Vec<String>>,
}
/// Options for reading a job's results.
#[derive(Clone, Debug, Default)]
pub struct BatchResultOptions {
    /// The file to read. Defaults to the output file.
    pub file: Option<BatchFile>,
    /// Cancellation and timeout policy for the read and its body.
    pub context: BatchCallOptions,
}
/// A job's results, in the form its provider returns them.
pub enum BatchResult {
    /// Unconsumed JSONL; drop the response to close it, or consume its body incrementally.
    File {
        /// The open HTTP response.
        response: HttpResponse,
    },
    /// Results the provider returned inline.
    Inline {
        /// The inline results.
        data: Value,
    },
    /// Provider-signed URLs are returned without fetching them.
    Downloads {
        /// Download URLs by name.
        urls: BTreeMap<String, String>,
    },
}
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum JsonBatchResult {
    Inline { data: Value },
    Downloads { urls: BTreeMap<String, String> },
}
/// Why a Batch call failed.
#[derive(Debug, Error)]
pub enum BatchClientError {
    /// The job ID can't be part of a URL.
    #[error("Invalid Batch job ID")]
    InvalidJobId,
    /// The HTTP request itself failed.
    #[error("Batch HTTP transport failed")]
    Transport(#[source] Box<RouterError>),
    /// The submission named providers to run it, and none of them can: the
    /// refusal any other pinned call gets, with the providers that can.
    #[error(transparent)]
    ProviderNotServed(tokedex_engine::ProviderNotServed),
    /// The router refused the request, or returned an invalid response.
    #[error("{message}")]
    Response {
        /// The HTTP status.
        status: u16,
        /// Machine-readable gateway error code, when present.
        code: Option<String>,
        /// What went wrong.
        message: String,
    },
}
/// Native Batch lifecycle operations sharing their Router's execution mode.
pub struct BatchesResource<'a> {
    pub(crate) router: &'a crate::Router,
}
impl crate::Router {
    /// Submit and manage native provider Batch jobs.
    pub fn batches(&self) -> BatchesResource<'_> {
        BatchesResource { router: self }
    }
}
impl BatchesResource<'_> {
    /// Request controls shared by Batch calls, including submission-only routing overrides.
    fn controls(
        &self,
        call: BatchCallOptions,
        submission: bool,
    ) -> (crate::RequestOptions, Option<RequestContext>) {
        let scoped = &self.router.options;
        // The transport observes the call token; a scoped cancellation independently closes
        // the operation and any returned file stream without cancelling either caller's token.
        let outer = scoped
            .cancel
            .as_ref()
            .filter(|_| call.cancel.is_some())
            .map(|cancel| RequestContext {
                cancel: cancel.clone(),
                ..Default::default()
            });
        let timeout = match (scoped.timeout, call.timeout) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        (
            crate::RequestOptions {
                cancel: call.cancel.or_else(|| scoped.cancel.clone()),
                timeout,
                providers: if submission {
                    call.providers.or_else(|| scoped.providers.clone())
                } else {
                    None
                },
                provider_order: call.provider_order.filter(|_| submission),
                ..scoped.clone()
            },
            outer,
        )
    }
    /// Submit a job. Repeating a submission can create another upstream job.
    pub async fn create(
        &self,
        submission: &BatchSubmission,
        options: BatchCallOptions,
    ) -> Result<BatchJob, BatchClientError> {
        let (options, outer) = self.controls(options, true);
        wait_for_batch(outer.as_ref(), async {
            let http = match &self.router.host {
                crate::router::Host::Embedded(host) => {
                    // A malformed order is the caller's invalid configuration, refused
                    // before anything is read or sent, as a gateway-mode Router refuses it.
                    let order = options
                        .provider_order
                        .as_deref()
                        .map(crate::options::typed_provider_order)
                        .transpose()
                        .map_err(|error| BatchClientError::Transport(Box::new(error)))?;
                    return host
                        .create(
                            submission,
                            options.context(),
                            options.providers.as_deref(),
                            order.as_deref(),
                        )
                        .await
                        .map_err(|e| e.for_embedded_call(true));
                }
                crate::router::Host::Gateway(http) => http,
            };
            let response = http
                .batch_request(
                    HttpMethod::Post,
                    http.url("v1/batches"),
                    serde_json::to_value(submission).expect("Batch submission"),
                    &options,
                )
                .await?;
            http.read_batch(response, "Invalid Batch job response")
                .await
        })
        .await
    }
    /// Read a job's current status from its provider.
    pub async fn retrieve(
        &self,
        id: &str,
        options: BatchCallOptions,
    ) -> Result<BatchJob, BatchClientError> {
        self.job(id, false, options).await
    }
    /// Request cancellation of an active job.
    pub async fn cancel(
        &self,
        id: &str,
        options: BatchCallOptions,
    ) -> Result<BatchJob, BatchClientError> {
        self.job(id, true, options).await
    }
    async fn job(
        &self,
        id: &str,
        cancel: bool,
        call: BatchCallOptions,
    ) -> Result<BatchJob, BatchClientError> {
        let (options, outer) = self.controls(call, false);
        wait_for_batch(outer.as_ref(), async {
            let http = match &self.router.host {
                crate::router::Host::Embedded(host) => {
                    return host
                        .job(id, cancel, options.context())
                        .await
                        .map_err(|e| e.for_embedded_call(false));
                }
                crate::router::Host::Gateway(http) => http,
            };
            let method = if cancel {
                HttpMethod::Post
            } else {
                HttpMethod::Get
            };
            let url = http.job_url(id, cancel.then_some("cancel"))?;
            let response = http
                .batch_request(method, url, Value::Null, &options)
                .await?;
            http.read_batch(response, "Invalid Batch job response")
                .await
        })
        .await
    }
    /// Read a job's results as a file stream, inline data or download links.
    pub async fn results(
        &self,
        id: &str,
        options: BatchResultOptions,
    ) -> Result<BatchResult, BatchClientError> {
        let (call, outer) = self.controls(options.context, false);
        let result = wait_for_batch(outer.as_ref(), async {
            match &self.router.host {
                crate::router::Host::Embedded(host) => host
                    .results(id, call.context(), options.file)
                    .await
                    .map_err(|e| e.for_embedded_call(false)),
                crate::router::Host::Gateway(http) => {
                    http.batch_results(id, options.file, &call).await
                }
            }
        })
        .await?;
        match (result, outer) {
            (BatchResult::File { mut response }, Some(context)) => {
                let mut body = response.body;
                response.body = Box::pin(async_stream::try_stream! {
                    let deadline = RequestDeadline::new(&context);
                    while let Some(chunk) = deadline.wait(&context, "tokedex", "batch", async {
                        body.next().await.transpose()
                    }).await? {
                        yield chunk;
                    }
                });
                Ok(BatchResult::File { response })
            }
            (result, _) => Ok(result),
        }
    }
}

impl From<RouterError> for BatchClientError {
    fn from(error: RouterError) -> Self {
        Self::Transport(Box::new(error))
    }
}

async fn wait_for_batch<T>(
    outer: Option<&RequestContext>,
    work: impl Future<Output = Result<T, BatchClientError>>,
) -> Result<T, BatchClientError> {
    if let Some(context) = outer {
        return RequestDeadline::new(context)
            .wait(context, "tokedex", "batch", work)
            .await;
    }
    work.await
}

impl crate::gateway::Gateway {
    async fn batch_results(
        &self,
        id: &str,
        file: Option<BatchFile>,
        call: &crate::RequestOptions,
    ) -> Result<BatchResult, BatchClientError> {
        let mut url = self.job_url(id, Some("results"))?;
        if let Some(file) = file {
            url.query_pairs_mut().append_pair(
                "file",
                match file {
                    BatchFile::Output => "output",
                    BatchFile::Errors => "errors",
                },
            );
        }
        let response = self
            .batch_request(HttpMethod::Get, url, Value::Null, call)
            .await?;
        let is_jsonl = response
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("content-type"))
            .and_then(|(_, value)| value.split(';').next())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/x-ndjson"));
        if is_jsonl {
            return Ok(BatchResult::File { response });
        }
        match self
            .read_batch(response, "Invalid Batch results response")
            .await?
        {
            JsonBatchResult::Inline { data } => Ok(BatchResult::Inline { data }),
            JsonBatchResult::Downloads { urls } => Ok(BatchResult::Downloads { urls }),
        }
    }

    fn job_url(&self, id: &str, action: Option<&str>) -> Result<Url, BatchClientError> {
        if matches!(id, "" | "." | "..") || id.contains(['/', '\\']) {
            return Err(BatchClientError::InvalidJobId);
        }
        let mut url = self.url("v1/batches");
        {
            let mut path = url.path_segments_mut().expect("validated HTTP gateway URL");
            path.push(id);
            if let Some(action) = action {
                path.push(action);
            }
        }
        Ok(url)
    }
    fn transport_error(&self, error: RouterError) -> BatchClientError {
        let secret = self.key.clone();
        BatchClientError::Transport(Box::new(tokedex_core::errors::redact_router_error(
            error,
            &[secret],
        )))
    }
    async fn batch_request(
        &self,
        method: HttpMethod,
        url: Url,
        body: Value,
        options: &crate::RequestOptions,
    ) -> Result<HttpResponse, BatchClientError> {
        let (_, response) = self
            .dispatch(url, "batch", method, body, None, options)
            .await
            .map_err(|e| self.transport_error(e))?;
        if (200..300).contains(&response.status) {
            return Ok(response);
        }
        let status = response.status;
        let body = response
            .collect("tokedex", "batch")
            .await
            .map_err(|error| self.transport_error(error))?;
        let value = self.safe_error_body(serde_json::from_slice(&body).unwrap_or(Value::Null));
        let message = value
            .pointer("/error/message")
            .and_then(Value::as_str)
            .map_or_else(
                || format!("Batch request returned HTTP {status}"),
                str::to_owned,
            );
        // A refused pin is the same refusal an embedded Router gives.
        if status == tokedex_engine::ProviderNotServed::STATUS
            && value.pointer("/error/code").and_then(Value::as_str)
                == Some(tokedex_engine::ProviderNotServed::CODE)
        {
            return Err(BatchClientError::ProviderNotServed(
                tokedex_engine::ProviderNotServed {
                    message,
                    requested: options.providers.clone().unwrap_or_default(),
                    providers: value
                        .pointer("/error/providers")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|id| id.as_str().map(str::to_owned))
                        .collect(),
                },
            ));
        }
        Err(BatchClientError::Response {
            status,
            code: value
                .pointer("/error/code")
                .and_then(Value::as_str)
                .map(str::to_owned),
            message,
        })
    }
    async fn read_batch<T: DeserializeOwned>(
        &self,
        response: HttpResponse,
        message: &str,
    ) -> Result<T, BatchClientError> {
        let status = response.status;
        let bytes = response
            .collect("tokedex", "batch")
            .await
            .map_err(|error| self.transport_error(error))?;
        serde_json::from_slice(&bytes).map_err(|_| BatchClientError::Response {
            status,
            message: message.into(),
            code: None,
        })
    }
}
