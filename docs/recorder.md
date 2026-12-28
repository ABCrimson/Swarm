# The Flight Recorder

> What the Recorder can and cannot know from the event log, and the traps in drawing it.

---

The Recorder page (`src/pages/Recorder.tsx`) draws the persisted event log as one strip of time with a
lane per worker, which the screen calls a thread. It is read-only: it calls `events_since`, listens to live
events, and sends no command that changes anything.

| Where | What it owns |
| --- | --- |
| `src/lib/recorder/` | Everything that decides: the feed, the fold, the answers read from the fold, the strip's scale, layout, words and playhead (`Deck`). No React. Only `paint.ts`, `deck.ts` and `absence.ts` touch the browser. |
| `src/components/recorder/` | What is on screen: two canvases, the DOM over them, and `recorder.css`. |
| `src/pages/Recorder.tsx` | The wiring to the worker store and navigation, and nothing else. |

## What The Log Does Not Say

The fold (`recording.ts`) works from these facts about the log. A change to an adapter's events can break
one of them without breaking a type. One log holds rows of several builds, so a rule for 0.14.1 and older
still applies to the old rows of a log that newer ones follow. A recorded word is never overruled by an
inferred one.

- **A CLI turn of 0.14.1 or older has no start event.** Its start is its settlement less `durationMs`; while it
  runs, only its first event is known. Since then `agent_turn_dispatched` is its start, whatever `durationMs`
  says (`startKnown`). A turn that Codex runs by itself has a start and a settlement as well, which name no
  message; one that was steered into it adds a second start, and the settlement ends both.
- **A message is not a turn.** `agent_turn_requested` is on disk before the message is queued, and
  `agent_turn_settled` with its `requestId` ends it whether or not a turn began. Without any other row of a turn, a
  settlement that tells of no work (an error with no cost, number of turns or duration) is the message's end
  (`unsent`), unless the start may lie in a part that is not loaded. Any other settlement is its turn's. The row
  holds the message's text, redacted and cut at 256 KiB; a row written before the log kept it has none, and there
  the details say "Not Recorded".
- **An answer can be cut.** An `agent_block` with `partial` holds what the agent had written when its turn ended,
  or when Codex went on to another item under the same id.
  Text is among the turn's words (`said`, with the same mark), and the details call it "Cut Off". Thinking, cut or
  whole, is not among them.
- **A crash of Swarm leaves a message without an ending,** and nothing writes it later. The fold calls a message
  `waiting` only until its worker or its agent is gone, its agent begins a later one, or a part of the log that
  may hold its end could not be read; then it is `lost`. A crash that recorded no exit leaves it `waiting` in
  the fold, so ask whether the worker is still there before calling it that.
- **A webview chat turn has a start and no end.** It reaches as far as the last event that cites it as its
  cause.
- **A log of 0.14.1 or older does not record how a permission request ended.** The result of the tool call it
  held up is the first sign of an answer, and the end of its turn gives it up. Since then
  `agent_permission_resolved` ends each one and says who or what did (`PermissionRequest.by`). A Claude Code
  request past its deadline is not waiting, because the adapter denies it then (`expiresAtMs`, or ten minutes
  where the row has none: `PERMISSION_DECISION_TIMEOUT`), unless a chat still holds it open.
- **A Codex sub-agent leaves only its permission requests and their endings.** The adapter drops the items and
  turns of other threads and passes their approval requests on, so such a request names a turn that no other
  event names (`agent/codex/reader.rs`). It must not open a turn in the fold, or the worker reads as waiting for
  good. Its own `agent_permission_resolved` ends it. In a log of 0.14.1 or older it waits until the worker's own
  thread reports the sub-agent as over (`collabAgentToolCall`, `subAgentActivity`) or is gone itself, and when a
  turn of the worker ends first, nothing there tells whether the sub-agent still waits: the request stops
  counting as waiting and stays among the needs as "No Answer Is Recorded" until the worker's next turn. Until
  the sub-agent is reported as over, the request is answered in this window's chat or the worker is gone, the
  brief says no more than "Nothing Is Known To Be Waiting On You", and the counts "None Known"
  (`SwarmAt.unanswered`).
- **A crash records nothing.** A worker unheard for 15 minutes in the middle of a turn is drawn as silent,
  not as working or failed. A worker runs one turn at a time, one that Codex runs by itself included, so a turn
  still open when its next one begins has lost its end (`lost`): it is neither silent nor running, and its
  requests wait no more.
- **The log cannot say which workers exist now.** The page passes the ids of the worker store as `live`,
  and `null` until the backend's list has arrived. With `null` every request without a recorded end
  counts as waiting, so one left behind by a crash can be announced until the list is in; with the list, a
  request of a worker that is gone stops waiting once that worker counts as silent. The fold, which does not
  know `live`, makes no silent mark for a turn that such a request held, so `needs` names it.
- **The log does not hold everything a chat asks.** A webview chat's approvals are never recorded, and in a log
  of 0.14.1 or older a Codex sub-agent's request stops counting as waiting when its worker's turn ends. The page
  passes the workers behind the shell's Needs Approval marks (`useWaitingWorkers`) as `asking`. One that does
  not wait in the log is named as asking in its chat, and at the present, never at a playhead in the past, it
  counts as waiting (`swarmAt`).
- **The chat can know of an answer that the log does not say.** A daemon of 0.14.1 or older records none: an
  approved command can run for an hour before its result is recorded, and the result of a sub-agent's never is.
  A request whose own end is recorded is left as the log has it. For any other the page passes what became of it
  in this window's chats (`AgentTranscript.asks`), and `answered` ends the wait there, and counts the silence of
  its turn from there. That holds for a playhead in the past too, and after the result: ask `waitedUntil` when a
  wait ended, because `end` is when its result came, or, for a sub-agent's request that outlived its worker's
  turn (`outlived`), when that turn ended, which says nothing of the wait. It also keeps a Claude Code request
  that is open in the chat waiting past its deadline while no denial is recorded: the adapter's timer can stand
  still while the machine sleeps (macOS, Linux). With such a daemon an answer given in another window, or before
  a reload, is not known here.
- **The shell's marks and the Recorder can still differ.** After a reload the chat has the open questions back,
  from the server's session list, but not the rows before them, and a question closed before the reload is only
  in the log. And with a daemon of 0.14.1 or older, a Claude Code request that ran out of time counts in the
  chat until its turn settles or a newer session list leaves it out, but not here (`ranOut`): a chat that has it
  from the session list asks the server again past its deadline, and then shows it as No Longer Open. That
  daemon never records the denial of a Claude Code sub-agent's request, so that one goes on counting here too,
  as asking in its chat, for as long as the chat counts it. The button "Open" with a thread's name leads to that
  thread; in the classic view it opens the worker, and its chat only when the chat holds the request.
- **A shell that exits does not end the worker's agent session.** `worker_state: error` says only that the
  worker's terminal is gone. An agent's turns and requests go on after it, until `agent_session_exited` or
  `worker_killed`. The exit can also come first: a shell can die while its agent is still starting, and the
  agent's start can lie before what is loaded. So the agent's next event takes a recorded exit back
  (`LaneDraft.runs`), and the worker has ended with the second of the two exits, whichever that is.
- **The adapters record one cause: the message.** Every event of a CLI turn names its `agent_turn_requested`
  in `causeSeq` (rows of 0.14.1 and older name none), which does not say what led to what inside the turn. So
  a link in the details, or in Why beside a [thread](threads.md#the-panel), is either the log's own `causeSeq` or a
  join on an id both events carry (tool call, turn, ship), and it always says which. An inferred link must never be drawn like a recorded one. Several
  calls of a turn can share an id, so the rules for joining by one stand in two functions of `payload.ts`: `openCall` for
  a result, and `namedCall` for a question or a refusal. Where a call comes after its question or is not loaded, `#adopt`
  and `#askedUnloaded` in the fold, `calledSo` in `evidence.ts` and `callOfResult` in the store apply them. Where the
  tie of a question to one patch is a guess, `asksOf` in `evidence.ts` says so of each that it may be about, for the
  whole log and for the swarm at an instant (`as-of.ts`) alike.
  They say what became of a call, and never what a question asks for: that is in its own `input`, the patch included.
  Everything after them goes by the call's seq (`PermissionRequest.callSeq`, `callAt`).
- **Codex reports no price,** and its token usage is a running total over the thread. Take the last value;
  never sum it.
- **The model can change inside a session.** `agent_model_changed` moves one turn (a Codex reroute) or every
  later one (Claude Code's refusal fallback). Ask `modelAt` for the model at a moment; the session's start only
  names the first.
- **An unknown event type is a plain mark.** The log holds rows from other builds, so `payload.ts` reads a
  field as what it is found to be. A missing one is `null`, never an exception.

## Reading The Log

- `events_since` reads only forward and at most 5,000 rows, and seqs are shared with telemetry that is never
  persisted. "The newest 5,000" therefore has to be searched for (`RecorderFeed`): the density of one
  stretch of seqs says how far back to reach for the next. The page opens on those and loads earlier ones
  on request.
- **No command counts events,** so the button says "Load Up To 5,000 Earlier Events" and not how many there
  are.
- **A hole in the seqs is not missing history.** Only a read that failed is, and the strip shows that stretch
  as "Not Loaded". Drawing it as quiet would claim that nothing happened.
- **A read that failed is tried again after 1, 2, 4, 8, 16 and 32 seconds,** however many jumps are heard
  meanwhile, and after that once a minute at most and only when a jump is heard. It is tried at once, and with
  short pauses again, when the stream attaches anew and by "Read It Again". One read answers for all that is
  missing, and what it brings goes to its place (`LogFold.mend`). Until then what is loaded stays, with its tear.
- The live subscription and the event bus's cursor are taken in the same tick: what the cursor covers is
  read from the log, everything after it arrives live.
- The feed starts with the first visit and follows the log until the app closes, so what is loaded grows with
  the live events; nothing is dropped from it.
- **Sums and names come from what is loaded.** While earlier events are not, the brief and the totals say from
  when they count, whether or not it is known when the person left, and a worker whose spawn is among them
  gets its name from the `names` prop.
- **No sentence speaks for what is not loaded.** `Recording.earlier` says that the log goes further back, and
  `Recording.tears` where a read failed; a gap that no later event closes yet ends in a tear with an infinite
  `toSeq`. A count, a total or an empty state goes through them before it says "nothing", "nobody" or "all"
  (`SwarmAt.unread`, `calmWords`, `countWords`, `partlyLoaded`). A worker heard of after a gap has not thereby
  answered what its sub-agents or parallel calls asked in it (`mayAskInGap`). A price is named only where a turn
  gave one. `claims.test.ts` and `Brief.test.tsx` hold the sentences against a log loaded in part, one with a
  gap, an absence outside the loaded part, and agents that died in each order. A new sentence needs its rows
  there.
- A stretch of more than five minutes in which no worker recorded anything folds, with its length on the
  crease. Pixels are therefore not proportional to time across a fold. Go through `Scale`, never through a
  factor.
- `Recording`'s types are the seam for the server-side projection of [0.15.0](roadmap.md#0150-thread-shell-and-durable-spine):
  code that reads only them, and not the log, survives it.

## When You Were Away

The strip opens on the stretch since the window was last in view. That is one `localStorage` key,
`swarm.recorder.absence`, per browser, because the write has to be done when the handler returns.

No event reliably announces that the person left. A desktop window that closes fires no `pagehide`, sleep
fires nothing, and on Windows a minimized window still counts as `visible`: wry does not tell WebView2 about
it, and the page keeps running at full rate. So the time is also noted every 30 seconds while the window is
in view, a window parked at Windows' minimized position counts as out of view, and a gap of five minutes or
more is an absence. Do not reduce this to `visibilitychange`.

## Drawing

- The lower canvas is drawn again only when the view changes, never when the playhead moves. The playhead,
  the veil and the grip are elements that move by `transform`. The upper canvas holds the selection and its
  chain.
- **The ruler's height follows from the view, never from the playhead** (`rulerOf`). The grip has a row of its
  own above the folds' tabs; a tab that made way for it in the same row would have to move under a drag.
- While dragging, the lane headers follow on every frame, and what stands under the strip at most every
  60 ms (`desk` in `DeckState`). A component picks its pace through `useSwarmAt`.
- **The stage is cut off by its box, not by `clip-path`.** A `clip-path` inside a group that has `opacity`
  leaves the whole group blank in WebKit.
- Canvas text is drawn in a fallback font until the fonts are in, and canvas colours do not follow a theme.
  `useInk` reads both again; a colour read once at mount goes stale. Under reduced motion every element has a
  transition of 0.01 ms (`animations.css`), so a probe that reads several colours has to turn its own off, or each
  read returns the colour before it.
- **Shape carries the meaning, colour repeats it.** With protanopia the failed and the interrupted colour
  look alike, so a new mark needs its own glyph in `src/lib/recorder/marks.ts`, not only a new token.
- **A turn that the provider's limit ended did not fail.** Its mark is an hourglass in the colour of what
  waits, because time mends it. `isLimit` in `src/lib/thread/status.ts` decides it, for the thread and the list too.
- **By night the strip is a sheet a little lighter than the page and its folds are cut by shadow; by day it is
  paper.** Every ink of it has a value for each (`--color-strip*` and the marks' in `tokens.css`), and its words and
  marks are measured on both grounds of the strip in both themes (`tokens.browser.test.tsx`).

## Mounting It Elsewhere

`Recorder` (`src/components/recorder/Recorder.tsx`) measures its own box, so it works beside something else.
Under 640 pixels of its own width it is `slim`: no gutter, a dock at the foot, a page that scrolls. It is so,
too, wherever the window has one column (`oneColumnAtom`), because what a finger presses needs 44 pixels and
lanes that share a height are too low for that. In a recorder of 800 pixels and more the lanes are at least 24
high, the least a pointer needs, for up to seven tenths of its height; in a lower one they share what there is, down
to 14, and the List has the same marks in higher rows.
From 880 on there are three columns under the strip; below 1000 the last one gives width to the middle one, and
below 1180 the buttons of the details stand under their title.
`workers` narrows it to some workers, `names` names those whose spawn is not loaded, `asking` and `asks` bring
what the chats know, and `source` gives it another log. Its box needs a height: the container is sized by its parent, not by its content.

What is pressed can take itself off the page (a row that selects, a stretch that opens). `Recorder` then gives
the focus to the details or to the strip, because on `document.body` the strip's keys are dead.

## Measuring It

A drag across the strip at 1440 x 900, with a 50,000-event log of ten nights, measured on 2026-12-25 on an
Intel Core Ultra 9 290HX Plus while other work kept every core busy:

| Engine | Loaded | p99 frame | Frames over 50 ms |
| --- | --- | --- | --- |
| Chromium | Newest 5,000 | 16.8 ms | None |
| Chromium | All 50,000 | 16.8 ms | Five in 2 of 15 sessions of six drags each, the longest 150 ms; cause not found |
| WebKit in a 4-core Linux container, no GPU | Newest 5,000 | 81 to 173 ms; 29 to 33 ms while the machine was quiet | A fifth to three fifths on the busy machine |

After those drags and a garbage collection the JavaScript heap holds 13 MB with 5,000 events and 25 MB with
50,000 (Chromium).

- **WebKit's long frames are paint, not script.** Layout takes about 1 ms a frame. When text changes, WebKit
  without a GPU also redoes the `backdrop-filter` of the classic view's `glass-panel` surfaces. Nine plain lines
  of changing text in the same shell, with the Recorder removed, had a p99 of 59 to 152 ms on the busy machine,
  and 36 to 49 ms without the filter; the Recorder without the filter had 52 to 98 ms, the rest being its own
  text. How much of this a WKWebView or WebKitGTK window with a GPU shows is not measured.
- **Never measure frames under Playwright's fake clock.** `page.clock` replaces `requestAnimationFrame` with
  timers and reported 170 ms frames in WebKit that do not exist. Move the fixture's times to the present
  instead.
- Measure a bare page with one moving line in the same session. On a busy machine WebKit misses frames on
  that page too.
