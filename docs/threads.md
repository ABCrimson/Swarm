# Threads

> What decides a thread's state, when a question may be answered, and what the thread view must not claim.

---

Threads shows every worker as one thread: a rail with all of them, and the one that is open with its turns,
its open question and a message box. It reads the same event log as [the Recorder](recorder.md), whose list of
what the log does not say holds here too.

| Where | What it owns |
| --- | --- |
| `src/lib/thread/` | Everything that decides: a thread's state, its turns, its receipts, what a question asks for, the words for money. No React, and only `hold.ts` and `read-on.ts` touch the browser. |
| `src/components/thread/`, `shell/`, `home/` | What is on screen: the open thread, the frame with its rail, and what stands there while nothing is open. `shell.css` styles all three. |
| `src/store/answers.ts` | The one place of this view that sends an answer to a provider. |

## One State For Each Thread

`threadStatus` (`status.ts`) returns the first of these that holds: a question that a person can answer; a turn that
runs here and is in no log yet, as working; the last turn failed or reached a limit; a turn that is open, as working, waiting or silent; a message in the queue; a
finished turn nobody has seen; stopped; ended; new or idle. `URGENCY` is another order, the one that sorts the
rail and gives a family its one mark: needs you, failed, limited, working, waiting, queued, finished, silent,
stopped, new, idle, ended. A new state needs a place in both.

- **`Worker.state` is never asked.** It is the state of the worker's shell. A shell can exit while its agent
  works on, and an agent can wait for an answer in a shell that calls itself running.
- **Nothing is called ended before `list_workers` has answered.** `alive` is `null` until then.
- **Only the provider's words say that a limit was reached.** No event does, so `LIMIT_WORDS` reads the error
  text. A full context, a full disk and a busy server are other failures and must not match.
- **The live session is ahead of the log.** The recording lags behind it, and the log of an older build holds nothing of
  a turn before its first whole block. So `threadStatus` takes the turn of the session as `running`; without it a thread
  would say "Queued" while its answer is being written.
- **A clock never runs back, and claims no start that nobody knows.** A turn begins with its `agent_turn_dispatched`. In
  a log without that row its start is its first event, which is later than the first word this window heard: the earlier
  of the two stands, and without either the thread is "Working", with no time.
- **The queue holds the messages of every window** (`queueOf` in `threads.ts`): those that the log leaves waiting, and
  what this window sent that the log does not hold yet.
- **A parent stands where its most urgent child puts it** (`family` in `threads.ts`). A start names the worker that made
  it, and only that makes a child. A child that was put away, or that is not heard of, counts for nothing, and one whose
  turn ended before its parent was put away does not bring the parent back. What a child asks is known also where a part
  of its parent's log is missing. A parent that needs you only for a child comes in behind whoever needs you as urgently,
  has a hollow mark with a dot in it, and is not counted among those who need you (`needing`): nobody can do anything
  there. A row that is on screen keeps its place (`railOrder`).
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

## When A Question May Be Answered

An answer runs a command, and the buttons of a new question can appear under a pointer that is already on its way
down. So `RequestCard` counts a press only when all that applies to it holds:

| Rule | Where | What holds it |
| --- | --- | --- |
| The card stood still on screen for 500 ms. A card with an edge that moves more than 2 px starts again. | `useArmed` with `moving` | `useArmed.moving.test.tsx`; "starts the half second again when the card is pushed 3 px" (`RequestCard.browser.test.tsx`) |
| The press began after that, and the card did not start again before it ended. | `note`, `press` and the `round` of `useArmed` | "never allows presses that began before the card was live, however many follow" (`RequestCard.test.tsx`); "answers nothing when the card moved under a Space that was down" (`RequestCard.browser.test.tsx`) |
| Allow only: all of the request is there. | `useEvidence` | "holds Allow while the log is read for a question it had not loaded" (`RequestCard.test.tsx`) |
| Allow only: the first line, or the first two rows of a longer one, has been on the glass for 500 ms once. It is the name of the tool, or the command begins there. | `useShownToEnd` over `.exact-start`, `readStart` | "is read and allowed by presses at one place where the first line has two rows" (`RequestCard.browser.test.tsx`); "is not allowed at the end of what was never seen from its beginning" (`RequestCard.test.tsx`); "never allows a tool whose name, or a command whose place, was not on the glass" (`RequestCard.browser.test.tsx`) |
| Allow only: the last line has been on the glass for 500 ms, and is there when the press begins and when it ends. On the glass means that a pointer would hit it at both its ends and in its middle, along its first and its last pixels, and every row above it that is whole in the view as well: scrolled away, under anything at all, behind a keyboard on the screen or outside a zoomed page, it takes the 500 ms again. No letter may stand past the edge of the well. A page that is zoomed in too far to show a whole row says "Zoom Out To Allow". | `useShownToEnd` with `live` | "allows nothing while something lies over the last line", "allows nothing while a toast lies over the first lines", "draws no letter past the edge of the command" and "does not take a last line that a clip hides for one that was seen" (`RequestCard.browser.test.tsx`); "Allow lives only while the command is on the glass" (`e2e/thread.spec.ts`) |
| A press on a held Allow reads on instead, says why the first time, and holds Allow for 500 ms more. It brings the first rows into view before anything else, and then the first row that was not shown yet, wherever somebody has scrolled to since: a row is shown once it was whole on the glass for 500 ms, and what a press scrolls to is not left before that. It scrolls nothing away that lies under something. Whoever was shown all of it goes back to the end by one press. | `readFurther` and `read-on.ts`, `useShownRows`, `inView` of `useShownToEnd`, `usePause` | "does not read on past a line that a toast lies over" and "reads on by presses from the first line that was not shown, after End" (`RequestCard.browser.test.tsx`); "scrolls on when a held Allow is pressed, says why once, and starts the half second again" (`RequestCard.test.tsx`); "six lines are read and allowed by a few presses at one place" (`e2e/thread.spec.ts`) |
| Whoever scrolls past lines by hand, with End or a flick of the wheel, may allow all the same. The card then says how many lines were passed, in the place where it says why Allow is held. | `passed` of `useShownRows`, `pastOf` | "says how many lines were scrolled past, and leaves Allow free" (`RequestCard.browser.test.tsx`) |
| Two presses 150 ms apart answer nothing, and a key that is held down is one press. | The rules above, `onKeyDownCapture` | "two presses of Allow 150 ms apart", by pointer and by Enter, and "an Enter that is held down on Allow is one press, however long" (`e2e/thread.spec.ts`) |
| Deny waits for the first two rules alone: to refuse what nobody has read is safe. After an answer that could not be sent, both buttons wait 500 ms again. | `onDeny` | "can deny a command nobody has read, and not allow it" (`RequestCard.test.tsx`) |
| One question gets one answer, whichever frame gives it and however often it is pressed. | `useAnswers` | "sends one command, whoever presses and however often" (`answers.test.ts`) |

- **The classic chat asks for the same, with the same hooks, and reads nothing on by itself** (`PermissionRow` in
  `AgentChat.tsx`). Its Allow and Deny start their 500 ms again when their row moves, because a question that comes
  pushes another's Allow under the pointer. Its Allow waits until the row's head, with the whole name of the tool, was
  on the glass for 500 ms once, and the whole last line of the arguments as well, which has to be there when the press
  begins and when it ends. A line under the fade at the transcript's upper edge (`fades`) does not count. A held Allow
  says what it waits for; one beside lines that somebody scrolled past is live, and says how many. It counts the lines
  as they are drawn (`unit: "row"` of `useShownRows`), because a command of many lines is one paragraph there. The
  number speaks of the arguments alone, not of the provider's own message above them.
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
- **A held button of the card is `aria-disabled`, never `disabled`.** A disabled button loses the focus and hears no press, and
  a press on a held Allow has work to do.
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
  command its directory and its description, which is a remark of the agent's, and beside a request of Codex's the
  reason. To every other tool a description is input to act on, so all of its fields are lines, those that are null
  too. Codex alone writes null for what it leaves out.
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
- **The card names the thread's worktree, and claims no more of the place.** Claude Code's requests name none, and its
  shell stays where the command before it went: after `cd sub` the next one runs in `sub`. A place that a request names
  and that is another is a line, so where there is none the command runs in that worktree or the request does not say.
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
  went. Of every other one the thread says "Swarm Does Not Know Whether The Agent Received This Message.": a reply was lost, Swarm
  died, the server of an idle thread died before the first word (`unknown` in `heard-turns.ts`), or Codex never
  acknowledged it (`isUnacknowledged`). Whoever reads "Not Sent" sends it again, and work would be done twice, so
  under those words it says to look for the work first.
- **What was typed for a worker that is gone is shown once.** Its chat goes with it, so `heard-turns.ts` keeps the text.
  What is proven unsent stands in the box "Not Sent" unless the transcript has it. An older log ends such a message with a receipt that is
  a whole turn and names nobody (`onlyReceipt`), so `unheardReceipts` gives those out in order. A server that dies says
  no end at all: there a newer list of sessions that leaves the worker out is the end (`isGone`).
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
  Allow is held.
  A log without the id ties them by the tool and the same input (`sameInput` in `payload.ts`), where a path is compared
  whole: Claude Code asks with the full path of a file that its call names as it was typed, from the worker's folder or with
  `~/`. No log names the home folder, so any whole path that ends as such a one does is the same file. There, a call
  that had its result before the question came is not the one that is asked about. While the question is open it alone
  stands there, and also where neither an answer nor a result was recorded.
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
- **One question is asked at a time, and each other open one is named in its turn:** "Asks", what it asks for, and "Answer
  The Question Below First". It does not fold away while it waits.
- **What a provider did itself has a row, "Recorded",** with its kind and what it was about: a search of the web, a
  picture, a message to a sub-agent. It is any `agent_block` that is no text, no thought and no call (`blockItem` in
  `turns.ts`), so "No Step Recorded" is said only where nothing was recorded.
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
- **A gap is called lost only after a read of it failed.** Until then the page says "Part Of This Thread Is Still Being
  Read." (`closing`): a thread that is opened again can have one when the shared log was read anew and begins after what
  was held. After a failure the alert stands until the gap is closed, also while the next jump has it read again; the
  next visit and "Read It Again" start over. "Load Earlier Turns" asks for it too.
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

## Two Frames

`App` holds the classic view and the threads as two frames, each in an `<Activity>`, and shows one. The threads and
their stylesheet are a chunk of their own that loads with the first visit.

- **A hidden frame keeps its state and its DOM, and runs no effects.** Its subscriptions, timers and observers stop,
  and its cleanups run as if it were unmounted. So everything that must go on whichever frame is on screen stays in
  `App`: the event bus, the worker and session events, the alerts, the settings, the toaster, the command palette.
- **`useColorTheme` sets `data-shell` and `data-theme` on `<html>`, and its cleanup takes them off.** They stand on the
  root because dialogs and toasts are drawn outside both frames and need the colours of the one on screen. A rule of
  `shell.css` that reaches outside `[data-frame="threads"]` changes the classic view. The hook also gives the command
  palette its theme commands (`frameCommandsAtom`) while the threads are on screen: they load with the threads.
- **The focus must never rest on `<body>`,** where no key of the frame is heard. `useKeptFocus` gives it back after a
  press on nothing and after a resize that hides what had it, `useHandOff` after a card that goes, and `ThreadShell`
  after a row that moves. WebKit gives a pressed button no focus and takes it from the one that had it, so
  `useKeptFocus` focuses a pressed button of the rail itself. A thread that has ended has no message box, so its
  transcript gets the focus and the keys scroll it. A line at its side marks that, because a ring there would frame the
  whole window.

- **A thread that comes to wait is said where the rail is not heard or not seen:** by a `role="status"` line of
  `ThreadShell`, which counts the others, and by the number beside the way back in a window of one column. The line is
  in the shell and not in `App`, because every byte there is on the first screen; so it is silent in the classic view,
  which has its own alerts.
- **A transcript keeps a reader's place while the window lives:** the turn at its top edge and how far away it was,
  not a scroll offset, because what is above and below may have grown (`Scroller` in `ThreadTile.tsx`).
- **A sent message brings the end of the transcript into sight,** wherever its reader was, because its turn begins there.
  Nothing else moves a reader. Whoever is 80 px or more from the end has a way back (`ToLatest.tsx`): in the row
  of the cost, under the button that sends. Where a question takes that row in a low window, or no message box is there,
  it stands over the foot of the transcript, and never on the card or on the last line
  (`ToLatest.browser.test.tsx`).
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

The frame's tokens are in `src/styles/tokens.css`, under `:root[data-shell]` for dark and
`:root[data-shell][data-theme="light"]` for light. This is the lowest contrast of each against the four grounds
(`void`, `surface-0`, `surface-1`, `surface-2`), by WCAG 2:

| Token | Used for | Dark | Light |
| --- | --- | --- | --- |
| `--color-fg-bright` | Titles, answers | 13.49 | 13.09 |
| `--color-fg` | Text | 7.66 | 6.75 |
| `--color-fg-muted` | Times, labels | 4.91 | 4.67 |
| `--color-amber` | Needs you, a limit, a deadline | 8.84 | 4.90 |
| `--color-rose` | Failed | 6.34 | 5.23 |
| `--color-live` | Working | 9.30 | 4.83 |
| `--color-border-control` | The outline of a control | 3.48 | 3.28 |
| `--color-spine` | A link's underline | 3.05 | 3.04 |

`shell.browser.test.tsx` holds 4.5:1 for words and 3:1 for marks and controls in both themes and both engines.
`--color-fg-muted` on `surface-0` in light has the least room of the words: a darker ground there needs a darker token.
`--color-spine-faint` is below 3:1 on every ground, so it may only repeat what something else says.
