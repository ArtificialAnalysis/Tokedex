//! The chat runner — direct port of `internal/run-call.ts`.
//!
//! Walks routes in order (built-in failover). Retries happen WITHIN a route on
//! retryable errors and consume the per-call attempt budget
//! (`policy.max_attempts`, total across the call); a non-retryable error advances
//! to the next route WITHOUT consuming the budget.
//!
//! Throw shape (faithful to the TS):
//! * single route + non-retryable → the typed error;
//! * single route + retryable budget exhaustion → that route's last typed error;
//! * multiple routes all exhausted via non-retryable → `AllRoutesFailed { attempts }`;
//! * multiple routes but only the first tried (budget exhausted before failover)
//!   → that route's typed error (no failover to summarize).
//!
//! The **"seed each next iteration from `initial_request`, not the prepared
//! request"** invariant is ported exactly: re-running `on_pre_submit` on its own
//! prior output would let a mutating hook compound across retries/failover.

use std::panic::{AssertUnwindSafe, catch_unwind};

use crate::chat::ChatCallOptions;
use crate::errors::is_retryable;
use crate::errors::{AttemptData, NetworkErrorSubkind, RouterError};
use crate::hooks::{
    OnErrorDecision, RetryAttemptEvent, run_completion_chain, run_pre_submit_chain,
};
use crate::observers::{LifecycleEvent, fanout_observers};
use crate::provider::RequestContext;
use crate::request_deadline::RequestDeadline;
use crate::retry::{backoff_for_attempt, thread_rng_unit};
use crate::router::TokedexRouter;
use crate::sinks::{RequestStartEvent, safe_sink_invoke, summarize_request};
use crate::types::{ChatRequest, ChatResponse};

use super::runner_shared::{
    CtxArgs, SinkProjectionCtx, ctx_for, default_sleep_fn, describe_error, emit_lifecycle,
    generate_request_id, lifecycle_base, now_iso8601, route_position, route_ref,
};

/// Run a chat call through the router's failover/retry pipeline.
///
/// # Errors
/// Returns the typed [`RouterError`] (or `AllRoutesFailed`) per the throw-shape
/// rules documented on this module.
pub async fn run_call(
    router: &TokedexRouter,
    initial_request: ChatRequest,
    opts: ChatCallOptions,
) -> Result<ChatResponse, RouterError> {
    let context = RequestContext {
        timeout: opts.timeout,
        cancel: opts.cancel.clone().unwrap_or_default(),
        ..Default::default()
    };
    let deadline = RequestDeadline::new(&context);
    let model = initial_request.model.clone();
    deadline
        .wait(
            &context,
            "router",
            &model,
            run_call_with_deadline(router, initial_request, opts, deadline),
        )
        .await
}
async fn run_call_with_deadline(
    router: &TokedexRouter,
    initial_request: ChatRequest,
    opts: ChatCallOptions,
    deadline: RequestDeadline,
) -> Result<ChatResponse, RouterError> {
    let request_id = opts
        .request_id_override
        .clone()
        .unwrap_or_else(generate_request_id);
    let cancel = opts.cancel.clone().unwrap_or_default();
    let sleep = opts.sleep.clone().unwrap_or_else(default_sleep_fn);
    let tags = opts.tags.as_deref();
    let policy = router.retries;

    let mut attempts: Vec<AttemptData> = Vec::new();
    let mut request = initial_request.clone();
    let mut attempt_number: u32 = 0;
    let mut route_index: usize = 0;
    let mut distinct_routes_attempted: u32 = 0;
    let mut last_attempted_route_index: Option<usize> = None;
    let mut last_error: Option<RouterError> = None;

    while route_index < router.routes.len() {
        let strategy_route = &router.routes[route_index];

        if last_attempted_route_index != Some(route_index) {
            distinct_routes_attempted += 1;
            last_attempted_route_index = Some(route_index);
        }

        // onRouteSelect: first non-None overrides the strategy pick.
        // Only clone the strategy route when no override wins (softens the
        // unconditional double-clone of the common path).
        let mut override_route = None;
        {
            let strat_ctx = ctx_for(&CtxArgs {
                route: strategy_route,
                // The strategy route is definitively at `route_index` (identity
                // search would misfire when two routes are identical).
                route_index: Some(route_index),
                attempt: attempt_number,
                cancel: &cancel,
                request_id: &request_id,
                tags,
            });
            for hook in &router.hooks {
                if let Some(picked) = hook
                    .on_route_select(&router.routes, &request, &strat_ctx)
                    .await?
                {
                    override_route = Some(picked);
                    break;
                }
            }
        }
        // After an override, `ctx.route_index` must reflect the SELECTED route:
        // its configured position, or `None` if the hook fabricated it.
        let (route, selected_route_index) = match override_route {
            Some(picked) => {
                let idx = route_position(&router.routes, &picked);
                (picked, idx)
            }
            None => (strategy_route.clone(), Some(route_index)),
        };
        let args = CtxArgs {
            route: &route,
            route_index: selected_route_index,
            attempt: attempt_number,
            cancel: &cancel,
            request_id: &request_id,
            tags,
        };
        let ctx = ctx_for(&args);

        fanout_observers(
            &router.observers,
            &LifecycleEvent::RouteSelect {
                base: lifecycle_base(&args),
                route: route.clone(),
            },
        );

        let started_at_iso = now_iso8601();
        let started_instant = std::time::Instant::now();

        // Overlay route.model BEFORE onPreSubmit (failover may have moved us to
        // a route whose model differs from the user's request).
        let mut base_for_route = request.clone();
        base_for_route.model = route.model.clone();

        // onPreSubmit re-runs per iteration; errors propagate.
        let prepared_request = run_pre_submit_chain(&router.hooks, base_for_route, &ctx).await?;

        fanout_observers(
            &router.observers,
            &LifecycleEvent::PreSubmit {
                base: lifecycle_base(&args),
                request: prepared_request.clone(),
            },
        );

        // onCacheLookup: first non-None short-circuits (cache hit).
        let mut cached: Option<ChatResponse> = None;
        for hook in &router.hooks {
            if let Some(hit) = hook.on_cache_lookup(&prepared_request, &ctx).await? {
                cached = Some(hit);
                break;
            }
        }
        if let Some(cached) = cached {
            emit_lifecycle(
                router,
                LifecycleEvent::CacheLookup {
                    base: lifecycle_base(&args),
                    response: cached.clone(),
                },
                SinkProjectionCtx {
                    route: &route,
                    request_model: &prepared_request.model,
                },
            )
            .await;
            return Ok(cached);
        }

        let request_model = prepared_request.model.clone();
        {
            let start_ev = RequestStartEvent {
                request_id: request_id.clone(),
                provider: route.provider.name().to_string(),
                model: request_model.clone(),
                started_at: started_at_iso.clone(),
                route_tags: route.tags.clone(),
                request_summary: summarize_request(&prepared_request),
            };
            let start_ev = &start_ev;
            safe_sink_invoke(&router.sinks, |s| async move {
                s.on_request_start(start_ev).await
            })
            .await;
        }

        let ctx_req = RequestContext {
            prompt_cache_scope: opts.prompt_cache_scope.clone(),
            fidelity: opts.fidelity,
            admit_fidelity: opts.admit_fidelity.clone(),
            on_fidelity_decision: opts.on_fidelity_decision.clone(),
            cancel: cancel.clone(),
            timeout: opts.timeout,
        };
        let ctx_req = deadline.context(&ctx_req);
        let result = deadline
            .wait(
                &ctx_req,
                route.provider.name(),
                &request_model,
                route
                    .provider
                    .chat(prepared_request.clone(), ctx_req.clone()),
            )
            .await;
        let duration_ms = u64::try_from(started_instant.elapsed().as_millis()).unwrap_or(u64::MAX);

        let err = match result {
            Ok(response) => {
                let final_response = run_completion_chain(&router.hooks, response, &ctx).await?;
                deadline.check(&ctx_req, route.provider.name(), &request_model)?;
                emit_lifecycle(
                    router,
                    LifecycleEvent::Completion {
                        base: lifecycle_base(&args),
                        response: final_response.clone(),
                        duration_ms,
                    },
                    SinkProjectionCtx {
                        route: &route,
                        request_model: &request_model,
                    },
                )
                .await;
                return Ok(final_response);
            }
            Err(err) => err,
        };

        let data = err.to_data();
        attempts.push(AttemptData {
            route: route_ref(&route, &request_model),
            error: data.clone(),
            duration_ms: duration_ms as f64,
            started_at: started_at_iso.clone(),
        });
        emit_lifecycle(
            router,
            LifecycleEvent::Error {
                base: lifecycle_base(&args),
                error: data,
                duration_ms,
            },
            SinkProjectionCtx {
                route: &route,
                request_model: &request_model,
            },
        )
        .await;

        if deadline.expired()
            || err.is_fidelity_admission_veto()
            || crate::schema_failure::is_error(&err)
            || matches!(
                err,
                RouterError::DocumentInput(_)
                    | RouterError::Provider {
                        invalid_response: true,
                        ..
                    }
                    | RouterError::Network {
                        subkind: crate::errors::NetworkErrorSubkind::Abort,
                        ..
                    }
            )
        {
            return Err(err.into_fidelity_admission_error());
        }
        // onError: first non-None decision wins.
        let mut decision: Option<OnErrorDecision> = None;
        for hook in &router.hooks {
            if let Some(d) = hook.on_error(&err, &prepared_request, &ctx).await? {
                decision = Some(d);
                break;
            }
        }
        if let Some(decision) = decision {
            match decision {
                // Skip onCompletion — the hook owns the response.
                OnErrorDecision::Respond(resp) => return Ok(*resp),
                OnErrorDecision::Retry { request: new_req } => {
                    // Fall back to initial_request (not prepared) — same
                    // once-per-iteration invariant as the retry/failover seed.
                    request = new_req.map_or_else(|| initial_request.clone(), |b| *b);
                    attempt_number += 1;
                    if attempt_number >= policy.max_attempts {
                        return Err(err);
                    }
                    continue;
                }
            }
        }

        if is_retryable(&err) {
            if attempt_number + 1 >= policy.max_attempts {
                // Budget exhausted on this route — single-route throw, no failover.
                return Err(err);
            }
            let backoff_ms = backoff_for_attempt(&policy, attempt_number, &err, thread_rng_unit());
            attempt_number += 1;

            // onRetryAttempt hooks (sync, fire-and-forget; panics suppressed).
            {
                let event = RetryAttemptEvent {
                    request_id: &request_id,
                    route: &route,
                    attempt: attempt_number,
                    error: &err,
                    backoff_ms,
                };
                for hook in &router.hooks {
                    if catch_unwind(AssertUnwindSafe(|| hook.on_retry_attempt(&event, &ctx)))
                        .is_err()
                    {
                        tracing::warn!(target: "tokedex", "[tokedex] onRetryAttempt hook threw — suppressed");
                    }
                }
            }

            emit_lifecycle(
                router,
                LifecycleEvent::RetryAttempt {
                    base: lifecycle_base(&CtxArgs {
                        route: &route,
                        route_index: selected_route_index,
                        attempt: attempt_number,
                        cancel: &cancel,
                        request_id: &request_id,
                        tags,
                    }),
                    error: err.to_data(),
                    backoff_ms,
                },
                SinkProjectionCtx {
                    route: &route,
                    request_model: &request_model,
                },
            )
            .await;

            // Backoff sleep racing cancellation → typed Network { Abort }.
            if sleep(backoff_ms, cancel.clone()).await.is_err() {
                return Err(RouterError::Network {
                    admitted_fidelity: None,

                    subkind: NetworkErrorSubkind::Abort,
                    provider: route.provider.name().to_string(),
                    model: request_model.clone(),
                    message: "aborted during retry backoff".to_string(),
                    source: None,
                });
            }
            // Re-seed from initial_request (NOT prepared) — onPreSubmit once/attempt.
            request = initial_request.clone();
            continue; // same route
        }

        // Non-retryable: failover to the next route (no budget consumed).
        last_error = Some(err);
        route_index += 1;
        request = initial_request.clone(); // re-seed (onPreSubmit once/route)
    }

    // Loop exited naturally — every route attempted and failed non-retryably.
    let last = last_error.expect("routes.len() > 0 guarantees at least one attempt");
    if distinct_routes_attempted > 1 {
        let message = format!(
            "All {distinct_routes_attempted} routes failed; last error: {}",
            describe_error(&last.to_data())
        );
        return Err(RouterError::AllRoutesFailed { attempts, message });
    }
    Err(last)
}
