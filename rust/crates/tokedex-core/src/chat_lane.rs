//! The chat execution seam shared by caller-routed and compiled SDK helpers.
use crate::{
    chat::ChatCallOptions,
    errors::RouterError,
    provider::ChatStream,
    router::TokedexRouter,
    stream::StreamCallOptions,
    types::{ChatRequest, ChatResponse},
};
use async_trait::async_trait;
use std::sync::Arc;

pub struct ChatStreamWithCompletion {
    pub stream: ChatStream,
    pub completion: tokio::sync::oneshot::Receiver<ChatResponse>,
}

#[async_trait]
pub trait ChatLane: Send + Sync {
    fn identity(&self) -> Option<(String, String)>;
    fn clone_lane(&self) -> Arc<dyn ChatLane>;
    async fn chat(
        &self,
        request: ChatRequest,
        options: ChatCallOptions,
    ) -> Result<ChatResponse, RouterError>;
    fn stream_with_completion(
        &self,
        request: ChatRequest,
        options: StreamCallOptions,
    ) -> ChatStreamWithCompletion;
    /// Refuses once the call this lane serves has no time left. A run asks around
    /// each tool, because a tool can outlast the budget with no model call left to notice.
    fn check_budget(&self) -> Result<(), RouterError> {
        Ok(())
    }
}

#[async_trait]
impl ChatLane for TokedexRouter {
    fn identity(&self) -> Option<(String, String)> {
        self.routes
            .first()
            .map(|route| (route.provider.name().to_owned(), route.model.clone()))
    }
    fn clone_lane(&self) -> Arc<dyn ChatLane> {
        Arc::new(self.clone())
    }
    async fn chat(
        &self,
        request: ChatRequest,
        options: ChatCallOptions,
    ) -> Result<ChatResponse, RouterError> {
        crate::chat::chat(self, request, options).await
    }
    fn stream_with_completion(
        &self,
        request: ChatRequest,
        options: StreamCallOptions,
    ) -> ChatStreamWithCompletion {
        crate::internal::run_stream_call::run_stream_call_with_completion(
            self.clone(),
            request,
            options,
        )
    }
}
