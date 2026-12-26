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
| Allow only: the last line has been on the glass for 500 ms, and is there when the press begins and when it ends. On the glass means that a pointer would hit it at both its ends and in its middle, and every row above it that is whole in the view as well: scrolled away, under anything at all, behind a keyboard on the screen or outside a zoomed page, it takes the 500 ms again. No letter may stand past the edge of the well. A page that is zoomed in too far to show a whole row says "Zoom Out To Allow". | `useShownToEnd` with `live` | "allows nothing while something lies over the last line", "allows nothing while a toast lies over the first lines", "draws no letter past the edge of the command" and "does not take a last line that a clip hides for one that was seen" (`RequestCard.browser.test.tsx`); "Allow lives only while the command is on the glass" (`e2e/thread.spec.ts`) |
| A press on a held Allow reads on instead, by whole lines and one at least, says why the first time, and holds Allow for 500 ms more. It brings the first rows into view before anything else, and scrolls nothing away that lies under something. Whoever was at the end goes back to it by one press. | `readFurther` and `read-on.ts`, `inView` of `useShownToEnd`, `usePause` | "does not read on past a line that a toast lies over" (`RequestCard.browser.test.tsx`); "scrolls on when a held Allow is pressed, says why once, and starts the half second again" (`RequestCard.test.tsx`); "six lines are read and allowed by a few presses at one place" (`e2e/thread.spec.ts`) |
| Two presses 150 ms apart answer nothing, and a key that is held down is one press. | The rules above, `onKeyDownCapture` | "two presses of Allow 150 ms apart", by pointer and by Enter, and "an Enter that is held down on Allow is one press, however long" (`e2e/thread.spec.ts`) |
| Deny waits for the first two rules alone: to refuse what nobody has read is safe. After an answer that could not be sent, both buttons wait 500 ms again. | `onDeny` | "can deny a command nobody has read, and not allow it" (`RequestCard.test.tsx`) |
| One question gets one answer, whichever frame gives it and however often it is pressed. | `useAnswers` | "sends one command, whoever presses and however often" (`answers.test.ts`) |

- **A held button is `aria-disabled`, never `disabled`.** A disabled button loses the focus and hears no press, and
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
  own worktree is one too. The card's facts leave out of the lines only what the card says itself (`CardSays`).
- **The card says "Runs In" only when the request names the place.** Claude Code's names none, and its shell stays where
  the command before it went: after `cd sub` the next one runs in `sub`. There the fact is "Worktree", which says no
  more than whose thread it is.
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
  ended is dropped as well: its last block is there, whole or cut. Nothing else may add the two up, or words appear
  twice or vanish for a moment.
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
  not sent stands where it was sent, with the reason and without a number, and says nothing about files. One whose
  end nobody recorded, because a reply was lost or Swarm died, says "Outcome Unknown.": whoever reads "Not Sent" would
  send it again, and work would be done twice. The same holds for a message that Codex had and never acknowledged
  (`isUnacknowledged`).
- **What was typed for a worker that is gone is shown once.** Its chat goes with it, so `heard-turns.ts` keeps the text.
  It stands in the box "Not Sent" unless the transcript has it. An older log ends such a message with a receipt that is
  a whole turn and names nobody (`onlyReceipt`), so `unheardReceipts` gives those out in order. A server that dies says
  no end at all: there a newer list of sessions that leaves the worker out is the end (`isGone`).
- **Words that a stop cut short stand once, as "Cut Off Here".** `agent_block.partial` marks them. Claude Code can write
  an interrupted answer as a block without that mark; then only the end of the turn says that it was stopped.
- **Only a call with a result is said to be done.** In a turn that is over, one without it "Began" and has "No Result
  Recorded": nothing says how far it came. So too in a thread that has ended with its turn open, as when the app was
  closed: its process is gone, and nothing runs there.
- **What ended a question is read from its own row and never guessed** (`by` of `agent_permission_resolved`). It decides
  whether the call was to run (`mayRun`), above every word of the call's result, and it says who answered. "You" is
  whoever uses this Swarm, in any window. Only of a question that the provider withdrew does the row not tell what came
  of its call: there the call's result does, or nothing.
- **In a log without that row, what this window answered stands** (`answerFor`). Such a log says what was answered only
  with the call's result, so a process that dies after an Allow leaves a request that looks unanswered. The call began
  all the same, may have written, and is counted.
- **Where neither the log nor this window knows an answer, none is denied.** Another window may have allowed the call
  before it was cut. Its question says "No Answer Recorded", and its turn "No File Edits Were Recorded.".
- **A call that had not begun when the turn was stopped is another matter.** Claude Code then writes a result that is an
  error, in words of its own (`isNeverAnswered` in `recording.ts`): the call was "Not Run", and did not fail, whether
  its question was open or nobody was asked about it yet. The result of a call that was stopped while it ran opens
  with the same words and takes them back further on (`isStoppedRunning`): that call ran, and may have written. An
  Allow stands above either.
- **No call of Claude Code's begins before the one that it asked about has a result** (`goesFirst` in `turns.ts`). It
  names all the calls of a message at once, asks about the first and lets the others wait. So a later one is not
  drawn as "Running" while the first is open or runs, and is "Not Run" where the turn ends there. Only what reads or
  searches may run beside it, and Codex may run commands side by side.
- **A turn that a person stopped was "Stopped By You", in ink.** `cancelled` says it for a Stop, a kill and a closing
  app. Its process can have ended with it, which the line then says. In a log without `cancelled` the turn that a kill
  ended is found by `killedTurn` and was "Stopped", as is one whose worker another worker killed. A process that ended
  by itself is a fault, also when its worker is killed later.
- **A result can come after the end of its turn.** Codex leaves commands running. It is added to its step and opens no
  turn, and one whose call this window never heard is left to the log (`isNoTurns`).
- **While the log cannot be read, what this window hears still stands,** under the words that say so, with no numbers.
- **A turn has a number only when every turn before it is loaded** (`isWhole`).
- **A receipt counts what was done, not what was asked for.** Files read and edited are different files, each with a
  result that is no error. Tests, searches and commands are counted by call. A call that was denied, ran out of time
  or was stopped at its question did not run, and one of which no answer is known is not said to have: neither is
  counted.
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
  `useKeptFocus` focuses a pressed button of the rail itself.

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
  420 px of height, or 480 px beside an answer that was not sent, the lines of the thread go first. "The card at every
  size" (`RequestCard.sizes.browser.test.tsx`) measures this around every size at which the card changes its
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
