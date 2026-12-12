# T58 follow-up: fork button and messages to busy sub-agents

You reported two problems:

- The fork button covered the message text when you hovered.
- Your direct messages to a sub-agent got queued and never showed in the app, as if they were ignored.

Both are fixed.

## Done

- **Fork button below the message.** "Fork from here" now sits under an agent's reply, and "Edit and fork" under your message. Each still appears only on hover, and neither covers the text.

  ![Fork button below the reply](img/t58-fork-below.png)
- **Why your messages vanished.** A message sent while a sub-agent is mid-turn waits in a queue until the turn ends. A turn can be long: the sub-agent may be waiting on a question, a permission or its own sub-agents. Until now the app showed nothing until the agent read the message. If the agent was stopped first, the message was dropped without a word. A writer is stopped as soon as it's merged, so this happens often.
- **Queued messages now show.**
  - **In the agent's chat:** a faded bubble at the bottom, "Queued: asker reads it when its current turn ends." When the agent reads it, it becomes a normal message in the conversation.
  - **In the team drawer:** a row "You → asker" tagged *queued*.
  - **If the agent stops first:** the bubble stays and reads "Not delivered: … stopped before reading it," and the drawer tags it *not delivered*.
- **Daemon.** It tracks your messages that the agent hasn't read yet and sends them to the app with the agent list. Each one is cleared when the agent reads it. Resuming the agent clears any undelivered ones.
- **DESIGN.md** now describes this under "Message a sub-agent".

## Evidence

- `npm test`: 20 files, 165 passed, 5 skipped. Typecheck is clean.
- The daemon test now checks this case: send a message during a slow turn, see it listed as queued, then see it read and cleared.
- **Live check on Claude Code** in the dev app:
  - A lead started a sub-agent, asker, which asked "Pick a fruit". I left the question open, so asker stayed mid-turn.
  - From the team drawer I sent asker "Also say the word kiwi in your reply." The message showed as queued in the drawer and in asker's chat.

    ![Queued in the drawer](img/t58-queued-drawer.png)

    ![Queued in the chat](img/t58-queued-chat.png)
  - I answered "Pear". asker's turn ended, it read the queued message, the bubble became a normal message, and asker replied "Pear, kiwi".

    ![Read and answered](img/t58-queued-read.png)

## Issues still open

- **A sub-agent can't read your message mid-turn.** Claude Code takes one message per turn here, so a message to a busy agent waits for its turn to end. The app now shows that wait, but doesn't shorten it.
- **Queued list kept in memory only.** If the background service restarts, the app forgets which messages are queued. The messages themselves still get delivered.
- **A merged writer can't get your message.** A writer is stopped once it's merged, so a message queued to it is shown as not delivered rather than sent.
- **Codex not checked.** HussHuss's Codex still isn't signed in (T46).
