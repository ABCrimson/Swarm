//! The words of a block that still streams.
//!
//! The log gets a block whole, when the provider says that it is complete, and
//! never the deltas before it. A turn can end first: somebody stops it, the
//! provider dies, the app closes. Then the words on the screen are nowhere
//! else, so each adapter keeps them here and writes them as the block they
//! would have become, marked [`AgentBlockPayload::partial`], before the turn's
//! settle.

use uuid::Uuid;

use super::adapter::TurnId;
use crate::events::{AgentBlockPayload, SwarmEvent};
use crate::redact::{head, redact};

/// Most bytes of streamed words a session keeps for the blocks that are not
/// complete, all of them together. What comes after is on the screen only.
pub(super) const UNFINISHED_MAX_BYTES: usize = 1024 * 1024;

/// The longest run of characters at the bound that can be the start of a token.
const TOKEN_MAX_BYTES: usize = 4096;

/// `text`, which the bound cut, without the unbroken run at its end: the bound
/// may have fallen into a token, and the redactor does not know a part of one.
fn without_cut_token(text: &str) -> &str {
    let whole =
        text.trim_end_matches(|c: char| c.is_ascii_graphic() && !r#""'`,;()[]{}<>"#.contains(c));
    if text.len() - whole.len() <= TOKEN_MAX_BYTES {
        whole
    } else {
        text
    }
}

/// What one block has streamed so far.
#[derive(Debug)]
pub(super) struct Unfinished {
    block_index: u32,
    /// The block's kind, which is also the key of its words in the content.
    kind: &'static str,
    text: String,
    /// A delta did not fit, so nothing after it is kept: the words have no gap.
    full: bool,
}

impl Unfinished {
    /// `None` for a kind that has no words, such as a tool's input.
    pub(super) fn new(block_index: u32, kind: &str) -> Option<Self> {
        let kind = match kind {
            "text" => "text",
            "thinking" => "thinking",
            _ => return None,
        };
        Some(Self {
            block_index,
            kind,
            text: String::new(),
            full: false,
        })
    }

    pub(super) fn kind(&self) -> &'static str {
        self.kind
    }

    pub(super) fn text(&self) -> &str {
        &self.text
    }

    /// Adds `more`, or as much of it as fits in `room` bytes.
    pub(super) fn push(&mut self, more: &str, room: usize) {
        if self.full {
            return;
        }
        let (fits, cut) = head(more, room);
        self.text.push_str(fits);
        self.full = cut;
    }

    /// The block the words are written as, `None` for a blank one. They pass
    /// the redactor as a whole: a token arrives in several deltas.
    pub(super) fn into_block(self, worker_id: Uuid, turn_id: TurnId) -> Option<SwarmEvent> {
        let words = if self.full {
            without_cut_token(&self.text)
        } else {
            &self.text
        };
        if words.trim().is_empty() {
            return None;
        }
        Some(SwarmEvent::AgentBlock(AgentBlockPayload {
            worker_id,
            turn_id,
            block_index: self.block_index,
            kind: self.kind.to_owned(),
            content: serde_json::json!({ self.kind: redact(words) }),
            partial: Some(true),
        }))
    }
}
