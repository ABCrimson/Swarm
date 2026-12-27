//! `events_since`: a page of persisted events, in the live envelope's
//! shape. `swarmd` replays history to a reconnecting client through the
//! same [`EventLog::events_since`] read directly (replay belongs to the
//! connection, not to one `rpc`); this handler serves one-off backfills.
//! `worker_events`: one worker's persisted events, newest page first, for a
//! thread that began before what a client has loaded.
//! `startup_notices`: what the runtime found wrong before any client was
//! connected.

use serde::Deserialize;
use serde_json::Value;

use super::Ctx;
use crate::orchestration::log::PAGE_BYTES;
use crate::orchestration::{EventLog, StoredEvent, WorkerEventsPage};

/// Maximum events returned per call. Callers page by repeating the call
/// with the last received seq until fewer than this arrive.
pub const PAGE_LIMIT: u32 = 5000;

/// A caller's requested page size, capped at [`PAGE_LIMIT`] (and
/// [`PAGE_LIMIT`] when absent).
fn clamp_limit(limit: Option<u32>) -> u32 {
    limit.map_or(PAGE_LIMIT, |l| l.min(PAGE_LIMIT))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsSinceArgs {
    after_seq: u64,
    #[serde(default)]
    limit: Option<u32>,
}

/// The persisted events after `afterSeq`, oldest first, at most
/// `limit` (capped at [`PAGE_LIMIT`]).
///
/// An engine with no database file (an in-memory test engine) has no
/// history, so the page is empty. A configured file that is missing is
/// an error, not an empty page: [`crate::runtime::Runtime::start`]
/// creates it before any handler can run, so its absence is a bug.
pub async fn events_since(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let EventsSinceArgs { after_seq, limit } = super::parse_args(args)?;
    let Some(path) = ctx.engine.db_path().map(std::path::Path::to_path_buf) else {
        return super::ok_value(&Vec::<StoredEvent>::new());
    };
    let limit = clamp_limit(limit);

    let events = tokio::task::spawn_blocking(move || {
        EventLog::open_readonly(&path)?.events_since(after_seq, limit)
    })
    .await
    .map_err(|e| Value::String(e.to_string()))?
    .map_err(|e| Value::String(e.to_string()))?;

    super::ok_value(&events)
}

/// Event types one `worker_events` call may name.
const MAX_TYPES: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerEventsArgs {
    worker_id: String,
    #[serde(default)]
    before_seq: Option<u64>,
    #[serde(default)]
    after_seq: Option<u64>,
    #[serde(default)]
    types: Option<Vec<String>>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    max_bytes: Option<usize>,
}

/// The newest page of one worker's persisted events before `beforeSeq` and after
/// `afterSeq` ([`EventLog::worker_events_page`]): at most `limit` rows (capped at
/// [`PAGE_LIMIT`]) and `maxBytes` of payload (capped at [`PAGE_BYTES`]), and at
/// least one event, if there is one, unless the time ran out first. An id the
/// log does not know has only empty pages; the last one has nothing before it.
pub async fn worker_events(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerEventsArgs {
        worker_id,
        before_seq,
        after_seq,
        types,
        limit,
        max_bytes,
    } = super::parse_args(args)?;
    let worker = super::parse_uuid(&worker_id).map_err(Value::String)?;
    if types.as_ref().is_some_and(|types| types.len() > MAX_TYPES) {
        return Err(Value::String(format!(
            "Invalid Arguments: At Most {MAX_TYPES} Event Types"
        )));
    }
    let Some(path) = ctx.engine.db_path().map(std::path::Path::to_path_buf) else {
        return super::ok_value(&WorkerEventsPage {
            events: Vec::new(),
            next_before: None,
            as_of_seq: 0,
        });
    };
    let max_bytes = max_bytes.map_or(PAGE_BYTES, |bytes| bytes.min(PAGE_BYTES));
    let seqs = after_seq.map_or(0, |after| after.saturating_add(1))..before_seq.unwrap_or(u64::MAX);
    let read = move || {
        EventLog::open_readonly(&path)?.worker_events_page(
            worker,
            seqs,
            types.as_deref(),
            clamp_limit(limit),
            max_bytes,
        )
    };
    let page = super::read_in_place(&super::LOG_READS, super::LOG_PATIENCE, read)
        .await?
        .map_err(|e| Value::String(e.to_string()))?
        .map_err(|e| Value::String(e.to_string()))?;
    super::ok_value(&page)
}

/// Every [`crate::events::SystemLogPayload`] the runtime kept while it
/// started (see [`crate::runtime::StartupNotices`]), oldest first; the same
/// list on every call.
pub async fn startup_notices(ctx: Ctx, _args: Value) -> Result<Value, Value> {
    super::ok_value(&*ctx.startup_notices.lock())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::commands::test_support::runtime;
    use crate::events::{Provenance, SwarmEvent, WorkerKilledPayload};

    #[test]
    fn test_clamp_limit_caps_above_page_limit() {
        assert_eq!(clamp_limit(Some(u32::MAX)), PAGE_LIMIT);
    }

    #[test]
    fn test_clamp_limit_defaults_to_page_limit_when_absent() {
        assert_eq!(clamp_limit(None), PAGE_LIMIT);
    }

    #[test]
    fn test_clamp_limit_honors_a_small_caller_supplied_value() {
        assert_eq!(clamp_limit(Some(1)), 1);
    }

    /// The page starts strictly after `afterSeq` and honors `limit`.
    #[tokio::test]
    async fn test_events_since_pages_after_the_given_seq() {
        let (rt, _cleanup) = runtime("events-since");
        let mut seqs = Vec::new();
        for _ in 0..3 {
            let ack = rt.sink.emit_awaiting_seq(
                SwarmEvent::WorkerKilled(WorkerKilledPayload {
                    worker_id: Default::default(),
                }),
                Provenance::default(),
            );
            seqs.push(ack.await.unwrap());
        }
        rt.engine.flush().await.unwrap();

        let page = events_since(
            Ctx::from_runtime(&rt),
            json!({"afterSeq": seqs[0], "limit": 1}),
        )
        .await
        .unwrap();
        let page = page.as_array().unwrap();
        assert_eq!(page.len(), 1);
        let seq = page[0]["seq"].as_u64().unwrap();
        // Startup events can interleave.
        assert!(seq > seqs[0] && seq <= seqs[1], "{seq}");

        let (ctx, _dir, _events) = crate::commands::test_support::test_ctx();
        assert_eq!(
            events_since(ctx, json!({"afterSeq": 0})).await,
            Ok(json!([]))
        );
    }

    #[tokio::test]
    async fn test_worker_events_reads_one_worker_and_clamps_what_it_is_asked() {
        let (rt, _cleanup) = runtime("worker-events");
        let worker_id = uuid::Uuid::new_v4();
        for id in [worker_id, uuid::Uuid::new_v4(), worker_id] {
            rt.sink
                .emit_awaiting_seq(
                    SwarmEvent::WorkerKilled(WorkerKilledPayload { worker_id: id }),
                    Provenance::default(),
                )
                .await
                .unwrap();
        }
        rt.engine.flush().await.unwrap();
        let ask = |args| worker_events(Ctx::from_runtime(&rt), args);

        let page = ask(json!({ "workerId": worker_id })).await.unwrap();
        assert_eq!(page["events"].as_array().unwrap().len(), 2);
        assert_eq!(page["nextBefore"], Value::Null);
        assert!(page["asOfSeq"].as_u64().unwrap() >= page["events"][1]["seq"].as_u64().unwrap());

        // Zero rows and zero bytes still bring one event, or the reader would never get further.
        let least = ask(json!({ "workerId": worker_id, "limit": 0, "maxBytes": 0 }))
            .await
            .unwrap();
        assert_eq!(least["events"], json!([page["events"][1]]));
        assert_eq!(least["nextBefore"], page["events"][1]["seq"]);
        let rest = ask(json!({ "workerId": worker_id, "beforeSeq": least["nextBefore"], "limit": u32::MAX, "maxBytes": u64::MAX }))
            .await
            .unwrap();
        assert_eq!(rest["events"], json!([page["events"][0]]));
        let after = json!({ "workerId": worker_id, "afterSeq": page["events"][0]["seq"] });
        let newer = ask(after).await.unwrap();
        assert_eq!(newer["events"], json!([page["events"][1]]));
        assert_eq!(newer["nextBefore"], Value::Null);
    }

    #[tokio::test]
    async fn test_worker_events_refuses_what_it_cannot_read() {
        let (rt, _cleanup) = runtime("worker-events-args");
        let bad = worker_events(Ctx::from_runtime(&rt), json!({ "workerId": "nope" })).await;
        assert!(
            bad.unwrap_err()
                .as_str()
                .unwrap()
                .starts_with("Invalid UUID \"nope\"")
        );
        let types: Vec<String> = (0..65).map(|n| format!("t{n}")).collect();
        let many = worker_events(
            Ctx::from_runtime(&rt),
            json!({ "workerId": uuid::Uuid::new_v4(), "types": types }),
        )
        .await;
        assert_eq!(
            many,
            Err(json!("Invalid Arguments: At Most 64 Event Types"))
        );
    }

    #[tokio::test]
    async fn test_worker_events_of_an_engine_without_a_file_is_an_empty_last_page() {
        let (ctx, _dir, _events) = crate::commands::test_support::test_ctx();
        let page = worker_events(ctx, json!({ "workerId": uuid::Uuid::new_v4() })).await;
        assert_eq!(
            page,
            Ok(json!({ "events": [], "nextBefore": null, "asOfSeq": 0 }))
        );
    }
}
