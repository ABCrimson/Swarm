//! The Agent tool's `isolation` parameter: no tier lets a subagent make
//! its own worktree. `agent_worktree_isolation.mjs` plays a CLI that
//! applies the inline deny list to an Agent call with `isolation:
//! "worktree"` the way the documented `Tool(param:value)` rule syntax
//! does; the real CLI's decision for that rule needs a model turn and is
//! not measured here.

use serde_json::{Value, json};

use super::super::tier::{deny_list, inline_settings_json};
use super::{Harness, TIERS, send};
use crate::agent::adapter::AgentSpawnSpec;

/// The rule that refuses every Agent call carrying an `isolation` value.
const AGENT_ISOLATION_RULE: &str = "Agent(isolation:*)";

#[test]
fn every_tier_denies_agent_isolation() {
    for tier in TIERS {
        assert!(
            deny_list(tier).contains(&AGENT_ISOLATION_RULE),
            "{tier:?} denies {AGENT_ISOLATION_RULE}"
        );
        let settings: Value =
            serde_json::from_str(&inline_settings_json(tier, &[])).expect("inline settings");
        assert!(
            settings["permissions"]["deny"]
                .as_array()
                .is_some_and(|deny| deny.contains(&json!(AGENT_ISOLATION_RULE))),
            "{tier:?} passes the rule to the CLI"
        );
    }
}

/// An Agent call asking for a worktree is refused in every tier: the
/// denial is reported, and the turn never sees a worktree made.
#[tokio::test]
async fn a_subagent_worktree_is_refused_in_every_tier() {
    for tier in ["restricted", "standard", "write_enabled"] {
        let harness = Harness::new();
        let spec = AgentSpawnSpec {
            permission_mode: Some(tier.to_owned()),
            ..harness.spec()
        };
        let session = harness
            .try_spawn("agent_worktree_isolation.mjs", spec)
            .await
            .expect(tier);
        send(session.as_ref(), "start an isolated agent").await;
        harness.recorder.wait_for("agent_turn_settled", 1).await;
        session.shutdown().await.expect("shutdown");

        let results = harness.recorder.payloads("agent_tool_result");
        assert_eq!(results.len(), 1, "{tier}: {results:?}");
        assert_eq!(results[0]["isError"], true, "{tier}: {results:?}");
        assert!(
            !results[0]["content"]
                .to_string()
                .contains("Created worktree"),
            "{tier}: a worktree was made: {results:?}"
        );
        let reports = harness.recorder.payloads("agent_permission_request");
        assert_eq!(reports.len(), 1, "{tier}: {reports:?}");
        assert_eq!(reports[0]["tool"], "Agent", "{tier}");
        assert_eq!(reports[0]["suggestedDecision"], "deny", "{tier}");
        assert_eq!(reports[0]["input"]["isolation"], "worktree", "{tier}");
    }
}
