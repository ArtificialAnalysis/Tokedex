//! Provider-neutral canonical execution. Provider packages supply their codecs.
use crate::request_deadline::RequestDeadline;
use crate::{
    errors::{ConfigurationErrorSubkind, RouterError},
    ir::{
        CanonicalResponse, CanonicalResponseRequest, CanonicalStreamEvent, ModelInvocationResult,
        validate_request,
    },
    provider::RequestContext,
    provider_http::ApiKey,
    transport::{
        FinalProviderRequest, HttpRequest, HttpTransport, RequestAuthorizer, ReqwestTransport,
        assert_final_provider_request_url,
    },
};
use futures::{Stream, StreamExt};
use serde_json::{Value, json};
use std::{collections::BTreeMap, pin::Pin, sync::Arc};

pub type CanonicalResponseStream =
    Pin<Box<dyn Stream<Item = Result<CanonicalStreamEvent, RouterError>> + Send>>;
pub type EncodeRequest = Arc<dyn Fn(&Value) -> Result<Value, RouterError> + Send + Sync>;
pub type DecodeResponse = Arc<dyn Fn(&Value, &str) -> Result<Value, RouterError> + Send + Sync>;
pub type RequestUrl = Arc<dyn Fn(&str, bool) -> String + Send + Sync>;
pub type RequestHeaders =
    Arc<dyn Fn(&Value, &BTreeMap<String, String>) -> BTreeMap<String, String> + Send + Sync>;
pub type PrepareBody = fn(&str, &mut Value, &RequestContext) -> Result<(), RouterError>;
pub trait CanonicalDecoder: Send {
    fn configure_request(&mut self, _request: &Value) {}
    fn configure_chat_projection(&mut self) {}
    fn push(&mut self, packet: &Value) -> Result<Vec<Value>, RouterError>;
    fn done(&mut self);
    /// Called on `data: [DONE]`. `Ok(true)` asks the stream to refuse any
    /// record after it; an error refuses the `[DONE]` itself.
    fn accept_done(&mut self) -> Result<bool, RouterError> {
        self.done();
        Ok(false)
    }
    fn finish(&mut self) -> Result<(Vec<Value>, Value), RouterError>;
}
pub type RequestProfile = Arc<dyn Fn(&Value) -> Result<Value, RouterError> + Send + Sync>;
pub type RequestAnalysis =
    Arc<dyn Fn(&Value) -> Result<crate::ir::FidelityReport, RouterError> + Send + Sync>;
pub type DecodeTokenCount = Arc<dyn Fn(&Value) -> Result<u64, RouterError> + Send + Sync>;
pub type NewDecoder = Arc<dyn Fn(&str) -> Box<dyn CanonicalDecoder> + Send + Sync>;
pub type DecodeInvocation =
    Arc<dyn Fn(&Value, &str) -> Result<ModelInvocationResult, RouterError> + Send + Sync>;
pub trait CanonicalModelDecoder: Send {
    fn push(&mut self, packet: &Value) -> Result<Vec<ModelStreamEvent>, RouterError>;
    fn done(&mut self);
    fn finish(&mut self) -> Result<Vec<ModelStreamEvent>, RouterError>;
}
pub type NewModelDecoder = Arc<dyn Fn(&str) -> Box<dyn CanonicalModelDecoder> + Send + Sync>;
pub type PublicProjection =
    Arc<dyn Fn(&mut Value, &Value) -> Result<(), RouterError> + Send + Sync>;
pub type RawCapture = Arc<dyn Fn(&Value) + Send + Sync>;
/// Scrubs a decoded response or stream event of the values this attempt sent,
/// for a codec that surfaces provider text which can quote them (Cohere's
/// citations, stream errors and native finish reasons).
pub type RedactDecoded = fn(&mut Value, &[Option<&str>]);
pub type NativeDefaults = Arc<
    dyn Fn(&Value, &serde_json::Map<String, Value>) -> Result<Value, RouterError> + Send + Sync,
>;

/// Codec callbacks for the flat Chat lane, whose native body options may win.
#[derive(Clone)]
pub struct ChatProjection {
    pub encode: EncodeRequest,
    pub analyze: Option<RequestAnalysis>,
    pub prepare: EncodeRequest,
    pub native_defaults: NativeDefaults,
}

#[derive(Clone)]
pub struct CanonicalClient {
    pub provider: String,
    /// Final wire-body policy, applied after encoding and before authorization or HTTP.
    pub prepare_body: Option<PrepareBody>,
    pub trusted_base_url: String,
    pub request_authorizer: Option<RequestAuthorizer>,
    pub api_key: Option<ApiKey>,
    pub missing_key_message: Option<String>,
    pub auth_header: Option<String>,
    pub bearer: bool,
    pub headers: BTreeMap<String, String>,
    pub request_headers: Option<RequestHeaders>,
    pub classify_http_error: crate::transport::HttpErrorClassifier,
    pub transport: Arc<dyn HttpTransport>,
    pub url: RequestUrl,
    pub encode: EncodeRequest,
    pub decode: DecodeResponse,
    pub decoder: NewDecoder,
    pub decode_invocation: Option<DecodeInvocation>,
    pub model_decoder: Option<NewModelDecoder>,
    pub profile: RequestProfile,
    pub analyze: Option<RequestAnalysis>,
    pub with_defaults: Option<EncodeRequest>,
    pub chat_projection: Option<ChatProjection>,
    pub project_public: Option<PublicProjection>,
    pub count_tokens: Option<(RequestUrl, EncodeRequest, DecodeTokenCount)>,
    pub document_fetch: Option<crate::documents::DocumentFetchOptions>,
    pub capture_raw: Option<RawCapture>,
    pub capture_raw_event: Option<RawCapture>,
    pub capture_secrets: Arc<std::sync::Mutex<Vec<String>>>,
    /// Whether a Chat stream asks for usage through stream_options; a host
    /// whose request schema has none (Mistral's) is sent none.
    pub stream_usage_option: bool,
    /// Applied to each decoded response and stream event with this attempt's secrets.
    pub redact_decoded: Option<RedactDecoded>,
}

/// Request-local authorization values live only for this native attempt.
#[derive(Clone)]
pub struct AuthorizedNativeRequest {
    pub request: HttpRequest,
    sensitive_values: Vec<String>,
    classify_http_error: crate::transport::HttpErrorClassifier,
}
impl std::ops::Deref for AuthorizedNativeRequest {
    type Target = HttpRequest;
    fn deref(&self) -> &Self::Target {
        &self.request
    }
}

async fn checked_authorized_response(
    response: crate::transport::HttpResponse,
    native: &AuthorizedNativeRequest,
) -> Result<crate::transport::HttpResponse, RouterError> {
    crate::transport::checked_response(
        response,
        &native.request,
        native.classify_http_error,
        &native.sensitive_values,
    )
    .await
    .map_err(|mut error| {
        if let RouterError::Provider {
            message,
            provider_code,
            provider_type,
            request_id,
            raw,
            ..
        } = &mut error
        {
            let values = native
                .sensitive_values
                .iter()
                .map(|value| Some(value.as_str()))
                .collect::<Vec<_>>();
            *message = crate::errors::redact_secrets(message, &values);
            for tag in [provider_code, provider_type, request_id] {
                if tag
                    .as_ref()
                    .is_some_and(|value| crate::errors::redact_secrets(value, &values) != *value)
                {
                    *tag = None;
                }
            }
            if let Some(value) = raw {
                **value = crate::errors::redact_secrets_in_value(value, &values);
            }
        }
        error
    })
}

fn redact_transport_error(error: RouterError, native: &AuthorizedNativeRequest) -> RouterError {
    let mut secrets = native
        .sensitive_values
        .iter()
        .chain(native.headers.values())
        .cloned()
        .collect::<Vec<_>>();
    for value in native.headers.values() {
        if let Some(token) = value.strip_prefix("Bearer ") {
            secrets.push(token.to_owned());
        }
    }
    crate::errors::redact_router_error(error, &secrets)
}

async fn send_authorized(
    client: &CanonicalClient,
    native: &AuthorizedNativeRequest,
    context: RequestContext,
) -> Result<crate::transport::HttpResponse, RouterError> {
    let mut response = client
        .transport
        .send(native.request.clone(), context)
        .await
        .map_err(|error| redact_transport_error(error, native))?;
    let custody = native.clone();
    response.body = Box::pin(
        response
            .body
            .map(move |chunk| chunk.map_err(|error| redact_transport_error(error, &custody))),
    );
    checked_authorized_response(response, native).await
}

impl CanonicalClient {
    /// Bind factory transport policy before the client is exposed to callers.
    pub fn bind_transport_policy(
        &mut self,
        authorize: Option<RequestAuthorizer>,
        transport: Option<crate::transport::NativeTransport>,
        model_segments: Option<Vec<String>>,
        default_model_segment: bool,
    ) {
        self.request_authorizer = authorize;
        if let Some(transport) = transport {
            let base = self.trusted_base_url.clone();
            self.url = Arc::new(move |model, streaming| {
                let segments = model_segments.clone().unwrap_or_else(|| {
                    if default_model_segment {
                        vec![model.to_owned()]
                    } else {
                        Vec::new()
                    }
                });
                crate::transport::native_request_url(&base, &transport, &segments, streaming)
            });
            // Native transport describes generation endpoints, never token counting.
            self.count_tokens = None;
        }
    }
    pub fn default_transport() -> Arc<dyn HttpTransport> {
        Arc::new(ReqwestTransport::default())
    }
    pub async fn count_input_tokens(
        &self,
        request: CanonicalResponseRequest,
        context: RequestContext,
    ) -> Result<Option<u64>, RouterError> {
        let deadline = RequestDeadline::new(&context);
        let model = request.model.clone();
        deadline
            .wait(
                &context,
                &self.provider,
                &model,
                self.count_input_tokens_with_deadline(request, context.clone(), deadline),
            )
            .await
    }
    async fn count_input_tokens_with_deadline(
        &self,
        request: CanonicalResponseRequest,
        context: RequestContext,
        deadline: RequestDeadline,
    ) -> Result<Option<u64>, RouterError> {
        let Some((url, encode, decode)) = &self.count_tokens else {
            return Ok(None);
        };
        let (mut native, prepared) = self.unsigned_request(&request, false, &context).await?;
        native.url = url(&request.model, false);
        native.body = encode(&prepared)?;
        let native = self.authorize_request(native, &context).await?;
        let response = send_authorized(self, &native, deadline.context(&context)).await?;
        let bytes = response.collect(&native.provider, &native.model).await?;
        let raw: Value = serde_json::from_slice(&bytes).map_err(|_| {
            malformed_provider_response(
                &native.provider,
                &native.model,
                "token count endpoint returned invalid JSON",
            )
        })?;
        Ok(Some(decode(&raw).map_err(|error| {
            native_decode_error(error, &native.provider, &native.model)
        })?))
    }
    pub async fn request(
        &self,
        request: &CanonicalResponseRequest,
        stream: bool,
        context: &RequestContext,
    ) -> Result<AuthorizedNativeRequest, RouterError> {
        let (native, _) = self.unsigned_request(request, stream, context).await?;
        self.authorize_request(native, context).await
    }
    async fn unsigned_request(
        &self,
        request: &CanonicalResponseRequest,
        stream: bool,
        context: &RequestContext,
    ) -> Result<(HttpRequest, Value), RouterError> {
        if context.cancel.is_cancelled() {
            return Err(crate::transport::abort_error(
                &self.provider,
                &request.model,
            ));
        }
        if request.native_preservation.is_some() {
            return Err(invalid(
                "native request preservation requires an admitted compiled provider permit",
            ));
        }
        validate_request(request)?;
        let mut value = serde_json::to_value(request)
            .map_err(|_| invalid("cannot serialize canonical request"))?;
        if let Some(options) = &self.document_fetch {
            (self.encode)(&crate::documents::with_fetched_document_placeholders(
                &value,
            ))?;
            value = crate::documents::prepare_document_parts(
                &value,
                self.transport.clone(),
                context.clone(),
                options.clone(),
            )
            .await?;
        }
        let mut body = (self.encode)(&value)?;
        if let Some(prepare) = self.prepare_body {
            prepare(&self.provider, &mut body, context)?;
        }
        if stream
            && body.get("messages").is_some()
            && self.provider != "anthropic"
            && self.stream_usage_option
        {
            body.as_object_mut()
                .expect("native request")
                .entry("stream_options")
                .or_insert_with(|| json!({"include_usage":true}));
        }
        // Cohere's encoder, like TypeScript's, names stream only when streaming.
        if body.get("contents").is_none() && (stream || self.provider != "cohere") {
            body["stream"] = json!(stream);
        }
        let mut headers = self.headers.clone();
        headers
            .entry("content-type".into())
            .or_insert_with(|| "application/json".into());
        if let Some(prepare_headers) = &self.request_headers {
            headers = prepare_headers(&value, &headers);
        }
        if let Some(header) = &self.auth_header
            && self.request_authorizer.is_none()
        {
            let key = self
                .api_key
                .as_ref()
                .ok_or_else(|| invalid("provider key is required"))?
                .resolve()
                .await;
            if key.trim().is_empty() {
                return Err(invalid(
                    self.missing_key_message
                        .as_deref()
                        .unwrap_or("provider key resolved to an empty string"),
                ));
            }
            // A JSON document (a workload-identity principal, a service-account key) is never a key.
            if key
                .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .starts_with('{')
            {
                return Err(invalid("provider key resolved to a JSON document"));
            }
            headers.insert(
                header.clone(),
                if self.bearer {
                    format!("Bearer {key}")
                } else {
                    key
                },
            );
        }
        Ok((
            HttpRequest {
                method: crate::transport::HttpMethod::Post,
                provider: self.provider.clone(),
                model: request.model.clone(),
                url: (self.url)(&request.model, stream),
                headers,
                body,
            },
            value,
        ))
    }
    async fn authorize_request(
        &self,
        mut native: HttpRequest,
        context: &RequestContext,
    ) -> Result<AuthorizedNativeRequest, RouterError> {
        assert_final_provider_request_url(&native.url, &self.trusted_base_url)?;
        let mut sensitive_values = self
            .capture_secrets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Some(authorize) = &self.request_authorizer {
            let request = FinalProviderRequest {
                method: if native.method == crate::transport::HttpMethod::Get {
                    "GET"
                } else {
                    "POST"
                }
                .into(),
                url: native.url.clone(),
                headers: native.headers.clone(),
                body: serde_json::to_string(&native.body)
                    .map_err(|_| invalid("cannot serialize provider request"))?,
            };
            let pending = authorize.headers(request, context.cancel.clone());
            let (headers, values) = match context.timeout {
                Some(timeout) => tokio::time::timeout(timeout, pending).await.map_err(|_| {
                    RouterError::Network {
                        admitted_fidelity: None,

                        subkind: crate::errors::NetworkErrorSubkind::Timeout,
                        provider: native.provider.clone(),
                        model: native.model.clone(),
                        message: "request authorization timed out".into(),
                        source: None,
                    }
                })??,
                None => pending.await?,
            };
            native.headers = headers;
            sensitive_values.extend(values);
        }
        if context.cancel.is_cancelled() {
            return Err(crate::transport::abort_error(
                &native.provider,
                &native.model,
            ));
        }
        sensitive_values.extend(native.headers.values().cloned());
        sensitive_values.extend(
            native
                .headers
                .values()
                .filter_map(|value| value.strip_prefix("Bearer ").map(str::to_owned)),
        );
        Ok(AuthorizedNativeRequest {
            request: native,
            sensitive_values,
            classify_http_error: self.classify_http_error,
        })
    }
    pub async fn respond(
        &self,
        request: CanonicalResponseRequest,
        context: RequestContext,
    ) -> Result<ModelInvocationResult, RouterError> {
        let deadline = RequestDeadline::new(&context);
        let model = request.model.clone();
        deadline
            .wait(
                &context,
                &self.provider,
                &model,
                self.respond_with_deadline(request, context.clone(), deadline),
            )
            .await
    }
    async fn respond_with_deadline(
        &self,
        request: CanonicalResponseRequest,
        context: RequestContext,
        deadline: RequestDeadline,
    ) -> Result<ModelInvocationResult, RouterError> {
        let native = self.request(&request, false, &context).await?;
        self.respond_authorized(&native, request, context, deadline)
            .await
            .map_err(|error| self.scrub_error(&native, error))
    }
    async fn respond_authorized(
        &self,
        native: &AuthorizedNativeRequest,
        request: CanonicalResponseRequest,
        context: RequestContext,
        deadline: RequestDeadline,
    ) -> Result<ModelInvocationResult, RouterError> {
        let response = send_authorized(self, native, deadline.context(&context)).await?;
        let bytes = response.collect(&native.provider, &native.model).await?;
        let raw: Value = serde_json::from_slice(&bytes).map_err(|_| {
            malformed_provider_response(
                &self.provider,
                &request.model,
                "provider returned invalid JSON",
            )
        })?;
        self.capture(self.capture_raw.as_ref(), native, &raw);
        if let Some(decode) = &self.decode_invocation {
            let mut result = serde_json::to_value(
                decode(&raw, &request.model)
                    .map_err(|error| native_decode_error(error, &self.provider, &request.model))?,
            )
            .map_err(|_| author_bug("invalid provider invocation"))?;
            self.scrub_error_detail(native, &mut result);
            self.project(&mut result, &request)?;
            let result: ModelInvocationResult = serde_json::from_value(result)
                .map_err(|_| author_bug("invalid public invocation"))?;
            crate::ir::validate_canonical_value(
                "ModelInvocationResultSchema",
                &serde_json::to_value(&result)
                    .map_err(|_| author_bug("invalid provider invocation"))?,
            )
            .map_err(|error| native_decode_error(error, &self.provider, &request.model))?;
            return Ok(result);
        }
        let mut response = (self.decode)(&raw, &request.model)
            .map_err(|error| native_decode_error(error, &self.provider, &request.model))?;
        self.redact(native, &mut response);
        self.scrub_error_detail(native, &mut response);
        self.project(&mut response, &request)?;
        let response = CanonicalResponse::from_value(response)
            .map_err(|error| native_decode_error(error, &self.provider, &request.model))?;
        serde_json::from_value(json!({"invocation":{"id":response.id},"responses":[response],"coordinates":[{"responseIndex":0,"inputIndex":0,"candidateIndex":0}]})).map_err(|_|invalid("invalid canonical invocation result"))
    }
    fn project(
        &self,
        value: &mut Value,
        request: &CanonicalResponseRequest,
    ) -> Result<(), RouterError> {
        if let Some(project) = &self.project_public {
            project(
                value,
                &serde_json::to_value(request).map_err(|_| invalid("invalid request"))?,
            )
            .map_err(|error| native_decode_error(error, &self.provider, &request.model))?;
        }
        Ok(())
    }
    fn redact(&self, native: &AuthorizedNativeRequest, value: &mut Value) {
        let Some(redact) = self.redact_decoded else {
            return;
        };
        let mut secrets = self
            .capture_secrets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        secrets.extend(native.sensitive_values.iter().cloned());
        let secrets = secrets
            .iter()
            .map(|value| Some(value.as_str()))
            .collect::<Vec<_>>();
        redact(value, &secrets);
    }
    /// Every value this attempt sent: the captured custody and the authorized request's.
    fn attempt_secrets(&self, native: &AuthorizedNativeRequest) -> Vec<String> {
        let mut secrets = self
            .capture_secrets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        secrets.extend(native.sensitive_values.iter().cloned());
        secrets
    }
    /// A failure after authorization reaches the caller with no sent value in any field.
    fn scrub_error(&self, native: &AuthorizedNativeRequest, error: RouterError) -> RouterError {
        crate::errors::redact_router_error(error, &self.attempt_secrets(native))
    }
    /// The upstream's own error and termination detail on decoded output, scrubbed like an error.
    fn scrub_error_detail(&self, native: &AuthorizedNativeRequest, value: &mut Value) {
        crate::errors::redact_error_detail(value, &self.attempt_secrets(native));
    }
    fn capture(
        &self,
        callback: Option<&RawCapture>,
        native: &AuthorizedNativeRequest,
        value: &Value,
    ) {
        let Some(callback) = callback else { return };
        let mut secrets = self
            .capture_secrets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        secrets.extend(native.sensitive_values.iter().cloned());
        let secrets = secrets
            .iter()
            .map(|value| Some(value.as_str()))
            .collect::<Vec<_>>();
        callback(&crate::errors::redact_secrets_in_value(value, &secrets));
    }
    pub fn stream_model(
        &self,
        request: CanonicalResponseRequest,
        context: RequestContext,
        fidelity: crate::ir::FidelityDecision,
    ) -> ModelResponseStream {
        let client = self.clone();
        RequestDeadline::stream(
            context.clone(),
            client.provider.clone(),
            request.model.clone(),
            move |deadline| {
                Self::stream_model_with_deadline(client, request, context, fidelity, deadline)
            },
        )
    }
    fn stream_model_with_deadline(
        client: Self,
        request: CanonicalResponseRequest,
        context: RequestContext,
        fidelity: crate::ir::FidelityDecision,
        deadline: RequestDeadline,
    ) -> ModelResponseStream {
        Box::pin(async_stream::try_stream! {
            let native=client.request(&request,true,&context).await?;
            let scrubber=client.clone();
            let custody=native.clone();
            let attempt=Self::stream_model_authorized(client,native,request,context,fidelity,deadline);
            futures::pin_mut!(attempt);
            while let Some(event)=attempt.next().await { yield event.map_err(|error|scrubber.scrub_error(&custody,error))?; }
        })
    }
    fn stream_model_authorized(
        client: Self,
        native: AuthorizedNativeRequest,
        request: CanonicalResponseRequest,
        context: RequestContext,
        fidelity: crate::ir::FidelityDecision,
        deadline: RequestDeadline,
    ) -> ModelResponseStream {
        Box::pin(async_stream::try_stream! {
            let response=send_authorized(&client,&native,deadline.context(&context)).await?;
            let new_decoder=client.model_decoder.as_ref().ok_or_else(||author_bug("provider model decoder is unavailable"))?;
            let mut decoder=new_decoder(&request.model);
            let frames=crate::sse::frame_sse(response.body);futures::pin_mut!(frames);
            let mut first=true;
            loop {
                let frame=tokio::select!{_ = context.cancel.cancelled()=>Some(Err(crate::transport::abort_error(&native.provider,&native.model))),frame=frames.next()=>frame};
                let Some(frame)=frame else{break};let frame=frame?;
                if frame.data=="[DONE]"{decoder.done();break;}
                let packet:Value=serde_json::from_str(&frame.data).map_err(|_|malformed_provider_response(&client.provider,&request.model,&format!("{} stream: upstream returned malformed JSON in SSE data",client.provider)))?;
                client.capture(client.capture_raw_event.as_ref(),&native,&packet);
                for mut event in decoder.push(&packet).map_err(|error|native_decode_error(error,&client.provider,&request.model))?{
                    let mut value=serde_json::to_value(&event).map_err(|_|author_bug("invalid event"))?;client.scrub_error_detail(&native,&mut value);client.project(&mut value,&request)?;
                    crate::ir::validate_canonical_value("ModelStreamEventSchema", &value).map_err(|error|native_decode_error(error,&client.provider,&request.model))?;
                    event=serde_json::from_value(value).map_err(|_|author_bug("invalid public event"))?;
                    attach_stream_fidelity(&mut event,&fidelity,&mut first);
                    crate::ir::validate_canonical_value("ModelStreamEventSchema",&serde_json::to_value(&event).map_err(|_|author_bug("invalid model event"))?).map_err(|error|native_decode_error(error,&client.provider,&request.model))?;
                    yield event;
                }
            }
            for mut event in decoder.finish().map_err(|error|native_decode_error(error,&client.provider,&request.model))?{
                let mut value=serde_json::to_value(&event).map_err(|_|author_bug("invalid event"))?;client.scrub_error_detail(&native,&mut value);client.project(&mut value,&request)?;
                crate::ir::validate_canonical_value("ModelStreamEventSchema", &value).map_err(|error|native_decode_error(error,&client.provider,&request.model))?;
                event=serde_json::from_value(value).map_err(|_|author_bug("invalid public event"))?;
                attach_stream_fidelity(&mut event,&fidelity,&mut first);
                crate::ir::validate_canonical_value("ModelStreamEventSchema",&serde_json::to_value(&event).map_err(|_|author_bug("invalid model event"))?).map_err(|error|native_decode_error(error,&client.provider,&request.model))?;
                yield event;
            }
        })
    }
    pub fn stream(
        &self,
        request: CanonicalResponseRequest,
        context: RequestContext,
    ) -> CanonicalResponseStream {
        let client = self.clone();
        RequestDeadline::stream(
            context.clone(),
            client.provider.clone(),
            request.model.clone(),
            move |deadline| Self::stream_with_deadline(client, request, context, deadline),
        )
    }
    fn stream_with_deadline(
        client: Self,
        request: CanonicalResponseRequest,
        context: RequestContext,
        deadline: RequestDeadline,
    ) -> CanonicalResponseStream {
        Box::pin(async_stream::try_stream! {
            let native=client.request(&request,true,&context).await?;
            let scrubber=client.clone();
            let custody=native.clone();
            let attempt=Self::stream_authorized(client,native,request,context,deadline);
            futures::pin_mut!(attempt);
            while let Some(event)=attempt.next().await { yield event.map_err(|error|scrubber.scrub_error(&custody,error))?; }
        })
    }
    fn stream_authorized(
        client: Self,
        native: AuthorizedNativeRequest,
        request: CanonicalResponseRequest,
        context: RequestContext,
        deadline: RequestDeadline,
    ) -> CanonicalResponseStream {
        Box::pin(async_stream::try_stream! {
            let response=send_authorized(&client,&native,deadline.context(&context)).await?;
            let mut decoder=(client.decoder)(&request.model);
            decoder.configure_request(&serde_json::to_value(&request).map_err(|_| invalid("invalid request"))?);
            let frames=crate::sse::frame_sse(response.body);futures::pin_mut!(frames);
            // A decoder that refuses data after [DONE] keeps reading through the cancellable select.
            let mut saw_done=false;
            loop { let frame = tokio::select! { _ = context.cancel.cancelled() => Some(Err(crate::transport::abort_error(&native.provider,&native.model))), frame = frames.next() => frame }; let Some(frame) = frame else { break }; let frame=frame?;if saw_done{Err(malformed_provider_response(&client.provider,&request.model,&format!("{} stream: upstream sent data after [DONE]",client.provider)))?;}
            if frame.data=="[DONE]"{if decoder.accept_done().map_err(|error|native_decode_error(error,&client.provider,&request.model))?{saw_done=true;continue;}break;}let packet:Value=serde_json::from_str(&frame.data).map_err(|_|malformed_provider_response(&client.provider,&request.model,&format!("{} stream: upstream returned malformed JSON in SSE data",client.provider)))?;client.capture(client.capture_raw_event.as_ref(),&native,&packet);for mut event in decoder.push(&packet).map_err(|error|native_decode_error(error,&client.provider,&request.model))?{client.redact(&native,&mut event);client.scrub_error_detail(&native,&mut event);client.project(&mut event,&request)?;yield CanonicalStreamEvent::from_value(event).map_err(|error|native_decode_error(error,&client.provider,&request.model))?;}}
            let (events,_)=decoder.finish()?;for mut event in events{client.redact(&native,&mut event);client.scrub_error_detail(&native,&mut event);client.project(&mut event,&request)?;yield CanonicalStreamEvent::from_value(event).map_err(|error|native_decode_error(error,&client.provider,&request.model))?;}
        })
    }
}
fn malformed_provider_response(provider: &str, model: &str, message: &str) -> RouterError {
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,

        subkind: crate::errors::ProviderErrorSubkind::ServerError,
        provider: provider.into(),
        model: model.into(),
        status_code: None,
        message: message.into(),
        provider_code: None,
        provider_type: None,
        retry_after_ms: None,
        request_id: None,
        raw: None,
        invalid_response: true,
    }
}
fn native_decode_error(error: RouterError, provider: &str, model: &str) -> RouterError {
    match error {
        RouterError::FidelityError(_) | RouterError::Configuration { .. } => {
            malformed_provider_response(
                provider,
                model,
                &format!(
                    "provider returned an invalid canonical response ({})",
                    crate::ir::canonical_response_fault(&error)
                ),
            )
        }
        error => error,
    }
}
fn attach_stream_fidelity(
    event: &mut ModelStreamEvent,
    fidelity: &crate::ir::FidelityDecision,
    first: &mut bool,
) {
    if *first {
        match event {
            ModelStreamEvent::Response(event) => event.fidelity = Some(fidelity.clone()),
            ModelStreamEvent::Completed(event) => event.fidelity = Some(fidelity.clone()),
        }
        *first = false;
    }
}
fn invalid(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: message.into(),
        source: None,
    }
}

/// Canonical lifecycle callbacks contain selected identities and decisions, never credentials.
pub type ResponseObserver = Arc<dyn Fn(&Value) + Send + Sync>;
pub type CandidateRequestPreparer = Arc<
    dyn Fn(
            CanonicalResponseRequest,
            &crate::router::Route,
        ) -> Result<CanonicalResponseRequest, RouterError>
        + Send
        + Sync,
>;
pub type ResponseFidelityAdmission = crate::provider::FidelityAdmission;
pub type ResponseFailover = Arc<dyn Fn(&crate::errors::RouterErrorData) -> bool + Send + Sync>;
pub type ResponseRouteSelectionPolicy = Arc<
    dyn Fn(
            Vec<crate::router::Route>,
            &CanonicalResponseRequest,
        ) -> Result<Vec<crate::router::Route>, RouterError>
        + Send
        + Sync,
>;
#[derive(Clone, Debug)]
pub struct StreamCommitState {
    pub continuation_persisted: bool,
    pub attempt_token: String,
}
pub type PublicOutputCommit =
    Arc<dyn Fn(&ModelStreamEvent, &StreamCommitState) -> bool + Send + Sync>;
/// Classifies a provider's stream error event that arrives before anything is
/// committed, from the error its dialect decoded: a subkind, an HTTP status and
/// the provider's type. Without it, or when it returns nothing, it is a server error.
pub type StreamFailureClassifier = Arc<
    dyn Fn(&crate::ir::ResponseError) -> Option<(crate::errors::ProviderErrorSubkind, u16, String)>
        + Send
        + Sync,
>;
pub type ResponseSleep = Arc<
    dyn Fn(
            u64,
            tokio_util::sync::CancellationToken,
        ) -> futures::future::BoxFuture<'static, Result<(), RouterError>>
        + Send
        + Sync,
>;

#[derive(Clone, Default)]
pub struct ResponseCallOptions {
    pub context: RequestContext,
    pub continuation: Option<crate::canonical_continuation::ResponseContinuationOptions>,
    pub continuation_session:
        Option<Arc<dyn crate::canonical_continuation::ResponseContinuationSession>>,
    pub fidelity: Option<crate::ir::FidelityPolicy>,
    pub prepare_candidate_request: Option<CandidateRequestPreparer>,
    pub admit_fidelity: Option<ResponseFidelityAdmission>,
    pub on_fidelity_decision: Option<crate::provider::FidelityObserver>,
    pub failover: Option<ResponseFailover>,
    pub route_policy: Option<ResponseRouteSelectionPolicy>,
    pub observers: Vec<ResponseObserver>,
    pub on_deployment_selected: Option<ResponseObserver>,
    pub request_id: Option<String>,
    pub tags: Option<Vec<String>>,
    pub sleep: Option<ResponseSleep>,
    pub capture_raw: Option<RawCapture>,
    pub capture_raw_event: Option<RawCapture>,
    pub raw_event_budget_bytes: Option<usize>,
    pub on_raw_events_truncated: Option<Arc<dyn Fn() + Send + Sync>>,
    pub commits_public_output: Option<PublicOutputCommit>,
    pub classify_stream_failure: Option<StreamFailureClassifier>,
    pub secrets: Option<Arc<dyn crate::ir::SensitiveValueResolver>>,
    pub sensitive_references: Vec<crate::ir::SensitiveReference>,
}
pub type ResponseStreamOptions = ResponseCallOptions;
pub type InputTokenCountOptions = ResponseCallOptions;
impl From<RequestContext> for ResponseCallOptions {
    fn from(context: RequestContext) -> Self {
        Self {
            context,
            ..Self::default()
        }
    }
}

pub fn admit_provider_request(
    provider: &dyn crate::provider::Provider,
    request: &CanonicalResponseRequest,
) -> Result<crate::ir::FidelityDecision, RouterError> {
    validate_request(request)?;
    let report = provider
        .analyze_request(request)
        .map_err(|error| error.with_admitted_fidelity(None))?;
    let profile = provider
        .provider_profile(request)
        .map_err(|error| error.with_admitted_fidelity(None))?;
    crate::ir::fidelity_decision(&profile, report, request.fidelity)
}

fn terminal(error: &RouterError) -> bool {
    matches!(
        error,
        RouterError::DocumentInput(_)
            | RouterError::Provider {
                invalid_response: true,
                ..
            }
            | RouterError::Network {
                subkind: crate::errors::NetworkErrorSubkind::Abort,
                ..
            }
            | RouterError::Configuration {
                subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
                ..
            }
    )
}
fn may_failover(error: &RouterError, options: &ResponseCallOptions) -> bool {
    !terminal(error)
        && options
            .failover
            .as_ref()
            .is_none_or(|predicate| predicate(&error.to_data()))
}
#[path = "canonical_observation.rs"]
mod observation;
use observation::InvocationObservation;
#[path = "canonical_capture.rs"]
mod capture;
use capture::AttemptCapture;

fn routes(
    router: &crate::router::TokedexRouter,
    request: &CanonicalResponseRequest,
    options: &ResponseCallOptions,
) -> Result<Vec<crate::router::Route>, RouterError> {
    let selected = match &options.route_policy {
        Some(select) => select(router.routes.clone(), request)
            .map_err(|error| error.with_admitted_fidelity(None))?,
        None => router.routes.clone(),
    };
    let mut seen = std::collections::BTreeSet::new();
    if selected.iter().any(|candidate| {
        router
            .routes
            .iter()
            .position(|route| {
                Arc::ptr_eq(&candidate.provider, &route.provider)
                    && candidate.model == route.model
                    && candidate.deployment_id == route.deployment_id
                    && candidate.tags == route.tags
            })
            .is_none_or(|index| !seen.insert(index))
    }) {
        return Err(invalid("route selection returned an unknown route"));
    }
    Ok(selected)
}
fn prepare(
    route: &crate::router::Route,
    request: &CanonicalResponseRequest,
    options: &ResponseCallOptions,
) -> Result<CanonicalResponseRequest, RouterError> {
    let mut request = request.clone();
    request.model = route.model.clone();
    use crate::ir::FidelityPolicy;
    request.fidelity = Some(
        if request.fidelity == Some(FidelityPolicy::Strict)
            || options.fidelity == Some(FidelityPolicy::Strict)
        {
            FidelityPolicy::Strict
        } else {
            FidelityPolicy::BestEffort
        },
    );
    if let Some(prepare) = &options.prepare_candidate_request {
        request = prepare(request, route).map_err(|error| error.with_admitted_fidelity(None))?;
        if request.model != route.model {
            return Err(invalid("candidate preparation changed routed model"));
        }
    }
    let request = route
        .provider
        .with_defaults(request)
        .map_err(|error| error.with_admitted_fidelity(None))?;
    validate_request(&request)?;
    Ok(request)
}
async fn admit(
    route: &crate::router::Route,
    request: &CanonicalResponseRequest,
    options: &ResponseCallOptions,
) -> Result<crate::ir::FidelityDecision, RouterError> {
    let selected = admit_provider_request(route.provider.as_ref(), request)?;
    let decision = match &options.admit_fidelity {
        Some(admission) => admission(selected.clone())
            .await
            .map_err(|error| error.with_admitted_fidelity(None))?
            .unwrap_or(selected),
        None => selected.clone(),
    };
    if let Some(observer) = &options.on_fidelity_decision {
        observer(decision.clone());
    }
    Ok(decision)
}
fn resolved(
    request: &CanonicalResponseRequest,
    options: &ResponseCallOptions,
) -> Result<CanonicalResponseRequest, RouterError> {
    fn visit(value: &Value, options: &ResponseCallOptions) -> Result<(), RouterError> {
        if value["type"] == "sensitive_reference" {
            if options.secrets.is_none()
                || !options
                    .sensitive_references
                    .iter()
                    .any(|reference| serde_json::to_value(reference).ok().as_ref() == Some(value))
            {
                return Err(invalid(
                    "sensitive reference requires an issued typed capability and resolver",
                ));
            }
            return Ok(());
        }
        match value {
            Value::Array(values) => {
                for value in values {
                    visit(value, options)?;
                }
            }
            Value::Object(values) => {
                for value in values.values() {
                    visit(value, options)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    visit(
        &serde_json::to_value(request).map_err(|_| invalid("invalid request"))?,
        options,
    )?;
    Ok(request.clone())
}

async fn pause(
    router: &crate::router::TokedexRouter,
    attempt: u32,
    error: &RouterError,
    options: &ResponseCallOptions,
) -> Result<(), RouterError> {
    let ms = crate::retry::backoff_for_attempt(&router.retries, attempt, error, || 0.5);
    if let Some(sleep) = &options.sleep {
        return sleep(ms, options.context.cancel.clone())
            .await
            .map_err(|error| error.with_admitted_fidelity(None));
    }
    tokio::select! {_ = options.context.cancel.cancelled()=>Err(crate::transport::abort_error("router","canonical")),_ = tokio::time::sleep(std::time::Duration::from_millis(ms))=>Ok(())}
}
fn selected(
    router: &crate::router::TokedexRouter,
    options: &ResponseCallOptions,
    route: &crate::router::Route,
) {
    if let Some(callback) = &options.on_deployment_selected {
        let target = crate::canonical_continuation::target(route);
        let route_index = router
            .routes
            .iter()
            .position(|candidate| {
                Arc::ptr_eq(&candidate.provider, &route.provider)
                    && candidate.model == route.model
                    && candidate.deployment_id == route.deployment_id
                    && candidate.tags == route.tags
            })
            .expect("registered route");
        let identity = json!({"deploymentId":target.origin_deployment_id,"provider":target.provider,"model":route.model,"routeIndex":route_index,"providerProfileId":target.provider_profile_id});
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(&identity)));
    }
}

pub async fn respond(
    router: &crate::router::TokedexRouter,
    request: CanonicalResponseRequest,
    options: impl Into<ResponseCallOptions>,
) -> Result<ModelInvocationResult, RouterError> {
    let options = options.into();
    let deadline = RequestDeadline::new(&options.context);
    let context = options.context.clone();
    let model = request.model.clone();
    deadline
        .wait(
            &context,
            "router",
            &model,
            respond_with_deadline(router, request, options, deadline),
        )
        .await
}
async fn respond_with_deadline(
    router: &crate::router::TokedexRouter,
    request: CanonicalResponseRequest,
    options: ResponseCallOptions,
    deadline: RequestDeadline,
) -> Result<ModelInvocationResult, RouterError> {
    use crate::observers::LifecycleStage;
    validate_request(&request)?;
    let resolution = crate::canonical_continuation::resolve(router, &request, &options).await?;
    let request = resolution.request.clone();
    let mut routing = router.clone();
    routing.routes = resolution.routes.clone();
    let observing = InvocationObservation::new(router, &options, deadline);
    let mut last = None;
    for route in routes(&routing, &request, &options)? {
        let request = prepare(&route, &request, &options)?;
        if let Err(error) = admit_provider_request(route.provider.as_ref(), &request) {
            last = Some(error);
            continue;
        }
        let decision = admit(&route, &request, &options).await?;
        let request = resolved(&request, &options)?;
        for attempt in 0..router.retries.max_attempts.max(1) {
            if options.context.cancel.is_cancelled() {
                return Err(crate::transport::abort_error(
                    route.provider.name(),
                    &route.model,
                ));
            }
            let mut observation = observing.attempt(&route, &request, attempt);
            observation
                .emit(LifecycleStage::RouteSelect, json!({"fidelity":decision}))
                .await;
            let mut continuation = match crate::canonical_continuation::begin(&route, &options) {
                Ok(value) => value,
                Err(error) => {
                    observation.failure(&error).await;
                    return Err(error);
                }
            };
            observation
                .emit(LifecycleStage::PreSubmit, json!({"request":request}))
                .await;
            let capture = AttemptCapture::new(&options);
            let attempt_options = capture.options(&options);
            match deadline
                .wait(
                    &options.context,
                    route.provider.name(),
                    &route.model,
                    route.provider.invoke(
                        request.clone(),
                        invocation_context(&attempt_options, decision.clone(), deadline),
                    ),
                )
                .await
            {
                Ok(mut result) => {
                    let completed = async {
                        crate::ir::validate_canonical_value(
                            "ModelInvocationResultSchema",
                            &serde_json::to_value(&result)
                                .map_err(|_| author_bug("invalid invocation result"))?,
                        )
                        .map_err(|_| {
                            author_bug("provider returned an invalid canonical invocation")
                        })?;
                        for response in &result.responses {
                            crate::ir::validate_response(response).map_err(|_| {
                                author_bug("provider returned an invalid canonical response")
                            })?;
                        }
                        result.fidelity = Some(decision.clone());
                        let id = result
                            .responses
                            .first()
                            .map(|response| response.id.clone())
                            .unwrap_or_else(|| observing.request_id.clone());
                        result
                            .invocation
                            .get_or_insert_with(|| {
                                serde_json::from_value(json!({"id":id}))
                                    .expect("invocation identity")
                            })
                            .insert("fidelity".into(), json!(decision));
                        deadline.check(&options.context, route.provider.name(), &route.model)?;
                        crate::canonical_continuation::finish(
                            &route,
                            &result,
                            &resolution,
                            &mut continuation,
                            &options,
                        )
                        .await
                    }
                    .await;
                    if let Err(error) = completed {
                        observation.failure(&error).await;
                        return Err(error);
                    }
                    selected(router, &options, &route);
                    capture.commit_body();
                    deadline.check(&options.context, route.provider.name(), &route.model)?;
                    observation.complete(&result).await;
                    return Ok(result);
                }
                Err(error) => {
                    let error = error.with_admitted_fidelity(Some(&decision));
                    observation.failure(&error).await;
                    if deadline.expired() || terminal(&error) {
                        return Err(error);
                    }
                    if crate::errors::is_retryable(&error)
                        && attempt + 1 < router.retries.max_attempts.max(1)
                    {
                        observation.retry(router, attempt, &error).await;
                        pause(router, attempt, &error, &options).await?;
                        continue;
                    }
                    if !may_failover(&error, &options) {
                        return Err(error);
                    }
                    last = Some(error);
                    break;
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| invalid("router has no canonical routes")))
}

pub use crate::ir::{
    InvocationCompletedEvent, InvocationCompletedType, ModelInvocationCompleted,
    ModelResponseEvent, ModelStreamEvent,
};
pub type ModelResponseStream =
    Pin<Box<dyn Stream<Item = Result<ModelStreamEvent, RouterError>> + Send>>;
/// Coordinates and invocation metadata wrap each provider event in the low-level lane.
pub fn stream_response(
    router: &crate::router::TokedexRouter,
    mut request: CanonicalResponseRequest,
    options: impl Into<ResponseCallOptions>,
) -> ModelResponseStream {
    request.stream = crate::ir::Presence::Value(true);
    stream_model_response(router, request, options.into())
}

pub fn wrap_model_stream(
    mut events: CanonicalResponseStream,
    decision: Arc<std::sync::Mutex<Option<crate::ir::FidelityDecision>>>,
) -> ModelResponseStream {
    Box::pin(async_stream::try_stream! {
        let mut terminal=None;let mut error_terminal=false;let mut first=true;
        while let Some(event)=events.next().await{let event=event?;
            error_terminal |= event.kind() == "error";
            if matches!(event.kind(),"response.completed"|"response.failed"|"response.incomplete"|"response.cancelled"){terminal=event.response().cloned();}
            let fidelity=decision.lock().expect("fidelity").clone();let invocation=if first{let mut value=crate::ir::JsonObject::new();value.insert("id".into(),Value::String(event.response_id.clone()));Some(value)}else{None};
            yield ModelStreamEvent::Response(ModelResponseEvent{response_index:0,input_index:0,candidate_index:0,event,invocation,fidelity:if first{fidelity}else{None}});first=false;
        }
        if terminal.is_none() && !error_terminal {Err(author_bug("canonical stream omitted its terminal response"))?;}
    })
}

fn apply_public_stream_decision(
    event: &mut ModelStreamEvent,
    decision: &crate::ir::FidelityDecision,
    first: bool,
) {
    match event {
        ModelStreamEvent::Response(candidate) => {
            if first || candidate.fidelity.is_some() {
                candidate.fidelity = Some(decision.clone());
            }
            if first && candidate.invocation.is_none() {
                candidate.invocation = Some(crate::ir::JsonObject::from_iter([(
                    "id".into(),
                    Value::String(candidate.event.response_id.clone()),
                )]));
            }
            if let Some(invocation) = &mut candidate.invocation {
                invocation.insert("fidelity".into(), json!(decision));
            }
        }
        ModelStreamEvent::Completed(completed) => {
            completed.fidelity = Some(decision.clone());
            completed.event.result.fidelity = Some(decision.clone());
            if let Some(invocation) = &mut completed.event.result.invocation {
                invocation.insert("fidelity".into(), json!(decision));
            }
        }
    }
}

fn stream_model_response(
    router: &crate::router::TokedexRouter,
    request: CanonicalResponseRequest,
    options: ResponseCallOptions,
) -> ModelResponseStream {
    let router = router.clone();
    RequestDeadline::stream(
        options.context.clone(),
        "router".into(),
        request.model.clone(),
        move |deadline| stream_model_response_with_deadline(router, request, options, deadline),
    )
}
fn stream_model_response_with_deadline(
    router: crate::router::TokedexRouter,
    request: CanonicalResponseRequest,
    options: ResponseCallOptions,
    deadline: RequestDeadline,
) -> ModelResponseStream {
    use crate::observers::LifecycleStage;
    Box::pin(async_stream::try_stream! {
            validate_request(&request)?;
            let resolution = crate::canonical_continuation::resolve(&router, &request, &options).await?;
            let request = resolution.request.clone();
            let mut routing = router.clone(); routing.routes = resolution.routes.clone();
            let observing = InvocationObservation::new(&router, &options, deadline);
            let mut last = None;
            'routes: for route in routes(&routing, &request, &options)? {
                let request = prepare(&route, &request, &options)?;
                if let Err(error) = admit_provider_request(route.provider.as_ref(), &request) { last = Some(error); continue; }
                let decision = admit(&route, &request, &options).await?;
                let request = resolved(&request, &options)?;
                for attempt in 0..router.retries.max_attempts.max(1) {
                    if options.context.cancel.is_cancelled() { Err(crate::transport::abort_error(route.provider.name(), &route.model))?; }
                    let mut observation = observing.attempt(&route, &request, attempt);
                    observation.emit(LifecycleStage::RouteSelect, json!({"fidelity":decision})).await;
                    let mut continuation = match crate::canonical_continuation::begin(&route, &options) {Ok(value)=>value,Err(error)=>{observation.failure(&error).await;Err(error)?;unreachable!()}};
                    observation.emit(LifecycleStage::PreSubmit, json!({"request":request})).await;
                    let capture = AttemptCapture::new(&options);
                    let attempt_options = capture.options(&options);
                    observation.emit(LifecycleStage::StreamStart, json!({})).await;
                    let mut accumulator = crate::ir::ModelInvocationStreamAccumulator::default();
                    let mut committed = false;
                    let mut state = StreamCommitState { continuation_persisted:false,attempt_token:uuid::Uuid::new_v4().to_string() };
                    let mut pending = Vec::new();
                    let mut pending_bytes = 0usize;
                    let mut failure = None;
                    let mut in_band_error = None;
                    let mut first = true;
                    let mut stream = route.provider.stream_events(request.clone(), invocation_context(&attempt_options, decision.clone(), deadline));
                    while let Some(event) = tokio::select! { _ = options.context.cancel.cancelled()=>Some(Err(crate::transport::abort_error(route.provider.name(), &route.model))),event=deadline.wait(&options.context,route.provider.name(),&route.model,async{stream.next().await.transpose()})=>match event{Ok(event)=>event.map(Ok),Err(error)=>Some(Err(error))} } {
                        let mut event = match event {Ok(event)=>event,Err(error)=>{failure=Some(error);break}};
                        if in_band_error.is_some() { failure=Some(author_bug("provider returned an event after its terminal error"));break; }
                        apply_public_stream_decision(&mut event, &decision, first);
                        first = false;
                        let value = serde_json::to_value(&event).map_err(|_|author_bug("invalid model stream event"))?;
                        if let Err(error) = accumulator.apply(&value) { failure=Some(decode_error(error)); break; }
                        deadline.check(&options.context,route.provider.name(),&route.model)?;
                        if let ModelStreamEvent::Response(candidate) = &event {
                            if let Some(error) = candidate.event.error() {
                                let classified = if committed { None } else { options.classify_stream_failure.as_ref().and_then(|classify| classify(error)) };
                                in_band_error = Some(RouterError::Provider {
    admitted_fidelity: None,
    credential_fault: false,
    signed_state_rejected: false,
    client_safe_detail: None,
    upstream: None,

                                    subkind: classified.as_ref().map_or(crate::errors::ProviderErrorSubkind::ServerError, |(subkind, _, _)| *subkind),
                                    provider: route.provider.name().into(), model: request.model.clone(),
                                    status_code: classified.as_ref().map(|(_, status, _)| *status), invalid_response: false,
                                    message: error.message.clone(),
                                    provider_code: Some(error.code.clone()),
                                    provider_type: classified.map(|(_, _, kind)| kind), retry_after_ms: None, request_id: None, raw: None,
                                });
                            }
                            if let Some(session) = &continuation.inner && let Err(error) = session.validate_event(&candidate.event) { observation.failure(&error).await;Err(error)?; }
                            match crate::canonical_continuation::stage_event(&route, &candidate.event, &continuation, &options).await {
                                Ok(persisted)=>state.continuation_persisted |= persisted,
                                Err(error)=>{observation.failure(&error).await;Err(error)?;}
                            }
                        }
                        // A provider error event before anything reached the caller is the
                        // provider's error, not output, so retry and failover apply to it.
                        if !committed && in_band_error.is_some() { break; }
                        let public = options.commits_public_output.as_ref().is_none_or(|predicate|predicate(&event,&state));
                        if !committed && (public || state.continuation_persisted) {
                            committed=true; capture.commit_stream(); selected(&router,&options,&route);
                            for event in pending.drain(..) { observation.emit(LifecycleStage::Chunk,json!({"event":event})).await; yield event; }
                        }
                        if committed { observation.emit(LifecycleStage::Chunk,json!({"event":event})).await; yield event; }
                        else {
                            pending_bytes = pending_bytes.saturating_add(serde_json::to_vec(&value).map_err(|_|author_bug("invalid model stream event"))?.len());
                            if pending_bytes > 16 * 1024 * 1024 { failure=Some(author_bug("uncommitted stream exceeds its buffer budget"));break; }
                            pending.push(event);
                        }
                    }
                    if failure.is_none() { failure = in_band_error; }
                    let result = if failure.is_none() { match accumulator.value() {Ok(result)=>Some(result),Err(error)=>{failure=Some(decode_error(error));None}} } else {None};
                    if let Some(error) = failure {
                        let error=error.with_admitted_fidelity(Some(&decision));
                        observation.failure(&error).await;
                        if committed || state.continuation_persisted || deadline.expired() || terminal(&error) {Err(error)?;return;}
                        if crate::errors::is_retryable(&error) && attempt+1 < router.retries.max_attempts.max(1) { observation.retry(&router,attempt,&error).await;pause(&router,attempt,&error,&options).await?;continue; }
                        if !may_failover(&error,&options) {Err(error)?;return;}
                        last=Some(error);continue 'routes;
                    }
                    let mut result = result.expect("validated invocation result");
                    result.fidelity=Some(decision.clone());
                    if let Some(invocation)=&mut result.invocation {invocation.insert("fidelity".into(),json!(decision));}
                    deadline.check(&options.context,route.provider.name(),&route.model)?;
                    if let Err(error)=crate::canonical_continuation::finish(&route,&result,&resolution,&mut continuation,&options).await {observation.failure(&error).await;Err(error)?;}
                    if !committed { capture.commit_stream(); selected(&router,&options,&route);for event in pending { observation.emit(LifecycleStage::Chunk,json!({"event":event})).await;yield event; } }
                    deadline.check(&options.context,route.provider.name(),&route.model)?;
                    observation.emit(LifecycleStage::StreamEnd,json!({})).await;
                    observation.complete(&result).await;
                    return;
                }
            }
            Err(last.unwrap_or_else(||invalid("router has no canonical routes")))?;
        })
}

fn author_bug(message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::ProviderAuthorBug,
        message: message.into(),
        source: None,
    }
}
fn decode_error(error: RouterError) -> RouterError {
    match error {
        RouterError::Configuration { .. } | RouterError::FidelityError(_) => {
            author_bug("provider returned an invalid canonical response")
        }
        error => error,
    }
}

#[derive(Clone, Debug)]
pub struct InputTokenCount {
    pub input_tokens: u64,
    pub estimated: bool,
    pub route: crate::router::Route,
}

pub async fn count_input_tokens(
    router: &crate::router::TokedexRouter,
    request: CanonicalResponseRequest,
    options: InputTokenCountOptions,
) -> Result<InputTokenCount, RouterError> {
    let deadline = RequestDeadline::new(&options.context);
    let context = options.context.clone();
    let model = request.model.clone();
    deadline
        .wait(
            &context,
            "router",
            &model,
            count_input_tokens_with_deadline(router, request, options, deadline),
        )
        .await
}
async fn count_input_tokens_with_deadline(
    router: &crate::router::TokedexRouter,
    request: CanonicalResponseRequest,
    options: InputTokenCountOptions,
    deadline: RequestDeadline,
) -> Result<InputTokenCount, RouterError> {
    validate_request(&request)?;
    let mut last = None;
    for route in routes(router, &request, &options)? {
        let request = prepare(&route, &request, &options)?;
        if let Err(error) = admit_provider_request(route.provider.as_ref(), &request) {
            last = Some(error);
            continue;
        }
        let decision = admit(&route, &request, &options).await?;
        let request = resolved(&request, &options)?;
        if options.context.cancel.is_cancelled() {
            return Err(crate::transport::abort_error(
                route.provider.name(),
                &route.model,
            ));
        }
        match route
            .provider
            .count_input_tokens(
                request.clone(),
                invocation_context(&options, decision.clone(), deadline),
            )
            .await
        {
            Ok(Some(input_tokens)) => {
                return Ok(InputTokenCount {
                    input_tokens,
                    estimated: false,
                    route,
                });
            }
            Ok(None) => {}
            Err(error)
                if !deadline.expired()
                    && !options.context.cancel.is_cancelled()
                    && count_unavailable(&error) => {}
            Err(error) => return Err(error.with_admitted_fidelity(Some(&decision))),
        }
        return Ok(InputTokenCount {
            input_tokens: estimate_canonical_input_tokens(&request),
            estimated: true,
            route,
        });
    }
    Err(last.unwrap_or_else(|| invalid("no route admits the request for token counting")))
}

fn count_unavailable(error: &RouterError) -> bool {
    matches!(error,
        RouterError::Network{subkind,..} if *subkind != crate::errors::NetworkErrorSubkind::Abort)
        || matches!(
            error,
            RouterError::Provider {
                invalid_response: true,
                ..
            } | RouterError::Provider {
                subkind: crate::errors::ProviderErrorSubkind::RateLimit
                    | crate::errors::ProviderErrorSubkind::ServerError
                    | crate::errors::ProviderErrorSubkind::ServiceUnavailable,
                ..
            }
        )
}

pub fn estimate_canonical_input_tokens(request: &CanonicalResponseRequest) -> u64 {
    estimate_admitted_input_tokens(
        &serde_json::to_value(request).expect("canonical request"),
        false,
    )
}

/// Estimate the selected request, omitting cross-dialect Messages cache markers after admission.
pub fn estimate_admitted_input_tokens(value: &Value, drop_cache_breakpoints: bool) -> u64 {
    fn visit(value: &Value, characters: &mut u64, media: &mut u64, drop_markers: bool) {
        match value {
            Value::String(text) => {
                if text.starts_with("data:") {
                    *media += 1;
                } else {
                    *characters += text.encode_utf16().count() as u64;
                }
            }
            Value::Array(values) => {
                for value in values {
                    visit(value, characters, media, drop_markers);
                }
            }
            Value::Object(values) => {
                if value["type"] == "base64" {
                    *media += 1;
                    return;
                }
                for (key, value) in values {
                    if drop_markers && key == "promptCacheBreakpoint" {
                        continue;
                    }
                    let lower = key.to_lowercase();
                    if lower.contains("signature") || lower.contains("encrypted") {
                        continue;
                    }
                    *characters += key.encode_utf16().count() as u64;
                    visit(
                        value,
                        characters,
                        media,
                        drop_markers && !matches!(key.as_str(), "parameters" | "arguments"),
                    );
                }
            }
            _ => {}
        }
    }
    let (mut characters, mut media) = (0, 0);
    for key in ["instructions", "input", "tools"] {
        visit(
            &value[key],
            &mut characters,
            &mut media,
            drop_cache_breakpoints,
        );
    }
    characters.div_ceil(4) + media * 1600
}

pub fn response_continuation_target(route: &crate::router::Route) -> Value {
    serde_json::to_value(crate::canonical_continuation::target(route)).expect("continuation target")
}

/// Every image detail a request states, with its path.
pub fn image_details(request: &Value) -> Vec<(String, &str)> {
    let mut found = Vec::new();
    for field in ["instructions", "input"] {
        for (index, item) in request[field].as_array().into_iter().flatten().enumerate() {
            let carrier = match item["type"].as_str() {
                Some("message") => "content",
                Some("function_call_output" | "custom_tool_call_output") => "output",
                _ => continue,
            };
            for (part_index, part) in item[carrier].as_array().into_iter().flatten().enumerate() {
                if part["type"] == "input_image"
                    && let Some(detail) = part["detail"].as_str()
                {
                    found.push((
                        format!("$.{field}[{index}].{carrier}[{part_index}].detail"),
                        detail,
                    ));
                }
            }
        }
    }
    found
}

/// Whether an image asks for low or high detail; auto leaves the choice to the provider.
pub fn asks_image_detail(request: &Value) -> bool {
    image_details(request)
        .iter()
        .any(|(_, detail)| matches!(*detail, "low" | "high"))
}

/// Whether a system or developer message follows a turn, in `instructions` as in `input`. A
/// compaction marker with no state opens no conversation.
fn has_non_leading_instruction(request: &Value) -> bool {
    let mut started = false;
    ["instructions", "input"]
        .iter()
        .filter_map(|field| request[*field].as_array())
        .flatten()
        .any(|item| {
            if item["type"] == "message"
                && matches!(item["role"].as_str(), Some("system" | "developer"))
            {
                return started;
            }
            started |=
                item["type"] != "context_compaction" || item.get("encryptedContent").is_some();
            false
        })
}

/// Shared feature inventory for profile-owned constraints and declared degradation rules.
pub fn canonical_request_features(
    request: &CanonicalResponseRequest,
) -> std::collections::BTreeSet<String> {
    let value = serde_json::to_value(request).unwrap_or(Value::Null);
    let mut features = std::collections::BTreeSet::new();
    let mut add = |condition: bool, name: &str| {
        if condition {
            features.insert(name.to_owned());
        }
    };
    add(
        value["reasoning"]["budgetTokens"].is_number() || value["reasoning"]["mode"] == "manual",
        "reasoning.manual",
    );
    add(
        value["reasoning"]["mode"] == "adaptive",
        "reasoning.cross_dialect_adaptive",
    );
    add(
        value["reasoning"]["summary"] == "auto",
        "reasoning.summary.auto",
    );
    add(
        value["reasoning"]["display"] == "omitted",
        "reasoning.display_omitted",
    );
    add(
        value["reasoning"].get("display").is_some() && value["reasoning"]["display"] != "omitted",
        "reasoning.display",
    );
    add(value["toolChoice"] == "required", "tool_choice.required");
    add(value["toolChoice"].is_object(), "tool_choice.named");
    // With no function declared there is no call to keep serial.
    add(
        value["parallelToolCalls"] == false
            && value["tools"].as_array().is_some_and(|tools| {
                tools
                    .iter()
                    .any(|tool| matches!(tool["type"].as_str(), Some("function" | "custom")))
            }),
        "tool_calls.parallel_disabled",
    );
    add(!value["metadata"].is_null(), "request.metadata");
    add(
        value.get("promptCache").is_some(),
        "prompt_cache.transport_hint",
    );
    add(
        value["contextManagement"]
            .as_array()
            .is_some_and(|edits| !edits.is_empty()),
        "request.context_management",
    );
    add(
        value
            .pointer("/providerOptions/anthropic/betas")
            .and_then(Value::as_array)
            .is_some_and(|values| !values.is_empty()),
        "request.anthropic_beta",
    );
    add(
        value["include"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|item| item == "reasoning.encrypted_content")
        }),
        "responses.reasoning_encrypted_content",
    );
    add(asks_image_detail(&value), "image.detail");
    add(
        has_non_leading_instruction(&value),
        "responses.non_leading_instruction",
    );
    let items = value["input"].as_array();
    for item in items.into_iter().flatten() {
        let marker = item["type"] == "context_compaction" && item.get("encryptedContent").is_none();
        add(marker, "responses.context_compaction_marker");
        add(
            item["type"] == "reasoning"
                && item["providerState"].as_array().is_some_and(|states| {
                    states.iter().any(|state| {
                        state["type"] == "anthropic.thinking"
                            || state["type"] == "minimax.thinking"
                            || state["type"] == "anthropic.redacted_thinking"
                    })
                }),
            "responses.foreign_reasoning_replay",
        );
    }
    features
}
pub fn analyze_canonical_request(
    profile: &Value,
    request: &CanonicalResponseRequest,
) -> Result<crate::ir::FidelityReport, RouterError> {
    analyze_canonical_request_features(profile, request, canonical_request_features(request))
}

/// Evaluate the features that apply to this request and its actual wire path.
/// Whether `provider` refuses a value of this request metadata. Bedrock serves the
/// Responses wire, but answers 400 to a value outside this grammar, such as the JSON
/// Claude Code sends as its user id.
pub fn carries_refused_metadata(metadata: &Value, provider: &str) -> bool {
    provider == "amazon-bedrock"
        && metadata.as_object().is_some_and(|labels| {
            labels.values().any(|label| {
                let label = label.as_str().unwrap_or_default();
                label.chars().count() > 256
                    || !label.chars().all(|character| {
                        character.is_ascii_alphanumeric()
                            || character.is_whitespace()
                            || ":_@$#=/+,.-".contains(character)
                    })
            })
        })
}

pub fn analyze_canonical_request_features(
    profile: &Value,
    request: &CanonicalResponseRequest,
    mut features: std::collections::BTreeSet<String>,
) -> Result<crate::ir::FidelityReport, RouterError> {
    // Responses natively accepts compaction edits. Only a foreign history edit
    // requests the reviewed omission; tagging every edit would reject native use.
    if profile["dialect"] == "openai.responses"
        && !serde_json::to_value(&request.context_management)
            .unwrap_or(Value::Null)
            .as_array()
            .is_some_and(|edits| edits.iter().any(|edit| edit["type"] != "compaction"))
    {
        features.remove("request.context_management");
    }
    // Responses carries metadata natively; only a value Bedrock refuses is dropped.
    if profile["dialect"] == "openai.responses"
        && !carries_refused_metadata(
            &serde_json::to_value(&request.metadata).unwrap_or(Value::Null),
            profile["provider"].as_str().unwrap_or_default(),
        )
    {
        features.remove("request.metadata");
    }
    let policy = request.fidelity.unwrap_or_default();
    let mut issues = crate::ir::evaluate_provider_constraints(profile, &features)?.issues;
    issues.extend(crate::ir::analyze_reasoning_effort(request, profile).issues);
    for degradation in crate::ir::evaluate_provider_degradations(
        profile,
        &features,
        crate::ir::FidelityPolicy::BestEffort,
    )? {
        issues.push(crate::ir::FidelityIssue {
            code: Some(degradation.code),
            path: degradation.path,
            related_paths: degradation.related_paths,
            feature: degradation.feature,
            fidelity: crate::ir::Fidelity::Unsupported,
            reason: Some(degradation.reason),
            provider_profile_id: profile["id"].as_str().map(str::to_owned),
        });
    }
    let tools = serde_json::to_value(&request.tools).unwrap_or(Value::Null);
    let functions = tools
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .filter(|(_, tool)| tool["type"] == "function")
        .map(|(index, tool)| (tool, format!("$.tools[{index}].parameters")))
        .collect::<Vec<_>>();
    let targets = functions
        .iter()
        .map(|(tool, path)| crate::ir::FunctionInputSchemaTarget {
            tool,
            path,
            related_paths: None,
        })
        .collect::<Vec<_>>();
    issues.extend(crate::ir::analyze_function_input_schemas(profile, &targets)?.issues);
    crate::ir::apply_provider_degradations(profile, &features, issues, policy)
}

#[derive(Clone, Default)]
pub struct CanonicalRequestContext {
    pub request: RequestContext,
    pub fidelity: Option<crate::ir::FidelityDecision>,
    pub secrets: Option<Arc<dyn crate::ir::SensitiveValueResolver>>,
    pub sensitive_references: Vec<crate::ir::SensitiveReference>,
    pub capture_raw: Option<RawCapture>,
    pub capture_raw_event: Option<RawCapture>,
}
impl From<RequestContext> for CanonicalRequestContext {
    fn from(request: RequestContext) -> Self {
        Self {
            request,
            ..Default::default()
        }
    }
}
impl CanonicalRequestContext {
    pub fn authorize(&self, client: &CanonicalClient) -> CanonicalClient {
        let mut client = client.clone();
        client.capture_raw = self.capture_raw.clone();
        client.capture_raw_event = self.capture_raw_event.clone();
        client.capture_secrets = Arc::new(std::sync::Mutex::new(Vec::new()));
        let capture_secrets = client.capture_secrets.clone();
        let encode = client.encode.clone();
        let context = self.clone();
        client.encode = Arc::new(move |request| {
            let mut request = request.clone();
            resolve_sensitive_value(&mut request, &context, &capture_secrets)?;
            encode(&request)
        });
        if let Some((url, encode, decode)) = client.count_tokens.take() {
            let context = self.clone();
            let capture_secrets = client.capture_secrets.clone();
            client.count_tokens = Some((
                url,
                Arc::new(move |request| {
                    let mut request = request.clone();
                    resolve_sensitive_value(&mut request, &context, &capture_secrets)?;
                    encode(&request)
                }),
                decode,
            ));
        }
        client
    }
}
fn resolve_sensitive_value(
    value: &mut Value,
    context: &CanonicalRequestContext,
    capture_secrets: &std::sync::Mutex<Vec<String>>,
) -> Result<(), RouterError> {
    if value["type"] == "sensitive_reference" {
        let reference = context
            .sensitive_references
            .iter()
            .find(|reference| serde_json::to_value(reference).ok().as_ref() == Some(value))
            .ok_or_else(|| invalid("sensitive reference requires an issued typed capability"))?;
        let resolved = context
            .secrets
            .as_ref()
            .ok_or_else(|| invalid("sensitive reference requires a resolver"))?
            .resolve(reference)?;
        capture_secrets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(resolved.clone());
        *value = json!(resolved);
        return Ok(());
    }
    match value {
        Value::Array(values) => {
            for value in values {
                resolve_sensitive_value(value, context, capture_secrets)?;
            }
        }
        Value::Object(values) => {
            for value in values.values_mut() {
                resolve_sensitive_value(value, context, capture_secrets)?;
            }
        }
        _ => {}
    }
    Ok(())
}
fn invocation_context(
    options: &ResponseCallOptions,
    fidelity: crate::ir::FidelityDecision,
    deadline: RequestDeadline,
) -> CanonicalRequestContext {
    CanonicalRequestContext {
        request: deadline.context(&options.context),
        fidelity: Some(fidelity),
        secrets: options.secrets.clone(),
        sensitive_references: options.sensitive_references.clone(),
        capture_raw: options.capture_raw.clone(),
        capture_raw_event: options.capture_raw_event.clone(),
    }
}

#[cfg(test)]
mod responses_admission_tests {
    use super::*;

    #[test]
    fn responses_native_compaction_is_admitted_and_foreign_history_edits_require_degradation() {
        let catalogue = tokedex_catalogue::Catalogue::bundled().unwrap();
        let profile = &catalogue.facts()["protocolProfiles"]["openai.responses"];
        let request = CanonicalResponseRequest::from_value(json!({
            "model":"invented", "input":"hello",
            "contextManagement":[{"type":"compaction","compact_threshold":1000}]
        }))
        .unwrap();
        let native = analyze_canonical_request(profile, &request).unwrap();
        assert!(native.issues.is_empty(), "{native:?}");
        let mut request = CanonicalResponseRequest::from_value(json!({
            "model":"invented", "input":"hello",
            "contextManagement":[{"type":"clear_thinking_20251015"}]
        }))
        .unwrap();
        let implicit = analyze_canonical_request(profile, &request).unwrap();
        request.fidelity = Some(crate::ir::FidelityPolicy::Strict);
        let strict = analyze_canonical_request(profile, &request).unwrap();
        assert_eq!(strict.fidelity, crate::ir::Fidelity::Unsupported);
        assert!(strict.issues.iter().any(|issue| issue.code.as_deref()
            == Some("provider.degradation.openai.context_management_noop")));
        request.fidelity = Some(crate::ir::FidelityPolicy::BestEffort);
        let admitted = analyze_canonical_request(profile, &request).unwrap();
        assert_ne!(admitted.fidelity, crate::ir::Fidelity::Unsupported);
        assert_eq!(implicit.degradations, admitted.degradations);
        assert_eq!(admitted.degradations.len(), 1);
        assert_eq!(admitted.degradations[0].path, "$.contextManagement");
    }
}
