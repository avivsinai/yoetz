# Gemini fixture provenance

Source: read-only captures from `~/workspace/yoetz-wt-scratch/gemini-capture/`
(`.chat-window.html`), captured 2026-12-11 by claude on the personal Gemini
account (yz-f5i evidence). Sanitized by
`~/workspace/yoetz-wt-scratch/gemini-capture/sanitize.mjs` (design point 10):

- Dropped Angular/session attributes: `_ngcontent-*`, `_nghost-*`, `jslog`,
  `data-ved`, `data-hveid`, `decode-data-ved`.
- Stripped `ng-tns-*` classes (all other classes kept).
- Replaced every run of 16+ hex characters (no word boundary; `_` is a word
  char) with a stable placeholder, so conversation ids, `message-content-id-r_*`,
  `model-response-message-contentr_*`, `p-rc_*-NN` and `data-mode-id` values
  become `id-N`. The same source value maps to the same placeholder.
- Replaced the hex part of `ng-menu-<hex>-N` ids and their `aria-controls`
  references with a stable placeholder so the references still match.

Acceptance (run on this directory): `grep -E '[0-9a-f]{16,}'` and
`grep -E 'ng-menu-[0-9a-f]{6}'` over `gemini-*` return 0 lines. `gitleaks
detect --no-git` over the fixtures returns no leaks.

Mapping (source capture -> fixture):

- gemini-picker/s2-picker-open.html            <- s2-picker-open.chat-window.html
- gemini-picker/s2b-picker-thinking-open.html  <- s2b-picker-thinking-open.chat-window.html
- gemini-conversation/g1-generating.html       <- g1-generating.chat-window.html
- gemini-conversation/g1-settled.html          <- g1-settled.chat-window.html
- gemini-conversation/g2-generating.html       <- g2-generating.chat-window.html
- gemini-conversation/g2-settled.html          <- g2-settled.chat-window.html
- gemini-conversation/s7-error-turn.html       <- s7-error-turn.chat-window.html
- gemini-conversation/s8-three-failed-turns.html <- s8-three-failed-turns.chat-window.html
- gemini-attachment/g2-uploading.html          <- g2-uploading.chat-window.html
- gemini-attachment/g2-file-attached.html      <- g2-file-attached.chat-window.html

Not captured (modeled in the fake page, listed in the PR body under "Not proven
by captures"): the Low->High thinking switch gesture, opening the thinking
submenu on hover, a High-thinking thoughts body, and hidden-tab upload timing.
