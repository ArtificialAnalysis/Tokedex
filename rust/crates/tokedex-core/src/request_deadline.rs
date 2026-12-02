//! A budget owned by one execution, without changing public request contexts.
use crate::{
    errors::{NetworkErrorSubkind, RouterError},
    provider::RequestContext,
};
use futures::{Stream, StreamExt};
use std::{future::Future, pin::Pin};

#[doc(hidden)]
#[derive(Clone, Copy)]
pub struct RequestDeadline(Option<tokio::time::Instant>);
impl RequestDeadline {
    pub fn new(context: &RequestContext) -> Self {
        Self(
            context
                .timeout
                .and_then(|timeout| tokio::time::Instant::now().checked_add(timeout)),
        )
    }
    pub fn expired(self) -> bool {
        self.0
            .is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
    }
    pub fn context(self, context: &RequestContext) -> RequestContext {
        let mut context = context.clone();
        if let Some(deadline) = self.0 {
            context.timeout = Some(deadline.saturating_duration_since(tokio::time::Instant::now()));
        }
        context
    }
    pub fn error(provider: &str, model: &str) -> RouterError {
        RouterError::Network {
            subkind: NetworkErrorSubkind::Timeout,
            provider: provider.into(),
            model: model.into(),
            message: "request exceeded its overall timeout".into(),
            admitted_fidelity: None,
            source: None,
        }
    }
    pub fn check(
        self,
        context: &RequestContext,
        provider: &str,
        model: &str,
    ) -> Result<(), RouterError> {
        if context.cancel.is_cancelled() {
            return Err(RouterError::Network {
                subkind: NetworkErrorSubkind::Abort,
                provider: provider.into(),
                model: model.into(),
                message: "request cancelled".into(),
                admitted_fidelity: None,
                source: None,
            });
        }
        if self.expired() {
            return Err(Self::error(provider, model));
        }
        Ok(())
    }
    pub fn wait<'a, T: 'a, E: From<RouterError> + 'a>(
        self,
        context: &'a RequestContext,
        provider: &'a str,
        model: &'a str,
        future: impl Future<Output = Result<T, E>> + 'a,
    ) -> impl Future<Output = Result<T, E>> + 'a {
        // Box before constructing the deadline future so nested execution
        // wrappers do not retain each other's full state inline.
        let future = Box::pin(future);
        async move {
            self.check(context, provider, model)?;
            let bounded = async {
                match self.0 {
                    Some(deadline) => tokio::time::timeout_at(deadline, future)
                        .await
                        .map_err(|_| Self::error(provider, model))?,
                    None => future.await,
                }
            };
            let result = tokio::select! {
                biased;
                // Let a ready transport acknowledge cancellation; the post-check
                // still gives caller cancellation precedence over every result.
                result = bounded => result,
                _ = context.cancel.cancelled() => {
                    return Err(self.check(context, provider, model).expect_err("cancelled request").into());
                }
            };
            // A ready future may finish synchronous work after the timer's deadline.
            // Preserve an original failure; only an on-time success can be returned.
            if context.cancel.is_cancelled() || result.is_ok() {
                self.check(context, provider, model)?;
            }
            result
        }
    }
    pub fn stream<T, E, F>(
        context: RequestContext,
        provider: String,
        model: String,
        create: F,
    ) -> Pin<Box<dyn Stream<Item = Result<T, E>> + Send>>
    where
        T: Send + 'static,
        E: From<RouterError> + Send + 'static,
        F: FnOnce(Self) -> Pin<Box<dyn Stream<Item = Result<T, E>> + Send>> + Send + 'static,
    {
        Box::pin(async_stream::stream! {
            let deadline=Self::new(&context);
            let mut stream=create(deadline);
            loop {
                match deadline.wait(&context,&provider,&model,async{stream.next().await.transpose()}).await {
                    Ok(Some(event)) => yield Ok(event),
                    Ok(None) => break,
                    Err(error) => {
                        // Release native bodies, attempt guards, and continuation
                        // reservations even when the caller retains the failed stream.
                        drop(stream);
                        yield Err(error);
                        break;
                    }
                }
            }
        })
    }
}
