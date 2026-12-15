# On-device acceptance checklist

These are scenarios that automation cannot cover and that a person has to check in a real terminal, on a real phone, or in a real editor. They were collected here from the specs of P34–P60 (P62j, tech debt #28). They are grouped by feature, and within each group the items most likely to break come first. When you go through an item, tick its box and note the date and what you found. Log any problem as debt or fix it as usual.

Default environment: Windows 11 + Windows Terminal (PowerShell), tau run from source (`npm run tau`), the model is DeepSeek's official endpoint. Items marked "WSL" are done in tmux inside WSL (for the repository copy, see `scripts/wsl-copy.sh` in development.md).

## 1. Fullscreen display and mouse (Windows Terminal; P62 switched to Ink 8, so check this group first)

- [ ] **Resize the window by dragging its edges** (P62h): during and after resizing there is a single input box, no leftover borders, the conversation is still there, and lines whose width changed are rewrapped. Repeat with `--inline`: the history in the scrollback is rewritten at the new width and the input box is not duplicated.
- [ ] **Scrolling**: the mouse wheel and PgUp/PgDn scroll the conversation. After scrolling to the bottom, new output keeps following. Scrolling up while a long reply is still being written does not pull you back to the bottom.
- [ ] **Selecting and copying** (P34, P62h): drag-select a passage, double-click to select a word, triple-click to select a line, then paste into Notepad. The content matches the screen (Chinese, wide characters, and link text are all correct).
- [ ] **Clicking** (P34): clicking a tool block expands and collapses it; clicking an option in the approval panel selects it; after typing `/`, clicking an item in the menu selects it.
- [ ] **Ctrl+F search** (P34): typing a keyword jumps to and highlights the match, Enter goes to the next one, Esc exits.
- [ ] **Complete right border** (P38): the right border of the input box and the approval panel is present at every width.
- [ ] **Tab progress** (P34): while a turn runs, the Windows Terminal tab shows progress and the title spins.
- [ ] **Links** (P38): links in replies open with Ctrl+click and are displayed without `(url)`.

## 2. Input and keys (Windows Terminal)

- [ ] **Shift+Enter for a new line** (P38, relies on win32-input-mode): inserts a line break in the input box instead of sending. Only Enter sends.
- [ ] **Chinese IME candidate window** (P38): when typing with a Pinyin IME, the candidate window appears at the cursor in the input box, not at the bottom of the screen. Check once in fullscreen and once with `--inline`.
- [ ] **Editing keys** (P38): Home, End, Delete, Ctrl+←/→, Ctrl+Backspace, and Ctrl+Z (undo) all work as expected in the input box.
- [ ] **Queueing with Tab** (P38): while a turn runs, type a sentence and press Tab. It is sent after the current turn.
- [ ] **Right-click paste** (P38): right-clicking pastes the clipboard text into the input box, and multi-line text is folded into one block.

## 3. Clipboard and images (Windows)

- [ ] **Paste a screenshot with Alt+V** (P36): take a screenshot with Win+Shift+S and press Alt+V in the input box. The path of a temporary image file is inserted. After sending, the model can describe the image.
- [ ] **Paste a file** (P36): copy a file in File Explorer; Alt+V inserts its original path.
- [ ] **When there is no image** (P36): when the clipboard holds only text, Alt+V pastes the text.

## 4. Notifications (Windows)

- [ ] **Turn finished, waiting for approval** (P34): run a command that needs approval and switch to another window. You get a system notification saying it is waiting for your approval. Approve, switch away again, and you get a "done" notification when it finishes. Nothing is sent while the window is in front.
- [ ] **Questions from `ask_user`** (P35): when the model asks a question while the window is not in the foreground, you get a notification.
- [ ] **`push_notification`** (P46): ask the model to send a push notification while you are away from the terminal. A system notification pops up on Windows.

## 5. MCP web sign-in (P62f changed how links are opened on Windows)

- [ ] **`tau mcp login <server>`**: against a real server with `"auth": "oauth"` (Linear, for example), the authorization URL opened in the browser is complete (all parameters after `&` are present; P62f fixed the truncation at the first `&`). After signing in, you return to the local callback, and `tau mcp list --check` shows the server as connected. After `tau mcp logout`, connecting again asks you to sign in again.
- [ ] **The server asks you to open a web page** (P44's elicitation URL mode): the dialog shows the full URL and the domain. After you agree, the browser opens it with the link intact.

## 6. Resident server and multiple clients (Windows)

- [ ] **Two real terminals on the same session** (P58): run `tau` in one PowerShell window (it starts the server automatically) and `tau -c` in another. Each side sees the other's messages, replies, and tool output. When one side answers an approval, the panel on the other side closes.
- [ ] **Closing the window that started the server** (P58): close the first window while a turn is still running. The turn still finishes in the second window, and `tau serve status` shows the server is still up.
- [ ] **`tau serve stop` and `restart`** (P58): after stop, `tau serve status` reports it is not running. After changing `~/.tau/models.json`, `tau serve restart`, and new sessions use the new model.
- [ ] **Administrator terminal** (P58): start `tau` in a Windows Terminal opened with "Run as administrator". The first line says the resident server is not used, and the session runs normally in its own process.

## 7. Phone (P59)

- [ ] **Pairing on the local network**: run `tau serve remote on` and `tau serve pair`, then scan the QR code with the phone. After pairing, the page lists the sessions running in the terminal. Join one and send a message; the reply appears as it is written. Answer an approval, and the panel in the terminal closes.
- [ ] **Network loss and sleep**: lock the phone for a while and unlock it. The page reconnects by itself and fills in the replies from that period.
- [ ] **Sending a photo**: attach a photo in a session. The model can describe it.
- [ ] **Tailscale** (if you have it): after `tailscale serve --bg 7700`, open the HTTPS address. Pairing and use work the same way.

## 8. Editor (Zed, P60)

- [ ] **Terminal sessions in the history**: tau's history list in Zed shows the sessions open in the terminal. Open one and send a message; it appears in the terminal.
- [ ] **Approvals stay in sync**: send a message in Zed that needs approval and answer it in the terminal; the request in Zed disappears. The other way round, answer in Zed and the panel in the terminal closes.
- [ ] **Messages sent elsewhere**: messages sent in the terminal appear in Zed's panel (how Zed renders updates outside the spec has to be checked on a real setup).

## 9. Sessions and commands (real terminal)

- [ ] **Automatic title** (P34): after a new session runs one turn, the `/resume` list shows the title the model generated.
- [ ] **`/handoff`** (P37): pressing Esc while the spinner runs cancels it. If you do not cancel, you land in a new session whose input box holds a prompt structured as Context / Files involved / Task. `/session` shows the source session, and `/resume` can still go back to the original.
- [ ] **`/diff` during a run** (P39): `/diff` shows the changes even while a turn is still running.
- [ ] **Copying in the session tree** (P39): select an entry in `/tree`, copy its content, and paste it.
- [ ] **Esc stops a hook** (P35): configure a `PreToolUse` hook that runs `sleep 30`. After it fires, press Esc. The hook is terminated and the call is not executed.

## 10. Real model (DeepSeek)

- [ ] **Questions and hooks** (P35): in the TUI, ask the model to "ask me which approach to use before making changes". After you pick one, the model follows it. Configure `PostToolUse` on `edit|write` to run `tsc` and get the model to write a type error on purpose; it sees the error in the same turn and fixes it. Make `PreToolUse` exit with 2 for `git push --force`; the model receives the reason and takes another approach.
- [ ] **Status line** (P37): configure a status line script that prints the model and the context percentage, run a few turns, and check that the numbers change.

## 11. Network

- [ ] **MCP over HTTP through a proxy** (P40): set `HTTPS_PROXY` to a local proxy and connect to an HTTP MCP server. The proxy shows the connection. Addresses in `NO_PROXY` connect directly.
