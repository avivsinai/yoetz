# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.133] - 2026-12-28
### Added
- ChatGPT recipe JSON, JSONL completion events and saved responses now show the backend’s `thinking_effort` beside `model_slug`. It is `null` when unavailable. The picker’s `model_used` label stays unchanged.


## [0.5.132] - 2026-12-27
### Changed
- A Gemini web answer comes back about 80 seconds sooner. Yoetz now waits about 10 seconds, not 90, after Gemini marks the answer as complete. If the text still changes, the wait starts again.


## [0.5.131] - 2026-12-27
### Fixed
- A ChatGPT, Claude or Gemini run through the native extension works when the Chrome profile has no open window. It stopped with "No current window"; yoetz now opens a new window in the background.


## [0.5.130] - 2026-12-27
### Changed
- Update the browser recipe YAML parser to `serde-saphyr` 3.1.0. Recipes work as before, also with quoted numbers such as `timeout_ms: "5000"`. One rare form changes: write `!!int 5`, not `!int 5`.


## [0.5.129] - 2026-12-25
### Fixed
- A web run that loses its connection or fails in the browser after the prompt was sent no longer continues on another browser transport or advises a rerun, which could submit the prompt twice. This now also holds when the native extension connection is lost, and when the live-attach daemon reports the failure, stops, or does not answer. An error from a live-attach daemon of an older version is recognized too.
- When the native extension connection is lost and the extension does not answer the reconnect, the run fails after 60 seconds instead of waiting for up to the full `wait_timeout_ms`.
- `ask`, `review`, `council`, `generate image` and `pricing estimate` no longer refuse a model ID that the registry does not list; the provider decides. Yoetz warns with similar IDs (`generate image` does not check the registry). A user with only `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` could not run any of that provider's models. `--allow-unknown` now always works; it silences the warning. A budget flag still refuses a model without a price.
- `yoetz models sync` and the daily auto-sync keep the known models of a source that they could not read, and say so. Before, a sync during an OpenRouter outage deleted all its models. Auto-sync also accepts a catalog that got shorter, so new models no longer stay hidden.
- ChatGPT: one failed backend read at the start of a run no longer lets a short interim caption come back as the final answer. Yoetz now needs three failed reads, and a page that is no longer generating, before it accepts the page alone as proof (with the `finality_anchor=dom_only` warning). A run whose backend read is refused, because a parallel run met the rate limit, now waits for the end of the cooldown or for `wait_timeout_ms`; before, the caption could complete it. Yoetz does not read the backend with the temporary conversation id of a new chat. A backend outage while ChatGPT is still generating no longer ends the run; it waits until `wait_timeout_ms`. If a new chat keeps its temporary id, the page alone is still the proof.
- ChatGPT: when the "Too many requests" modal covers an answer that is already on the page, the run closes the modal once and keeps waiting instead of failing. The result comes only after the cooldown (15 minutes or more), when the backend confirms the answer; if `wait_timeout_ms` ends first, the run fails as `response_timeout` and the message names the rate-limit modal. The cooldown is still armed, and a modal without an answer behind it still fails the run, now as `manual_handoff` with `state: rate_limited`.
- `yoetz models frontier` without a match now says on stderr, in every output format, where the registry gets its models and what to do without an OpenRouter key.
- `council` saves each model's answer in `<session_dir>/models/` when that model ends. Before, it wrote the files after the slowest model, so an interrupted run lost the answers that were already paid for.
- A result that does not match `--output-schema`, or that cannot be saved, no longer hides the paid answer: `ask`, `review`, `council`, `generate` and browser recipes print it, then exit non-zero with the error. A schema that is missing or not valid now stops the command before the paid call.
- A finished ChatGPT or Claude answer over the CDP transport is no longer lost when the browser connection check after the run is slow or fails, when the live-attach state cannot be saved, or when Claude's conversation URL cannot be read.
- After a finished CDP or dev-browser run, a local output error (for example `--output-final` to a bad path) no longer starts the next browser transport, which could send the prompt again.
- Chrome extension runs no longer end because of a bad bookkeeping file: when the native host cannot read or write one of its status files, it writes the error to stderr, keeps every running job, and repairs a damaged instance file at the next heartbeat.
- An attached file that is edited after its upload no longer stops the reconnect of a run that only waits for its answer; the files are checked again only when the site needs them again. A file whose content changes while it is being uploaded ends the run with `bundle_validation_failed` instead of an upload from memory.
- The native host reads each upload chunk from disk when it sends it. It no longer holds the whole upload in memory for the length of the run, and it no longer rewrites its instance file for every chunk.
- Browser recipes start faster: the choice of the route no longer asks the extension for its jobs and telemetry (up to 10 s each when it does not answer), and a run that can only use the extension no longer asks the live-attach daemon or says that it uses the auto-connect path.
- A glob for `-f` no longer selects gitignored files, so `-f "ext/**"` leaves out `node_modules`. To send ignored files, name the file or the folder. Hidden files that a glob matches are still included, unless they are gitignored.
- The daily model catalog refresh stops after 5 seconds and keeps the known models until the next day. Before, a catalog that did not answer could hold up `ask` for minutes. `yoetz models sync` still waits for the full `--timeout-secs`.
- Claude: an answer keeps its paragraphs, lists, tables, headings and code blocks as markdown. Before, a Claude answer came back with this structure glued together.
- ChatGPT: the same now holds for an answer that Yoetz reads from the page (`extension inspect`, and a run with the `finality_anchor=dom_only` warning). An answer line that reads "Edit", "Share" or "Retry" is no longer dropped: Yoetz removes page buttons by their element, not by their wording.
- Gemini: code blocks keep their indentation, nested list items keep their level, and a numbered list keeps its first number.
- An answer that an API provider cut off at a token limit, refused or filtered no longer looks complete. `ask` and `review` print and save the text that arrived, set `incomplete` to `truncated` or `refused` in the JSON, and exit non-zero; `council` lists the model under `errors`, with its text; when every model ends that way, the text is on stderr and in the session's `models/*.json`. Before, most providers' cut answers passed as whole answers, and a cut Anthropic answer was only an error message.
- `--daily-budget-usd` now counts a cut or refused answer that was paid for, also when every model of a `council` ended that way.
- Anthropic API models without a known output limit may now answer with up to the model's own maximum, or 32,000 tokens for an unknown model, instead of 1,024. Longer answers cost more; `--max-output-tokens` still sets the limit.
- Yoetz no longer sends an API request again when the connection drops after the request was made, because the provider may already have billed it. When a provider asks for a wait of more than 30 seconds (`retry-after`), the command fails at once and names the wait.
- Every command starts with less work: Yoetz reads the built-in price list only when it needs it. `yoetz status` now uses about 3 MB of memory at its peak instead of 33 MB.
- `yoetz models sync` exits non-zero when it could read none of the configured sources. It still keeps the known models.
- A damaged `followup.json` in one session no longer stops every follow-up on a conversation ID or URL. Yoetz skips the file and names its path in a warning.
- The warning about an empty Gemini answer advises a higher `--max-output-tokens` only when the token limit cut the answer.
- Claude and Gemini: a short answer comes back up to about 25 seconds sooner. Yoetz looks at the page again after 2 seconds, not 30, when the first look finds no answer.


## [0.5.128] - 2026-12-23
### Fixed
- ChatGPT: a failed upload is reported as `upload_failed_before_send` while Send is still disabled, instead of waiting out the send timeout and blaming the Send button; the send diagnostics now include the current attachment tile container.


## [0.5.127] - 2026-12-23
### Added
- ChatGPT run results carry `model_metadata` in diagnostics: the sorted metadata key names of the backend answer node plus short scalar values of model/effort keys, beside `model_slug`. Observability only; it never changes `model_used` or selection.


## [0.5.126] - 2026-12-20
### Added
- API models take a reasoning effort as a model ID suffix, as the Claude and Codex CLI backends do: `openai/gpt-6.3-astra:xhigh`, `gemini/gemini-4-neon:xhigh`, `anthropic/claude-fable-5-2:max`. Claude models also get adaptive thinking.

### Fixed
- Yoetz no longer sends a default temperature of 0.1. Current OpenAI reasoning models rejected it with a 400 error, and Claude 5 models reject it too. `--temperature` is sent only when you set it.
- Gemini web runs work again: gemini.google.com now labels the Neon model "Neon" instead of "4 Neon", and yoetz stopped before the upload with "Deeper analysis (4 Neon) mode is unavailable". Yoetz now accepts the label with or without a version.
- Claude web runs no longer time out after the upload: claude.ai now shows the file name as a short visible name plus a screen-reader name, and yoetz read both as one ("promptprompt.md"). Yoetz now reads only the screen-reader name.


## [0.5.125] - 2026-12-16
### Fixed
- ChatGPT runs no longer stop on the one-time "Chat and Work, all in one place" notice: yoetz closes it. When another dialog blocks the page, the error names it instead of saying "Chat surface toggle not found".


## [0.5.124] - 2026-12-16
### Fixed
- `dump-conversation` now also captures open body-level portals (`[role=dialog]`, `[role=alertdialog]`, `[role=menu]`, `[data-radix-popper-content-wrapper]`) and the app root's `aria-hidden`/`inert` state, so a modal that blocks a run (e.g. the ChatGPT "Pro consumes usage faster" notice, rendered outside `<main>`) appears in the capture.
- ChatGPT runs: when the page looks finished but the conversation API check still holds the answer, the progress line and the timeout error say why (`backend not final: <reason>, last read <n>s ago`) instead of "generating". `model_slug` is now filled when the conversation API supplies the answer.


## [0.5.123] - 2026-12-16
### Fixed
- Update litellm-rust to 0.5.9: API requests that fail with a transient error (429, 408, 502, 503, 504 or a connection error) are retried up to three times, Gemini text answers blocked for safety are errors instead of empty answers, and OpenAI costs account for cached prompt tokens.


## [0.5.122] - 2026-12-16
### Fixed
- ChatGPT native transport: the "Pro consumes usage faster" notice is a Radix modal portal that sets `aria-hidden` on the app root, so while it is open the visible lookups return no composer and no user turns. The post-click recovery now dismisses the notice first (polling up to 3 s for it to appear), then re-reads `user_count` and the draft with the normal visible lookups and re-sends at most once — fixing the live failure in run 20261215T132121Z_cd0676, where the notice mounted because of the click and the composer/user-count reads came back empty.
- Report Gemini prompt and safety blocks as errors instead of successful empty answers.


## [0.5.121] - 2026-12-15
### Fixed
- Preserve Gemini's built-in endpoint and API key environment variable when a provider config overrides only one of them.
- ChatGPT native transport: dismiss the one-time "Pro consumes usage faster" notice before send. The notice mounts as an open dialog right after the picker sets Pro and eats the send click, leaving the prompt in the composer with no turn. `clickSend` dismisses it with "Got it" (never "Adjust effort") after model configuration and before the irreversible click, and fails closed with a typed error if it stays open. Because the confirmation could not prove whether the notice mounted before or because of the click, a failed send confirmation now also retries the send at most once when the notice is open, no user turn was accepted, and the composer still holds the prompt; otherwise it keeps the typed failure and reports the notice state in its diagnostics (live run 20261215T120915Z_2f28aa).


## [0.5.120] - 2026-12-15
### Fixed
- ChatGPT native transport: accept the 2026-12-15 GPT-6.3 Astra fresh-chat drift. "Ask ChatGPT" now proves the Chat surface on fresh pages through the existing implicit path (no toggle evidence, absence window, two stable polls; "Work with ChatGPT" still fails). The model picker targets the newest GPT-6+ versioned family row (GPT-6.3 Astra) — exact "Latest" keeps priority, but bare "GPT-6" no longer outranks a newer row; "Default" and "Older models" are never targets and GPT-5.x-only menus still fail closed. The effort reader also tolerates the new Pro status suffix ("Pro, 6 of 6. Consumes usage faster") so the inert Power slider still reads "Pro".


## [0.5.119] - 2026-12-14
### Fixed
- Update litellm-rust to 0.5.8, which ignores model costs that overflow during price conversion.


## [0.5.118] - 2026-12-14
### Changed
- Update litellm-rust to 0.5.7 for refreshed model pricing and context windows.


## [0.5.117] - 2026-12-14
### Changed
- Publish skills with a pinned version of Skild and locked dependencies.
- Document private vulnerability reporting and response targets in SECURITY.md.


## [0.5.116] - 2026-12-13
### Security
- Send Gemini API keys only in request headers over HTTPS, reject insecure remote base URLs, follow up to five HTTPS video redirects without forwarding the API key, and cap live-CDP script timeouts at Node's supported timer maximum.


## [0.5.115] - 2026-12-13
### Security
- Update `block-buffer`, `quinn-udp` and `rustix` in the dependency lockfile to address published denial-of-service and memory-safety advisories.


## [0.5.114] - 2026-12-13
### Fixed
- Custom recipe files named `gemini-*` or `gemini_*` run their own steps instead of being treated as the built-in Gemini recipe. Gemini instance-selection errors now suggest `--var extension_instance_id=<id>` rather than extension setup.


## [0.5.113] - 2026-12-13
### Fixed
- On macOS, browser recipes now read a queued final reply when the native host closes the socket immediately after sending it. This avoids an unnecessary reconnect and a possible 60-second timeout.
- The Claude browser recipe ignores login and verification phrases in chat titles and messages when the composer is present.

### Changed
- The built-in Gemini browser recipe now requires the native Chrome extension. Run `yoetz browser extension setup --gemini` or `yoetz browser extension update --gemini`. The legacy agent-browser sequence has been removed.


## [0.5.112] - 2026-12-13
### Fixed
- Gemini now opens the thinking submenu to verify Neon High and skips selecting High again when it is already checked. Browser recipe errors now include the model picker warning.


## [0.5.111] - 2026-12-13
### Fixed
- `ask` and `review`: a `cursor/` or `agy/` prefix in the model id now selects that local CLI even when the config sets `[defaults] provider`, as `council` already did. Before, the request went to the configured default provider. `--provider` with a different backend than the model prefix now fails before the call.
### Added
- New `codex` provider: `yoetz ask`, `review` and `council` can consult a model through an authenticated local Codex CLI, with no API key. Use `--provider codex --model gpt-6-astra:xhigh` or `codex/gpt-6-astra:xhigh` in a council. The optional `:<effort>` suffix sets the reasoning effort. `yoetz models list --provider codex` lists the models. The run is read-only in an empty temporary workspace with the shell, web search, apps, plugins and hooks off, and any tool event fails the consult. A repo `.env` can no longer set `CODEX_*` variables, `OPENAI_BASE_URL`, `SSL_CERT_FILE` or `SSL_CERT_DIR` for child tools.
- New `claude` provider: `yoetz ask`, `review` and `council` can consult a model through an authenticated local Claude Code CLI. Use `--provider claude --model fable:max` or `claude/fable:max` in a council. The optional `:<effort>` suffix (`low`, `medium`, `high`, `xhigh`, `max`) sets the effort. The run has no tools, no MCP, no `CLAUDE.md`, skills, plugins or hooks, and is not saved as a session. A repo `.env` can no longer set `CLAUDE_*` or `ANTHROPIC_*` variables, `OPENAI_BASE_URL`, `SSL_CERT_FILE` or `SSL_CERT_DIR` for child tools.


## [0.5.110] - 2026-12-13
### Added
- Gemini web recipe (`yoetz browser recipe --recipe gemini --bundle <file>`) on the chrome-extension-native transport: selects "Deeper analysis" (4 Neon) with High thinking, uploads the bundle, sends, waits, and returns the final answer. Native-extension-first: with a connected Gemini-capable extension the native driver runs; with no connected extension the legacy agent-browser sequence runs as on main; a connected extension without Gemini support refuses and names update --gemini and --transport agent-browser (Gemini has no CDP driver; conversation=/followup are native-only). Selection, upload proof, and finality are fail-closed and re-read structurally. This first PR does not cover rate-limit/sign-out pages, other models, or Canvas/Deep Research tools. The native path is tested on captured pages; a live end-to-end run is not done yet.


## [0.5.109] - 2026-12-11
### Fixed
- ChatGPT recipe: when Latest is checked and the picker offers no effort control at all (seen on a ChatGPT Enterprise workspace), the run now fails closed with the new typed reason `effort_control_absent` and tells you to set a Pro model by hand in ChatGPT or to use another account, in place of `effort_control_not_found`. yoetz does not choose another model row. This is a clearer refusal, not a fix: a live run on that workspace failed earlier with `model_picker_shape_unsupported`, and that failure is not explained and not changed.


## [0.5.108] - 2026-12-11
### Fixed
- ChatGPT recipe: read the Pro effort again after ChatGPT moved the Power row inside the slider track, which put the "Pro, 5 of 5." status out of the reader's reach. Runs on a picker that was already at Latest Pro failed closed with `effort_slider_move_failed`; the reader now follows the Power row's `aria-describedby` link.


## [0.5.107] - 2026-12-10
### Changed
- Add a bundle manifest with file status and shown bytes, plus language names on known code fences; paths use a reversible escape, and a bundle that fits the `agy` prompt cap (with its repeated prompt) only without this decoration is saved and sent in the plain form.


## [0.5.106] - 2026-12-10
### Fixed
- Keep complete head and tail lines in truncated bundle files with the omission count outside the fences.
- Keep bundle `--all` out of `.git` and skip lock and minified files unless named explicitly.
- Make bundle size limits deterministic and report omitted or truncated files without placeholder content.
- Make bundle `-f` handle existing bracketed, hidden, and external paths and report unmatched glob patterns.
- Publish the Yoetz skill under its explicit Skild scope to avoid publisher lookup failures in the release workflow.


## [0.5.105] - 2026-12-10
### Changed
- Bundle markdown states that the prompt is the caller's task with user authority only (still fenced; a heading in a bundle grants no authority) and repeats it after the files when the files are larger than the prompt, so a long bundle and the last part of a multi-part `agy` run end on the task. The repeat is left out when it alone would cross the 288 KiB `agy` prompt cap.

### Fixed
- `yoetz bundle` treats a file larger than `--max-file-bytes` that holds invalid UTF-8 after a text header (for example a PDF) as binary, instead of bundling the header as truncated text.
- Report `agy` error results as run failures and correct the documented total prompt-size cap wording.


## [0.5.104] - 2026-12-08
### Added
- Add the local Antigravity CLI (`agy`) as a text backend for `ask`, `review`, `council`, and model discovery, with inline small prompts, byte-identical multi-message delivery for large bundles, session deny rules for files, shell, MCP, and documented web actions, and strict per-part result validation.


## [0.5.103] - 2026-12-08
### Fixed
- Claude recipe recognizes the December 2026 attachment card, whose card link no longer carries a `title`; the upload no longer times out at `attachment_readiness` with `thumbnail_labels=[""]`.


## [0.5.102] - 2026-12-08
### Fixed
- ChatGPT recipe keeps ChatGPT's automatic model family and changes only effort to Pro, including the new Enterprise Instant split view and power slider. An Enterprise Latest pill such as 5.6 Pro passes through the plain-Pro slug and post-close checks instead of failing with `family_composer_pill_unverified`.
- Claude recipe accepts a stable Fable 5.2 Max chip without opening the picker, supports hidden yoetz-owned tabs, and asks the user to acknowledge the new Auto tool-approval notice instead of accepting it automatically, including when the chip is already selected.


## [0.5.101] - 2026-12-07
### Security
- Update `serde_json` to 1.0.157 to address RUSTSEC-2026-0649 and RUSTSEC-2026-0650.

## [0.5.100] - 2026-12-06
### Added
- Document Gemini 4 Neon setup and text requests through the direct Gemini API in the Yoetz skill.

### Changed
- Update the browser recipe YAML parser to `serde-saphyr` 2.1.1 while preserving existing empty-step syntax.

### Fixed
- Recognize ChatGPT's documented `6 Pro` picker label when verifying the Latest Pro browser recipe.
- Update `toml` to 1.2.3 so overly nested TOML configuration returns a parse error.
- A budget ledger that cannot be saved now returns the storage error instead of hanging the command.
- The live-CDP daemon starts when `XDG_RUNTIME_DIR` is set: it uses the same folder for its token, PID and socket as yoetz, and `yoetz browser doctor` finds it there.
- ChatGPT extension: one failed browser-storage write no longer blocks later backend reads until the extension restarts.
- ChatGPT extension: acknowledged terminal records are pruned from browser storage after six hours, so storage no longer fills up and blocks result delivery.
- ChatGPT extension: the rate-limit dialog recovery commands reach the page, so an answer behind the dialog is recovered instead of handed off.
- `yoetz browser extension dump-picker` captures a tab kept with `--keep-tab` after its run ends, and says when the run was started from another directory.

### Security
- A repository `.env` or `.env.local` can no longer choose what git runs, move yoetz state, or turn on yoetz safety opt-ins: `GIT_*`, `HOME`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR`, `YOETZ_*_PATH`/`_DIR`/`_BIN` and `YOETZ_*ALLOW*` keep the values the shell set. `yoetz review diff` also runs `git diff --no-ext-diff --no-textconv`.
- The live-attach daemon writes its address and token only to owner-only files (0600) in an owner-only directory (0700).


## [0.5.99] - 2026-11-25
### Security
- Update `url` to 2.5.9 to address RUSTSEC-2026-0592.


## [0.5.98] - 2026-11-09
### Fixed
- Fetch newly created release tags into the publishing checkout before tag-validating release steps run.

### Changed
- Updated the bundled LiteLLM runtime to 0.5.4 and refreshed ignore and JSON Schema validation dependencies.


## [0.5.97] - 2026-11-09
### Fixed
- `yoetz browser recipe --recipe chatgpt` no longer refuses a new chat that
  holds an unsent draft (`composer_text_chars` in the error), such as the
  prompt of an earlier run that failed before Send: it clears the draft and
  starts. Leftover attachments or an old transcript still refuse.

### Added
- Cut a release from GitHub Actions: **Actions → Release Request** takes
  version `X.Y.Z`, runs the same `scripts/release.sh` prep as a local cut
  (`--ci`), and opens the `chore(release): vX.Y.Z` PR with squash auto-merge.

### Changed
- `hyper` 1.8.1 → 1.12.0, dropping unmaintained `pin-utils` (RUSTSEC-2026-0441).


## [0.5.96] - 2026-11-02
### Fixed
- `yoetz browser recipe --recipe claude` returns Claude's answer again instead
  of waiting forever for final assistant controls: it reads the answer body
  and the Copy control in claude.ai's new message layout, and the user's own
  Copy button never counts as a finished answer (yz-ejp).


## [0.5.95] - 2026-11-02
### Fixed
- `yoetz browser recipe --recipe claude` sees its uploaded file again after
  claude.ai changed the attachment card (file name in a `title`, remove button
  labelled "Remove <file>"), so the upload no longer times out in
  `attachment_readiness` (yz-ejp).


## [0.5.94] - 2026-11-02
### Fixed
- `yoetz browser recipe --recipe claude` selects Fable 5 at Max effort again
  after claude.ai changed its model menu, on the native extension, CDP and
  dev-browser transports. When the account has no Max effort,
  the run stops with a typed `unavailable` that lists the live effort options,
  and a model-selection timeout now names the state it waited for (yz-ejp).


## [0.5.93] - 2026-11-02
### Added
- `yoetz browser recipe --thread` accepts any `--bundle` file, such as a ZIP of
  screenshots: a file that is not a yoetz bundle is copied into a new session,
  so `--thread <label> --fresh` works for binary evidence (#632).
- `yoetz bundle` warns on stderr when it leaves out binary files and lists them
  in a new `omitted_binary` JSON field, with the ZIP `--bundle` route (#622).
- `yoetz browser recipe --attach <FILE>` (repeatable) uploads more files in the
  same ChatGPT or Claude turn after `--bundle`. The native extension now takes
  40 MiB per file and 128 MiB per run (was 10 MiB), so a large evidence packet
  goes as several ZIPs without the CDP fallback. `--thread` copies every file.
  An extension older than the CLI refuses `--attach` before job start; a
  `.zip`, image or PDF is now sent with its own MIME type (#632).

### Changed
- `yoetz browser recipe --help` describes `--bundle` as any file (a ZIP
  included) and states the native upload limit. The over-limit error names
  the limit in MiB and `--attach`. The skill has a "Binary evidence" section
  with packet-size guidance (#622, #632).

### Fixed
- A native-extension recipe no longer fails with "Invalid argument (os error
  22)" when the recipe socket's peer closed: macOS EINVAL on that socket is
  treated as a disconnect and the run reconnects (#625).
- The chrome-devtools-mcp (live-attach) recipe path now prints phase progress
  on stderr in every output format (`info: chrome-devtools-mcp: attached to
  Chrome`, `uploading <file> (<size>)`, `prompt sent`, `waiting for the
  ChatGPT answer`, ...), including the "click Allow" hint, instead of going
  silent for minutes after `attempting chrome-devtools-mcp transport` (#632).


## [0.5.92] - 2026-10-25
### Changed
- Tokio updated to 1.54.1, clearing RUSTSEC-2026-0386 (tokio AsyncFd soundness
  advisory). Dependency-only change; no user-visible behavior change.

### Fixed
- Internal dependency updates past current RustSec advisories (rustls, webpki,
  quinn-proto, webpki-roots) and Node 24 in CI workflows.


## [0.5.91] - 2026-10-20
### Changed
- macOS release binaries are signed with a Developer ID and notarized when the
  signing secrets are configured, so Gatekeeper accepts a binary downloaded
  from the release page. Without the secrets they stay ad-hoc signed.


## [0.5.90] - 2026-10-19
### Fixed
- `yoetz browser extension update` without a profile selector now updates and
  reloads every connected Chrome profile, instead of failing with "multiple
  connected extension profiles". The JSON output reports each reloaded profile
  in `extension_instances` (this replaces the single `reload` and
  `extension_instance` fields). A selector still updates one profile.
- `yoetz browser extension status` shows the `extension_version` of each
  connected profile, so a profile left on an old version is visible.


## [0.5.89] - 2026-10-19
### Fixed
- ChatGPT recipe: an answer read from the conversation API no longer contains
  raw inline citation markers (`U+E200 cite U+E202 turn0search1 U+E201`, shown
  as `citeturn0search1`). The extension drops them, as the DOM path already
  drops citation pills.


## [0.5.88] - 2026-10-18
### Changed
- The minimum supported Rust version (MSRV) is now 1.89 (was 1.88).
  `serde-saphyr` 1.3 needs rustc 1.89.
### Fixed
- Dependencies: bump rustls to 0.23.46 for RUSTSEC-2026-0346..0349.
- ChatGPT recipe: Latest Pro selection no longer fails closed with
  `effort_control_not_found` when the effort is below Pro (seen on enterprise
  accounts). The picker now reopens into the last active view, so the driver
  returns from the family view to the effort slider by clicking the checked
  Latest radio instead of relying on close and reopen.
- ChatGPT recipe: Latest Pro selection no longer fails closed with
  `family_composer_pill_unverified` on a ChatGPT Enterprise workspace where
  Latest is GPT-5.6. The closed pill reads `5.6 Pro` there; a version in the
  pill now counts against Latest only when it names another family the picker
  lists (`5.6 Sol Pro`, `5.5 Pro`), and the post-close picker re-read proves
  the family otherwise.
- ChatGPT recipe: a page that opens in Work mode no longer fails with
  `chat_surface_selection_mismatch` when the one Chat click lands before the
  Chat/Work toggle is live. The driver clicks Chat again (at most three
  clicks, about 2 s apart) while Work stays selected, and failure diagnostics
  report `surface_clicks`.
- ChatGPT recipe: `--var conversation=<id>` no longer fails with
  `chat_surface_control_not_found` when the conversation page has no Chat/Work
  toggle. On a conversation page the `Ask ChatGPT` composer now proves the Chat
  surface (the Work composer reads `Work with ChatGPT`); a fresh page still
  needs the toggle, and the extension and CLI receipt checks accept the label.
- `browser extension dump-conversation --tab-id` no longer times out after a
  successful capture: the reply now carries the request's run id, so the
  native host delivers it.
### Added
- `browser extension dump-picker --tab-id <id>` captures the picker of a kept
  `_yoetz` tab whose job record is gone (for example a run that failed in
  model selection), and `--select-model` runs the recipe's Latest Pro
  selection on that tab first and prints its result, without uploading or
  sending anything. It changes the account's saved model and effort, and it
  is refused on a live job's tab.


## [0.5.87] - 2026-10-08
### Fixed
- Docs: the README's prebuilt-archive and `cargo install` steps now install the
  `recipes/` and `scripts/` data that browser recipes need, and say where the
  separate extension zip goes. Model-lookup examples no longer pass
  `--model null` when nothing matches. `browser recipe --transport` help now
  says native auto-select applies to both built-in recipes.
### Changed
- Docs: `CLAUDE.md` is rewritten as agent rules only (`AGENTS.md` is now a
  symlink to it); the durable design moved into `ARCHITECTURE.md`; the yoetz
  skill is split into a short `SKILL.md` plus `references/browser.md`. The
  stale ADR, design docs, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` and the
  skill's `references/commands.md` are removed (`yoetz <cmd> --help` is the
  flag reference).


## [0.5.86] - 2026-10-08
### Fixed
- `browser extension status` now shows `sw_telemetry` on a real native host.
  The host rejected the `sw_telemetry` command in its validator and both forward
  paths, and the CLI dropped the error, so the yz-9pf telemetry never appeared.
  (`yz-a1o`)


## [0.5.85] - 2026-10-08
### Fixed
- ChatGPT native finality after a long Pro think: the "Our systems are
  thinking a bit more..." interstitial stays mounted in a `role="status"`
  region between the finished answer and its Copy button, and the copy-scope
  check counted it as a new response. The finished answer then waited for final
  controls until the timeout. Status-region text is no longer a response
  boundary. (`yz-wf0`)


## [0.5.84] - 2026-10-08
### Fixed
- ChatGPT upload drift (2026-10-08): a repeat upload is now renamed with a
  timestamp (`bundle(20261008-080525).md`) and shown as a
  `span.group/composer-attachment` tile, so the upload attached but yoetz
  reported `attached=false` and failed the run. The filename match accepts the
  timestamp suffix and the tile finder recognizes the new tile. (`yz-oke`)


## [0.5.83] - 2026-10-08
### Fixed
- ChatGPT recipe on a fresh chat (`GPT-6` family label): model selection
  verified every leg but reported `model_used` "GPT-6 Pro", so the send-time
  proof gate (which requires "Latest Pro") refused it. `model_used` now carries
  the canonical target name; `family_label` keeps the raw label. (`yz-oke`)


## [0.5.82] - 2026-10-08
### Fixed
- ChatGPT recipe drift (2026-10-08): on a fresh chat the picker labels the
  GPT-6 Chat family radio `GPT-6` instead of `Latest`, so every run failed
  closed with `model_family_not_found`. The reader now accepts both exact
  labels as the target family; Sol is still refused. (`yz-oke`)


## [0.5.81] - 2026-10-07
### Fixed
- chrome-extension-native: a CLI run under a custom `TMPDIR` (for example an
  agent scratch directory) no longer rejects every live instance record as
  non-canonical and reports `disconnected`. On macOS the per-instance socket
  fallback directory now comes from the per-user Darwin temp dir, which does
  not depend on `TMPDIR`, so the CLI and the Chrome-spawned host agree.
  (`yz-omi`)
- chrome-extension-native: a ChatGPT tab that stops answering during the
  response wait no longer silences the job until the CLI declares the extension
  wedged; each tab round trip is bounded (20s; the backend read at its lease
  expiry), the stall is reported as `waiting_response` progress, and polling
  continues to the response deadline. (`yz-40u`, gh-567)
- `browser extension doctor` now has a `bridge_heartbeat` check. It fails when
  the extension has not heartbeated for 90s, so doctor no longer reports all
  ok while `check` times out on reconnect. (`yz-40u`, gh-567)
- ChatGPT native recipe waits out the extension's tab-pacing `min_gap` and
  then starts, instead of exiting 1 with `tab_pacing_active` (bounded to 5
  waits and the run's wait budget; `max_concurrent` and rate-limit refusals
  still fail at once). (`yz-qth`)
- ChatGPT native finality: a finished answer that contains inline code no
  longer times out "waiting for final assistant controls". The 2026-10-07
  transcript renders inline code as `InlineMarkdownIsolate-*` spans, which the
  copy-button scope check counted as a new response, so the answer lost its own
  Copy button. A node inside the response is no longer a response boundary.
  (`yz-wf0`)


## [0.5.80] - 2026-09-29
### Fixed
- ChatGPT native extraction after the 2026-09-28 transcript markup drop of
  `data-message-author-role` / `article` wrappers: recognize
  `data-conversation-role`, `data-markdown-text-style="assistant-message"`, and
  `*:assistant` search-unit keys so wait_response no longer stalls on
  `page_text_fallback` with `assistant_count=0` while the answer is visible.
  (`yz-c1l`)
- ChatGPT recipe drift (2026-09-28): the Chat/Work surface toggle moved from
  a `radiogroup` with `data-tpp-toggle-value` radios to a "Composer mode"
  group of plain buttons selected via `aria-pressed`; the composer model pill
  dropped the `__composer-pill` class (the trigger is now the button labeled
  "Select ChatGPT model"); the composer lost `#prompt-textarea` (now a
  ProseMirror contenteditable textbox); and the model picker became a
  split-view design whose "Select model" toggle swaps the effort and family
  views (exactly one live at a time, no `aria-expanded`). Model selection
  failed closed with `chat_surface_control_not_found`. The driver now reads
  both surface shapes (hook-only on the legacy radiogroup, exact-label
  buttons on the new group), anchors the labeled trigger, qualifies the
  authenticated composer by the ProseMirror class, and returns to the effort
  view via close+reopen before driving a slider the family view keeps inert.
  Surface proof refuses a third pressed mode button and does not treat the
  "Ask ChatGPT" composer label as implicit Chat-surface proof (that label
  coexists with the toggle). Composer mode emits its own receipt proof kind
  `explicit_composer_mode_buttons` (aria_pressed + labels + foreign-pressed),
  validated in both the native service worker and the CLI receipt gate — the
  radio-era `explicit_chat_work_radios` branch is unchanged. Send acceptance
  recognizes the new `aria-label="Stop"` control and
  `data-user-message-bubble` user turns so a real post-send generation is
  not reported as a false timeout. New live picker + stop-button fixtures;
  mutation-killing surface tests; inert-aware fake slider; surface-receipt
  contract tests. Content-script send packing now forwards
  `surface_observed_labels` / `surface_foreign_pressed` (197f58a live miss);
  validators name the failing field and value. Accept
  `local-chatgpt:` provisional conversation ids (was `WEB:` only) when ChatGPT
  assigns the permanent `/c/<uuid>` after send. `scripts/capture-chatgpt-picker.mjs` now bundles the
  serializer's sanitizer import instead of crashing in-page with
  `ReferenceError: sanitizeCaptureClone is not defined`. (`yz-c1l`)


## [0.5.79] - 2026-09-28
### Added
- Service-worker telemetry: `browser extension status` now reports
  `sw_telemetry` (last-5 error ring with kind/message/stack/active jobs,
  last start record with reason startup/installed/restart, monotonic
  start count, uptime). An unexplained mid-run worker restart
  (yz-4hr-style) is now diagnosable after the fact instead of
  invisible. (`yz-9pf`)

### Fixed
- Native transport wedge: the service worker's per-connection restore gate
  now has a 15s bound and clears on EVERY settle. Previously a restore that
  pended forever (observed live: `chrome.storage.local` writes stalling in
  the browser process while reads and heartbeats kept working) or rejected
  poisoned the connection generation permanently — every command timed out
  while `extension status` kept reporting the bridge alive. The CLI now
  fails fast instead of sitting in silence: control calls time out with
  heartbeat freshness and recovery steps, and recipe runs bail after a
  silent stretch (180s floor, raised past the run's upload/send budgets
  so a slow-but-healthy attach is never preempted) with the inspect
  command; the job is never resubmitted.
  `extension doctor` also fails when PATH resolves `yoetz` to a different
  binary than the running one (stale-shadow guard). (`yz-y0p`)
- Terminal inspectability: `inspect`, `dump-picker-html` and
  `dump-conversation` now also resolve runs from the durable local
  terminal-outbox shard, so a terminal whose ACK never committed (CLI
  died at the deadline, or the ack raced a service-worker restart) stays
  inspectable while its owned tab exists instead of answering
  `run_not_found`. Every terminal type is covered, TTL and ownership
  gates unchanged, and candidate resolution prefers the freshest state
  (live > acknowledged > outbox). (`yz-bwi`)
- Model-selection tuning: `picker_timeout_ms`, `picker_settle_ms` and
  `picker_open_attempts` passed to `configureModelState` are now honoured by
  the picker-open loop; previously they were silently dropped, so every
  picker-open wait ran its full default budget. Production callers are
  unaffected (none set these). (`yz-bwi` companion perf fix)


## [0.5.78] - 2026-09-16
### Fixed
- Upload-epoch fencing: a chunk or ack from an abandoned upload stream can no
  longer kill a job the restart rescued. `yz-y5p` classified a stale chunk only
  AFTER the accepting-status check, so once the restarted stream finished and
  the job moved past `receiving_file`, a late low-generation chunk hit
  `unexpected_chunk` and terminated the job — the exact outcome the restart
  exists to prevent, in the window nobody had tested. Generation classification
  now runs before the phase rejection, in every phase. Readiness
  (`ready_for_file`) carries the authoritative `upload_generation` on first
  start, restore and reconnect, so the client no longer has to infer a restart
  from which recovery path fired: a newer epoch replaces the stream from chunk
  0, an older one is ignored, and a repeat of the same epoch is a no-op rather
  than a second concurrent sender. The `waiting_for_file` → `receiving_file`
  transition is persisted before the first chunk ack is posted, closing a crash
  window that restored a status the client had already advanced past, and
  `receiving_file` is now reconnect-resumable instead of failing
  `bridge_interrupted`. (`yz-91o`)
- Capture sanitizer: `<template>` elements are removed outright rather than
  emptied, and a `<textarea>` loses its default text content as well as its
  value. Both carried page content into a capture that the element-body strip
  did not reach. (`yz-beb`)
- Capture sanitizer: JWT redaction now replaces the WHOLE token instead of the
  matched prefix, so no trailing segment survives, and the credential shapes it
  recognises extend to quoted-JSON values, `Bearer` headers, `#fragment` forms,
  and the values of known credential-bearing attributes. (`yz-djy`)


## [0.5.77] - 2026-09-15
### Added
- Browser extension/CLI: `yoetz browser extension dump-conversation` — a
  read-only recovery capture, sibling of `dump-picker` (`yz-7iu`). It
  serializes the ChatGPT conversation container through the extension native
  channel with the same baked hidden-state treatment as the picker
  serializer, writes the HTML to `--path`, and prints the extractor's view
  (chars + method) next to the raw innerText length so extractor drift is
  visible at capture time. Ownership-checked like every capture command and
  refuses a live job unless `--allow-live-job` (`yz-7iu`).
### Fixed
- Upload interrupted by a service-worker restart now restarts its chunk stream
  instead of terminating the job. The `ChunkAssembler` lives only in memory, so a
  restart after the first chunk and before the upload completed left the persisted
  job in `receiving_file` with no way to reconstruct it, and the job died
  `state_lost` (observed on a 202 KB bundle, run `20260915T094022Z_fd61b5`). At
  that point the file has not been attached to the page, so there is no side
  effect to reconcile: the worker now drops the partial assembler, bumps a
  per-job `upload_generation`, and re-emits `ready_for_file` carrying
  `upload_restarted: true`, `resume_from_chunk: 0` and that generation. The client
  resends from chunk 0 stamping the generation, and a chunk from the abandoned
  stream is refused with `stale_upload_chunk` instead of interleaving. Anything at
  or past `file_received` still fails `state_lost`, because restarting there could
  duplicate a page side effect. (`yz-y5p`)
- Capture sanitizer: a secret-shaped attribute value is matched on `=` always but
  on `:` only when a serialized value follows (a quote, a brace, or a JWT prefix),
  so benign prose such as an `aria-label="Session: today"` is no longer dropped.
  Over-broad redaction costs exactly the diagnostic evidence a capture exists to
  preserve. (`yz-y5p`)

- Browser extension: DOM captures are sanitized before they reach disk.
  Both `dump-picker` and `dump-conversation` now run a shared
  `capture-sanitizer.js` pass: script/style/template/noscript/iframe/object/
  embed/svg/use/canvas bodies stripped, form-control values blanked, on*/
  srcdoc dropped, any attribute whose value is secret-shaped (JWT prefix or
  token/secret/api-key style assignment) dropped, and the per-run
  `data-yoetz-ownership-nonce` redacted to `[REDACTED]`. Unknown `data-*`
  names are kept — values leak, names are the drift evidence. A final
  JWT-shape guard replaces survivors with `[REDACTED_JWT]` and reports the
  redaction count on the reply payload; the CLI prints a warning when > 0
  (`yz-7iu`).
- Browser extension: `yoetz browser extension update` no longer returns while
  the reloaded service worker is still reconnecting. It captures the pre-reload
  instance identity and waits, bounded, until a NEW instance is connected at
  the installed version (the version verification itself); on timeout it
  exits non-zero with the last observed status instead of a silent success
  (`yz-7xv`). The instance-id/profile-id selector rejection now names the
  actual reason instead of always advising reinstall: not installed → run
  setup; installed but not connected yet → "the reloaded extension is still
  reconnecting - retry in a few seconds"; connected but transport pinned
  away → names the pin and the instance (`yz-7xv`).


## [0.5.76] - 2026-09-15
### Added
- Browser extension/CLI: active-job discovery for operators who lost the run
  id. The extension answers a read-only `list_jobs` control message with its
  non-terminal jobs — job_id, run_id, recipe, status/phase, started_at
  (epoch ms + ISO), tab_id, conversation_id when known, and the exact
  `inspect` command for each. `yoetz browser extension status` now reports
  the newest connected instance's active jobs as `active_jobs`, and
  `yoetz browser extension inspect` without `--run-id` (or with `--list`)
  prints the listing and exits 2 so scripts never mistake it for a page
  inspection. The listing never touches a tab and never mutates job state.
  (`yz-eld`)
### Fixed
- ChatGPT rate-limit cooldown arming is now centralized inside `failJob`, the
  single terminal emitter (`yz-tpo`). The yz-er5 contract — any typed
  `rate_limited` arms the profile-wide cooldown — was previously enforced by
  three scattered call sites (prepare_job manual handoff, poller error,
  wait_response manual handoff), and terminal paths that bypassed those sites
  could emit a typed `rate_limited` with `cooldown_until_ms` still null (the
  likely path for run fd4a47; its exact emit path was not reproducible from
  code). The arm now runs in `failJob` before its early returns, keyed on
  the rate-limit signal in both shapes it arrives (`code === "rate_limited"`
  or a `manual_handoff` terminal with `state: "rate_limited"`) — never for
  `rate_limit_cooldown_active` or `tab_pacing_active` refusals, which would
  otherwise re-arm and escalate themselves. The rate-limited terminal payload
  now reports `cooldown_until_ms` (or `cooldown_armed: false` when the arm
  fails), so the next occurrence is diagnosable from the receipt instead of a
  trace. The wait_response manual-handoff arm site is kept so the yz-83b
  modal-dismissed-successfully continuation (which never reaches `failJob`)
  still arms.


## [0.5.75] - 2026-09-15
### Fixed
- ChatGPT rate-limit classification: the no-transcript body fallback in
  `rateLimitedHandoff` no longer reads raw `document.body.innerText` — it goes
  through the same shell-skipping collector as the surface scan, so sidebar
  conversation titles ("Rate limit policy drafting") can no longer classify a
  healthy, composer-visible page as `rate_limited`. A portal-div modal
  appended to the body — the shape the fallback exists for — still surfaces.
  (`yz-2fz`)


## [0.5.74] - 2026-09-15
### Added
- ChatGPT tab pacing: per-profile pacing of automated chatgpt.com tab
  creation. A job_start that would exceed the limits is refused immediately
  with a typed `tab_pacing_active` error — `reason` (`min_gap` or
  `max_concurrent`), `wait_remaining_ms`, and `active_jobs` — and opens no
  tab (`side_effect_started` false). Defaults: 30s minimum gap between tab
  creations and at most 2 concurrent yoetz-owned tabs, per ChatGPT profile;
  both are `__YOETZ_TAB_PACING_MIN_GAP_MS` / `__YOETZ_TAB_PACING_MAX_CONCURRENT`
  overridable, and the max is floored at 1 so an override of 0 cannot refuse
  every job forever. The Claude recipe is unpaced. The min-gap anchor is
  reserved inside the gate-mutex section that allows the job, so two
  job_starts in the same second cannot both pass the check. Nothing in the
  worker retries a refused job — the caller gets exactly one refusal and
  decides when to retry. The refusal message names what to wait for rather
  than a duration: `max_concurrent` carries `wait_remaining_ms` 0, so
  "wait 0ms then retry" would have invited the hot retry loop the refusal
  exists to prevent; it now says to wait for one of the active jobs to
  finish. (`yz-0fd`)
### Fixed
- Dependencies: bump rustls past RUSTSEC-2026-0285.
- ChatGPT send: the send-acceptance baseline is now captured at the END of
  `verifyBeforeClick` — inside the `clickSend` loop, after `beforeClick`
  (model reconfiguration) and immediately before the click — not before
  `clickSend` is called. The yz-kio capture point was a no-op for its own
  scenario: both hooks execute inside the `clickSend` loop, so a resumed
  conversation whose older history finished loading during `beforeClick`
  still landed after the baseline, and `waitForSendAccepted` accepted that
  unrelated user-turn increase as a submission signal. Adapters without a
  pre-click hook (Claude) keep the pre-`clickSend` capture.
- ChatGPT send: `verifyBeforeClick` now consults `uploadErrorText` and
  fails with a typed `upload_failed_before_send` error when an upload
  error banner is up. The upload loop consults it only while waiting for
  commit, so a bundle whose upload failed AFTER the upload phase committed
  could previously be sent as a text-only prompt with no attachment. No
  click is committed past this error. (`yz-ad7`)
- ChatGPT upload: `hasUploadPending` no longer scans the whole document for
  the words uploading/attaching/processing/scanning. It scanned `document`
  using subtree text with `div` in the candidate set, so one occurrence of any
  of those words anywhere visible on the page — a sidebar conversation title,
  a rendered answer that merely discusses uploads — made every ancestor `div`
  match and pinned `pending` true for the life of the tab. The observed field
  failure had exactly that shape: `attached=true, pending=true,
  send_enabled=true` repeating until the deadline, with the file genuinely
  attached and Send genuinely enabled. The predicate is now scoped to the
  composer, and its text fallback matches leaf nodes only. Markers that
  declare themselves an upload or attachment in a loading state stay
  document-wide, because a read-only probe of a live tab found upload inputs
  and file tiles mounted outside the composer form; scoping those would risk a
  false negative, which is worse than the false positive being fixed since it
  would send the prompt before the attachment commits. The text fallback
  matches a node's OWN text (its direct text-node children) rather than
  requiring a leaf: `<span>Uploading<span>…</span></span>` has children on the
  outer span and only "…" on the inner leaf, so leaf-only matching would have
  missed a real progress label purely because of markup nesting. (`yz-dl0`)
- ChatGPT rate-limit cooldown: the escalation level now counts
  expiry-then-re-trip *cycles* only. A trip that lands while a cooldown is
  still holding keeps the current level instead of incrementing it. Since
  `job_start` refuses once a cooldown is armed, the only trips that can land
  during one are jobs already in flight when the wall rose, and a single job
  seeing the modal twice (the wait_response branch trips before the one-shot
  dismiss guard) — neither is a caller re-probing, so neither should double the
  lockout. `throttle_until_ms` still only ever extends. Separately,
  `resetRateLimitEscalation` no longer fires for a job that completes while a
  cooldown is still holding: such a job started before the wall rose, so its
  success is not evidence the wall cleared for a new tab. (`yz-esc`)
- Visibility shim: synthetic IntersectionObserver entries now account for
  ancestor clipping. The entry previously intersected the target rect against
  the root rect only, so a target clipped out of view by an `overflow`
  hidden/scroll/auto ancestor was reported as intersecting while the native
  observer reports it as not intersecting. Measured on a live ChatGPT tab: the
  history sidebar's scrollport is 1121px tall inside a 1187px viewport, leaving
  a 66px band where a list item is below its own scroll pane yet still inside
  the browser viewport. The shim now walks the ancestor chain (bounded) and
  clips the effective root by every ancestor that is not `overflow: visible`,
  after `rootMargin` is applied. (`yz-634`)
- Visibility shim: the rAF pump no longer invokes a callback that an earlier
  callback canceled during the same pass. The pump snapshots pending entries
  before iterating, then deleted each one unconditionally and invoked it;
  native `requestAnimationFrame` checks that a snapshotted handle is still
  registered first. The pump now skips an entry whose `delete()` reports it was
  already removed. The unconditional `postMessage` repost is deliberately kept:
  Chrome throttles `setTimeout` to >=1s in a background tab, which is the
  reason this pump exists, so waiting out the frame interval with a timer would
  drop a hidden tab's rAF to about 1fps. (`yz-8rw`)
- ChatGPT model selection: the post-close reverification-failed branch passed
  an undefined identifier (`state`) to `selectionFailure`, so a genuine
  post-close failure — including the `effort_options_disabled` quota lock —
  threw `ReferenceError: state is not defined` instead of returning the
  structured refusal the caller reads quota state from. It now passes the
  picker read `r`, matching every sibling call site. No test reached this
  branch before; one now does. (`yz-2mf`)
- Visibility shim: the assistance deadline (`assistUntil`) is now rechecked
  at delivery time in both the synthetic IntersectionObserver callback and
  the `requestIdleCallback` fallback, not only at scheduling time. A callback
  scheduled just before the 90 s assistance window ends no longer delivers a
  synthetic entry after it has closed. `parseRootMargin` now resolves
  percentage values against the root rect dimensions instead of treating them
  as raw pixels. (`yz-718`)
- ChatGPT rate-limit cooldown now escalates per recipe key instead of a flat
  60s. The first typed `rate_limited` arms a 15-minute base cooldown; each
  further `rate_limited` inside the escalation window doubles it (capped at 4
  hours); a completed job resets to base. The 'Too many requests' modal is a
  conversation-history read limit that can last hours — a 60s cooldown let the
  next caller re-probe and re-latch the wall. The refusal contract is
  unchanged: `job_start` still fails immediately with
  `rate_limit_cooldown_active` and opens no tab. All three constants are
  `__YOETZ_` overridable. (`yz-zpj`)
- Visibility shim: a target whose first synthetic sample has an all-zero
  rect (not yet rendered) is no longer permanently marked as delivered.
  The delivered-once mark is now scoped to targets with a real box; a target
  that starts with an empty box gets another sample when it acquires real
  geometry and `observe()` is called again, instead of being permanently
  suppressed. (`yz-qei`)
- ChatGPT send: the send-acceptance baseline is now captured immediately
  before the verified click, not before prompt insertion or model
  reconfiguration. A resumed conversation that finishes loading older history
  during `beforeClick` could increase the user-turn count before the click
  fired; a stale baseline would accept that unrelated increase as a submission
  signal. (`yz-kio`)


## [0.5.73] - 2026-09-14
### Fixed
- ChatGPT `isResponseGenerating` no longer misses ChatGPT Pro's Stop button
  (`data-testid="stop-button"`, `aria-label="Stop answering"`) or the
  `[data-streaming-response-status]` interstitial ("Our systems are thinking a
  bit more about this request before responding..."). Pro long-think runs were
  reporting `is_generating: false` while still generating, causing the 90 min
  wait deadline to fire with a misleading "did not reach stable completion"
  error. The stop-control selector list is now shared between
  `isResponseGenerating` and `extractionDiagnostics` so the count and boolean
  stay in sync. Diagnostics now include `generation_state`
  (`idle`/`stop_button`/`long_think`/`streaming`/`answer_now`). The wait
  deadline error now says "was still generating at the deadline" and carries
  `still_generating: true` when a generation marker is present at timeout.
  (`yz-91m`)
- ChatGPT wait loop: a latest agent-turn whose text matches /may violate our
  usage policies/i (with no assistant message role, no streaming marker, no
  stop control) is now classified as a typed `content_policy_flagged` terminal
  outcome. The job fails immediately within one poll, preserving the tab for an
  operator to inspect or rephrase. No retry, no resubmit, no cooldown armed
  (this is not a throttle). (`yz-5bc`)
- Any typed `rate_limited` outcome at any phase (prepare, model_selection,
  upload, send, wait_response) now arms the profile-wide cooldown
  immediately, instead of only the wait_response extraction and HTTP 429
  paths. While the cooldown holds, `job_start` refuses immediately with a
  typed `rate_limit_cooldown_active` error carrying `cooldown_remaining_ms`
  and `cooldown_until_ms`, and opens no tab — instead of sleeping silently
  until the upload deadline. The hello and heartbeat payloads now include
  `cooldown_until_ms` per recipe key, and `yoetz browser extension status
  --chatgpt` surfaces it in JSON. The ChatGPT DOM module now exports
  `classifyBlockingState`, so the `assertNoBlockingState` guard at every
  phase boundary detects a rate-limit modal the moment it mounts instead of
  being a no-op. (`yz-er5`)
- ChatGPT web recipe: `clickSend` now rechecks the send deadline immediately
  before the irreversible click, after `beforeClick` (model reconfiguration)
  and `verifyBeforeClick` run. If the deadline has passed, it throws
  `send_deadline_exceeded` instead of clicking after the caller's timeout.
  (`yz-gcd`)
- ChatGPT backend poll: the readiness check no longer scans the entire
  conversation mapping for `status=in_progress` messages. An abandoned
  sibling branch (e.g. a regenerated or edited turn) left with
  `in_progress` status used to veto a completed, fresh `current_node`
  answer indefinitely. The check now walks the active lineage
  (`current_node` parent chain) AND descendants of `current_node` (BFS over
  `children`), and fails closed if the chain is broken or cyclic. An
  in-progress node on the active lineage or below `current_node` still
  vetoes; an abandoned sibling no longer does. (`yz-1ek`)


## [0.5.72] - 2026-09-13
### Added
- ChatGPT web recipe: when the "Too many requests" modal mounts after the
  answer is already rendered, the run now dismisses the modal's "Got it"
  control once (gesture-only), polls for the dialog to unmount within a bounded
  window, then continues into the normal finality legs — recovering the
  already-paid-for answer without lifting the server-side throttle. The
  profile cooldown stays armed, and `rate_limit_modal_dismissed` is carried in
  the result. A modal on a fresh tab (before any send) still fails closed as
  `rate_limited` and now arms the profile cooldown immediately instead of
  failing with an opaque `model_selection` error. (`yz-83b`)


## [0.5.71] - 2026-09-13
### Fixed
- ChatGPT web recipe: surface the typed `rate_limited` handoff during
  wait-response extraction when the "Too many requests" modal mounts after the
  answer is rendered, so the run cannot wait forever on a zero-turn
  `page_text_fallback`. The extraction (partial answer) is preserved as
  non-final diagnostics; pending backend anchors are not downgraded.
  (`yz-5bd`)
- page-visibility-shim: synthetic `IntersectionObserver` entries now reflect
  the actual intersection of the target rect with the viewport (or observer
  root), not an unconditional `isIntersecting: true`. An offscreen sentinel no
  longer receives a positive intersection that could trigger extra history
  loads in a hidden tab. (`yz-5bd`)


## [0.5.70] - 2026-09-13
### Fixed
- Release tooling: narrow Cargo.lock repair — restore prior locked registry
  graph and bump only local workspace package versions; `cargo update
  --workspace --offline` now runs unconditionally in `scripts/release.sh`
  after the version bump so `--skip-verify` cannot leave the lock file stale;
  `scripts/check-release-version.sh` verifies Cargo.lock local packages match
  the release version. (`yz-5bd`)


## [0.5.69] - 2026-09-13
### Fixed
- ChatGPT web recipe: pace all website reads behind one profile-scoped gate
  to stop tripping OpenAI's "Too many requests — making requests too quickly"
  modal. An explicit 429 from either website route (`/backend-api/conversation`
  or `/api/auth/session`) now surfaces as typed `backend_api_throttled` carrying
  `http_status`, `endpoint_category`, and `retry_after_ms` (Retry-After parsed);
  the session-route 429 no longer collapses to the signed-out fallback. The
  service worker holds one in-flight read lease per Chrome profile spanning the
  whole auth+conversation operation (released in `finally`), enforces a 5s
  minimum gap between reads, and on 429 applies a shared cooldown (Retry-After
  floor + 60/120/240s fallback with lengthening jitter) that also gates new
  automated tab creation and render-refresh navigation. Finality is preserved:
  a throttle latches `backend_api_pending` and stays pending until the cooldown
  expires or the run deadline ends — no DOM-only downgrade, no prompt
  resubmission. At most one early confirmation read per ordinary polling
  cycle; a changed node after that returns to the ordinary 60s cadence. A
  recognized DOM `rate_limited` modal arms the same shared cooldown. Tab
  creation and render-refresh waits are bounded by the actual job deadline and
  fail/skip without navigating at expiry. (`yz-5bd`)


## [0.5.68] - 2026-09-07
### Changed

- `yoetz browser extension dump-picker` is now a first-class subcommand
  (supersedes the `--dump-picker-html` flag on `inspect`, which is kept as a
  hidden deprecated alias). The new subcommand takes `--run-id`, `--path`, and
  `--allow-live-job` plus the usual routing selectors; the error for a
  non-ChatGPT recipe now reads "dump-picker is only supported with --chatgpt"
  ([#499](https://github.com/avivsinai/yoetz/pull/499)).
- ChatGPT Chat recipe repinned from GPT-5.6 Sol to the `Latest` family at Pro
  effort (live probe 2026-09-05: `Latest` checked, GPT-5.6 Sol / GPT-5.5
  unchecked, closed pill `6 Pro`). Requested model id is now
  `gpt-6-pro-chat` and `model_used` is `Latest Pro`, in the native driver and
  the CDP copy alike. The reader accepts `Latest` as a family option (it
  previously dropped it and reported `checked_count=0`); the `6 Pro` pill
  grammar corroborates effort only, never family. A Sol-only menu fails
  closed with `model_family_not_found` and names the refused Sol fallback;
  a Sol-worded closed pill fails `family_composer_pill_unverified`.
- `capture-chatgpt-picker.mjs` accepts a browser debugger WebSocket
  (`--browser-ws` / `YOETZ_BROWSER_WS`, or a `ws://.../devtools/browser/...`
  `--cdp-url`) via `Target.getTargets` plus flattened attach, keeping
  HTTP `/json/list` as fallback; page-exception text now surfaces.
- A second picker-fixture capture path rides the native-messaging channel
  for when raw CDP is wedged: `yoetz browser extension inspect
  --dump-picker-html <PATH> --chatgpt --run-id <run>` runs the shared
  `serializePickerMenu` in the content script (one serializer, two callers).
  It refuses a live (in-flight) job's tab unless `--allow-live-job` is set,
  re-reads the surface after Escape and reports `closed_after_dump`, and
  counts the capture as UTF-8 bytes.

### Fixed

- A ChatGPT workspace usage-limit wall (Enterprise/Team monthly cap:
  "Usage limit reached", "0% remaining", "Request a limit increase") is now
  classified as a terminal `usage_limit_reached` state, not
  `challenge_required`. The page is authenticated but the model selector is
  suppressed by the usage-limit overlay; the sidebar's "security check" nav
  item previously false-positive into a Cloudflare challenge. Only the
  wall-up signals ("Usage limit reached" / "0% remaining") trigger — the
  healthy-page usage widget ("Monthly usage limit / 43% remaining /
  Increase monthly limit") does not. The usage-limit check runs before the
  challenge/login checks in both the content-script classifier and the
  CDP/dev-browser `detect_auth_issue_text`, and carries the remaining-
  percent text
  ([#496](https://github.com/avivsinai/yoetz/issues/496)).
- A late "Too many requests" modal on ChatGPT is now classified as
  `rate_limited` at every phase failure (composer lookup, Chat surface
  lookup, picker open), not only at the prepare-time scan. The re-check no
  longer short-circuits on a mounted composer, so a portal-div modal that
  leaves the composer visible still surfaces; a rate-limit modal during the
  send-phase pre-click reselection is re-stamped with the caller's
  `side_effect_started=true` so the run is terminal and cannot fall to CDP
  and re-submit an already-uploaded prompt
  ([#471](https://github.com/avivsinai/yoetz/issues/471)).
- The Claude model picker no longer flapped closed in a throttled hidden tab:
  `openModelMenu` retried with a second `button.click()` when the menu did
  not open within the attempt budget, and in a hidden tab the menu mounted
  just after that budget, so the retry click toggled it closed. Mirroring the
  ChatGPT #469 fix, before any retry click it now settles and re-reads the
  structural mounted-open signal (menuitemradio items or `aria-expanded`)
  and aborts the retry when the menu is open, with a confirm read
  ([#472](https://github.com/avivsinai/yoetz/issues/472)).
- The CDP transports (chrome-devtools-mcp, dev-browser) now verify the
  `Latest` family behind the collapsed Select-model view. The hybrid picker
  keeps the family radios mounted but collapsed behind a Select-model menuitem
  whose advanced view is opacity-0 (rAF-driven, never settles in background
  tabs) and sheds `inert` once expanded; the visible-only family read missed
  it. The structural family proof now filters to family-option labels (so the
  effort tier rows do not pollute the read), gates on the open surface,
  reuses the collapsed-view branch in post-close reverification, and ignores
  the degenerate "Instant" speed slider
  ([#462](https://github.com/avivsinai/yoetz/issues/462)).


## [0.5.67] - 2026-09-03
### Fixed

- ChatGPT recipe review follow-ups (cross-model + peer review of v0.5.66): a
  retained bare family submenu or a picker menu hidden by an ancestor wrapper
  can no longer suppress activation or be classified as the open picker;
  a family view that mounts before its effort controls keeps the open/retry
  budget instead of failing `effort_control_not_found` at once; the hidden-tab
  hydration gate now fits inside `hydration_timeout_ms` (documented
  accordingly) and stamps on any composer menu trigger, not only the current
  pill class; `hydration_signal` is reported for `--followup` (current-model)
  results too; `post_close_failure_reason` names every failing post-close
  leg and the close-verification object is included in diagnostics.
- Visibility shim hygiene: IntersectionObserver assist delivers once per
  target, with the observer as `this`, only while genuinely hidden and only
  during the first 90s (no background pagination storms); the
  requestIdleCallback fallback slice shrinks to zero so time-slicing loops
  terminate.


## [0.5.66] - 2026-09-02
### Fixed

- The native ChatGPT recipe no longer flaps to `model_picker_open_failed` in
  throttled hidden tabs. The activation gesture now aborts as soon as the
  picker menu is mounted-open (before it is classifiable), so its trailing
  click can no longer toggle the freshly opened menu closed; a menu whose
  pill wiring or CSS visibility has not settled is classified structurally
  by its content; a pre-expanded family view (inert simple view, degenerate
  slider) classifies from the inline family radios; and the visibility shim
  stamps `data-yoetz-shim` at document start and `data-yoetz-hydrated`
  once the composer model pill carries a React fiber, so the hidden-tab
  hydration gate waits for real hydration (node stability is only the
  no-shim fallback). The shim also answers IntersectionObserver and
  requestIdleCallback in yoetz-owned hidden tabs, which Chrome never
  delivers to background tabs and which gate the lazy mount of the Chat/Work
  header when the account defaults to Work. Live runs on the quota-locked
  account now report `effort_options_disabled` with family verified.
- Model-selection diagnostics carry `hydration_signal`
  (`visible|flag|node_stability|flag_timeout_node_stability|timeout`).
- Post-close reverification fields (`post_close_failure_reason`,
  `post_close_disabled_reason`, statuses, pill text) are included in
  model-selection failure diagnostics.


## [0.5.65] - 2026-09-02
### Fixed

- The native ChatGPT recipe now survives the unified September 2026 picker
  rollout: a main-world visibility shim (yoetz-owned tabs only) lets hidden
  tabs hydrate, model selection waits for composer hydration and reopens
  wedged empty menus, tier rows labeled only via aria-label classify
  correctly, and the degenerate single-position "Instant" slider is never
  read as the effort control.
- When the account's effort quota is exhausted, ChatGPT disables the tier
  ladder; the recipe now fails with `effort_options_disabled` (surfacing the
  limit tooltip when available) instead of misleading picker-open or
  slider-move failures, in both the selection and post-close
  reverification legs. Effort diagnostics now include per-option disabled
  state.


## [0.5.64] - 2026-09-01
### Fixed

- The native ChatGPT recipe now verifies GPT-5.6 Sol on the September 2026
  hybrid picker, where the family radios sit collapsed behind an
  aria-expanded "Select model" toggle inside an `inert` advanced view whose
  reveal animation never settles in background tabs. Family proof now accepts
  the expanded toggle plus the view shedding `inert` as the structural open
  signal instead of gating on opacity, and picker-close verification no longer
  trips on the stale expanded toggle retained inside a closed menu
  ([#461](https://github.com/avivsinai/yoetz/issues/461)).
- `family_menu_probe` and `advanced_rows` model-selection diagnostics are now
  populated on the family-menu path (including `menuitemradio` rows), so
  future ChatGPT picker drift is self-describing in failure output.


## [0.5.63] - 2026-08-31
### Fixed

- ChatGPT browser recipes now enforce Chat mode and GPT-5.6 Sol Pro selection at
  send time, with click-bound receipts across native, CDP, and dev-browser
  transports.
- The native extension now verifies command and capability identity before
  resuming or sending jobs, and rejects stale tab state.
- Native extension setup, update, and auto-heal now require a release-bound
  package fingerprint before copying or reloading extension code.


## [0.5.62] - 2026-08-30
### Fixed

- ChatGPT model selection now requires Chat to be selected while Work is
  explicitly unselected, and ignores picker surfaces below closed ancestors.


## [0.5.61] - 2026-08-30
### Fixed

- ChatGPT model selection now ignores retained closed picker surfaces in both
  the native extension and CDP path, so a closed menu cannot block verified
  GPT-5.6 Sol Pro selection.


## [0.5.60] - 2026-08-28
### Fixed

- ChatGPT picker (native extension and CDP): `findModelButton` prefers a
  grammar-matched composer pill, then a family-token pill, then any visible
  `__composer-pill`. A lone closed label of `Thinking effort` is a live model
  pill, not a decoy, and must still open the picker. Grammar includes
  Instant/Medium/High/Extra High/Pro/Max/Light.
- The current ChatGPT simple-view picker is a hybrid surface: a parsable
  effort slider (`Pro, 5 of 5.`) plus inline `GPT-5.6 Sol` / `GPT-5.5` family
  radios in the same menu. Classify it as the existing slider shape (legacy
  Advanced+Effort remains an OR). Family proof is the checked inline radio
  when present. Already-Sol already-Pro is verify-only. After close the
  composer pill corroborates Pro effort (live closed label is `Pro`); a
  leftover `Thinking effort` closed label fails closed. Unknown families or
  non-Pro slider labels fail closed, including under structural
  `aria-controls` trust for opacity-0 background tabs.
- Leftover picker surfaces — including opacity-0 menus frozen in background
  tabs — are now detected structurally (trigger `aria-expanded`/`aria-controls`
  plus surface `data-state`) and closed during model-selection reset instead of
  staying invisible to cleanup.


## [0.5.59] - 2026-08-27
### Changed

- ChatGPT recipes now force Chat mode and verify GPT-5.6 Sol with the literal Pro
  effort tier. Work mode and non-Pro effort selections are rejected.
- Renamed the requested model id to `gpt-5-6-sol-chat-pro`.
- Extension: Chat|Work surface toggle verified via data-tpp-toggle-value="chatgpt"; closed pill corroborates effort only.

### Fixed

- Live browser recipes now use stable agent-browser tab ids and open marked tabs
  without navigating a user-owned tab.


## [0.5.58] - 2026-08-25
### Changed

- ChatGPT recipe now targets the literal **Max** effort tier on the personal/Pro
  picker (previously accepted Extra High as the ceiling). Extra High is accepted
  only when Max is absent from the opened Effort submenu ladder. Enterprise **Pro**
  picker is unchanged. Unknown top tiers remain fail-closed.
- **Ultra** is recognized in the six-tier effort ladder (Light/Medium/High/Extra
  High/Max/Ultra) but is never clicked/selected by the recipe. If Ultra is the
  operator's preset selection, it is accepted as at-or-above-Max proof with a
  diagnostic note (no downgrade, no escalation).
- A slider whose ceiling is not Max/Pro is treated as a stale five-tier simple
  view; the recipe falls through Advanced -> Effort row -> opened ladder -> select
  Max, then re-verifies against the checked effort row and the closed composer pill.
- Requested model id renamed `gpt-5-6-sol-extra-high` -> `gpt-5-6-sol-account-max`
  (semantic: Sol at account maximum; honest on both Enterprise Pro and personal
  Max). Diagnostics no longer imply Extra High is the ceiling.

### Fixed

- `moveEffortSliderToMaxTier` no longer fails on a self-contradictory stale
  snapshot: the move loop now keeps the last known slider state on a transient
  `findPickerState` null/non-slider read (`?? state`), and a final fresh re-check
  rescues a verified maximum that in-loop reads missed. An unknown ceiling label
  is still fail-closed (the guard only rescues verified Max/Pro/Max-absent tiers).
- The ChatGPT backend `data-message-model-slug` (e.g. `gpt-5.6-sol-wm`) no longer
  overwrites the picker-proven `model_used` label when selection was verified; the
  slug is captured as `model_slug` in diagnostics (extension payload and CLI result)
  for observability. The `current`/`kept_current` paths (no picker proof) still
  report the slug as `model_used`.
- CDP/dev-browser picker now accepts the Sol **Max** effort tier (parity with the
  native extension), closing the asymmetry where the CDP fallback would fail closed
  on a personal Max picker that the native path accepted. The CDP `effortVerified`
  is now ladder-aware (same Max-target / Extra-High-only-when-Max-absent / Ultra-
  never-clicked policy as the native extension), so a preset Ultra is no longer
  downgraded to Max on the CDP transport.
- The closed composer pill no longer corroborates a tier *below* the verified
  picker tier: a stale "Extra High" pill cannot confirm a selected "Max" when the
  ladder had Max. Corroboration is directional (pill tier ≥ verified tier).
- The Effort submenu is recognized by >=2 known ladder labels, not by requiring
  "max" to be present; a legacy five-tier submenu (Max genuinely absent) is now
  reachable so Extra High is accepted with `ladder_max_absent` instead of failing
  closed.


## [0.5.57] - 2026-08-20
### Fixed

- Native ChatGPT model-selection diagnostics now split picker proof from
  closed-composer-pill corroboration (`picker_family_status` /
  `picker_effort_status` vs `closed_pill_family_status` /
  `closed_pill_effort_status` / `closed_pill_text`). Fail-closed behavior is
  unchanged; `family_status` no longer reports picker-verified when only the
  closed pill failed. Closed-pill effort accepts any verified maximum label
  (`Pro`, `Extra High`, `Max`); family still requires a Sol-bearing line.
- Native ChatGPT selection now accepts `GPT-5.6 Sol Max` at the site-adapter
  boundary, matching the personal-picker max-tier contract.


## [0.5.56] - 2026-08-19
### Fixed

- ChatGPT native-extension model selection now recognizes the personal-profile
  simple picker (GPT-5.6 Sol plus Effort `Max` / `Extra High` / `Pro`). The
  Faster/Smarter power slider is left untouched. Structural trust still applies
  when the Radix surface is opacity-0 in a background tab, including when
  `aria-controls` names a wrapper whose inner menu holds `data-state=open`.
  Closed leftover menus and mounted Radix wrappers whose nested menu is closed
  are not treated as an open picker.
- ChatGPT response extraction now recovers assistant markdown that is a sibling
  of its final copy-action row while retaining assistant-ownership and citation
  guards.


## [0.5.55] - 2026-08-17
### Added

- Cursor CLI is available as a local text backend for `ask`, `review`, and
  mixed `council` runs, with live model discovery and isolated sandboxed
  workspaces. The documented consult target is Cursor Grok 4.6 Extra High.

### Changed

- Cursor model discovery now runs once per Yoetz process and is shared by all
  council members; a discovery failure fails every Cursor member without
  re-spawning the CLI.
- Document agent-facing CLI contracts, browser thread controls, patch apply
  workflow, and the legacy status of the bundled Gemini browser recipe.

### Security

- CWD dotenv files can no longer override inherited child-process code-loading,
  dynamic-loader, or TLS-trust settings (`NODE_OPTIONS`, `LD_PRELOAD`,
  `DYLD_INSERT_LIBRARIES`, and `NODE_EXTRA_CA_CERTS`).


## [0.5.54] - 2026-08-14
### Added

- `yoetz bundle --name` writes a descriptive, timestamped Markdown artifact;
  when omitted, the name is derived from the prompt. Contributed by @bnsd55.

### Fixed

- ChatGPT native-extension uploads now support both the legacy enabled-Send
  commit signal and the disabled-Send empty-composer variant, then require two
  stable enabled ticks before sending. Contributed by @bnsd55.


## [0.5.53] - 2026-08-13
### Fixed

- Native-extension model selection now runs one bounded content-script recovery
  when a `selecting_model` configure send hits a recoverable port error, then
  retries selection exactly once instead of terminalizing the pre-upload job.


## [0.5.52] - 2026-08-13
### Fixed

- Native-extension model-selection restarts now recheck attempt ownership and
  job liveness after awaited tail work so a stale attempt cannot resurrect a
  terminal job or announce bundle readiness.
- Native-extension GPT-5.6 effort verification now accepts the live two-line
  composer pill while still requiring the exact verified maximum-tier label.
- Native-extension model selection now closes stale picker state and restarts
  from scratch after a persisted bfcache `pageshow`; only the restarted attempt
  can advance or fail the pre-upload job.
- Native host: terminal-envelope dedup (first-wins by job id) and
  capability-gated terminal_ack; unrouted terminals stay replayable.
- Native-extension ChatGPT/Claude jobs now park on a per-job pageshow gate when
  a submitted tab is in bfcache instead of burning the 20s content-script probe
  loop, and both poller catch paths join in-flight or settled recovery under a
  single poller lease so a restored waiter cannot failJob a live rebound.
- Native-extension terminal envelopes advertise `terminal_ack`, stamp
  `payload.sequence`, and treat a host ACK as the delivery receipt so restore
  replay stops only after the host confirms it received the envelope. Unacked
  terminal shards older than the job TTL are purged instead of replayed.


## [0.5.51] - 2026-08-12
### Fixed

- OpenAI removed the Pro tier from the composer picker for this account class
  on 2026-08-12. Live probes exhausted the effort maximum, Standard/Fast speed
  toggle, and family menu (Sol, Terra, Luna, and legacy 5.5) without finding a
  Pro control. Enterprise and personal profiles use different picker variants,
  so the ChatGPT recipe now pins GPT-5.6 Sol at the account's maximum tier
  (`Pro` or `Extra High`) and fails closed on unknown top tiers or any unverified leg. Drift
  diagnostics recognize volatile tier grammar, probe and restore controls, and
  report the available surfaces without weakening the exact target label.
- Deep-review findings hardened native-extension completion delivery: repeated
  content-script disconnects can recover per incident, Chrome's current
  message-channel errors are reconnectable, terminal races emit exactly one
  outcome, and bounded persisted terminal envelopes replay once after a native
  reconnect without risking Chrome session-storage quota failures.


## [0.5.50] - 2026-08-11
### Added

- `yoetz ask --no-session` (and a trusted-config `[sessions] no_session = true`
  key) skips creating `~/.yoetz/sessions/<id>/` entirely for headless callers;
  stdout output is unchanged apart from empty artifact paths.
- Session retention: optional `[sessions] max_age_days` / `max_count` config
  keys prune old or excess session directories opportunistically on startup.
  Disabled by default; `[sessions]` is ignored (with a warning) from untrusted
  repo-local configs because it controls data deletion. Active session writers
  are lease-protected from pruning, including browser recipes that reuse a
  managed bundle session. Mixed old/new binaries are not lease-compatible:
  the new pruner cannot see an old binary's `.browser-recipe.lock`.

### Fixed

- ChatGPT native-extension jobs now classify persisted background-tab
  suspension and restore, idempotently rebind the owned job without replaying
  upload or send, and fail terminally with an actionable inspect command when
  the content script cannot reconnect after the prompt was submitted.

- ChatGPT native-extension model selection now handles Advanced pickers whose
  opacity animation is starved in a background recipe tab by structurally
  trusting only the open surface named by the pill's `aria-controls`, while
  retaining full ARIA verification and detailed picker visibility diagnostics.


## [0.5.49] - 2026-08-07
### Fixed

- ChatGPT native-extension model selection now detects the picker shape on
  every open and supports the Advanced effort slider that ChatGPT A/B-serves
  alongside the Intelligence menu: Pro is set via keyboard (End, then bounded
  ArrowRight) with a max-track pointer fallback, every attempt is verified
  fail-closed against the slider's ARIA state and the composer pill, and the
  effort slider is scoped away from the Faster/Smarter master control. The
  existing menu path is unchanged. Selection failures now carry a
  machine-readable `failure_reason` (for example `effort_slider_move_failed`
  or `effort_control_not_found`) through the service worker and CLI error
  text instead of the blanket `unavailable`. The slider path is
  fixture-tested against the captured DOM evidence; live proof is pending
  until the slider UI is served again.

### Documentation

- The yoetz skill now defines a scope-disciplined triage protocol for
  consuming review findings: implement only in-scope urgent blockers,
  explicitly backlog everything else, converge when only backlog-class
  findings remain, and route scope expansion to the user. All canned review
  prompts now request blocking-in-scope vs out-of-scope/backlog
  classification with file/line evidence.


## [0.5.48] - 2026-07-30
### Fixed

- ChatGPT native-extension jobs now scope login, challenge, and rate-limit
  detection to transcript-free site context so sidebar history and conversation
  text cannot trigger a false manual handoff, recognize common Cloudflare
  interstitial metadata, and let live extension hellos supersede historical
  manual-handoff records so reconnect restores transport auto-selection.


## [0.5.47] - 2026-07-27
### Fixed

- Claude browser jobs now fail with `response_finality_stalled` after five
  continuously unchanged minutes without positive finality proof, preserving
  the owned tab for inspection instead of waiting until the general timeout.
- Browser recipes now poll every two seconds after post-send assistant activity
  becomes visible and emit `awaiting_final_affordance` on transition, while
  preserving the configured cadence for outward response-progress events.
- Claude browser recipes now detect the visible organization usage-credit
  exhaustion banner, stop before clicking Send, and return structured provider
  diagnostics without switching models.


## [0.5.46] - 2026-07-27
### Changed

- Browser-extension inspect output now labels the current chip state at inspect
  time as `current_model_chip_state` instead of the misleading
  `model_selection` for both ChatGPT and Claude recipes.

### Added

- Claude upload timeouts now report per-leg readiness evidence for the file
  input, attachment, and send control, including which wait stage expired.
- Added the opt-in `attachment_stall_timeout_ms` Claude recipe var. When set
  above `upload_timeout_ms`, it observes the already-dispatched attachment to
  that deadline and returns `attachment_stalled` with a timestamped readiness
  trace. Its default of `0` preserves the existing upload-timeout behavior.

### Documentation

- Document the `upload_timeout_ms` and `send_timeout_ms` recipe vars alongside
  `wait_timeout_ms` in the yoetz skill, including the upload default of 120000
  plus 5000 per MiB of bundle. Both overrides already existed for the `chatgpt`
  and `claude` recipes but appeared in no guidance, so callers hitting the
  125000 bound on a small bundle had no documented lever.


## [0.5.45] - 2026-07-26
### Fixed

- Claude native recipes now detect file/artifact cards in the final assistant
  turn and return a structured `artifact_unextracted` warning instead of
  silently reporting a complete response while dropping the deliverable.
- Built-in Claude prompts now require the deliverable to remain in the chat
  message as plain Markdown, reducing artifact loss while preserving the
  caller's task bytes exactly. Custom recipes remain unchanged.


## [0.5.44] - 2026-07-25

### Fixed

- Browser recipe threads now hold a recipe-scoped per-label lock for the full
  native run and metadata write, preventing concurrent agents from silently
  interleaving prompts in one conversation. Collisions fail with actionable
  holder details by default; `--on-thread-conflict wait[:<duration>]` and
  `fork` provide explicit alternatives without ambiguously re-pointing labels.
- Claude response extraction now removes the complete thinking/status row
  structurally, preventing hidden caption copies from contaminating short
  answers such as `ACK`.
- ChatGPT response extraction no longer promotes a sibling response-action row
  such as the `Sources` control over the model-authored answer.

## [0.5.43] - 2026-07-25
### Added

- Added recipe-scoped `--thread <label>` aliases for ChatGPT and Claude, with
  `--fresh` for an intentional new conversation, strict label validation, and
  fail-closed persistence of the final native conversation identity.
- Yoetz-owned tabs created by the native browser extension now close
  automatically after successful terminal delivery for ChatGPT or Claude
  recipes. Pass `--keep-tab` to retain one for debugging; failure,
  manual-handoff, and terminal-delivery-loss tabs remain open for recovery.
- Browser extension doctor output now reports open Yoetz-owned tabs and
  completed close-eligible leaks. Tabs retained deliberately with `--keep-tab`
  are not counted as leaks.

### Fixed

- Excluded ChatGPT citation and source controls from DOM response extraction,
  so a Sources-only affordance cannot satisfy finality while legitimate answer
  text and extraction diagnostics remain intact.


## [0.5.42] - 2026-07-22
### Changed

- Claude native-extension recipes now use independent background tabs, matching
  ChatGPT parallelism without an activation lease. A live probe completed model
  selection, file upload, accepted send, response observation, and final
  extraction in a never-focused tab; service-worker coverage proves two Claude
  jobs keep distinct tabs and cancellation remains isolated.


## [0.5.41] - 2026-07-21
### Fixed

- Restored built-in Claude runs after claude.ai removed the independent
  Thinking picker control. Native-extension, CDP, dev-browser, and manual
  transports now fail closed on the live exact contract: Fable 5 plus Effort
  Max, each positively re-read after selection.


## [0.5.40] - 2026-07-21
### Fixed

- Reconciled ChatGPT's provisional `WEB:<uuid>` conversation id with the
  canonical id it is replaced by, so fresh native-extension ChatGPT runs no
  longer fail `conversation_changed` ("tab moved") at `wait_response`. The
  canonical-assignment navigation drops the URL query string, so post-assignment
  tab ownership now relies on the durable `window.name` marker and the owning
  tab id rather than the `_yoetz` URL marker. The reconciliation is fail-closed:
  it applies only to fresh jobs whose submitted id matches the expected `WEB:`
  id and whose replacement is a canonical conversation id; resume jobs stay
  strict. Verified end to end against a live ChatGPT business/workspace account.

### Added

- Process-level regression proving the native host multiplexes concurrent jobs:
  two local clients interleave chunk acknowledgements, complete out of order,
  and a client disconnect cancels only its own job. Service-worker coverage now
  asserts two concurrent ChatGPT jobs keep distinct tabs and that cancelling one
  leaves the other running.

### Changed

- Documented that independent ChatGPT recipes may run concurrently through one
  connected extension profile, each owning a separate background tab, and that
  profile selectors route among loaded profiles rather than enabling
  parallelism. Claude remains asymmetric because its tab must stay active
  through upload and accepted send, so Claude recipes must still be serialized
  within one loaded Chrome profile until activation coordination lands.


## [0.5.39] - 2026-07-20
### Fixed

- Required ChatGPT backend finality to be the conversation's current answer
  node with no messages still in progress, then confirm the same answer node
  on a follow-up read, preventing completed interim captions from ending
  long-running reasoning jobs.


## [0.5.38] - 2026-07-20
### Fixed

- Prevented short ChatGPT answers from timing out when refreshed reasoning
  chrome leaves the DOM generation signal stuck. Active-lineage backend
  finality now polls independently, uses the pre-send answer baseline, and
  tolerates two consecutive transient backend failures while remaining
  fail-closed.


## [0.5.37] - 2026-07-20
### Fixed

- Kept native ChatGPT runs in progress when the backend active lineage is not
  yet final, preventing transient reasoning captions from winning the DOM
  finality race. DOM-only fallback completions now emit explicit finality
  provenance and a warning.


## [0.5.36] - 2026-07-19
### Fixed

- Kept ChatGPT Pro reasoning turns in progress while the `Answer now`
  affordance is visible, including transitions where the Stop control is
  temporarily disabled, instead of returning interim review text as final.
- Canonicalized native-extension bundle paths before crossing the host socket,
  and return a structured pre-side-effect job error when host-side bundle
  validation fails instead of dropping the connection with an opaque EOF.


## [0.5.35] - 2026-07-19
### Fixed

- Prevented collapsed claude.ai thinking captions from leaking into extracted
  response text.


## [0.5.34] - 2026-07-19
### Added

- Added a built-in `claude` browser recipe at parity with `chatgpt`, covering
  `chrome-devtools-mcp`, `dev-browser`, `agent-browser`, and
  `chrome-extension-native`. It fails closed unless the live picker proves
  Fable 5, Effort Max, and Thinking on; `--model-strategy current` and
  `model`/`effort`/`thinking` overrides are rejected.
- Turned the native extension into one pinned multi-site Yoetz Native Transport
  package. Site adapters route ChatGPT and Claude jobs, while
  `hello` and `status` advertise recipe capabilities and reject unknown sites
  before browser side effects. Existing installations keep the same extension
  ID and legacy extensions remain ChatGPT-only.
- Added native-only Claude conversation resume through
  `--var conversation=<uuid|url>` and `--followup`, with follow-up history keyed
  by site and conversation ID. Legacy follow-up records default to ChatGPT.
- Added the `inline_warn_tokens` Claude recipe variable (default 150,000; `0`
  disables it) to warn when a bundle is likely to use retrieval-backed access.
  The heuristic does not change existing bundle byte limits.
- Added `--claude` scope to the native-extension lifecycle and browser checks,
  including an exact-output `browser extension canary --claude`.

### Changed

- Shared built-in ChatGPT and Claude orchestration behind `BuiltinWebRecipe`;
  ChatGPT behavior remains locked by its existing suites and live canary.
- Managed extension syncs now stamp a monotonic fourth version segment so
  programmatic reloads observe each changed artifact. `status` and `doctor`
  report `managed_copy_mismatch` for wrong-path or unstamped loads and provide
  the one-time remove-card/load-unpacked migration instruction.
- Dev-browser generated scripts are lint-locked to QuickJS-supported locator
  verbs, and Claude delivery reports truthful `delivery_mode` and
  `auto_paste_fallback` metadata, including inline fallback when clipboard
  upload produces no file.

### Fixed

- Hardened Claude's live UI path: jobs stay foreground through upload and
  accepted send, hidden file inputs use the cross-world native `files` setter,
  Base UI model selection uses paced state verification with complete
  diagnostics, and early/full selection return the same accepted result shape.
- Excluded collapsed Claude thinking/status rows from final response text by
  sanitizing a cloned response subtree without mutating the live page.


## [0.5.33] - 2026-07-11
### Changed

- Upgrade `litellm-rust` to `v0.3.0`, bringing current embedded model metadata,
  normalized tool calls, and built-in direct Z.AI routing through `ZAI_API_KEY`.

### Added

- Persist OpenRouter model creation timestamps and allow trusted config to
  replace the default `models frontier` family list with `[frontier].families`.
- Include Z.AI in the default frontier families.

### Fixed

- Make `models frontier` return concrete models instead of moving `~latest`
  aliases, compare versions only within a product line, and use decimal model
  version semantics so Grok 4.5 ranks above Grok 4.20.


## [0.5.32] - 2026-07-11
### Added

- Council runs now write per-model result/error artifacts, include aggregate
  success, failure, cost, and elapsed-time summaries, and support
  `--partial fail` for strict partial-failure exit semantics.
- ChatGPT browser recipes now support `--model-strategy current` as a
  drift-window escape hatch that skips picker interaction, reports the pill
  text best-effort, and preserves the existing pinned `select` path as the
  default.
- ChatGPT recipe follow-ups now support native-only resumes via
  `--followup <session-id|conversation-id|url>` plus
  `--allow-duplicate-prompt` for explicit replays. Session-id lookups resolve
  stored conversation metadata and fail clearly when a session has no
  follow-up record.
- Native completion notifications now fire on macOS for long-running `ask`,
  `council`, and browser recipe runs, with `--no-notify`, `YOETZ_NO_NOTIFY=1`,
  CI, SSH sessions, and `[notifications] enabled = false` muting them.


## [0.5.31] - 2026-07-11
### Changed

- The built-in ChatGPT recipe now targets GPT-5.6 Sol with Pro intelligence
  across the native extension and CDP/dev-browser fallback transports. Model
  selection results now carry separate verified family and effort proofs.

### Fixed

- Updated ChatGPT model selection for the new composer pill and Radix
  Intelligence/family menus. Yoetz verifies GPT-5.6 Sol and Pro together before
  upload, refuses the stale GPT-5.5 Pro Extended trap, and reports legacy picker
  DOMs instead of silently downgrading.
- ChatGPT response extraction now recognizes the new whole-line model chrome
  labels such as `Sol`, `Extra High`, and `GPT-5.6 Sol` without stripping those
  words from normal answer prose.


## [0.5.30] - 2026-06-30
### Changed

- `yoetz browser check` now auto-selects the ChatGPT native extension dry-run
  when the extension is installed and connected, reports whether the native path
  was `auto_selected`, and avoids the CDP/dev-browser stack unless callers pass
  an explicit transport, browser target, or managed profile.

### Fixed

- ChatGPT Pro browser recipes and checks now preserve explicit `--cdp`,
  `--browser-id`, and managed `--profile` requests instead of hijacking them
  into the native extension path.
- Native extension `bridge_check` is now a side-effect-free readiness probe and
  no longer resumes queued jobs while checking connectivity.
- Native extension failures after browser-side effects now include inspectable
  recovery context such as the ChatGPT tab id, terminal phase, and
  `inspect_command`.
- Updated the locked `anyhow` version to address `RUSTSEC-2026-0190`.


## [0.5.29] - 2026-06-21
### Fixed

- ChatGPT native-extension uploads now recognize ChatGPT's deduplicated
  attachment filenames (for example `bundle(13).md` for `bundle.md`) and accept
  a single new composer-scoped attachment tile when Enterprise hides the
  filename, preventing false upload timeouts for repeated bundle submissions.


## [0.5.28] - 2026-06-15
### Fixed

- ChatGPT native-extension uploads now wait for the attachment to commit before
  typing and sending the prompt. ChatGPT can render an attachment chip almost
  immediately while the server-side upload is still in flight; Yoetz now waits
  for the composer send control to re-enable with the attachment present, which
  prevents text-only submissions that silently drop the uploaded bundle.


## [0.5.27] - 2026-06-06
### Fixed

- ChatGPT native-extension capture now reads completed answers from ChatGPT's
  same-origin backend conversation API after the DOM reports generation idle.
  This is the primary recovery path for backgrounded Pro runs whose rendered
  transcript freezes on the first token (for example `"I"`): the content script
  resolves the active `current_node` lineage only, rejects stale/off-branch
  answers, and returns the full backend answer to the service worker without
  waiting for final copy controls that may never render while the tab is
  backgrounded.
- ChatGPT native-extension runs now refresh the owned conversation tab when a
  background live-stream render freezes on a short idle assistant prefix without
  final scoped copy controls. The refresh is bounded, reloads the same
  conversation URL with the Yoetz run marker, rebinds/revalidates the content
  script, and then resumes normal final-response polling so completed Pro
  answers can be captured instead of timing out on a frozen `"I"`.


## [0.5.26] - 2026-06-06
### Fixed

- ChatGPT native progress no longer lets an in-progress, multi-turn Pro
  "Extended" response be misread as the final answer. ChatGPT Pro now streams
  the answer as several short interim turns ("I'll review…", "I've narrowed…")
  before the real answer arrives minutes later, and the first interim turn's
  streaming head is a single "I". The waiter already never *completes* on an
  interim turn (generation stays active across them), but its progress and
  `inspect` output surfaced the interim partial text, which a calling agent
  could mistake for the verdict and abort the run early. Every `job_progress`
  event now carries `is_final: false` (enforced — callers cannot override it),
  the terminal `job_complete` carries `is_final: true` as the only
  authoritative answer, and progress/`inspect` now label interim turns
  (`response_in_progress`, `interim_assistant_turn`,
  `assistant_turns_since_send`). Completion behavior is unchanged.

### Changed

- `yoetz browser extension doctor --chatgpt` now performs a doctor-only
  ChatGPT auth probe through the native extension. It reports whether the
  bridge is up and the selected Chrome profile is ChatGPT-authenticated, while
  keeping `yoetz browser check --transport chrome-extension-native`
  transport-only.


## [0.5.25] - 2026-06-05
### Changed

- ChatGPT Pro native-extension guidance now treats caller-provided bundles as
  authoritative instead of telling agents to split or refocus them for the web
  UI. Yoetz still surfaces long-run timing expectations, but the host agent
  owns bundle scope.
- `yoetz browser check --transport chrome-extension-native` now reports a
  dry-run bridge check and no longer nudges agents to run a live canary before
  normal ChatGPT Pro recipe runs. The extension canary remains available as an
  explicit diagnostic command.


## [0.5.24] - 2026-06-04
### Fixed

- `yoetz models frontier` no longer returns non-chat models (image/video
  generators, embeddings, search endpoints) as a provider family's flagship.
  The chat-eligibility filter previously relied solely on an explicit model
  `kind`, which is unset for nearly every catalog entry, so the filter was
  effectively a no-op and a media model (e.g. `imagen-4.0-ultra`) could win a
  family on the version signal — `--family gemini` returned an Imagen model
  instead of `gemini-3-pro-preview`. When `kind` is unset, eligibility is now
  resolved structurally: a chat/completion model advertises a max output-token
  budget or charges for generated (completion) tokens; image/video/search/
  embedding models have neither and are excluded.
- Tier inference now promotes a family's most expensive non-reasoning Standard
  *or Preview* model to Flagship (previously Standard only), and a cheap Mini
  variant no longer counts toward the family's top price. A flagship that ships
  under a `-preview` label (e.g. `gemini-3-pro-preview`) is now correctly the
  family frontier instead of losing the tiebreak to a cheaper standard model
  such as an open `gemma`.

### Changed

- The README and the `yoetz` agent skill now resolve model IDs live
  (`yoetz models frontier` / `yoetz models resolve`) in every example rather
  than hardcoding version-pinned IDs, and route the Google/Gemini reviewer via
  `--family gemini`.


## [0.5.23] - 2026-06-02
### Fixed

- The native ChatGPT recipe no longer times out on long ChatGPT Pro "Extended"
  reasoning responses when the full answer is already rendered. The wait loop
  previously required a copy control scoped to the latest assistant turn, which
  sometimes never bound for long-reasoning turns, so the recipe kept waiting
  until timeout even though generation had finished and the answer was present.
  A guarded recovery now completes such a response when generation is idle, no
  stop control is visible, the assistant text is long and stable, and a new copy
  control has appeared since before send — reported as `completion_reason:
  stable_idle_unscoped_copy_button`. The scoped-copy fast path and the
  no-partial-prefix protections are preserved: a still-generating response, or
  one whose only copy control predates the send (e.g. a prior turn in a resumed
  conversation), never completes.


## [0.5.22] - 2026-06-02
### Fixed

- Further hardened ChatGPT conversation resume against tab/conversation drift.
  The `_yoetz` run marker is now re-verified immediately before claiming tab
  ownership (not only before loading the conversation), so a marker change
  during the conversation-load wait fails closed before ownership is marked.
  `clickSend` now takes the expected conversation id and re-checks it in the
  same tick as the actual send click, so a conversation change between the
  ownership assertion and the click fails closed with `side_effect_started:
  false` and the prompt is never sent to the wrong conversation. Resume-mode
  model detection is now scoped positively to the live header/composer model
  switcher instead of merely excluding transcript containers, so a stale model
  chip rendered inside the conversation transcript can no longer be mistaken for
  the current model; an unfound live control fails closed to `unavailable`.


## [0.5.21] - 2026-06-02
### Added

- ChatGPT recipe **conversation resume**: pass `--var conversation=<id|url>` to
  continue an existing ChatGPT conversation instead of opening a new tab, so
  prior context carries across follow-up turns. The caller owns the session
  lifecycle — yoetz does not manage or trim context. Every ChatGPT recipe run
  now echoes `conversation_id` / `conversation_url`, so a caller can capture the
  id on one run and resume it on the next. Resume is `chrome-extension-native`
  only: it fails closed on other transports and disables CDP fallback even with
  `--allow-cdp-fallback`, opens a new yoetz-owned tab to the specific `/c/<id>`
  (never reusing an arbitrary open tab), and validates the conversation id both
  CLI- and extension-side before navigating. Unavailable/archived/no-access
  conversations, a model selection that cannot confirm Pro Extended on an old
  chat, and conversation drift all hard-fail with `conversation_unavailable` /
  `conversation_not_loaded` / `conversation_changed` instead of silently falling
  back to a fresh chat.

### Fixed

- Cancelling a ChatGPT native-extension job now actually stops generation before
  closing the tab. Previously cancel clicked stop and immediately removed the
  tab, so the abort request raced tab teardown and OpenAI kept generating
  server-side. Cancel now waits for generation to go idle (bounded, with one
  re-click) before removing the tab, and reports `stop_confirmed` /
  `generation_idle` / `may_still_be_running` so the outcome is truthful when a
  stop cannot be confirmed.


## [0.5.20] - 2026-06-01
### Fixed

- The ChatGPT native extension no longer hangs after a completed Pro review.
  When a large bundle produced a long assistant turn, the wait loop could keep
  waiting for final assistant controls even though generation had finished and
  the response was complete. Assistant body text is now read from
  `textContent` (layout-independent) instead of `innerText` (which returns only
  the rendered head of a virtualized/clipped long answer), so the real answer
  node is selected, the existing same-turn copy-button binding fires, and the
  turn completes normally and promptly. The 955 KB Pro-review bundle that
  previously hung now returns the full review with no fallback.
- Native ChatGPT response extraction no longer falls back to whole-page text
  (and then stalls) when the assistant turn's container class embeds a CSS
  keyword such as `var(--header-height)`. Conversation-chrome detection now
  matches keywords like `header`/`nav`/`aside` as whole class tokens instead of
  substrings, so a styled answer turn is correctly recognized as the response.

### Added

- `yoetz browser extension inspect --chatgpt` now reports `page_text_content_chars`
  and per-snippet `text_content_chars` (textContent lengths) alongside the
  existing innerText-based `page_text_chars`/`text_chars`, so the
  innerText-vs-textContent gap on a completed turn is observable from a single
  native inspect. Inspect output also carries `service_worker_build` and
  `content_script_build` markers so the loaded extension build can be verified
  against the CLI.

### Changed

- The native ChatGPT response-wait loop confirms a copy-button-final turn over a
  short fast-poll window (~8s) instead of the previous ~90s stable-idle floor,
  so short responses (and the transport canary) return promptly without
  weakening the completion latch.


## [0.5.19] - 2026-05-31

## [0.5.18] - 2026-05-29
### Fixed

- The ChatGPT native extension now reliably opens the model picker and selects
  Pro Extended. The previous build opened the picker with a plain DOM click,
  which did not actually open the menu on the current ChatGPT UI, so selection
  from a non-Pro state failed with "model unavailable". Selection now opens the
  picker with real pointer events (with keyboard fallbacks), clicks Pro Extended
  via synthetic pointer events, verifies the selected model, and accepts an
  already-selected Pro Extended state as a fast path — supporting both the
  personal composer and Enterprise model menus.
- `yoetz browser extension update` (and pre-dispatch auto-heal) now refresh the
  legacy loaded `$YOETZ_DIR/chrome-extension-native/unpacked` directory in
  addition to the canonical `$YOETZ_DIR/chatgpt-native-extension` directory, so
  an extension loaded from the legacy path actually receives the update instead
  of silently running stale code.


## [0.5.17] - 2026-05-29
### Fixed

- The built-in ChatGPT recipe now reliably uses **ChatGPT Pro Extended** across
  all browser transports. Previously a render race could let model selection
  settle on Thinking (and `--var model=gpt-5-4-pro` could report "unavailable"):
  selection now waits for the Pro Extended option (or a stable option set),
  actively selects it, verifies the selected model is Pro before any
  upload/send, and fails before side effects if Pro cannot be proven — never
  silently falling back to Thinking/Instant.

### Changed

- The ChatGPT recipe is now Pro-Extended-only: the `model` and `extended`
  recipe vars are no longer supported (passing them is rejected). This removes
  the previous `model=auto`/tier-override paths in favor of always consulting
  ChatGPT Pro Extended.


## [0.5.16] - 2026-05-29
### Added

- `yoetz browser extension update --chatgpt`: re-sync the managed ChatGPT
  extension copy, reload the loaded extension, and verify the running version.
  `setup --chatgpt` now materializes the packaged extension into the stable
  `$YOETZ_DIR/chatgpt-native-extension` directory (load that unpacked dir once;
  future upgrades are handled by `update`). The extension is now shipped with
  the Homebrew formula, and recipe runs auto-heal a version-skewed extension
  before dispatch instead of failing with a cryptic ChatGPT error.
- `yoetz ask --allow-uncosted`: opt in to running image/video requests when
  `--max-cost-usd`/`--daily-budget-usd` are set. Pre-call budget enforcement is
  skipped for the media request (multimodal input cost cannot be estimated
  beforehand); only the provider-reported cost, when available, is recorded
  post-call. The default stays fail-closed.

### Changed

- Bump `litellm-rust` from v0.1.2 to v0.2.0 and adapt to its breaking API
  changes (new required `extra_body` field on image requests; `LiteLLMError`
  `Refusal`/`Truncated` are now struct variants). Note the v0.2.0 runtime
  behavior change for Anthropic: structured-output requests for unsupported
  models are now rejected instead of falling back to legacy tool-call
  workarounds, and `stop_reason=refusal`/`max_tokens` surface as structured
  errors.
- `yoetz models sync` now treats the live OpenRouter catalog as authoritative:
  OpenRouter-sourced entries are reconciled into the natural `provider/model`
  namespace and dead slugs no longer served by OpenRouter are pruned (only when
  a non-empty live catalog was fetched), so the registry stops keeping models
  that 404 and stops missing newly served ones.

### Fixed

- `yoetz models frontier` no longer returns non-chat models (image generation,
  video, audio, embeddings, …) as a family flagship; it now classifies model
  kind from litellm `mode` and OpenRouter output modalities and considers only
  chat/multimodal models, while keeping vision (image-input) chat models.
- Model resolution now infers the provider from a full nested id, so
  `--model openrouter/google/<model>` resolves without requiring `--provider`,
  consistent with the `--provider openrouter --model google/<model>` form.


## [0.5.15] - 2026-05-28
### Fixed

- The ChatGPT native-extension transport now detects when the loaded Chrome
  extension version does not match the yoetz CLI: `browser extension status`
  reports `version_mismatch`, `browser extension doctor` fails the
  `version_compatible` check, and recipe runs print a reload/reconnect warning
  before dispatch. A stale, manually-loaded extension no longer surfaces only as
  a cryptic ChatGPT "model unavailable" error.


## [0.5.14] - 2026-05-23
### Fixed

- ChatGPT native-extension response completion now survives transient
  generating-state blips and same-length final-control churn, reports
  inspection commands during waits, and fails oversized native responses before
  marking a job complete.

## [0.5.13] - 2026-05-22
### Changed

- The built-in ChatGPT browser recipe now defaults to `model=gpt-5-4-pro`
  with Extended left enabled; `model=auto` remains available as an explicit
  override for callers that prefer graceful tier fallback.


## [0.5.12] - 2026-05-17
### Fixed

- ChatGPT native-extension response completion now waits for scoped response
  text bytes to stabilize after final controls render, preventing Pro/Extended
  runs from finishing on transient thinking or preview text.
- ChatGPT response extraction now requires structural assistant ownership for
  markdown/fallback nodes while preserving legitimate short assistant answers.
- ChatGPT browser recipes now reject incompatible explicit transport overrides
  when `browser_context_id` or `profile_email` selectors require a narrower
  transport set.


## [0.5.11] - 2026-05-16
### Fixed

- ChatGPT native-extension jobs now resume post-send `waiting_response` state
  after a Manifest V3 service-worker restart, rebinding the owned tab and
  continuing structural response polling without re-uploading or re-sending the
  prompt.

## [0.5.10] - 2026-05-15
### Fixed

- ChatGPT native-extension jobs now resume pre-upload `waiting_for_file` state
  after a Manifest V3 service-worker restart, replaying bundle chunks from the
  start instead of failing with lost in-memory state.

## [0.5.9] - 2026-05-15
### Changed

- The `chatgpt` browser recipe now auto-promotes the `chrome-extension-native`
  transport when the Yoetz Chrome extension is installed and reports
  `connected`. Pass `--transport <other>` or pin `transports:` in the recipe
  to opt out; non-ChatGPT recipes and unhealthy extensions stay
  extension-free.


## [0.5.8] - 2026-05-15
### Fixed

- Built-in browser recipes such as `chatgpt` now resolve by name even when the
  caller's working directory contains a same-name file or directory.
- ChatGPT native-extension auto model selection now reports the current
  Pro/Extended Pro model as selected when that label appears only after opening
  the personal ChatGPT model menu.

### Changed

- ChatGPT native-extension wait progress now distinguishes total page copy
  buttons from the scoped final assistant copy button required for completion.
- ChatGPT native-extension response completion is now driven only by scoped
  assistant DOM structure and final controls, not response-content heuristics.
- ChatGPT browser recipes now default to a 90-minute response wait for
  Pro/Extended Pro runs and include the owned-tab inspect command on timeout.


## [0.5.7] - 2026-05-15
### Changed

- Clarified Yoetz skill guidance for ChatGPT native-extension completion: the
  extension waits for final assistant controls instead of accepting stable
  partial page text.

## [0.5.6] - 2026-05-15
### Fixed

- ChatGPT native-extension recipes now wait for final assistant response
  affordances before completing, reducing premature completion on transient page
  text while preserving valid short responses.

## [0.5.5] - 2026-05-15
### Added

- Added `yoetz browser extension setup --chatgpt` to streamline ChatGPT native
  extension host installation and open Chrome with the expected setup page.
- Added personal ChatGPT UI model-selection support for Pro and Extended Pro,
  alongside the existing enterprise ChatGPT selectors.

### Changed

- Reduced routine GitHub Actions runner spend by limiting ordinary PR/main
  builds to Ubuntu while keeping the full cross-platform matrix for release
  branches and manual CI runs.

### Fixed

- ChatGPT native-extension recipes now prefer Pro/Extended Pro by default and
  avoid falling back to Instant unless the user explicitly asks for it.
- ChatGPT native-extension response extraction no longer completes a job early
  on transient one-character streaming snapshots.

## [0.5.4] - 2026-05-14
### Added

- Added `yoetz browser check --transport chrome-extension-native` to verify the
  ChatGPT native extension bridge without exercising CDP or triggering Chrome's
  remote-debugging approval dialog.

### Changed

- Updated user and contributor documentation for ChatGPT native-extension
  setup, extension readiness checks, configuration paths, environment variables,
  release flow, browser transport architecture, and packaging metadata.

### Fixed

- Removed stale source-install, Scoop bucket, docs.rs, and root `prompt.md`
  documentation/artifact drift from the repository.


## [0.5.3] - 2026-05-14
### Fixed

- ChatGPT browser recipes now default the composer prompt to the prompt stored
  in a Yoetz `bundle.md` session, while preserving explicit `--var prompt=...`
  overrides, so native-extension runs are governed by the user's task instead
  of the recipe's generic fallback text.
- ChatGPT `chrome-extension-native` response extraction now keeps copy-button
  completion evidence scoped to the current assistant response, avoids detached
  transcript copy-count shortcuts, and can return valid short model responses
  after normal stable-idle completion.
- ChatGPT `chrome-extension-native` now treats manual-handoff states detected
  from page metadata or no-transcript fallback pages during response wait as
  terminal instead of polling until timeout, without classifying user prompt or
  model response text.

### Changed

- Documented the unattended ChatGPT Pro native-extension review loop in the
  Yoetz skill, including durable JSON outputs, intentional re-review after
  patches, and the `stable_idle` completion reason.


## [0.5.2] - 2026-05-13
### Fixed

- ChatGPT `chrome-extension-native` now fails fast with
  `response_extraction_failed` when ChatGPT shows final assistant affordances
  but Yoetz cannot extract scoped assistant text, instead of burning the full
  wait timeout and tempting duplicate reruns.
- ChatGPT `chrome-extension-native` completion now handles responses whose text
  first appears while ChatGPT is still generating and then becomes idle without
  further text growth.

### Changed

- ChatGPT `chrome-extension-native` now emits low-noise lifecycle and
  `waiting_response` progress to stderr, including in `--format json` mode,
  while keeping stdout parseable for agents.
- Documented that realistic unattended ChatGPT Pro review jobs can run for
  15-20 minutes, should keep the original native-extension run attached, and
  should inspect terminal failed runs before any duplicate rerun.


## [0.5.1] - 2026-05-11
### Fixed

- ChatGPT `chrome-extension-native` completion no longer rejects valid
  post-send answers when ChatGPT cannot report `preceding_user_count`, and
  final copy-button affordance completion now uses a shorter stable window.
- `yoetz browser extension inspect --chatgpt --run-id <id>` can inspect a
  completed ChatGPT conversation by conversation id when the Yoetz run marker is
  no longer available.
- `terminal_delivery_lost` jobs remain terminal across service-worker restores
  instead of being overwritten as `state_lost`.
- Dead-PID ChatGPT native-extension instance records are ignored for routing
  and can be pruned via `yoetz browser reset`.
- Successful `chrome-extension-native` recipe runs now write `response.json`
  beside Yoetz `bundle.md` / `bundle.json` session artifacts.


## [0.5.0] - 2026-05-10
### Added

- ChatGPT `chrome-extension-native` transport reaches V1: opt-in extension +
  Native Messaging bridge for ChatGPT Pro that bypasses CDP approval prompts
  and avoids touching the default extension-free browser stack. Lifecycle:
  `yoetz browser extension install-host|status|doctor|reconnect|reload|canary
  |inspect|grant-identity --chatgpt`, then
  `yoetz browser recipe --recipe chatgpt --transport chrome-extension-native
  --bundle <file>` with optional `--var profile_email=...` or
  `--var extension_instance_id=...` selectors.
- Sharded per-job storage (`jobs.<id>` keys in `chrome.storage.session`) with
  legacy `jobs` map migration, plus 8KB on-disk tail cap for streaming
  response text. Long Pro responses no longer threaten the 10MB session
  quota; the in-memory job retains the full text for `response_delta` calc.
- Cancel side effects: `cancelJob` now clicks ChatGPT's stop control via the
  content script, removes the owned tab, and evicts the job from the
  in-memory map plus a TTL tombstone so a stale `job_start` cannot
  resurrect it.
- `inspect_run` envelope: read-only diagnostic that enumerates Yoetz-owned
  ChatGPT tabs, returns extraction + privacy-scoped diagnostics. Used by the CLI as
  `yoetz browser extension inspect --chatgpt --run-id <id>` to debug failed
  runs without restarting them.
- `request_identity_permission` envelope and matching
  `yoetz browser extension grant-identity --chatgpt` so `identity.email` can
  be granted on-demand instead of being mandatory at install. Doctor now
  surfaces whether the optional permission is granted.

### Changed

- `identity.email` moved from required `permissions` to
  `optional_permissions` in the extension manifest. Extension installs no
  longer prompt for "Read your email address" by default; routing relies on
  the per-Chrome-profile `extension_instance_id` published in
  `chrome.storage.local`. Pass `profile_email` only when you want a
  fail-closed verifier and have run `grant-identity` first.
- Job correlation hardened end-to-end: capability-token gate on every
  follow-on envelope, duplicate `job_start` rejection (with
  `terminalJobIds` tombstones), `connection_generation` fence so
  pre-disconnect async work cannot post `job_complete` after a `state_lost`
  has been emitted, and `conversation_id` + `submitted_user_count` pinning
  so a tab navigation mid-run cannot satisfy completion with an unrelated
  assistant turn.
- Completion safety: copy-button completion now requires the production 90s
  `MIN_STABLE_IDLE_MS` floor in addition to the affordance and stable text.
  `extractResponse` strips ChatGPT thought/status chrome ("Thought for...",
  "Reasoned for...", "Analyzing...", "Show reasoning", etc.) so a thinking
  marker by itself can never satisfy a successful response, even with a
  copy-button visible.
- `send_acceptance_unknown` is a terminal Send-phase error with
  `side_effect_started: true`: when ChatGPT accepts the click but Yoetz
  cannot confirm the prompt was acknowledged, the recipe runner refuses
  fallback to another transport so the user is never silently re-submitted.
- `chrome-extension-native` socket falls back to a short
  `/tmp/yoetz-cen-<hash>/<hash>.sock` path when the state-directory socket
  would exceed the Unix `sun_path` length limit. The native host refuses to
  steal an active socket, removes only stale ones, and tears its own socket
  file down on normal exit.

### Fixed

- Upload completion no longer false-positives on composer-scoped span/div
  nodes that merely contain the bundle filename. The pre-upload baseline
  now captures the same broad selector set as the per-tick check, so
  pre-existing filename-bearing nodes are excluded from completion
  candidates.
- Extension `service-worker.js` lifecycle events (`onInstalled`,
  `onStartup`) no longer overwrite a successful top-level
  `connectNative()` status with a stale "disconnected" state.
- `inspect_run` no longer leaks unrelated tab url/title for tabs that
  rejected the inspection with `run_mismatch`. URL and title are now
  suppressed for those entries; the `code` field is surfaced for tooling.
  Broad page text tails and diagnostic body text tails are omitted by
  default, so read-only inspection does not expose unrelated ChatGPT sidebar
  or transcript content.

### Known caveats

- ChatGPT Pro's file analyzer can stall or return truncated answers on
  large real-review attachments. Live testing observed failures around 60k
  and 220k effective tokens, while tiny sentinel canaries completed, so this
  is not documented as a stable token ceiling. Use focused per-directory
  slices for autonomous review jobs and raise `wait_timeout_ms` for expected
  long file-analysis runs; Yoetz fails terminally rather than returning
  partial answers.
- The Extended thinking toggle selector is a moving target on ChatGPT Pro.
  `--var extended=false` currently emits an "Extended toggle was not
  found" warning when the chip cannot be located but does not block the
  run; the user can flip the toggle manually if it matters for the
  request.


## [0.4.0] - 2026-05-07
### Changed

- Hardened the ChatGPT Pro browser recipe across live transports: each run now
  opens and refocuses a run-marked ChatGPT tab, reports
  `model_selection_status` separately from `model_used`, and avoids automatic
  fallback after upload/send/wait phases that may already have side effects.

### Fixed

- Replaced the macOS clipboard upload path with composer-scoped file input
  attachment handling, including stable attachment readiness checks and
  recipe-controlled `upload_timeout_ms` for both dev-browser and
  chrome-devtools-mcp transports.
- Added run-id/manual recovery details to terminal ChatGPT transport errors so
  interrupted runs can be continued from the yoetz-owned tab without blindly
  submitting a duplicate request.
- Tightened ChatGPT model selection verification to require checked/current
  menu state instead of accepting selector-label text alone, scoped response
  polling indicators to the active assistant turn, and scales upload timeouts
  with bundle size for large attachments.
- Fixed the live ChatGPT browser canary on macOS bash 3.2 and made explicit
  ChatGPT model selection wait briefly for the selector button on fresh tabs.

### Security

- Fixed a critical same-machine live-CDP daemon exposure by requiring a private
  runtime directory, same-user peer credentials, and token-protected RPCs before
  accepting browser JavaScript execution requests.
- Prefer `XDG_RUNTIME_DIR` for the live-CDP daemon on Unix and automatically
  tighten existing owner-matched `~/.yoetz` directories to `0700` during
  upgrade so the hardened socket and token checks do not reject normal users.


## [0.3.0] - 2026-05-03

## [0.2.59] - 2026-05-03

## [0.2.58] - 2026-05-02

## [0.2.57] - 2026-05-02

## [0.2.56] - 2026-04-24
### Added

- Yoetz-owned live-CDP Node daemon bundled into the yoetz binary as
  `~/.yoetz/live-cdp-daemon.mjs`, communicating with the Rust side via
  JSONL over a Unix socket / named pipe. Used automatically for
  dev-browser script execution against a live Chrome attach (Chrome 147
  default profile + `chrome://inspect` remote debugging). Avoids the
  Playwright `Target.setAutoAttach` hang that the upstream dev-browser
  daemon still trips on Chrome 147. External dev-browser remains the
  managed/profile path. New `YOETZ_LIVE_CDP_DAEMON=0` env var disables
  the bundled daemon for forced fallback.
- Embedded-bundle SHA256 version handshake between the Rust side and the
  running daemon — on version mismatch `ensure_daemon` auto-stops and
  respawns the daemon so upgraded yoetz binaries never drive a stale
  daemon build. Spawn is serialized behind an advisory lockfile at
  `~/.yoetz/live-cdp-daemon.lock`, so concurrent yoetz invocations do
  not race to unlink each other's socket.
- `yoetz browser doctor --live` now surfaces the yoetz live-CDP daemon
  as its own entry alongside upstream dev-browser and agent-browser,
  and `yoetz browser reset` cleans up both daemons.
- `scripts/build-live-cdp-daemon.sh` plus pinned
  `crates/yoetz-cli/assets/live-cdp-daemon-src/{package.json,package-lock.json,build.mjs}`
  reproduce the committed daemon bundle from its TypeScript sources. CI
  runs `./scripts/build-live-cdp-daemon.sh --check` so the committed
  `.mjs` cannot drift from the sources.

### Fixed

- Widened the error classifiers used by the Chrome 147 transport
  waterfall so the bundled live-CDP daemon's error strings land in the
  right code paths. `is_dev_browser_connect_failure` now recognizes
  `Target.getTargets`, `initializing live CDP browser`,
  `initializing live CDP targets`, and `remote-debugging consent`
  alongside the existing `connectOverCDP` / `Target.setAutoAttach` /
  `auto-connect` tokens.
- `is_chrome_approval_wait_error` and `allow_dialog_error` now also
  match `remote-debugging consent` and `remote debugging consent` so
  approval-pending errors from the bundled daemon still route to the
  "click Allow" fallthrough instead of a generic transport failure.
  `allow_dialog_error` now reads the full anyhow chain and matches
  case-insensitively so approval errors nested under context wrappers
  or emitted with mixed case are still detected.
- `should_retry_dev_browser_connect_failure` no longer retries
  `remote-debugging consent` timeouts — retrying a human-consent wait
  was re-triggering the Chrome "Allow remote debugging?" popup while
  the original dialog was still open.


## [0.2.55] - 2026-04-24
### Fixed

- Running-profile ChatGPT recipe and `yoetz browser check` no longer trigger
  multiple Chrome "Allow remote debugging?" approval popups on Chrome 147
  default profile. `chrome-devtools-mcp` is now preferred first when
  `prefer_auto_connect=true` (it is the only transport that works against a
  logged-in Chrome 147 default profile; Playwright-based `dev-browser` hangs
  on root `Target.setAutoAttach` and `agent-browser` inherits the same gating
  today). `dev-browser` remains available as a fallback for Chrome ≤146 and
  Chrome for Testing. Classify `Target.setAutoAttach` timeouts as connect
  failures that are *not* retryable so we stop firing a second
  `connectOverCDP` and triggering a second approval popup.
- `yoetz browser check` now surfaces a structured
  `browser_check_exhausted_error` when every attempted transport fails,
  replacing an `unreachable!` panic that could fire after the running-profile
  transport set was narrowed.
- `live_attach_owner_present` no longer counts a Healthy daemon with zero
  sessions as an owner — only `Busy`, or `Healthy + session_count > 0`. This
  stops the implicit `browser attach` / recipe fallbacks from assuming an
  owner is holding a Chrome approval when no live session exists.
- `BrowserCommand::Attach`'s implicit `ensure_chatgpt_session(None, ...)` is
  now gated behind `!prefer_auto_connect`, so it only runs when there is an
  existing live-attach owner to refresh, not as the first raw-attach
  fallback.
- Remove the agent-browser recipe path's `try_cdp_attach_lite` /
  `try_auto_connect_lite` probe subprocesses, approval locks, and per-recipe
  approval prints. Approval messaging now flows through the daemon layer so
  duplicate prompts do not stack.
- Narrow the dev-browser ChatGPT auth probe to the exact named page instead
  of searching all pages for `chatgpt.com`, preventing reuse of a user-owned
  tab and the associated transport fanout.


## [0.2.54] - 2026-04-20
### Added

- `yoetz browser verify-cdp --cdp <url>` — a thin CI-friendly smoke command
  that attaches to a given CDP endpoint and opens a throwaway tab, without
  any ChatGPT auth probing. Backs the new real-browser CI lane that spins up
  Chrome for Testing on every pull request.
- Deterministic fake-ChatGPT fixture tests plus a gated
  `scripts/chatgpt-browser-canary.sh` live canary so browser changes can be
  exercised against both a scripted DOM and a real authenticated ChatGPT tab.

### Changed

- ChatGPT browser transports now share one typed request/output contract.
  `chrome-devtools-mcp`, `dev-browser`, and the generic browser recipe all
  return the same top-level JSON fields (`transport`, `backend`, `response`,
  `model_used`, `warnings`, `fallback_used`, `delivery_mode`, and
  `auto_paste_fallback`) instead of transport-specific shapes.
- The generic `recipes/chatgpt.yaml` flow now delegates model selection,
  attachment UI open, and send-button activation to shared Rust actions so the
  transport-specific implementations stay aligned with the same DOM contract.

### Removed

- `--var thread=reuse` on `yoetz browser recipe --recipe chatgpt`. The reuse
  mode introduced in 0.2.50 and updated in 0.2.53 had no safe path that
  avoided hijacking an active ChatGPT Pro run. Every yoetz request now opens
  a fresh, yoetz-owned ChatGPT tab marked with `?_yoetz=<run-id>`; passing
  `thread=reuse` is rejected with a migration message pointing at this
  behavior. Parallel yoetz runs continue to work because each run owns its
  own tab.

### Fixed

- The vendored `headless_chrome` transport now uses flat CDP sessions and lazy
  single-target attachment on modern Chrome, avoiding the `Page.enable`
  `-32601` failures that showed up when a second client auto-attached existing
  targets on Chrome 147.
- `yoetz browser recipe --recipe chatgpt` now reconnects once and reattaches to
  the same ChatGPT page target if Chrome drops the websocket during long
  stable-idle response polling, instead of failing the run immediately.
- `yoetz browser recipe --recipe chatgpt` now prefers ChatGPT's visible tier
  labels (`Pro`, `Thinking`, `Instant`) over stale `gpt-5-3-*` testid
  suffixes when picking a model, and reopens the selector menu to verify the
  radio state if the button label stays generic `ChatGPT`. Fixes `model=pro`
  and `model=auto` falling back to Instant on the updated ChatGPT UI.
- `scripts/setup-chatgpt-profile.sh` now prefers the repo-built yoetz binary,
  and the global config selector is `--config-profile`, avoiding collisions
  with browser subcommands that already use `--profile`.

### Security

- Untrusted repo-local config can no longer set global defaults or model
  aliases, and browser profile/CDP defaults remain restricted to trusted config
  paths only.


## [0.2.53] - 2026-04-14
### Fixed

- `yoetz browser recipe --recipe chatgpt` now honors `--var thread=reuse` in the primary `chrome-devtools-mcp` transport instead of always opening a fresh ChatGPT tab. Reuse now fails fast when the candidate tab is ambiguous or still streaming, instead of stealing an in-flight ChatGPT Pro run.
- `yoetz browser check` no longer opens extra ChatGPT probe tabs on repeated checks when a ChatGPT tab is already open. The auth probe reuses an existing ChatGPT tab read-only when possible and only falls back to a temporary background tab when nothing is open.
- Reuse-related failures now stop browser-transport fallback immediately, preventing a second CDP attach attempt and the extra Chrome “Allow remote debugging?” popup that used to appear after an initial reuse failure.
- `yoetz browser check` now uses the intended transport order again (`chrome-devtools-mcp` before `dev-browser`) and reports the chosen transport in its output.
- The ChatGPT recipe now auto-selects the strongest available ChatGPT model by default, preferring GPT-5/Pro when present, and surfaces `model_used` in JSON output.
- `yoetz bundle` now handles explicit ignored/untracked files reliably, rejects comma-separated `-f` values with a clear error, and allows prompt-only bundles without walking the repo.


## [0.2.52] - 2026-04-13
### Fixed

- Browser target auto-discovery now rejects unhealthy `DevToolsActivePort` endpoints, keeps env/config auto-selection best-effort, restores managed-profile fallback on live auth/challenge failures, and stops leaking page body text in ChatGPT probe errors.
- Remembered browser-target state is now best-effort and no longer able to turn a successful attach or recipe run into a post-success failure.

### Changed

- Release automation now re-verifies the merged release commit before tagging and publishes GitHub build provenance attestations for the shipped archives.


## [0.2.51] - 2026-04-13
### Fixed

- `yoetz browser recipe --recipe chatgpt` now actually attempts the `chrome-devtools-mcp` transport instead of silently skipping it when `chrome-devtools-mcp` and `npx` are both absent from `PATH`. The availability gate was a leftover from v0.2.48 when the external binary was required for DOM snapshots; v0.2.49 removed that dependency, but the gate stayed. Each transport attempt now logs `info: attempting <name> transport` so skipped tiers are no longer invisible.
- CDP-unreachable errors on the `chrome-devtools-mcp` transport now surface actionable guidance — enable `chrome://inspect/#remote-debugging`, pass `--cdp`, or use Chrome for Testing — instead of leaking the raw reqwest error. Chrome 136+ ignores `--remote-debugging-port` on the default profile, so this is the most common failure mode.
- CDP-unreachable failures at tier 1 now skip remaining pure live-CDP transports (chrome-devtools-mcp, dev-browser) instead of cascading into dev-browser's `Target.setAutoAttach` hang (upstream Playwright bug). `agent-browser` still runs — it transparently falls back from live-attach to a managed profile with stored cookies, so it works without CDP. `manual` remains the final fallback.

### Clarified

- The `chrome-devtools-mcp` transport is a **direct CDP client** using vendored `headless_chrome` (`crates/yoetz-cli/src/chrome_devtools_mcp/client.rs`). It does NOT bridge to the chrome-devtools-mcp MCP server, despite the name. yoetz CLI runs as its own subprocess and cannot proxy MCP calls through a parent agent. Documentation updated in `recipes/chatgpt.yaml`.


## [0.2.50] - 2026-04-13
### Fixed

- ChatGPT recipe no longer captures the streaming preamble ("I'm reviewing the bundle now...") as the final answer. The completion heuristic now requires either a copy button on the new assistant message (strong signal) or a real-time stable-idle window of `max(90s, 3 × wait_interval_ms)` with unchanged length. Removed the first-poll false-positive from the old `prev_dom=None => true` branch.

### Added

- `--var thread=fresh|reuse` on `yoetz browser recipe --recipe chatgpt` (default `fresh`, byte-identical to prior behavior). `thread=reuse` keeps follow-up turns in the currently active ChatGPT conversation instead of opening a fresh tab on every call. Fail-fasts when the attached tab is not on chatgpt.com.
- `completion_reason` (`copy_button` | `stable_idle_fallback`), `elapsed_ms`, `stable_for_ms`, and `stable_idle_threshold_ms` in the ChatGPT wait response JSON payload for observability.


## [0.2.49] - 2026-04-12
### Added

- Chrome 147 live-attach via vendored `headless_chrome` — primary transport for the ChatGPT recipe that bypasses the Playwright/Puppeteer `Target.setAutoAttach` hang on Chrome 147's default-profile built-in remote debugging
- Three-tier browser transport waterfall: `headless_chrome` (primary) > `dev-browser` (second tier) > `agent-browser` (third tier), with each tier working end-to-end against Chrome 147
- `PW_CHROMIUM_ATTACH_TO_OTHER=1` injected into dev-browser child process for Chrome 147 Playwright compat (upstream issue filed: SawyerHood/dev-browser#103)
- Custom DOM snapshot engine in `chrome_devtools_mcp/client.rs` for uid-based element targeting without external MCP server dependency
- Stable-idle ChatGPT response polling ported from v0.2.33 Pro Extended heuristic
- Vendored `headless_chrome` 1.0.21 with pre-generated CDP bindings — zero GPL in the dependency tree

### Fixed

- Auth probe tab close now targets the probe tab explicitly instead of blind-closing the user's active tab
- Explicit `--cdp` is terminal on `browser attach`, `browser check`, and `browser login` — no silent fallback to auto-connect/cookies/profile
- ChatGPT completion poller scopes copy-button detection to the latest assistant message only
- Full error chain surfaced in recipe transport errors (PR #129)
- Agent-browser ChatGPT recipe uses real keyboard typing instead of ProseMirror-incompatible `fill()`


## [0.2.48] - 2026-04-11
### Fixed

- Keep the ChatGPT dev-browser page stable across recipe runs so Chrome does not need a fresh remote-debugging approval for each new session request; the shared ChatGPT tab now persists between runs and yoetz serializes access to it
- Stop re-probing explicit dev-browser CDP endpoints in yoetz; explicit `--cdp` values now pass through unchanged so dev-browser owns Chrome 146+ DevToolsActivePort fallback behavior
- Stop silently recycling legacy live-attach daemons during normal browser flows; stale recovery is now explicit via `yoetz browser reset`


## [0.2.47] - 2026-04-05
### Fixed

- Reuse stable CDP browser name across ChatGPT recipe invocations to avoid repeated Chrome "Allow remote debugging?" dialogs


## [0.2.46] - 2026-04-04
### Changed

- **Security**: Pin all GitHub Actions to commit SHAs across ci.yml, release.yml, publish-skill.yml
- Remove broken `push: tags: v*` trigger from standalone publish-skill.yml (GITHUB_TOKEN tag-push bug); keep only `workflow_dispatch` with `tag` input
- Add `skip-downstream` dispatch input to release.yml for selective rerun of release without re-triggering publish-skills, update-homebrew, update-scoop
- Scope permissions per job in release.yml (read for prepare/build, write for release)
- Add concurrency and timeout-minutes to notify-marketplace.yml
- Add missing timeout-minutes to check-skills and changes jobs in ci.yml


## [0.2.45] - 2026-04-03
### Added

- Micro-script ChatGPT recipe architecture for dev-browser (prepare/send/poll/cleanup)
- Clipboard-based file upload for ChatGPT on macOS via osascript
- Chrome approval dialog cascade prevention with cooperative file lock
- Explicit `--browser` slot per recipe run to isolate daemon state
- Council now preserves partial results when individual models fail

### Fixed

- **Security**: Gemini upload/download URLs now validated against trusted host
- **Security**: Untrusted repo-local config blocked from setting browser_cdp/browser_profile
- **Security**: YOETZ_CONFIG_PATH, YOETZ_REGISTRY_PATH, YOETZ_BROWSER_CDP protected from .env override
- **Security**: Stale-daemon PID kill now verifies process identity before SIGKILL
- Removed pre-flight auth check that blocked recipes on Chrome 144+ approval flow
- Send micro-script re-verifies composer readiness before typing

### Changed

- Replaced deprecated `serde_yaml` with `serde_yml`
- Pinned `litellm-rust` to specific Git revision instead of tracking `main` branch
- Dropped `ureq` dependency; sync CDP probe uses `reqwest` blocking client
- Release script now runs cargo test, clippy, and fmt check before committing
- Release script bumps all `skills/*/SKILL.md` frontmatter, not just yoetz

### Documentation

- Fixed stale WireMock test tooling claim in CLAUDE.md
- Updated command reference to match actual CLI surface
- Replaced hardcoded model IDs in skill examples with resolution placeholders
- Corrected dev-browser upload guidance to match clipboard paste implementation


## [0.2.44] - 2026-04-02
### Documentation

- Make CLAUDE the master agent guide

### Changed

- Switched releases to the shared PR-based `scripts/release.sh` flow, with `CHANGELOG.md` supplying the GitHub release notes and CI creating the version tag only after the merged release commit verifies.

### Fixed

- Removed deprecated release shims so there is exactly one supported release entrypoint.


## [0.2.43] - 2026-04-01

### Miscellaneous

- Release metadata-only cut; no additional user-facing changes

## [0.2.42] - 2026-04-01

### Miscellaneous

- Release metadata-only cut; no additional user-facing changes

## [0.2.41] - 2026-04-01

### CI/CD

- **release**: Sign macOS artifacts and align release prep

## [0.2.40] - 2026-04-01

### Bug Fixes

- Stage optional codex plugin manifest in release script
- Skip invalid skill aliases in publish workflow
- **ci**: Narrow release-only detection (#109)
- Include all version files in release script

### CI/CD

- Notify marketplace on default-branch pushes

### Features

- Make dev-browser the default web transport (#110)

### Miscellaneous

- Harden release versioning
- **deps**: Bump toml in the minor-and-patch group across 1 directory (#107)
- **deps**: Bump sha2 from 0.10.9 to 0.11.0 (#104)

## [0.2.38] - 2026-03-30

### Miscellaneous

- Add tag-based skill release flow
- Release skills v0.2.38

## [0.2.37] - 2026-03-29

### Bug Fixes

- Update Cargo.lock for v0.2.37

## [0.2.36] - 2026-03-29

### Bug Fixes

- **browser**: ChatGPT upload selector + dev-browser connection retry (#102)

## [0.2.35] - 2026-03-29

### Bug Fixes

- Harden ChatGPT dev-browser recipe (#100)

## [0.2.34] - 2026-03-28

### Bug Fixes

- Stabilize flaky socket test + auto-bump plugin.json in release (#97)
- **browser**: Dev-browser recipe overhaul (#98)

## [0.2.33] - 2026-03-27

### Bug Fixes

- **browser**: Auto-poll for ChatGPT Extended Pro + review fixes (#92)

### Features

- Add Codex interface metadata to plugin manifest

### Miscellaneous

- Bump plugin.json version to 0.2.33 (#95)

### Refactoring

- Eliminate skill duplication, add Codex plugin manifest

### Reconcile

- Add missing references/commands.md to canonical skills/yoetz

## [0.2.32] - 2026-03-26

### Documentation

- Update browser docs for CDP auto-connect and Chrome 146 (#90)

### Features

- **browser**: Dev-browser backend + review bug fixes (#91)

## [0.2.31] - 2026-03-24

### Bug Fixes

- **browser**: Bound all Chrome 146 live-attach paths + fix test flakiness (#88)

## [0.2.30] - 2026-03-24

### Bug Fixes

- **browser**: Chrome 146 CDP dialog handling + faster response polling (#86)

## [0.2.29] - 2026-03-23

### Features

- **browser**: Default to file attachment delivery in ChatGPT recipe (#84)

## [0.2.28] - 2026-03-23

### Bug Fixes

- **browser**: Remove npx fallback env-var gate (#82)

## [0.2.27] - 2026-03-23

### Features

- **browser**: ChatGPT size-based delivery + upload polling (#80)

## [0.2.26] - 2026-03-22

### Bug Fixes

- **browser**: ChatGPT model selector and response completion detection (#76)
- **ci**: Strip squash-merge PR suffix from release tag parsing (#78)

### CI/CD

- Merge auto-tag into release.yml, eliminate PAT requirement (#75)

## [0.2.24] - 2026-03-22

### CI/CD

- Fast release pipeline — auto-tag, CI fast path, release script (#72)

### Refactoring

- Simplify interpolation and fix CI fast path gaps (#73)

## [0.2.23] - 2026-03-22

### Bug Fixes

- **browser**: Chatgpt recipe ProseMirror fill bypass (#70)

## [0.2.22] - 2026-03-22

### Bug Fixes

- **browser**: Chatgpt recipe parse error, stale thread, model selector

## [0.2.21] - 2026-03-22

### Features

- **browser**: Prioritize auto-connect, add Chrome 136+ CDP warning (#65)
- Upload chatgpt bundles and poll for completion (#66)

## [0.2.20] - 2026-03-21

### Features

- **models**: Add models frontier — live-derived rankings (#63)

## [0.2.19] - 2026-03-19

### Bug Fixes

- **browser**: Fix ChatGPT Pro auto-connect integration e2e (#61)

### Miscellaneous

- **deps**: Bump the minor-and-patch group across 1 directory with 2 updates (#58)
- **deps**: Bump jsonschema from 0.44.1 to 0.45.0 (#51)
- **deps**: Bump actions/setup-node from 4 to 6 in the actions group (#49)

## [0.2.18] - 2026-03-18

### Bug Fixes

- **security**: Harden trust boundaries, budget accounting, and browser recipe (#59)

## [0.2.17] - 2026-03-18

### Bug Fixes

- **bundle**: Handle tilde and absolute paths in -f flag (#57)

## [0.2.16] - 2026-03-17

### Bug Fixes

- **recipe**: Add model selection, preserve Extended Pro, use send button (#55)

## [0.2.15] - 2026-03-16

### Bug Fixes

- **ci**: Regenerate CHANGELOG.md for v0.2.14
- Harden browser automation, security, and release engineering (v0.2.15) (#53)

## [0.2.14] - 2026-03-16

### Bug Fixes

- **ci**: Align v0.2.13 with format and changelog checks
- Live-attach blank tab and ChatGPT recipe selector

## [0.2.13] - 2026-03-15

### Bug Fixes

- Increase auth check timeout for live-attach browser connections

## [0.2.12] - 2026-03-15

### Bug Fixes

- **ci**: Regenerate CHANGELOG.md via git-cliff for v0.2.12

### Features

- Browser recipe auto_connect + ChatGPT upload fix

## [0.2.11] - 2026-03-14

### Bug Fixes

- Pause for manual captcha solve in browser flows (#46)

### Features

- CDP browser attach — replace cookie sync with direct Chrome session access (#47)

### Miscellaneous

- Update SKILL.md model references to current versions (#44)
- Use grok-4.20-multi-agent-beta in SKILL.md examples (#45)

## [0.2.10] - 2026-03-14

### Features

- Bundle browser cookie extractor and improve auth polling (#42)

## [0.2.9] - 2026-03-14

### Features

- Dynamic model registry with auto-sync and config aliases (#39)

## [0.2.8] - 2026-03-12

### Miscellaneous

- **deps**: Bump the minor-and-patch group across 1 directory with 3 updates (#37)
- **deps**: Bump litellm-rust from `178e728` to `241c57b` (#36)
- **deps**: Bump the actions group with 2 updates (#34)

## [0.2.7] - 2026-03-12

### Bug Fixes

- Harden browser cookie sync and recipe defaults

### CI/CD

- Decouple MSRV rust-toolchain action ref from Rust version

### Miscellaneous

- **deps**: Bump litellm-rust from `c6c7553` to `178e728`
- **deps**: Bump jsonschema from 0.41.0 to 0.42.1
- **deps**: Bump toml from 0.9.11+spec-1.1.0 to 1.0.3+spec-1.1.0
- **deps**: Bump the minor-and-patch group across 1 directory with 6 updates

## [0.2.6] - 2026-02-23

### Bug Fixes

- **browser**: Ship scripts/recipes in Homebrew and resolve by name (#30)

## [0.2.5] - 2026-02-19

### Features

- Fuzzy model resolution and discovery CLI (#23)

## [0.2.4] - 2026-02-14

### Bug Fixes

- Em-dash parsing and model discovery (#12, #13, #14) (#15)

## [0.2.3] - 2026-02-12

### Bug Fixes

- Revert MSRV toolchain to 1.88 (Dependabot misidentified Rust version as action version)
- Update rand 0.9 API (rng(), distr module, value semantics)
- Update jsonschema 0.41 API (JSONSchema → Validator, validate returns Result)

### Miscellaneous

- **deps**: Bump toml from 0.8.23 to 0.9.11+spec-1.1.0 (#7)
- **deps**: Bump thiserror from 1.0.69 to 2.0.18
- **deps**: Bump the actions group across 1 directory with 2 updates
- **deps**: Bump rand from 0.8.5 to 0.9.2
- **deps**: Bump jsonschema from 0.17.1 to 0.41.0
- Allow MIT-0 license (borrow-or-share dependency of jsonschema 0.41)
- OSS polish — topics, changelog, README, CI (#10)

## [0.2.2] - 2026-02-09

### Features

- Make max_output_tokens optional to use provider defaults (#9)

## [0.2.1] - 2026-02-09

### Bug Fixes

- Gemini Pro 3 model names, JSON stdout bloat, and token limits

### Features

- Add auto-bootstrap install section to skill definitions

## [0.2.0] - 2026-02-07

### Bug Fixes

- Use HOMEBREW_TAP_GITHUB_TOKEN secret name
- Use macos-14 for x86_64 build (macos-13 retired)

### Documentation

- Add Homebrew and Scoop installation to README

### Miscellaneous

- Update workflows to SOTA patterns

### Styling

- Fix rustfmt in CLI integration tests

## [0.1.0] - 2026-02-07

### Bug Fixes

- CI issues - update MSRV to 1.78, allow noisy lints
- CI issues - MSRV 1.85, update deny.toml format
- CI issues - update MSRV to 1.88, fix deny.toml format
- Add missing licenses to deny.toml allow list
- Update bytes to 1.11.1 (RUSTSEC-2026-0007)
- Normalize gemini model names and persist artifacts
- Enforce openrouter namespaced models
- Normalize openrouter model ids for registry
- Utf-8 truncation, bundle hashing, and defaults
- Release workflow — drop openssl dep, fix macOS runner

### Documentation

- Fix response-format flag

### Features

- Add multimodal ask and generation
- Add litellm-rs sdk crate
- Multimodal content support in litellm-rs and yoetz-cli
- Add anthropic streaming and tool params
- Gemini tool roles and mime inference
- Route yoetz CLI through litellm-rs
- Model validation and capability gating

### Miscellaneous

- Add SOTA project infrastructure
- Add workflow_dispatch to CI

### Testing

- Utf8 truncation and media url mime
- Bundle determinism and hash

### Core

- Add media types scaffold

### Hardening

- Gemini inline limit and config
