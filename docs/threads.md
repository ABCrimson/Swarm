# Threads

> What decides a thread's state, when a question may be answered, who sends what waits, and what the view must not claim.

---

Threads shows every worker as one thread: a rail with all of them, where a question can be answered under its row, and
the one that is open with its turns, its open question and a message box. It reads the same event log as [the
Recorder](recorder.md), whose list of what the log does not say holds here too.

| Where | What it owns |
| --- | --- |
| `src/lib/thread/` | Everything that decides: a thread's state, its turns, its receipts, what a question asks for, the words for money. No React, and only `hold.ts`, `places.ts`, `read-on.ts` and `start.ts` touch the browser. |
| `src/components/thread/`, `spine/`, `panel/`, `shell/`, `home/` | What is on screen: the open thread, its record and the panel beside it, the frame with its rail, what stands there while nothing is open, and the page that starts a thread. `shell.css`, `rail.css` and `spine.css` style them all. |
| `src/store/answers.ts` | The one place of this view that sends an answer to a provider. |
| `src/store/compose.ts` | Drafts, the queue of each thread, and the one way a message goes out (`sendNow`). |
| `src/store/beginnings.ts` | What a thread's own read told of its beginning. |
| `src/store/thread-facts.ts` | What a person did to a thread: its title, pinned, settled, snoozed, and how far it was read. |
| `src/store/places.ts`, `shell/FullView.tsx` | Which thread or page is open, and the seven pages beside the threads ([Two Frames](#two-frames)). `view.css` styles them, and the pages of the classic view. |

## One State For Each Thread

`threadStatus` (`status.ts`) returns the first of these that holds: a question that a person can answer; a turn that
runs here and is in no log yet, as working; the last turn failed or reached a limit; a turn that is open, as working,
waiting or silent; a message in the queue; a finished turn nobody has seen; stopped; ended; new or idle. `URGENCY` is
another order, the one that sorts the rail and gives a family its one mark: needs you, failed, limited, working,
waiting, queued, finished, silent, stopped, new, idle, ended. A new state needs a place in both.

- **`Worker.state` is never asked.** It is the state of the worker's shell. A shell can exit while its agent
  works on, and an agent can wait for an answer in a shell that calls itself running.
- **Nothing is called ended before `list_workers` has answered.** `alive` is `null` until then. It answers
  again after every daemon replay, and a worker it no longer names has ended.
- **Only the provider's words say that a limit was reached.** No event does, so `LIMIT_WORDS` reads the error
  text. A full context, a full disk and a busy server are other failures and must not match.
- **The live session is ahead of the log.** The recording lags behind it, and the log of an older build holds nothing of
  a turn before its first whole block. So `threadStatus` takes the turn of the session as `running`; without it a thread
  would say "Queued" while its answer is being written.
- **A clock never runs back, and claims no start that nobody knows.** A turn begins with its `agent_turn_dispatched`. In
  a log without that row its start is its first event, which is later than the first word this window heard: the earlier
  of the two stands, and without either the thread is "Working", with no time.
- **The queue holds the messages of every window** (`queueOf` in `threads.ts`): those that the log leaves waiting,
  what this window sent that the log does not hold yet, and what this browser still holds back (`withQueues` in
  `useThreads.ts`). A held queue is not counted, because nothing of it goes out by itself
  ([Who Sends What Waits](#who-sends-what-waits)).
- **A parent stands where its most urgent child puts it** (`family` in `threads.ts`). A start names the worker that made
  it, and only that makes a child. A child that was put away, or that is not heard of, counts for nothing, and one whose
  turn ended before its parent was put away does not bring the parent back. What a child asks is known also where a part
  of its parent's log is missing. A parent that needs you only for a child comes in behind whoever needs you as
  urgently, has a hollow mark with a dot in it, and is not counted among those who need you (`needing`): nobody can do
  anything there. A row that is on screen keeps its place (`railOrder`).
- **"Waiting" is said only of a parent whose open call names its children** (`waitedFor`), by id or by name, in a tool
  called `wait_for_workers` of any MCP server. Swarm has no such tool itself. Every other open call is work.
- **A turn that a person stopped is "Stopped", also when its process had to be ended for that.** `cancelled` on its
  settlement says so. Only without it is a process that ended in the middle of a turn a failure.
- **The state is said at the turn it speaks of,** which is not always the last one: a message that waits stands behind
  the turn that runs, and says "Queued" (`spokenOf` in `ThreadTile.tsx`).
- **An answer that was sent here closes its question at once.** `status.ts` takes it from `answeredHere`, because
  `agent_permission_resolved` comes a moment later, and from an older daemon never: there the thread would go on asking
  until the result of the held call is recorded, which can take an hour. An answer that came too late, to which the
  daemon replies `applied: false`, closes the question too, and decides nothing.
- **An answer whose reply was lost has neither gone out nor failed** (`mayHaveArrived`). The daemon finishes a command
  after its connection is gone, so the question stays, says "It May Have Gone Out Already" as the queue does, and takes
  no second answer. The row of the chat holds that doubt for both frames (`unknown` in `PermissionState`, read by
  `standingOf`). The log ends it with `agent_permission_resolved`, whoever answered and also when the time ran out. A
  list of the sessions that still names the question says that the answer never arrived, and it can be answered again;
  one that does not closes it, as after a daemon that was started anew. The list is read after every attach, and at
  once where the connection stands and only the reply is missing (`listAfterLoss`).

## When The Server Is Away

Only a page that `swarmd` serves has a connection to lose. The transport reports it on `swarm://link` (`LINK_CHANNEL`),
which Tauri never serves, so the desktop app draws none of this. `src/store/link.ts` holds what the frame says of it.

- **One line says it, in the head of the list,** and where one column hides the list in that of the thread, or of the
  panel over it (`ServerLine`). It stands under the name there, in 14 px that the head always has, and takes no press.
  Nothing may move when it comes or goes: a line that took a row's height would put the next row under a pointer that is
  about to press (`ThreadShell.browser.test.tsx`). So its words have to fit at 320 px, and what has no room is gone and
  not cut. Its box is a `role="status"` that stands before its words, so they are read out once, and they name the time
  of the last frame and never a count that runs.
- **A loss shorter than 2 s is not said** (`GRACE_MS`): the first attempts come after about half a second and a second.
  A dead link that nobody closed is noticed 5 to 10 s after its last frame (`IDLE_SILENCE_MS`), and until then the page
  still says what it said. A refused token is said at once, because no attempt mends it.
- **"The Server Is Back" comes with the end of the replay,** not with the socket: by then this window has what it
  missed. It stands for 5 s, or until the connection is lost again: then nothing is said until that loss is worth a word.
- **What only the server can know is said as it was last heard** (`lastHeard` and `heardKind` in `status.ts`). A turn
  that ran is "Last Heard ..., In The Middle Of This Turn", its row has the mark of a silent thread and a time in place
  of a length, its section is "Was Working", an automatic denial says for when it is set, and a queue "Waits. The Server
  Is Away". A step that ran is "Began" and not "Running", on its row and in the record beside it (`away` in `Over`).
- **Those are words and marks alone.** `threadStatus` does not know of the connection, so no row changes its place, and
  Stop and the answers work by the same rules as before. Only the queue tries nothing meanwhile
  ([Who Sends What Waits](#who-sends-what-waits)).
- **Words that streamed meanwhile are gone until their part is done,** because no log holds them. `breakStreams` marks
  each stream when the page attaches, and the next piece of it stands after "Words May Be Missing Here". Of several such
  places in one text the last alone says so, and the others are "…". A page that is
  opened in the middle of a turn says so above the first words it hears (`turnInSight`), until something of that turn
  that the log keeps shows that the next part began in sight. Which words are missing nobody can tell, so it says "May".
- **What an agent was writing when its server died is in no log.** The window that heard those words keeps them, and the
  turn says there and in every other window that they were not saved. After any other ending, a stop, a crash of the
  agent or an orderly end of the server, they are saved as a partial block.
- **A thread stays in the list and on the screen when the server that is back has nothing of it** (`keepLeavers` in
  `beginnings.ts`). A server that was started again runs none of its workers, and what the loaded log holds can begin
  after the thread's last event. Its row says that it ended, and no time, because nobody can say when. Its tile keeps
  its turns and its place, what was typed is there under "Not Sent", and the message box hands its focus to the transcript
  before it leaves (`useLeaveToTranscript`), or the rail would take it.
- **What could not be read meanwhile is read once more** when the stream attaches (`onAttached`): the list of the
  sessions, what a person did to the threads, the part of the shared log that a read failed for
  ([Reading The Log](recorder.md#reading-the-log)), and on New Thread the agent's program and the folder.

## When A Question May Be Answered

An answer runs a command, and the buttons of a new question can appear under a pointer that is already on its way
down. So every answer of this view goes through one gate, `useAnswerGate`, which the card in the thread (`RequestCard`)
and the block under a row of the list (`RailRequest`) share. The keys A and D click the button, and have two rules of
their own, because a key names no button that somebody saw (`Rail.browser.test.tsx`):

- **On a row that got the focus by itself they answer nothing for 500 ms** (`cameAt`), and a press that comes too early
  begins that again. A row that leaves hands its focus to the next one that asks, whose question has stood there long
  enough for every other rule.
- **A question that is not whole in the list is brought there first,** and the press answers nothing. So Deny too
  refuses only what is on the screen.

A press counts only when all that applies to it holds. The cases named here are the card's; those of the list are in
`RailRequest.browser.test.tsx`:

| Rule | Where | What holds it |
| --- | --- | --- |
| The card stood still on screen for 500 ms. A card with an edge that moves more than 2 px starts again. | `useArmed` with `moving` | `useArmed.moving.test.tsx`; "starts the half second again when the card is pushed 3 px" (`RequestCard.browser.test.tsx`) |
| The press began after that, on this card, and the card did not start again before it ended. A finger that went down on another question clicks what stands under it when it lifts: a click that a pointer made and whose beginning the card never saw answers nothing. | `note`, `press` and the `round` of `useArmed` | "allows by a finger what it was put on, and not what took its place" (`RequestCard.browser.test.tsx`); "never allows presses that began before the card was live, however many follow" (`RequestCard.test.tsx`); "answers nothing when the card moved under a Space that was down" (`RequestCard.browser.test.tsx`) |
| Allow only: all of the request is there. | `useEvidence` | "holds Allow while the log is read for a question it had not loaded" (`RequestCard.test.tsx`) |
| Allow only: the first line, or the first two rows of a longer one, has been on the glass for 500 ms once. It is the name of the tool, or the command begins there. | `useShownToEnd` over `.exact-start`, `readStart` | "is read and allowed by presses at one place where the first line has two rows" (`RequestCard.browser.test.tsx`); "is not allowed at the end of what was never seen from its beginning" (`RequestCard.test.tsx`); "never allows a tool whose name, or a command whose place, was not on the glass" (`RequestCard.browser.test.tsx`) |
| Allow only: the last line has been on the glass for 500 ms, and is there when the press begins and when it ends. On the glass means that a pointer would hit it at both its ends and in its middle, along its first and its last pixels, and every row above it that is whole in the view as well: scrolled away, under anything at all, behind a keyboard on the screen or outside a zoomed page, it takes the 500 ms again. No letter may stand past the edge of the well. A page that is zoomed in too far to show a whole row says "Zoom Out To Allow". | `useShownToEnd` with `live` | "allows nothing while something lies over the last line", "allows nothing while a toast lies over the first lines", "draws no letter past the edge of the command" and "does not take a last line that a clip hides for one that was seen" (`RequestCard.browser.test.tsx`); "Allow lives only while the command is on the glass" (`e2e/thread.spec.ts`) |
| A press on a held Allow reads on instead, says why the first time, and holds Allow for 500 ms more. It brings the first rows into view before anything else, and then the first row that was not shown yet, wherever somebody has scrolled to since: a row is shown once it was whole on the glass for 500 ms, and what a press scrolls to is not left before that. It scrolls nothing away that lies under something. Whoever was shown all of it goes back to the end by one press. | `readFurther` and `read-on.ts`, `useShownRows`, `inView` of `useShownToEnd`, `usePause` | "does not read on past a line that a toast lies over" and "reads on by presses from the first line that was not shown, after End" (`RequestCard.browser.test.tsx`); "scrolls on when a held Allow is pressed, says why once, and starts the half second again" (`RequestCard.test.tsx`); "six lines are read and allowed by a few presses at one place" (`e2e/thread.spec.ts`) |
| Whoever scrolls past lines by hand, with End or a flick of the wheel, may allow all the same. The card then says how many lines were passed, in the place where it says why Allow is held. | `passed` of `useShownRows`, `pastOf` | "says how many lines were scrolled past, and leaves Allow free" (`RequestCard.browser.test.tsx`) |
| Two presses 150 ms apart answer nothing, and a key that is held down is one press. | The rules above, `onKeyDownCapture` | "two presses of Allow 150 ms apart", by pointer and by Enter, and "an Enter that is held down on Allow is one press, however long" (`e2e/thread.spec.ts`) |
| Deny waits for the first two rules alone: to refuse what nobody has read is safe. After an answer that could not be sent, both buttons wait 500 ms again. | `onDeny` | "can deny a command nobody has read, and not allow it" (`RequestCard.test.tsx`) |
| One question gets one answer, whichever frame gives it and however often it is pressed. | `useAnswers` | "sends one command, whoever presses and however often" (`answers.test.ts`) |

- **Whatever may have lain over a question starts a pause when it goes.** A popover that begins to close starts the
  500 ms of the card again (`beforetoggle` in `useArmed`), and a notice that goes holds both answers for 500 ms: the
  second press of a double one on Undo falls on the question under it.
- **In the list nothing is allowed that one line does not show.** The block shows one line of the text. When that is all
  of it, it can be allowed at once; a longer text, or a line that is cut, is opened by the first press on Allow, and has
  to be read to its end there. Closed, the text does not scroll, so that nobody comes to the end of what they have not
  opened.
- **The list has no room for the card's words, so what the card says beside the lines is a line there**
  (`exactInRail`): why it is asked, a directory that is not the thread's own, and `cwd: Not Stated` for a command of
  Codex's, which names one by rule. Claude Code's shell never names one. A line for each of its commands would teach
  people to press through, so "Folder Not Stated" stands under the text instead, with "Also Sent" for what is folded.
- **What stands under the text in the list is allowed with it,** and can lie under the edge of the list while the text
  does not. So `isClear` is asked in every frame, and those words and the buttons need their own 500 ms on the glass. A
  key that presses Allow while they are out of sight brings them back and allows nothing.
- **A reason that was written in the card holds Allow in the list too,** and Deny sends it from there: the words are
  kept by the question and not by the card. The list says so, because the box is not there.
- **The question of the open thread is not in the list.** It stands once, in its thread, and A on that row leads there.
- **The classic chat asks for the same, with the same hooks, and reads nothing on by itself** (`PermissionRow` in
  `AgentChat.tsx`). Its Allow and Deny start their 500 ms again when their row moves, because a question that comes
  pushes another's Allow under the pointer, and a finger that went down on one question answers no other. Its Allow
  waits until the row's head, with the whole name of the tool, was on the glass for 500 ms once, and the whole last line
  of the arguments as well, which has to be there when the press begins and when it ends. A line under the fade at the
  transcript's upper edge (`fades`) does not count. A held Allow says what it waits for; one beside lines that somebody
  scrolled past is live, and says how many. It counts the lines as they are drawn (`unit: "row"` of `useShownRows`),
  because a command of many lines is one paragraph there. The number speaks of the arguments alone, not of the
  provider's own message above them.
- **Nothing in the classic chat may stand between the last line and Allow.** The transcript is 58 px high while a turn
  runs in a window of 1280 by 720, and both have to be on the glass at once: it has no fade when it is that low, the
  provider's own words stand above the arguments, the sentence beside the buttons, and "Working…" is not said under a
  question that waits: the note over the message box and Cancel say that the turn is not over. Show All stands under
  a value that was never expanded, because Allow waits for it. From then on it stands above the text, as Show Less does.
  While the half second runs, Allow and Deny are `aria-disabled`, and so is Allow while its last line is away: they keep
  their place in the Tab order. Tab scrolls Allow into view, that line with it (`scroll-mt-7`), and that moves its row.
  Allow is `disabled` only until what it would run has been read.
  A transcript lower than about 105 px at a phone's width, or 90 px in a wide window, can leave the last line a few
  pixels under its upper edge at the very end: Allow then waits, and is live after a short scroll back up.
- **A held button of the card is `aria-disabled`, never `disabled`.** A disabled button loses the focus and hears no
  press, and a press on a held Allow has work to do.
- **An answer belongs to the `seq` of the question's event.** The provider's request id does not name a question:
  Codex counts its ids from 0 again in every process. An answer sent for a request that is over would reach the
  newer one with the same id, so `whyOver` looks for a newer one before anything is sent.
- **A question that the log does not hold yet is asked too,** under a number that stands for its `seq`
  (`unloggedSeq`): the provider waits already, and some deny by themselves. Allow is held until the log has it,
  because only the log can show all of what would run. Deny is not.
- **What Codex sends for programs is folded, and said to be there.** `exactOf` names four fields that no answer here
  turns on: the answers Codex takes, its own reading of the command, the rule that an answer for good would add, and the
  place where it runs while that is this machine. They stand under "4 Fields For Programs", outside of what has to be
  read before Allow. A field that nobody knows stays among the lines.
- **What an answer turns on is among the lines, never beside them.** Only the lines have to be seen before Allow. So a
  tool that the title does not name is the first of them, bare as no field is, and a directory that is not the thread's
  own worktree is one too. The card leaves out of the lines only what it says itself (`CardSays`): beside a shell's
  command its directory and its description, which is a remark of the agent's and stands as "The Agent's Description",
  and beside a request of Codex's the reason. To every other tool a description is input to act on, so all of its
  fields are lines, those that are null too. Codex alone writes null for what it leaves out.
- **"It Says", and "Why It Asks" in the rail, are Claude Code's word alone** (`reasonOf`): what it sends beside the
  input. Whatever its agent writes into the input of a tool, under any name, is no reason to allow it, and the card and
  the rail never show it as one. Codex gives a reason in the input, and it may be what the model wrote to justify
  leaving the sandbox. So it is "Reason Given", with "Codex Does Not Say Whose Words These Are" beside it.
- **A label is never text.** The lines are what an agent wrote, line breaks and all, so a line of a command can read
  `cwd: /w`. What Swarm says in a line is a part of its own (`ExactPart`): it is drawn in the face of the interface, it
  is a `term` to a screen reader, and every other row of its field begins further in. The name of a field comes from the
  agent too. It is one line, and in quotes unless it is a plain word, so that no field is called "Why It Asks".
- **A denial can say why, and an allowance never does.** "Say Why" opens a box over the answers, only for Claude Code:
  Codex takes no words with an answer, and Swarm refuses a note for it. No key in the box answers anything. The box
  moves the buttons, or takes its room from what is asked, so the card holds them as it does when anything else moves.
  While words stand in it, Deny is the main button and Allow is held ("Empty The Box To Allow"): whoever wrote a reason
  must not believe that it was read.
- **What is written of a reason is not the card's.** The card goes when another thread is opened, while an answer is on
  its way, and when the log takes over a question that the server's list named first. So `useAnswers` holds the words by
  the name of the question (`nameOfQuestion`), which has no seq in it, until an answer went out or the box is closed.
- **The focus never carries a reason into a message.** A question that ends by itself while somebody types hands the
  focus to the transcript and not to the message box, whose Enter would send the rest of the sentence (`useHandOff`).
  The next card of the same question gives it back to the box, also after a denial that did not go out, unless somebody
  has typed a message by then.
- **What a request does not say cannot be allowed** (`unsaidOf`, for the card and the classic chat). Codex may leave the
  command out, or blank, which is right only where it names a host to reach instead, and a question about a patch may
  have no changes (below). Such a card asks "For Permission", Allow is held for good, and Deny works.
- **The card names the thread's own folder, "Worktree" or "Home Folder", and claims no more of the place.** Claude Code's
  requests name none, and its shell stays where the command before it went: after `cd sub` the next one runs in `sub`. A
  place that a request names and that is another is a line, so where there is none the command runs in that folder or the
  request does not say.
- **The card opens at its top, always.** WebKit scrolls to what was focused a moment later, and to whatever has the
  focus by then, so a thread that is opened by two quick keys would show its question without who asks, the deadline and
  the reason. For the first 500 ms only a person scrolls what is asked (`useOpensAtTop`).
- **No line of the command may cover another.** What a pointer would hit is the command itself, so nothing here can tell
  that the marks piled on one letter lie over the line above. The fourth mark on a letter, or the fifth of a script
  that has marks of its own, is spelled as an invisible character is (`PILED` in `display-escape.ts`).
- **A session without `interactivePermissions` asks nothing.** What it reports was decided already, so its
  requests are never offered.
- **A time that has run out does not always close a question.** The clock runs on while the machine sleeps, and the
  adapter's timer can stand still. While the chat of this window still offers a request, it can be answered.

## What A Turn Shows

- **The live tail and the recording overlap.** The recording is published at most every 250 ms, and the agent
  chat's transcript is ahead of it. `turnsOf` joins the two: `tailTurns` drops every row whose `seq` the recording
  has, and text that still streams, which has no `seq`, stands last. What streamed for a turn that the recording has
  ended is dropped as well: its last block is there, whole or cut. A question that the recording does not have yet is
  no row, but it already holds up its call where the recording has that (`asksAhead` in `evidence.ts`), or the step
  would say "Running" above the card that asks for it. Nothing else may add the two up, or words appear twice or
  vanish for a moment.
- **The log names the message of every turn, and its row holds the text** (`messages.ts`). So a reload and a second
  window show what was typed. This window's own copy comes first where it has one, found by the id it sent with the
  message (`clientRequestId`): the log keeps the first 256 KiB, with secrets taken out. A cut one says how much of it
  is there.
- **Order decides only where the log names nothing.** A log from before messages were recorded, or a turn that the
  recording does not have yet, goes to the oldest message that waits. Such a pairing is kept in `heard-turns.ts` for as
  long as the window lives, because the agent chat forgets it when the turn settles. A turn that ran before a message
  was typed never gets it: a wrong question above an answer is worse than none.
- **A turn without words says why.** "The Message For This Turn Was Not Saved" is true of an old log only. "Is Not
  Loaded" is a message on an earlier page, and "No Message Began This Turn" one that Codex began by itself.
- **A message that no turn answers is a row and not a turn** (`unstarted`). While it waits it stands last. One that was
  not sent stands where it was sent, with the reason and without a number, and says nothing about files. "Not Sent"
  needs proof: a receipt that says so, a send that was refused, or a turn that ran ahead of the message when the session
  went. Of every other one the thread says "Swarm Does Not Know Whether The Agent Received This Message.": a reply was
  lost, Swarm died, the server of an idle thread died before the first word (`unknown` in `heard-turns.ts`), or Codex
  never acknowledged it (`isUnacknowledged`). Whoever reads "Not Sent" sends it again, and work would be done twice, so
  under those words it says to look for the work first.
- **A message stands in one place: the box, the queue over it, or the transcript.** Nothing but the queue may send one
  by itself, and never one that may have gone out. That one is "Sent?" in the queue, where a person sends it again or
  removes it, and the transcript leaves it out (`withoutQueued` in `ThreadTile.tsx`); under a question, and once the
  thread has ended, it is the other way round. Of a message that went past the queue only the window that sent it knows,
  so `compose.ts` keeps a note of it until the answer comes: a window that opens after that one is gone lists it as
  "Sent?".
- **What was typed for a worker that is gone is shown once.** Its chat goes with it, so `heard-turns.ts` keeps the text.
  What is proven unsent stands in the box "Not Sent" unless the transcript has it. An older log ends such a message with
  a receipt that is a whole turn and names nobody (`onlyReceipt`), so `unheardReceipts` gives those out in order. A
  server that dies says no end at all: there a newer list of sessions that leaves the worker out is the end (`isGone`).
- **Only a turn that finished is headed "Answered".** The words of any other may be a part of an answer, or the error
  itself, so its line says how it ended: "Turn Failed", "Limit Reached", "Cut Off", "Interrupted" or "Stopped", as
  its mark in the Recorder does. The second line of a row in the list has the same word where such a turn is the last (`spokenLabel` in
  `marks.ts`). Without an end in the log the line is left out.
- **Words that a stop cut short stand once, as "Cut Off Here".** `agent_block.partial` marks them. Claude Code can write
  an interrupted answer as a block without that mark; then only the end of the turn says that it was stopped.
- **Of a call the thread says only what was recorded, or what follows from it.** A provider names all the calls of a
  message at once, asks about some, and runs which it likes side by side: that order cannot be guessed. One function
  gives the state of a call (`callStates` in `evidence.ts`). The log, the live tail, the Recorder and the chat of the
  classic view all use it, so they cannot say different things.
  - **With a result, the result decides** (`requestOutcome` in `recording.ts`). Words of a denial, of a time that ran
    out, or of a call that was given up while it waited mean "Not Run", and so do Claude Code's words for a call that it
    refused for its tool or its input before it began (`isNeverBegun`), or that it did not run because a rule denies the
    file or because the folder of the command moved away (`isHeldBack`). A denied file is said nowhere else before the
    turn ends: no refusal is reported with it, and after a kill none ever is. A call that was stopped while it ran says
    "Stopped", or "Stopped While Running" in the Recorder, and may have written, though its result opens with the same
    words. Every other call ran.
    Some results leave open whether the call had begun ("If it had already started, some of its effects may have
    happened", `leavesOpen`): such a call is "Requested".
    An older Claude Code writes the plain words of a rejection for a call that it has begun, too. So where the call was
    allowed they prove neither, and the call is "Requested".
    The words of a denial and of a time that ran out count only as Swarm's adapter writes them, whole and first. The
    server of an `mcp__` tool writes its own results: where no question about such a call is known, words like these
    prove nothing, and the call is "Requested". What only a tool of Claude Code's own can come to
    (`isHeldBack`) is a server's word there: the call ran.
  - **Without a result, it has begun only where that follows:** no question about it is open, and it is the first call
    of its turn that has no result; or it and all before it that have none are Read, Glob, Grep, WebFetch or WebSearch,
    and none of them waits for an answer; or it is Codex's, which reports each call as it starts. Then it is "Running",
    or, once its turn or its thread is over, "Began" with "No Result Recorded". Where a part of the turn is not loaded,
    only the last of these holds: a call that has no result may stand before the first one that is loaded.
  - **Every other call without a result is "Requested".** It may run already and it may never: the word claims neither.
    It stands in its place with no mark that it runs, is not counted, and stays "Requested" when the turn is stopped,
    the worker is killed or the process dies.
- **A question and its call are one thing.** They are tied by the call's id (`toolUseId`, or Codex's `itemId`), and from
  there on by its seq (`callSeq`): a model service can give one id to several calls of a turn, and a question of Codex's
  is never about one that began after it (`namedCall` in `payload.ts`). That tie only says what became of the call.
  **What Allow would allow is in the question alone:** the adapter puts the patch into it as `changes`, and no screen
  looks for it in a call. A question about a patch that has none (a sub-agent's, or one of an older build) says so, and
  Allow is held. A log without the id ties them by the tool and the same input (`sameInput` in `payload.ts`), where a
  path is compared whole: Claude Code asks with the full path of a file that its call names as it was typed, from the
  worker's folder or with `~/`. No log names the home folder, so any whole path that ends as such a one does is the same
  file. There, a call that had its result before the question came is not the one that is asked about. While the
  question is open it alone stands there, and also where neither an answer nor a result was recorded.
- **A call that is asked about again has begun, and no answer takes that back** (`askedAgain` in `evidence.ts`). Codex
  runs an allowed command in its sandbox and, when that fails, asks for the same call without one. Whatever became of
  the second question, "Not Run" and "Nothing Was Changed." would be lies. Each question keeps its own row.
- **A question to try outside the sandbox proves by itself that its call had begun** (`isRetry` in `payload.ts`), and it
  can be the first one: under `on-request` Codex applies a patch in its sandbox unasked and asks once a file of it
  fails, with the files before it on the disk. For a command the `approvalId` begins with `sandbox-retry:`, and for a
  patch the question gives a reason. A patch that is denied then comes back as `declined`, the word that Codex also has
  for a call that never began: it ran and failed. After any other question `declined` is "Not Run". Where the turn is
  stopped or the worker killed at the question, no result comes: the call is "Began", and the turn says "What It Changed
  Is Not Wholly Known.". A command that is denied then comes back as `failed`, so a `declined` there is the result of
  another call with its id, and the command is "Requested".
- **A question that may be about several patches says nothing for sure of any** (`noteAsk` in `evidence.ts`). It is one
  without `changes`, whose id several open patches have. Codex may apply one of them unasked while Swarm declines the
  question about another, so without a result each that was not denied before is "Requested" and never "Not Run", and
  the turn says "What It Changed Is Not Wholly Known." (`maybeAsked`). What comes back decides: `declined` is "Not Run"
  there, but after a question to try outside the sandbox it is "Requested" (`maybeRetried`). A question about a patch
  says nothing of a command with its id.
- **A `declined` that may belong to either of two equal calls under one id proves nothing of the one it is given to**
  (`declined` in `evidence.ts`): that one is "Requested", unless it was denied itself.
- **Swarm declines a question by itself where Codex could give its answer to another one,** or where it could be about
  either of two patches that differ. Its row reads "Declined" with the reason, "Declined By Swarm" once it is open, and
  never "Withdrawn", which is what a provider does.
- **A question that no turn holds stands under the turn before it,** as "Asked After This Turn" (`later` of a
  `ThreadTurn`). A sub-agent of Codex outlives the turn that began it and asks on. While such a question waits, it
  belongs to the last turn, where the card is.
- **A change of the model within a turn is a row, "Moved To",** with both models and the provider's reason. It is
  no step, and nothing is counted for it.
- **One question is asked at a time, and each other open one is named in its turn:** "Asks", what it asks for, and
  "Answer The Question Below First". It does not fold away while it waits.
- **What a provider did itself has a row, "Recorded",** with its kind and what it was about: a search of the web, a
  picture, a message to a sub-agent. It is any `agent_block` that is no text, no thought and no call (`blockItem` in
  `turns.ts`), so "No Step Recorded" is said only where nothing was recorded. A turn that is loaded in part says nothing
  of steps that are not here.
- **What ended a question is read from its own row and never guessed** (`by` of `agent_permission_resolved`), and it
  says who answered. "You" is whoever uses this Swarm, in any window. Only of a question that the provider withdrew
  does the row not tell what came of its call: there the call's result does, or nothing.
- **In a log without that row, what this window answered stands** (`answerFor`). Such a log says what was answered only
  with the call's result, so a process that dies after an Allow leaves a request that looks unanswered.
- **Where neither the log nor this window knows an answer, none is denied.** Another window may have allowed the call
  before it was cut. Its question says "No Answer Recorded".
- **"Nothing Was Changed." needs proof for everything in the turn** (`filesLine`). It becomes "No File Edits Were
  Recorded." by a call that can write and began, or may have, by a question that was allowed, or may have been, and has
  no call in the log, as those of a Codex sub-agent have none, and by anything a provider did itself that is not known
  only to read (`BLOCKS_THAT_READ`). An edit without a result, or with a failure that is not known to have come before
  it wrote (`isBeforeWriting`), makes it "What It Changed Is Not Wholly Known.", and so does a sub-agent's question to
  try a patch outside the sandbox, whatever was answered. Where other files are known to be
  written, such an edit, or a question about one that may have been allowed, makes their number "At Least".
- **A turn that a person stopped was "Stopped By You", in ink.** `cancelled` says it for a Stop, a kill and a closing
  app. Its process can have ended with it, which the line then says. In a log without `cancelled` the turn that a kill
  ended is found by `killedTurn` and was "Stopped", as is one whose worker another worker killed. A process that ended
  by itself is a fault, also when its worker is killed later.
- **A result can come after the end of its turn.** Codex leaves commands running. It is added to its step and opens no
  turn, and one whose call this window never heard is left to the log (`isNoTurns`).
- **While the log cannot be read, what this window hears still stands,** under the words that say so, with no numbers.
  The end of a turn that it heard counts then, too, without a time. While the log is read, a turn is over when the log
  says so: 250 ms of an end without its length and price would be a flicker.
- **A turn has a number only when every turn before it is loaded** (`isWhole`).
- **A receipt counts what was done, not what was asked for.** Files read and edited are different files, each with a
  result that is no error. Tests, searches and commands are counted by call. One that did not run is not counted, nor
  is one that was only requested. A command or a test run that has no result is counted apart, as "Began".
- **A shell line is "Read" or "Searched" only in a form that cannot do harm** (`PRINTS_LINES`, `SEARCHES_FILES`).
  Everything else is a command, because the line of a reading step names a file and not the whole command.
- **The shell that Codex wraps a command in is left out of the row, never out of the details.** `unwrapped`
  (`payload.ts`) knows a POSIX login shell, and on Windows `pwsh.exe`, `powershell.exe` and `cmd.exe`, by the bare name
  or where an installer puts them: a program of that name in any other place is shown with its path. What stands in a
  shell of Windows is no POSIX line, so none of these forms can read it: it is always a command.
- **A row never lets one line stand for a whole script.** It shows the first line that runs something and says how many
  others there are (`callRow` in `words.ts`), and that number keeps its room where the command is cut. A line is passed
  over only when nothing in it can run (`RUNS_NOTHING`): blank, a remark, shell options, a variable's plain value. They
  are counted with the others. All lines are in what the row opens to. The second line of a row in the list says the
  same line, with "+3" for the others (`Did` in `RailRow.tsx`).
- **A call counts as tests only when a shell would run a test runner there.** `spokenLine` leaves out what stands in
  quotes, comments and here-documents, and stops where it cannot be sure: tests that ran and are called a command are
  a loss, and a search for the word "vitest" that is called tests is a lie.
- **Code in a line keeps its spaces and breaks only at them,** so that a flag such as `--station` is not cut after its
  dashes. Each such word is a box of its own, and `Markdown.tsx` makes at most 400 of them for one block. A word of more
  than 32 letters has none and breaks as text does: the ground of the code is drawn behind one line of a box only.
- **An answer cannot hold the page.** A table with many more cells than letters, and names that would write long
  addresses out again and again, stay as they were written (`Markdown.tsx`). Quotes, lists and emphasis stop at 16
  levels.
- **No price is said that no provider reported.** `costLine` adds only reported prices: "So Far" when the whole thread
  is loaded, "In Total" once that thread has ended, and "In What Is Loaded" when it is not. A settled turn or an ended
  thread without a price has "No Price Reported". Before the first turn of a thread that goes on has ended, it is
  "The Price Shows When The Turn Ends".
- **A link in an answer leads nowhere in the desktop app; a press copies its address.** The window's capability opens
  compare pages and nothing else (`opener:allow-open-url` in `src-tauri/capabilities/default.json`), because a model
  wrote the link. It is drawn there without an `href`, so that a middle click or a drag cannot take the window to the
  page either. In a browser it opens a new tab. Words that do not say where a link leads are followed by its address.

## A Thread That Began Before The Loaded Log

The shared log holds the newest events of all threads. A thread whose beginning is not among them has a reader of its
own (`ThreadHistory` in `history.ts`), which pages back through `worker_events` and hears the live events.

- **An event that the log holds is on the page, or the page says that something is missing there.** The reader keeps the
  spans of the log's seqs in which it holds every event of the thread. Only a proof adds one: a page, for the seqs that
  this one call looked through and no others; live events that follow each other without a jump; and what the shared
  log has loaded. What lies between two spans is a gap, and a tear in the recording. The next read asks for it, so nothing
  has to remember that a jump was heard while a read was under way.
- **A gap is called lost only when a read of it failed and the shared log cannot bring it either.** Until then the page
  says "Part Of This Thread Is Still Being Read." (`closing`): a thread that is opened again can have one when the shared
  log was read anew and begins after what was held. Then the alert stands until the gap is closed, also while the next
  jump has it read again; the next visit and "Read It Again" start over. "Load Earlier Turns" asks for it too.
- **The shared log says how far it was read, not only what it holds** (`reachOf` in `feed.ts`). It hears the same jumps
  and reads after them by `events_since`, which can work where `worker_events` fails. A gap after that place is still for
  it to bring. One before it that held nothing recorded, only a heartbeat, is closed by it: no new event would ever come
  to say so.
- **What was heard after many jumps is taken in at once** (`#settle`). One such step goes through all the spans, and the
  replay after a reconnect can jump thousands of times, because deltas are never logged.
- **A page answers only for its own call.** `asOfSeq` counts for the call without `beforeSeq` that brought it. Taken from
  a later call, further down, it would vouch for events that no call has looked at.
- **What is shown is never older than the shared log.** `ThreadHistory.over` takes in what the shared log holds in the same
  render, before any read, so a thread that is opened again shows how it went on while the read waits, and after it
  failed. While the reader holds nothing that the shared log lacks, the shared recording itself is shown.
- **What is held is never let go while the thread is open,** also when the shared log is read again and comes back with
  less, so no turn leaves the screen. The pages of the last eight threads are kept for the next visit.
- **What the page says of completeness is judged by the recording that it shows** (`recording` of `useThreadTurns`):
  "At Least", the context and the cost, the turn that a kill ended, and what is missing. The shared log would call a
  turn partial that is whole here, and knows nothing of a place that this reader could not read.
- **A result that came cut says "Only The First 32 KB Are Here" under it** (`cut` of a step). `worker_events` cuts a
  long one and marks its payload, for both providers alike. A copy that ends where the result ends has the sentence at
  its end (`sayInCopies` in `StepRow.tsx`), because what is pasted would pass for the whole. Where the shared log or a
  live event has the same row whole, that one takes the place of the cut one.
- **`useThreadTurns.generated.test.tsx` holds what is shown, what is called missing and which results are cut against a
  plain model,** over generated logs, dropped events, visits, a change of thread, failures, page borders and all of that
  while a fold is under way. A failure names its case, and the same number makes the same case again. It replaces the
  event bus and the reader of the shared log, and it judges neither the words of the page nor its cost: those have
  cases of their own beside the code.
- **What a thread does now is told by the shared log alone.** A row whose state that log cannot tell says "Not Read"
  (`unheard` in `threads.ts`), also while its thread is open and was read whole by its own reader.
- **What a thread is, its own reader may know better** (`beginning.ts`): its name, whether it is a plain terminal, its
  folder, repository, branch and first commit, its agent, model and tier, and who started it. The shared log lacks all
  of that when the thread began before it, and the list of workers forgets a worker that has ended. So what the reader
  learned is a source of the rows, and the head, the list, the palette and the page that starts a thread say the same.
  It never outweighs a title that a person gave, the listed worker, the live session or a later model, and it says
  nothing of the state.
- **Nobody has to load every turn for that** (`tell` in `history.ts`). A thread that is open and read only in part has
  the few events that say it asked for by their types, once, and again at the next visit or the next page when that read
  failed. Without them the thread would lose its name when its worker is killed. They fill no gap and show no turn.
- **What was learned is kept for as long as the window lives** (`beginnings.ts`), also when the pages of the thread were
  let go, for the 1,000 threads that were open last or whose worker left the list last. A thread whose beginning could
  not be read has it only from the shared log, its worker and the live session.
- **A row whose thread was named before the loaded log asks for the name once it is in view** (`useAskedName`, in
  the list and in Family; `names.ts`): the one
  `worker_spawned`, which the server finds by its type. One row asks at a time, while the page is idle, the newest first,
  at most 200 in the life of a window, and never again after an answer, also one without a name. None asks while the
  shared log still reads, earlier events or what a tear lacks, because that may bring the name. A read that failed is
  tried once more when the stream attaches anew, and a server that does not know the command is asked no more.
- **Only the name is taken from it** (`noteName`). The repository and the parent of the thread would move its row to
  another group while somebody aims at it; they come when the thread is opened. Until the name is here the row says
  what the thread was asked first of what is loaded (`nameOf`, which names a new thread), or "Older Thread". A worker
  that was started without a name is an "Unnamed Thread" where nothing says what it was asked. Why and Family call each
  thread what the list calls it.

## What Was Recorded

The record of a thread stands at the left edge of its tile: a line with a mark for each thing that happened, and over it
a slider, "What Was Recorded" (`Spine.tsx`), that says what a mark is and leads to it.

- **A row draws its own mark,** as a `::before` that starts from the turn (`spine.css`), so that a mark cannot stand
  beside another row than its own. A row, or anything between it and its `.turn`, may therefore not get a `position`:
  the mark would start from there.
- **`--level` is the one source of the height at which a mark stands:** the middle of the row's first line, for the
  stylesheet and for `places.ts`, which finds the mark under a pointer. A new kind of row needs a `data-seq`, what
  `rowMarks` gives for it, and a `--level`.
- **A mark stands by a physical `left`.** A message may run from right to left, and the record does not.
- **The marks have the order of the page, which is not that of `seq`:** a message that waited stands over the turn that
  answered it, after events that came later (`marksOf`). Go along the marks, never along the numbers.
- **Out of sight there is only an order.** A turn that was never drawn (`content-visibility`) answers with a guessed
  height, or with its real one if the turn itself is asked. So only its `.turn-row` may be asked where it stands
  (`standsIn`), and what lies above or below the window is pressed into the ends one after another, on a canvas
  (`SpineEnds.tsx`). `--color-spine-faint` is used there alone, because every event of the ends is also said in words. A
  question or a failure that nobody has seen keeps its colour.
- **The steps of an open fold stand in pages of 40** (`FoldedSteps` in `Steps.tsx`), and farther than a screen away the
  browser lays out none of them. `data-from` and `data-to` on a page say which steps it holds, so `places.ts` finds the few that are
  in sight and asks no other row for its box: a box asked of a row in a page that is not drawn lays that whole page out.
  A page cuts what reaches past it, so it is as wide as the line at the left and the ring of a row are.
- **What is read stays when a box above it gets its real height,** by the browser's own scroll anchoring, which holds the
  first box that it finds in the window. So whatever is as high as a turn and stands before its rows needs
  `overflow-anchor: none`, as the line of the record has, and a page or a turn is drawn a screen before it comes into sight
  (`drawnAhead` in `ahead.ts`): WebKit skips it up to the edge, and would hold its upper end.
- **Where things stand is read once a frame,** after the browser has laid the page out: `onReach` in `useBeyond.ts` tells
  of it from a `ResizeObserver`. A read in a layout effect lays out the whole transcript once for each event.
- **No rule may look through all of a tile** (`.tile:has(.x)`) **or style whatever follows a sibling** (`* + *`): for
  either one the browser matches every row again when one row comes. Name each step of the way (`:has(> .dock > .x)`),
  or set an attribute. "The rules of a tile" in `Spine.browser.test.tsx` fails on both.
- **A press selects, and opens no panel.** One that is open shows the new event. A finger that stays for 250 ms reads,
  and one that lifts before that has tapped.
- **A pull goes by how far the thread went,** not by the hand: a scroll position holds whole pixels, and what is left
  over counts with the next move.
- **On a phone the slider is 20 px wide, where any other control has 44.** It is as high as the window, everything it
  does can be done in the transcript, and the rest would be taken from the words.
- **"New Since" is decided once for each opening** (`useNewSince`): what comes under a reader's eyes is not new to them.
  Whoever comes back to the window, or from the classic view, is asked for once more, and what comes in the first 5 s
  then counts as missed (`CATCHES_UP_MS`), because the log of a window that slept catches up only after it is there. A
  visit in which nothing came does not move the time (`markSeen`). A snooze counts as having seen the thread.
- **A thread opens at the event it was opened for.** Else one that asks opens at its end, and any other where its reader
  left it; else at "New Since", unless it works; else at its end.

## The Panel

Beside the thread stands a panel with tabs: Why, which tells what led to the selected event and what followed it;
Changes, which shows what the thread changed and ships it; Files, which lists what its calls wrote and read; Commands,
which lists what it ran and how that ended; and Family, which tells who started whom.

- **What is not here is named by why it is not, and these are never merged:** each leaves a person something else to
  do. The words are in `Why.tsx`, `Family.tsx` and `Lack.tsx`.

  | It says | What is so | A press |
  | --- | --- | --- |
  | "Cause Not Recorded" | The log is here and names no cause. Two entries may still belong together, and then it says by what: "Same Turn" | None: nothing would bring one |
  | "Message Not Recorded" | The log is here and has no message for the turn that it starts with. It stands for "Cause Not Recorded", so that one thing that is missing is said once | None |
  | "Its Cause Is Not In The Log Any More" | The log names a cause that it does not hold | None |
  | "Lies Before What Is Loaded" | It is in a part of this thread that is not loaded | Loads earlier turns |
  | "Lies In Another Thread" | No page of this thread would bring it | Goes there |
  | "Could Not Be Read" | A read failed | Reads it again |
  | "The Server Is Away" | Nothing can be read now | None until the server is back |
  | "Nothing Is Heard Now" | The whole log is here and the server is away: other threads go on without this page | None until the server is back |
  | "No Family" | The whole log is here, the server is heard, and no thread started this one or was started by it | None |
  | "Family Not Known" | A part of the log is not here, the server is away, or the thread that started this one is not in the list | Loads or reads that part |

- **Why tells what the Recorder tells.** Both go by [the same chain](recorder.md#what-the-log-does-not-say) of causes
  (`src/lib/recorder/chain.ts`), and a link that the log does not name is called one here as well.
- **A thread's own read holds only its own events.** What another thread did because of one of them is only in the log
  of all threads, which may begin later. What Followed takes it from there, and says when a part of it is not here.
- **Files and Commands say only what the calls say.** What a command did to a file is in no record, and Files says so.
  "Exit 1" stands only where the result holds a code, which Codex gives and Claude Code does not: without one it is
  "Ended" or "Failed". A command that nobody allowed never shows how it ended, and is one row with its question
  (`callSeq`). A list is empty only for a whole log; else none is "In The Part Of The Log That Is Loaded".
- **W on a row asks for what the state of the thread rests on** (`restsOn` in `threads.ts`), never for the last event:
  after a stop or an end that is the exit of the agent, which nothing in the log caused.
- **The panel moves no line of the thread and covers no question.** It stands inside the tile, so that the tile keeps
  its width, and every `cqi` in it its size. It takes the free room beside the text; in a tile narrower than 1,016 px it
  lies over the thread and ends where the dock begins while a question is open. In a window of one column it is a third
  place after the list and the thread, and a question stays under it. From 1,120 px on the day of a turn stands beside
  the text, where the panel goes, so it stands under the time while the panel is open
  (`.turn-margin[data-beside="false"]`). What else comes to stand beside a turn needs such a second place, or something
  in the text that says where it went, as the line under the turn does for its files.
- **What stands beside a turn ends where the turn does.** A row has `contain: content`, so whatever is higher is cut. The
  files a turn changed and its last edit are shown one whole line after the other, as many as have room: the box is asked
  for its height (`@container edits`, spine.css), and the heights of the lines in it are fixed for that. What has no room
  is `display: none`, or Tab would stop at a button that nobody sees.
- **A button of a turn takes no function.** It says in `data-opens` where it leads, and `Scroller` hears it: a function
  among the props of a turn would draw every turn again with each event of the log.
- **Git knows the thread, and only the calls know a turn.** "This Turn" in Changes, and the files beside a turn, are read
  from what each call sent and what Codex answered (`edits.ts`). A file that Claude Code writes whole has no count,
  because what stood there before is not in the log. What git finds no difference in any more is no row of Changes, so a
  file beside a turn then leads to the step that wrote it.
- **No ship is offered while one may still run** (`shipStand`). The log is asked, because another window may have begun
  it, and while a part of the log is missing the button is held. A log that begins later than a push may have begun is
  loaded further back while Changes is on screen, and what holds the button says "Reading" only while something reads
  (`lackOf`, `whyNot`): else it names what is missing, beside a button that brings it. What the log cannot say yet this window knows of its own
  ships alone (`own-ships.ts`): that the last one runs, that an answer to it was lost, and which of all of them are over.
  A ship of another window whose commit or push failed has no receipt either, and the failed step is its end; one that
  stopped before its push is over once another ship brought that commit to `origin`. Whatever is awaited, whoever sent
  it, is awaited until a time that the foot names. The header and the foot read the same functions, so neither offers
  what the other holds.
- **"Shipped" is said only while git can prove it** (`stillTrue`): the pushed commit is the newest, no commit waits, no
  file stands there otherwise than in it, and the reading that says so began after the last turn (`isCurrent`). It is so
  by either mode and after a reload. Whoever leaves the window may go to an editor, and what a thread does while the
  server is away is not heard: either ends the word at once, and all is read again when both are back (`useWatch`).
  The classic view hides the threads, which hear nothing meanwhile, so they read again after it, too.
  Until the first reading after a ship of this window, git's own answer to its push says it, where that ship left no
  file behind. Neither the record of the ship nor the opener of its page holds the next one. What
  another program writes while the window stays in front is told by nothing, and is read with the next turn, the next
  ship or the next return. A file that is left out of every commit counts as well, because no seal covers it and nobody
  can say whether it changed since the ship. While more stands there, or while that cannot be told, the commit, its
  branch and its page stay readable under "What Went Out", until the next press or the next commit.
- **`anchor(--dock top, 100%)` errs to the small side on purpose.** WebKit lays the panel out without the anchor first.
  A fallback that made the panel high then would let nothing in it scroll, and put what is read back to its beginning.
- **Every change of the panel goes through `usePanel`.** It holds the line that is read, gives the focus back to what had
  it before the panel, and puts the focus into a panel that opens over what has it (`coverOf`): over everything on a
  phone, and over the end of the header in a tile narrower than 1,016 px. It never takes it from a question. What goes
  away inside the panel with the focus on it gives it to the selected tab (`useHandOff`).
- **Changes has one guard for the focus, and no button of it sees to that by itself** (`keepInTab`). A control that
  leaves the page or is disabled while it has the focus, by its own press or by an answer that comes, gives it to the
  heading of its part. The guard watches the page and not React, so a new button needs nothing. It takes the focus back
  from the rail, which takes any that is nowhere in the same change. The heading is brought into sight only where the
  control was in sight or was just pressed: who has gone on by the wheel since reads on where they are. What the head of
  the thread says of its changes goes with a turn, and gives the focus to "Panel" beside it (`MayGo`).
- **One thing at a time has the scroller** (`hold.ts`): a jump goes through `bringTo`, and whatever opens or closes
  around a line through `holdLine` or `holdReading`. Each takes over from the one before, and a reader who scrolls ends
  it. Whoever sets `scrollTop` calls `letGo` first, or two pull at one transcript.
- **`focusTile` alone says where the focus of a tile goes,** also when the panel covers the tile (`coverOf`). Whoever
  gives it to the message box directly gives it to something that a phone does not show.
- **The panel is a chunk of its own** (`PanelPart.tsx`), read when the page is idle, so that no thread and no press waits
  for it. A press that is faster opens an empty panel, which can already be closed.
- **A new tab** gets a name in `PANEL_TABS` (`src/store/places.ts`), its words in `NAMES` and its body in `Panel.tsx`. A
  body that is a chunk of its own is read when its tab is opened, and stands in `LAZY` of
  `scripts/check-first-screen.ts`. One that reaches zod by another way than through `lib/tauri.ts` makes two chunks of
  what the first screen loads, which costs it 0.8 KB. A tab stands there once there is something in it: one with nothing
  to say yet is none. A tab that was visited stays mounted in a hidden `<Activity>` and keeps its place.

## Who Sends What Waits

A message to a thread that works waits in a queue over the message box. The queue is this browser's, and no server
knows it: `swarm.queue.<thread>` holds it, `swarm.draft.<box>` what is typed, both in `localStorage`. `compose.test.ts`
holds the nine rules that follow. Their one aim is that nothing is sent twice: a delay can be made up for, and work
that was done twice cannot.

1. **One window sends a queue,** the one that wrote it (`owner`): one message at a time, under the lock
   `swarm-queue-<thread>`, while the thread runs nothing, asks nothing and is not paused, and while there is a
   connection (`up` in `link.ts`). A message that found none never left: nobody refused it, and it waits for no word.
2. **The next message goes out after a turn that ended `ok`.** After any other end the queue is held. Whoever stopped a
   turn has not asked for the next message.
3. **A message is marked `sending` in the storage before it is handed over.** If its window dies then, it is "Sent?",
   and only a person sends it again or removes it. `release` refuses while such a one stands first.
4. **A message that was refused goes back to the head, with the reason, and the queue is held.** One whose answer never
   came stays "Sent?" until the log names it or a person decides (`mayHaveArrived`), also when a later message is
   refused meanwhile. Sent again, it has a new id.
5. **When its window is gone, a queue is held** until a person says "Send Them When It Is Idle". A window shows that it
   lives by a Web Lock of its own (`announcePage`). A page that is no secure context, as over plain http from another
   machine, has no Web Locks. There nobody can say whether the other window lives, so each window sends its own queue
   and holds every other one. The line under the queue says which of the two it is (`senderAway`).
6. **"Send Now" stops the turn that runs and goes first** (`stopAndSend`). What was held behind it stays held. A Stop
   whose reply was lost may have arrived: the page says so and offers "Stop Again", which does no harm, until the next
   list of the sessions says whether the turn is being stopped.
7. **A message that is being changed does not go out** (`rewrite`).
8. **An undo brings a message back as it was held.** One that went out meanwhile does not come back.
9. **Two windows can hold one draft.** The one that did not touch it follows the other. The one that did keeps its
   words. A window that is about to write over words it never read puts them aside first (`swarm.aside.<box>.<id>`). By
   that the window that shows them knows not to follow, and the next page that opens has all of them in the box. While
   nobody touches it there, each part leaves that box again once another window has sent it (`follow`).

- **The storage can be full or refuse to be written.** The queue then lasts as long as its window and says so
  (`unkept`). The mark that a message was handed over is written even then, or the stored queue goes (`amend`).
- **A stored queue that this version cannot read whole is copied before it is written over** (`swarm.unread.`).
- **Two windows that change one queue in the same moment can lose what one of them added:** the storage has no
  transaction, and the later of the two writes stands (`change` in `compose.ts`).
- **A question has the room first.** While one is open, the queue and the line about Enter and Ctrl+Enter are not drawn,
  except for a message that is being changed, and the empty box says how many wait.

## The List

- **What a person did to a thread is the server's.** Titles, pins, and what is settled, snoozed or seen rest under
  `thread_facts` in `swarm-config.json`, and not in a browser. A window reads them when Threads first opens in it and
  each time it is shown again or its stream attaches anew, so another one that stays in view does not follow at once.
  A write whose reply was lost may be saved already: the list says that, and sends the same acts once more at the next
  read, where one that the server has is known by its mark in the row.
- **What the server has not taken yet this browser keeps** (`swarm.facts.<window>`), each act with all that it is judged
  by: what the press changed, what the window showed before it, the row that the window knew, and the time. A window
  that is closed while the server is away saves nothing more, so the next window that reads the facts does it, and tells
  what that one could not. Only where the storage takes nothing does a change last as long as its window, and the list
  says that. Over plain http there are no Web Locks, and no window can tell whether another one still lives. There it
  saves what each of them keeps, and marks that before it sends it: the window whose act it is sees by the mark that an
  undo has something to take back.
- **Pinned, settled and snoozed are one kind of act, and a name is another.** A row says when the last act of each kind
  was done and in which browser (`placedAt` and `placedBy`, `namedAt` and `namedBy`; a browser names itself once, under
  `swarm.browser`), and in `placedAs` what it did. `placedOver` and `namedOver` say the same of the last act of each
  other browser, the newest first, so that a browser knows its own act again whose reply was lost, whoever did more
  since. They end after `MOST_BROWSERS`: an act under more of them than that is taken for one that was not saved. How far
  a thread was read is no act: it only moves forward, but for the undo of a snooze in a window that is open.
- **One function decides what becomes of an act** (`judge`), when it is sent, by the row that it meets:
  - *Done now, it stands.* It writes the fields that the press changed over whatever anybody did before, and leaves the
    others as the server has them.
  - *Of the acts of one browser the last stands,* whichever window is back first, was closed or tried again. Their times
    follow each other also where the clock was put back (`swarm.last.<kind>`). One that is sent more than `WAITED_MS`
    after its press has waited, and goes whole: all fields of its kind, as the person saw them after the press.
  - *One that waited gives way* to an act from another browser that its window did not know at the press, whatever the
    two clocks say.
- **An act that gave way is told, and no other one.** The notice names what the other browser did last (`sayWhatGaveWay`),
  once, when somebody sees the window, and after a notice that can still be undone. Nothing is said where the thread
  stands as the person saw it after the press, with what they did later in this browser on top: a pin that gave way is
  told also when the snooze after it stands. A second press does it after all. One case stays silent: the server saved
  that later act, and its reply was lost.
- **An undo is an act too,** and is judged like any other. It gives back what stood there before the press, in the
  fields that this press changed and nobody changed since. What was never sent leaves nothing to send. An undo in a
  window that is closed before it is saved does not take back how far the thread was read.
- **What an earlier version wrote has no time,** in a row or in what a window kept: there the values tell whether
  somebody changed the thread, and what was kept has waited.
- **Settling ends no process.** It changes where a row stands. A thread that works, asks or has a message in its queue
  cannot be settled, and the notice says why. A turn that begins or ends later in it, or in one that it started, brings
  it back. A snoozed thread wakes for less: a question, or a turn that failed since, and else when its time comes.
- **A sub-agent that a person put away goes into the line "N More" of its parent,** also when there is room for it, and
  comes out when it asks or fails anew. It has no place under Settled or Snoozed, which hold whole families, so in a
  family that is open its row says "Settled" or "Snoozed" itself, and is as quiet as one that rests.
- **A thread is seen when it is left,** or when the window is hidden, and not when it is opened: a row that changed its
  place at the press would move the next one under the pointer. Up to which event it is seen is what stood in it: the row
  of the list knows only the shared log, which may hold nothing of an old thread, so what the thread's own read brought
  counts too (`newestRead`).
- **The list stands still while a pointer is at work in it** (`useSteadyList`): 1.5 s after a move, 0.5 s after a press,
  and for as long as a button is down, a menu is open, a title is changed or the digits show. A question that was
  answered keeps its room meanwhile, and only a thread that is gone leaves. What the rows say goes on. A test that
  hovers sees the old order, and has to move the pointer out first.
- **A question keeps its height while a menu is open.** The menu hangs on a row under it and may lie over it: a line
  that said so would push the row and the menu away, and go again (`still` in `RailRequest`).
- **What a person did to the list ends that hold at once** (`letGo`), so a row that was settled goes.
- **Settling, snoozing, pinning and renaming each have an undo,** in the notice and with Ctrl+Z. The notice stands for
  5 s, and for as long as the pointer or the focus is on it. A newer one takes its place, and the older undo is gone.

| Key | Where | What it does |
| --- | --- | --- |
| Alt+N, in the desktop app Ctrl+N too | Anywhere in the frame | Opens the page that starts a thread |
| Ctrl+J | Anywhere in the frame | Opens the next thread that needs you |
| Alt+1 to Alt+9 | Anywhere in the frame | Opens the row at that place; the digits show while Alt is held |
| Ctrl+Z | Outside a text field | Takes back what the notice says |
| Ctrl+. | Anywhere in the frame, with a thread open | Opens or closes the panel |
| Ctrl+, | Anywhere in the frame, but not in a browser on a Mac, which keeps it | Opens Settings, and leads back from there |
| F6, Shift+F6 | Anywhere in the frame | Goes to the next part, or the one before: list, thread or page, panel |
| Escape | Outside a text field and the slider | Closes the panel |
| Up, Down, Home, End | On a row | Moves over the rows |
| A, D | On a row | Presses Allow Once or Deny of its question |
| S, P, Z, F2 | On a row | Settles, pins, snoozes until tomorrow, renames |
| W | On a row, a step of the thread, or the slider | Opens Why: of what a row's thread rests on, of the step, of the mark |
| Up, Down, Page Up, Page Down, Home, End | On the slider | Goes one mark, ten marks, or to the first or last one |
| Enter, Space | On the slider | Selects the event of the mark |
| Escape | On the slider | Goes back to the thread |
| Left, Right, Home, End | On a tab of the panel | Goes to another tab; Down goes into it |

Command does what Ctrl does. No key is heard under a dialog or a menu, a key that is held down is one press, also when
it leads into the box of another thread (`muteWhileDown`), and a key that a person gave to a shortcut of the app is that
shortcut's (`isBound`). On a Mac, Option with a letter or a
digit types a character, so in a text field Alt+N and the digits are the text's.

## The Page That Starts A Thread

- **It is the first page of an app that has no thread,** and stays when that first thread comes into the list from
  elsewhere, until somebody goes anywhere (`begins` in `ThreadShell.tsx`).
- **The start outlives the page** (`starts.ts`). Whoever leaves meanwhile is told by a notice and stays where they are,
  and whoever comes back finds it starting and cannot start it twice. When no answer comes, the page says that the
  thread may still start, and nothing starts it again by itself. So it does after a reload in the middle of a start: a
  note beside the draft (`swarm.start.<box>`) outlives the window that asked, for as long as that text stands in the
  box.
- **"No Repository Was Found There" is said only where git said so** (`hasNone`). After any other failure the page says
  that it could not be read, and offers to read it again. Without a repository there is no worktree, and the page says
  that the agent works in the folder itself.
- **The home folder never stands in for a folder that could not be read.** The page begins with the folder of the
  thread that was heard last, or else with the saved project root. Where neither is known because the log or the
  settings could not be read, it says why, and Start waits until a person chooses a folder; Home Folder is one of them.
- **The home folder is no project.** An agent whose start names no folder works there: `agent_spawn` resolves it before
  anything is spawned, for the shell and the session alike, or refuses. The session says so (`inHome`), and the row with
  it, so the details, the card of a request and a thread that goes on from this one name that folder, while the folder
  menu and the list by project have no such project (`projectOf`): it stands there under "No Project".
- **In the home folder every change asks first, so Write-Enabled is off there.** The server refuses it
  ([architecture](architecture.md#adapter-layer)), so with Home Folder, chosen or stood in, the page does not offer it
  and says why. A thread that would have it, by choice or from the one it goes on from, falls to Standard on the page,
  before Start, and has it back in another folder, unless a person pressed a tier meanwhile, the one that already shows
  as chosen included. The page knows only Home Folder for the home folder: a path that
  leads to it or around it, typed or picked, is refused at Start, and the page says what the server said.
- **A worktree that Swarm made is no project either** (`asProject`): an agent that was started in it would get a
  worktree of a worktree. A row that names one and no repository has not said its folder yet.
- **What the page begins with gives way only to a thread that was there before it.** A thread says where it works a
  moment after it began. So a page that was opened in that moment shows the folder of the thread heard before that one,
  the saved root or the home folder, and takes the right one once it is known, within 5 s (`FOLDER_WAIT_MS`) and before
  anybody did anything on the page. Any other thread that is heard changes nothing: the agent would run in a folder
  that nobody chose.
- **A thread that goes on from an ended one has not read it.** The page says so. It puts the last message, what was
  never sent and the name of the branch into the box, where all of it can be read and changed first.

## Two Frames

`App` holds the classic view and the threads as two frames, each in an `<Activity>`, and shows one. The threads and
their stylesheet are a chunk of their own that loads with the first visit.

- **A hidden frame keeps its state and its DOM, and runs no effects.** Its subscriptions, timers and observers stop,
  and its cleanups run as if it were unmounted. So everything that must go on whichever frame is on screen stays in
  `App`: the event bus, the worker and session events, the alerts, the settings, the toaster, the command palette.
- **A reload opens the frame that was open.** Which one it is and what the threads show are settings `ofWindow`
  (`store/persisted.ts`): in a browser each tab keeps its own in `sessionStorage`, and a new tab begins with what was set
  last in any. The classic view begins with its Dashboard. Until the chunk of the threads is there the window is empty,
  on the ground of the threads' own theme.
- **The seven pages beside the threads are places, as a thread is,** and stay mounted once they were opened
  ([Pages and components](architecture.md#pages-and-components)).
- **`ShellColors` sets `data-theme` on `<html>`, and its cleanup takes it off.** The page's `theme-color` follows it, for
  the browser's own bars; `index.html` states the classic view's, which has one theme and no attribute. It stands on the
  root because dialogs and toasts are drawn outside both frames and need the colours of the one on screen. A rule of
  `shell.css` that reaches outside `[data-frame="threads"]` changes the classic view. `useThemeCommands` gives the
  command palette its theme commands (`frameCommandsAtom`) while the threads are on screen: they load with the threads.
- **The palette has the commands of the threads from a second atom,** `shellCommandsAtom`, which holds a function and no
  list. They follow what is open and what each thread does, and a list that is written again with every event would draw
  the palette anew each time. It is read each time the palette opens. A command that turns something round has one name
  and one id for each way, so that one that was done meanwhile is not undone.
- **The focus must never rest on `<body>`,** where no key of the frame is heard. `useKeptFocus` gives it back after a
  press on nothing and after a resize that hides what had it, `useHandOff` after a part of a tile that goes, and `Rail`
  after a row that moves or leaves: a thread's new row has it, else the next one down that is still there, else the next
  one up. A question under a row gives it to the row, and a notice to the list. WebKit gives a pressed button no focus
  and takes it from the one that had it, so `useKeptFocus` focuses a pressed button of the rail itself. A thread that
  has ended has no message box, so its transcript gets the focus and the keys scroll it. A line at its side marks that,
  because a ring there would frame the whole window.
- **On a page the keys scroll the box that was pressed last,** or before any press the first one that has more than it
  shows (`usePageKeys`, for both frames). An engine scrolls from what has the focus, so the box takes it while such a key
  goes down. `data-box` says that nobody chose it, and `tokens.css` draws no ring there. A page needs no code for this,
  but a box of its own that scrolls has to be a real scroller (`overflow-y`), or it is not found.
- **A thread that comes to wait is said where the rail is not heard or not seen:** by a `role="status"` line of
  `ThreadShell`, which counts the others, and by the number beside the way back in a window of one column. The line is
  in the shell and not in `App`, because every byte there is on the first screen; so it is silent in the classic view,
  which has its own alerts.
- **A transcript keeps a reader's place while the window lives:** the turn at its top edge and how far away it was,
  not a scroll offset, because what is above and below may have grown (`Scroller` in `ThreadTile.tsx`).
- **A sent message brings the end of the transcript into sight,** wherever its reader was, because its turn begins
  there. Else only a jump that a person asks for moves a reader: to an event, to its cause, to the end. Whoever is 80 px
  or more from the end has a way back (`ToLatest.tsx`): in the row of the cost, under the button that sends. Where a
  question takes that row in a low window, or no message box is there, it stands over the foot of the transcript, and
  never on the card or on the last line (`ToLatest.browser.test.tsx`).
- **A question leaves 100 px of its thread in sight, two lines of its command with a part of the third, and both
  answers.** Nothing lies over what scrolls: what is asked is one part of the card and the answers are another, and
  only the first gives way (`.ask-body` and `.ask-foot` in `shell.css`). A draft gives way before the command does, down
  to one line, and is back when the question is over. One part scrolls and not two: the command, or, in a window lower
  than 500 px, or lower than 660 px and narrower than 560 px, all that is asked, with the whole command in it. Below
  420 px of height, or 480 px beside an answer that was not sent, the lines of the thread go first. The box for the
  reason of a denial takes 84 px more, and in a window lower than 760 px one part scrolls while it is open. "The card
  at every size" (`RequestCard.sizes.browser.test.tsx`) measures this around every size at which the card changes its
  layout.

## Colours

Both frames draw with the tokens of `src/styles/tokens.css`: `@theme static` has the dark ones, which the classic view
always has, and `:root[data-theme="light"]` the light ones. A second name for a token under "Names of the classic frame"
is for that frame alone. This is the lowest contrast of each against the four grounds (`void`, `surface-0`, `surface-1`,
`surface-2`), by WCAG 2:

| Token | Used for | Dark | Light |
| --- | --- | --- | --- |
| `--color-fg-bright` | Titles, answers | 13.49 | 13.09 |
| `--color-fg` | Text | 7.66 | 6.75 |
| `--color-fg-muted` | Times, labels | 4.91 | 4.67 |
| `--color-amber` | Needs you, a limit, a deadline | 8.84 | 4.90 |
| `--color-rose` | Failed | 6.34 | 5.23 |
| `--color-live` | Working | 9.30 | 4.83 |
| `--color-border-control` | The outline of a control | 3.48 | 3.28 |
| `--color-spine` | The line of the record and its marks, a link's underline | 3.05 | 3.04 |

`tokens.browser.test.tsx` and `shell.browser.test.tsx` hold 4.5:1 for words and 3:1 for marks and controls in both themes and both engines.
`--color-fg-muted` on `surface-0` in light has the least room of the words: a darker ground there needs a darker token.
`--color-spine-faint` is below 3:1 on every ground, so it may only repeat what something else says.
