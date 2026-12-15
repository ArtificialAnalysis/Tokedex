//! Stateless Batch receipts and the installed native provider job protocols.
use crate::batch::*;
use aes_gcm::{
    AeadCore, Aes256Gcm, KeyInit,
    aead::{Aead, OsRng, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};
use tokedex_codecs::public_wire::web_search::{UNSUPPORTED_SEARCH, hosted_search_path};
use tokedex_core::{
    errors::RouterError,
    transport::{HttpMethod, HttpResponse, RequestDeadline},
};
use tokedex_engine::BatchDriver;
use tokedex_engine::{BatchTarget, EngineError, GatewayErrorKind};

type Result<T> = std::result::Result<T, BatchClientError>;

fn js_whitespace(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
}

fn valid_batch_address(value: &str, max_units: usize) -> bool {
    !value.trim_matches(js_whitespace).is_empty() && value.encode_utf16().count() <= max_units
}

fn problem(status: u16, code: &str, message: &str) -> BatchClientError {
    BatchClientError::Response {
        status,
        code: Some(code.into()),
        message: message.into(),
    }
}

fn error(status: u16, message: &str) -> BatchClientError {
    BatchClientError::Response {
        status,
        code: (status == 400).then(|| "invalid_request".into()),
        message: message.into(),
    }
}

fn unavailable() -> BatchClientError {
    problem(404, "batch_not_found", "The Batch job is unavailable.")
}

fn results_unavailable() -> BatchClientError {
    problem(
        409,
        "batch_results_unavailable",
        "Batch results are unavailable.",
    )
}

fn provider_failure() -> BatchClientError {
    problem(
        502,
        "batch_provider_error",
        "The Batch request could not be completed.",
    )
}

fn engine_error(err: EngineError) -> BatchClientError {
    match err {
        EngineError::Gateway(err) if err.kind == GatewayErrorKind::NotFound => problem(
            404,
            "model_not_found",
            "The requested model is unavailable.",
        ),
        EngineError::Gateway(err) if err.kind == GatewayErrorKind::UnsupportedRequest => problem(
            400,
            "batch_unsupported",
            "No available deployment supports Batch for this request.",
        ),
        EngineError::ProviderNotServed(err) => BatchClientError::ProviderNotServed(err),
        EngineError::Gateway(err) if err.code.as_deref() == Some("invalid_request") => {
            problem(400, "invalid_request", &err.message)
        }
        EngineError::Router(e) => BatchClientError::Transport(e),
        _ => provider_failure(),
    }
}

impl BatchClientError {
    pub(crate) fn for_embedded_call(self, creating: bool) -> Self {
        match self {
            Self::Transport(err) => match *err {
                RouterError::Provider {
                    status_code: Some(404),
                    ..
                } if !creating => unavailable(),
                RouterError::Network {
                    subkind:
                        tokedex_core::errors::NetworkErrorSubkind::Abort
                        | tokedex_core::errors::NetworkErrorSubkind::Timeout,
                    ..
                } => Self::Transport(err),
                _ => provider_failure(),
            },
            Self::Response {
                status: 500 | 502, ..
            } => provider_failure(),
            other => other,
        }
    }
}
fn segment(id: &str) -> Result<String> {
    if matches!(id, "" | "." | "..")
        || id
            .bytes()
            .any(|b| b.is_ascii_control() || matches!(b, b'/' | b'\\' | b'%'))
    {
        return Err(error(502, "invalid native Batch resource path"));
    }
    Ok(id
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect())
}
fn string<'a>(v: Option<&'a Value>, field: &str) -> Result<&'a str> {
    v.and_then(Value::as_str)
        .filter(|s| !s.trim_matches(js_whitespace).is_empty())
        .ok_or_else(|| error(502, &format!("invalid Batch {field}")))
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    expires_at: u64,
    locator: Locator,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Locator {
    address: Address,
    operation: String,
    deployment_id: String,
    upstream_id: String,
    binding: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Address {
    tenant_id: String,
    public_model_id: String,
    client_dialect_id: String,
}

pub(crate) struct BatchState {
    cipher: tokio::sync::OnceCell<Aes256Gcm>,
    context: Vec<u8>,
}
impl BatchState {
    pub(crate) fn new(
        tenant_id: &str,
        secret: Option<String>,
        owner: &str,
    ) -> std::result::Result<Self, RouterError> {
        if owner.trim().is_empty() {
            return Err(crate::gateway::invalid("Batch owner must be nonempty"));
        }
        let context = json!(["tokedex/sdk-batch/v1", tenant_id, owner])
            .to_string()
            .into_bytes();
        if secret.as_ref().is_some_and(String::is_empty) {
            return Err(crate::gateway::invalid(
                "explicit Batch receipt secret must be nonempty",
            ));
        }
        let cipher = tokio::sync::OnceCell::new_with(secret.map(|s| Self::derive_cipher(&s)));
        Ok(Self { context, cipher })
    }
    fn derive_cipher(secret: &str) -> Aes256Gcm {
        let key = Sha256::new()
            .chain_update(b"tokedex/http-batch/receipt-key/v1\0")
            .chain_update(secret)
            .finalize();
        Aes256Gcm::new(&key)
    }
    async fn cipher(&self) -> Result<&Aes256Gcm> {
        self.cipher.get_or_try_init(||async{
            let result=tokio::task::spawn_blocking(crate::batch_key::load).await.map_err(|_|error(503,"Embedded Batch could not load its receipt key"))?;
            result.map(|secret|Self::derive_cipher(&secret)).map_err(|_|error(503,"Embedded Batch requires a private writable state directory or explicit receipt secret"))
        }).await
    }
}

impl crate::router::EmbeddedHost {
    async fn open(&self, id: &str) -> Result<(BatchTarget, String)> {
        let cipher = self.batches.cipher().await?;
        let bytes = (id.len() <= 8192)
            .then(|| URL_SAFE_NO_PAD.decode(id).ok())
            .flatten()
            .filter(|s| s.len() > 12)
            .ok_or_else(unavailable)?;
        let (nonce, data) = bytes.split_at(12);
        let json = cipher
            .decrypt(
                nonce.into(),
                Payload {
                    msg: data,
                    aad: &self.batches.context,
                },
            )
            .map_err(|_| unavailable())?;
        let receipt: Receipt = serde_json::from_slice(&json).map_err(|_| unavailable())?;
        let locator = receipt.locator;
        if self.engine.now_ms() >= receipt.expires_at
            || locator.address.tenant_id != self.engine.tenant_id()
        {
            return Err(unavailable());
        }
        let target = self
            .engine
            .batch_target(
                &locator.address.public_model_id,
                &locator.address.client_dialect_id,
                &locator.operation,
                Some(&locator.deployment_id),
                None,
                None,
            )
            .map_err(|_| unavailable())?;
        if target.binding != locator.binding {
            return Err(unavailable());
        }
        Ok((target, locator.upstream_id))
    }
    /// Submit a job. `order` is the call's order, already checked: a malformed
    /// one is an invalid configuration the caller refuses before this runs.
    pub(crate) async fn create(
        &self,
        submission: &BatchSubmission,
        context: tokedex_core::provider::RequestContext,
        providers: Option<&[String]>,
        order: Option<&[String]>,
    ) -> Result<BatchJob> {
        let providers = providers
            .map(|pin| tokedex_engine::provider_pin(pin.iter().cloned()))
            .transpose()
            .map_err(engine_error)?;
        let deadline = RequestDeadline::new(&context);
        deadline.check(&context, "tokedex", "batch")?;
        if !valid_batch_address(&submission.model, 512)
            || submission
                .client_dialect_id
                .as_deref()
                .is_some_and(|id| !valid_batch_address(id, 128))
            || submission.items.iter().any(|item| !item.body.is_object())
        {
            return Err(error(
                400,
                "Batch requires a model, native operation, and items with customId and body.",
            ));
        }
        let mut ids = BTreeSet::new();
        if submission.items.is_empty() {
            return Err(error(400, "Native Batch requires at least one item"));
        }
        let mut items = Vec::new();
        for item in &submission.items {
            // No Native Batch operation has a reviewed hosted-search binding.
            if hosted_search_path(&item.body).is_some() {
                return Err(problem(422, "unsupported", UNSUPPORTED_SEARCH));
            }
            if item.custom_id.trim_matches(js_whitespace).is_empty() || !ids.insert(&item.custom_id)
            {
                return Err(error(
                    400,
                    "Native Batch requires unique nonempty custom IDs",
                ));
            }
            let mut body =
                item.body.as_object().cloned().ok_or_else(|| {
                    error(400, "Native Batch requires a JSON object for each item")
                })?;
            if ["stream", "background"]
                .iter()
                .any(|k| body.get(*k).is_some_and(|v| v != false))
                || [
                    "fallbacks",
                    "models",
                    "provider",
                    "previous_response_id",
                    "conversation",
                ]
                .iter()
                .any(|k| body.contains_key(*k))
            {
                return Err(error(
                    400,
                    "Native Batch items must be independent non-streaming requests",
                ));
            }
            body.remove("model");
            items.push((item.custom_id.clone(), Value::Object(body)));
        }
        let (format, dialect) = match submission.operation {
            BatchOperation::ChatCompletions => ("chat.completions", "openai.chat-completions"),
            BatchOperation::Responses => ("responses", "openai.responses"),
            BatchOperation::Messages => ("messages", "anthropic.messages"),
            BatchOperation::GenerateContent => ("generateContent", "google.generate-content"),
        };
        let address = Address {
            tenant_id: self.engine.tenant_id().into(),
            public_model_id: submission.model.clone(),
            client_dialect_id: submission
                .client_dialect_id
                .clone()
                .unwrap_or_else(|| dialect.into()),
        };
        let cipher = self.batches.cipher().await?;
        let target = self
            .engine
            .batch_target(
                &submission.model,
                &address.client_dialect_id,
                format,
                None,
                providers.as_deref(),
                order,
            )
            .map_err(engine_error)?;
        let call = Call::new(&target, context, deadline);
        let (upstream_id, native) = call.submit(items).await?;
        job_path(&target, &upstream_id)?;
        let receipt = Receipt {
            expires_at: self
                .engine
                .now_ms()
                .saturating_add(30 * 24 * 60 * 60 * 1000),
            locator: Locator {
                address,
                operation: format.into(),
                deployment_id: target.deployment_id,
                upstream_id,
                binding: target.binding,
            },
        };
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let mut bytes = nonce.to_vec();
        bytes.extend(
            cipher
                .encrypt(
                    &nonce,
                    Payload {
                        msg: &serde_json::to_vec(&receipt).expect("receipt"),
                        aad: &self.batches.context,
                    },
                )
                .map_err(|_| error(500, "Batch receipt encryption failed"))?,
        );
        Ok(BatchJob {
            id: URL_SAFE_NO_PAD.encode(bytes),
            native,
        })
    }
    pub(crate) async fn job(
        &self,
        id: &str,
        cancel: bool,
        context: tokedex_core::provider::RequestContext,
    ) -> Result<BatchJob> {
        let deadline = RequestDeadline::new(&context);
        deadline.check(&context, "tokedex", "batch")?;
        let (target, upstream) = self.open(id).await?;
        let call = Call::new(&target, context, deadline);
        let path = job_path(&target, &upstream)?;
        let native = if !cancel {
            call.get(&path).await?
        } else {
            match target.driver {
                BatchDriver::GoogleInline => {
                    call.send(HttpMethod::Post, &format!("{path}:cancel"), json!({}), None)
                        .await?;
                    Map::new()
                }
                BatchDriver::FireworksDatasets => {
                    return Err(problem(
                        501,
                        "batch_cancel_unavailable",
                        "The provider does not support cancelling this Batch job.",
                    ));
                }
                BatchDriver::XaiFiles => call.post(&format!("{path}:cancel"), Value::Null).await?,
                _ => call.post(&format!("{path}/cancel"), Value::Null).await?,
            }
        };
        Ok(BatchJob {
            id: id.into(),
            native,
        })
    }
    pub(crate) async fn results(
        &self,
        id: &str,
        context: tokedex_core::provider::RequestContext,
        file: Option<BatchFile>,
    ) -> Result<BatchResult> {
        let deadline = RequestDeadline::new(&context);
        deadline.check(&context, "tokedex", "batch")?;
        let (target, upstream) = self.open(id).await?;
        let call = Call::new(&target, context, deadline);
        let path = job_path(&target, &upstream)?;
        let missing = || {
            problem(
                404,
                "batch_file_unavailable",
                "The requested Batch result file is unavailable.",
            )
        };
        let path = match target.driver {
            BatchDriver::AnthropicMessages if matches!(file, Some(BatchFile::Errors)) => {
                return Err(missing());
            }
            BatchDriver::AnthropicMessages => format!("{path}/results"),
            BatchDriver::GoogleInline => {
                let batch = call.get(&path).await?;
                let data = batch
                    .get("response")
                    .and_then(|v| v.pointer("/inlinedResponses/inlinedResponses"))
                    .filter(|v| v.is_array())
                    .ok_or_else(results_unavailable)?;
                return Ok(BatchResult::Inline { data: data.clone() });
            }
            BatchDriver::XaiFiles => {
                let mut query = "limit=100".to_owned();
                let mut tokens = BTreeSet::new();
                let mut data = vec![];
                loop {
                    let page = call.get(&format!("{path}/results?{query}")).await?;
                    data.extend(
                        page.get("results")
                            .and_then(Value::as_array)
                            .ok_or_else(|| error(502, "invalid xAI Batch results"))?
                            .iter()
                            .cloned(),
                    );
                    match page.get("pagination_token") {
                        None | Some(Value::Null) => break,
                        Some(Value::String(t)) if t.is_empty() => break,
                        field => {
                            let t = string(field, "pagination token")?;
                            if !tokens.insert(t.to_owned()) {
                                return Err(error(502, "repeated xAI Batch pagination token"));
                            }
                            let mut url =
                                reqwest::Url::parse("https://batch.invalid").expect("static URL");
                            url.query_pairs_mut()
                                .append_pair("limit", "100")
                                .append_pair("pagination_token", t);
                            query = url.query().unwrap().to_owned();
                        }
                    }
                }
                return Ok(BatchResult::Inline {
                    data: Value::Array(data),
                });
            }
            BatchDriver::FireworksDatasets => {
                let (account, job) = fireworks_job(&target, &upstream)?;
                let results = call
                    .get(&format!(
                        "{}/{account}/datasets/{job}-output:getDownloadEndpoint",
                        target.base_path
                    ))
                    .await?;
                let links = results
                    .get("filenameToSignedUrls")
                    .and_then(Value::as_object)
                    .filter(|o| !o.is_empty())
                    .ok_or_else(results_unavailable)?;
                let mut urls = BTreeMap::new();
                for (name, link) in links {
                    let link = string(Some(link), "download URL")?;
                    if !reqwest::Url::parse(link).is_ok_and(|u| {
                        u.scheme() == "https" && u.username().is_empty() && u.password().is_none()
                    }) {
                        return Err(error(502, "invalid Batch download URL"));
                    }
                    urls.insert(name.clone(), link.into());
                }
                return Ok(BatchResult::Downloads { urls });
            }
            _ => {
                let batch = call.get(&path).await?;
                let name = if matches!(file, Some(BatchFile::Errors)) {
                    "error_file_id"
                } else {
                    "output_file_id"
                };
                let missing_file = || match batch.get("status").and_then(Value::as_str) {
                    Some(
                        "created" | "validating" | "in_progress" | "finalizing" | "cancelling",
                    ) => results_unavailable(),
                    _ => missing(),
                };
                let file = batch
                    .get(name)
                    .filter(|f| !f.is_null())
                    .ok_or_else(missing_file)?;
                format!(
                    "{}/files/{}/content",
                    target.base_path,
                    segment(string(Some(file), name)?)?
                )
            }
        };
        let upstream = call.send(HttpMethod::Get, &path, Value::Null, None).await?;
        Ok(BatchResult::File {
            response: HttpResponse {
                status: 200,
                headers: BTreeMap::from([
                    ("content-type".into(), "application/x-ndjson".into()),
                    ("cache-control".into(), "no-store".into()),
                ]),
                body: upstream.body,
            },
        })
    }
}
fn fireworks_job(target: &BatchTarget, id: &str) -> Result<(String, String)> {
    let account = format!(
        "accounts/{}",
        target
            .fireworks_account
            .as_deref()
            .ok_or_else(unavailable)?
    );
    let job = id
        .strip_prefix(&format!("{account}/batchInferenceJobs/"))
        .ok_or_else(unavailable)?;
    Ok((account, segment(job)?))
}
fn job_path(target: &BatchTarget, id: &str) -> Result<String> {
    let base = &target.base_path;
    Ok(match target.driver {
        BatchDriver::AnthropicMessages => format!("{base}/messages/batches/{}", segment(id)?),
        BatchDriver::GoogleInline => format!(
            "{base}/batches/{}",
            segment(
                id.strip_prefix("batches/")
                    .ok_or_else(|| error(502, "invalid Google Batch name"))?
            )?
        ),
        BatchDriver::FireworksDatasets => {
            let (account, job) = fireworks_job(target, id)?;
            format!("{base}/{account}/batchInferenceJobs/{job}")
        }
        _ => format!("{base}/batches/{}", segment(id)?),
    })
}
struct Call<'a> {
    target: &'a BatchTarget,
    context: tokedex_core::provider::RequestContext,
    deadline: RequestDeadline,
}
impl<'a> Call<'a> {
    fn new(
        target: &'a BatchTarget,
        context: tokedex_core::provider::RequestContext,
        deadline: RequestDeadline,
    ) -> Self {
        Self {
            target,
            deadline,
            context,
        }
    }
    async fn send(
        &self,
        method: HttpMethod,
        path: &str,
        body: Value,
        content: Option<&str>,
    ) -> Result<HttpResponse> {
        self.deadline
            .check(
                &self.context,
                &self.target.provider,
                &self.target.upstream_model,
            )
            .map_err(|e| BatchClientError::Transport(Box::new(e)))?;
        self.target
            .send(
                method,
                path,
                body,
                content,
                &self.deadline.context(&self.context),
            )
            .await
            .map_err(engine_error)
    }
    async fn read(&self, response: HttpResponse) -> Result<Map<String, Value>> {
        let body = response
            .collect(&self.target.provider, &self.target.upstream_model)
            .await
            .map_err(|e| BatchClientError::Transport(Box::new(e)))?;
        let bytes = body.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&body);
        serde_json::from_str(&String::from_utf8_lossy(bytes))
            .map_err(|_| error(502, "invalid native Batch response"))
    }
    async fn get(&self, path: &str) -> Result<Map<String, Value>> {
        self.read(self.send(HttpMethod::Get, path, Value::Null, None).await?)
            .await
    }
    async fn post(&self, path: &str, body: Value) -> Result<Map<String, Value>> {
        self.read(self.send(HttpMethod::Post, path, body, None).await?)
            .await
    }
    async fn upload(&self, path: &str, lines: &str, purpose: bool) -> Result<HttpResponse> {
        let boundary = format!("tokedex-{}", uuid::Uuid::new_v4());
        let mut form = String::new();
        if purpose {
            form.push_str(&format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"purpose\"\r\n\r\nbatch\r\n"
            ));
        }
        form.push_str(&format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"requests.jsonl\"\r\nContent-Type: application/jsonl\r\n\r\n{lines}\r\n--{boundary}--\r\n"));
        self.send(
            HttpMethod::Post,
            path,
            json!(form),
            Some(&format!("multipart/form-data; boundary={boundary}")),
        )
        .await
    }
    async fn cleanup(&self, err: &BatchClientError, path: &str) {
        if matches!(
            err,
            BatchClientError::Transport(error) if matches!(**error, RouterError::Provider {
                status_code: Some(400 | 401 | 403 | 404 | 405 | 413 | 415 | 422), ..
            })
        ) {
            let _ = tokio::time::timeout(
                Duration::from_secs(5),
                self.send(HttpMethod::Delete, path, Value::Null, None),
            )
            .await;
        }
    }
    async fn submit(
        &self,
        mut items: Vec<(String, Value)>,
    ) -> Result<(String, Map<String, Value>)> {
        let t = self.target;
        let driver = t.driver;
        let base = &t.base_path;
        if !matches!(
            driver,
            BatchDriver::GoogleInline | BatchDriver::FireworksDatasets
        ) {
            for (_, body) in &mut items {
                body["model"] = json!(t.upstream_model);
            }
        }
        let (key, initial) = match driver {
            BatchDriver::AnthropicMessages => {
                let mut requests = vec![];
                for (id, body) in items {
                    if id.len() > 64
                        || !id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                    {
                        return Err(error(400, "Invalid Anthropic Batch custom ID"));
                    }
                    requests.push(json!({"custom_id":id,"params":body}));
                }
                (
                    "id",
                    self.post(
                        &format!("{base}/messages/batches"),
                        json!({"requests":requests}),
                    )
                    .await?,
                )
            }
            BatchDriver::GoogleInline => {
                let model = segment(
                    t.upstream_model
                        .strip_prefix("models/")
                        .unwrap_or(&t.upstream_model),
                )?;
                let requests: Vec<_> = items
                    .into_iter()
                    .map(|(id, body)| json!({"request":body,"metadata":{"key":id}}))
                    .collect();
                ("name",self.post(&format!("{base}/models/{model}:batchGenerateContent"),json!({"batch":{"displayName":"tokedex-batch","inputConfig":{"requests":{"requests":requests}}}})).await?)
            }
            BatchDriver::FireworksDatasets => {
                let account = format!(
                    "accounts/{}",
                    t.fireworks_account.as_deref().ok_or_else(unavailable)?
                );
                let valid_model = t.upstream_model.split('/').collect::<Vec<_>>();
                if !matches!(valid_model.as_slice(),["accounts",owner,"models",model] if !owner.is_empty() && owner.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-')) && !model.is_empty() && model.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-'|b'.')))
                {
                    return Err(error(400, "Invalid Fireworks Batch model name"));
                }
                let mut file = String::new();
                for (id, body) in items {
                    if body["messages"].is_array() == body["prompt_token_ids"].is_array() {
                        return Err(error(
                            400,
                            "Fireworks rows require messages or prompt_token_ids",
                        ));
                    }
                    file += &json!({"custom_id":id,"body":body}).to_string();
                    file.push('\n');
                }
                let job = format!("tokedex-{}", uuid::Uuid::new_v4());
                let input = format!("{job}-input");
                let input_path = format!("{base}/{account}/datasets/{input}");
                self.send(HttpMethod::Post,&format!("{base}/{account}/datasets"),json!({"datasetId":input,"dataset":{"userUploaded":{},"exampleCount":file.lines().count().to_string()}}),None).await?;
                let result=async{self.upload(&format!("{input_path}:upload"),&file,false).await?;
                    self.post(&format!("{base}/{account}/batchInferenceJobs?batchInferenceJobId={job}"),json!({"model":t.upstream_model,"inputDatasetId":format!("{account}/datasets/{input}"),"outputDatasetId":format!("{account}/datasets/{job}-output")})).await}.await;
                let initial = match result {
                    Ok(v) => v,
                    Err(e) => {
                        self.cleanup(&e, &input_path).await;
                        return Err(e);
                    }
                };
                if initial.get("name")
                    != Some(&json!(format!("{account}/batchInferenceJobs/{job}")))
                {
                    return Err(error(502, "unexpected Fireworks Batch name"));
                }
                ("name", initial)
            }
            _ => {
                let endpoint = t.file_request_path.as_deref().ok_or_else(unavailable)?;
                let mut lines = String::new();
                for (id, body) in items {
                    lines += &json!({"custom_id":id,"method":"POST","url":endpoint,"body":body})
                        .to_string();
                    lines.push('\n');
                }
                let file = self
                    .read(
                        self.upload(
                            &format!("{base}/files"),
                            &lines,
                            driver != BatchDriver::XaiFiles,
                        )
                        .await?,
                    )
                    .await?;
                let file = string(file.get("id"), "file ID")?;
                let segment = segment(file)?;
                let mut job = if driver == BatchDriver::XaiFiles {
                    json!({"name":"tokedex","input_file_id":file})
                } else {
                    json!({"input_file_id":file,"endpoint":endpoint,"completion_window":"24h"})
                };
                if driver == BatchDriver::XiaomiFiles {
                    job["name"] = json!("tokedex");
                }
                let initial = match self.post(&format!("{base}/batches"), job).await {
                    Ok(v) => v,
                    Err(e) => {
                        if driver != BatchDriver::XiaomiFiles {
                            self.cleanup(&e, &format!("{base}/files/{segment}")).await;
                        }
                        return Err(e);
                    }
                };
                (
                    if driver == BatchDriver::XaiFiles {
                        "batch_id"
                    } else {
                        "id"
                    },
                    initial,
                )
            }
        };
        Ok((string(initial.get(key), key)?.to_owned(), initial))
    }
}
