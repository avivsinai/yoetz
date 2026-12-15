# Provenance

Captured 2026-09-14T09:09:03Z via read-only AppleScript `execute javascript`
on the personal Chrome profile (ext_937d13fd52980082ed530899), conversation
`6aa7a061-5fd8-83eb-8dd0-a8a19d763437`, extension 0.5.72.

Run: 20260914T072024Z_1846dc — ChatGPT Pro long think. The job failed at the
90 min deadline with `is_generating: false` while ChatGPT was still generating
(the Stop button was present but `isResponseGenerating` did not match it).

## Files

- `2026-09-14-stop-button.html` — the Stop button (`data-testid="stop-button"`,
  `aria-label="Stop answering"`). `isResponseGenerating` matched only
  `button[aria-label*="Stop generating" i]`, missing this button.
- `2026-09-14-pro-long-think-agent-turn.html` — the agent-turn containing a
  `[data-streaming-response-status]` interstitial ("Our systems are thinking a
  bit more about this request before responding..."). A positive "still
  streaming" signal independent of the composer button.
- `2026-09-14-user-action-bar.html` — the user turn's action bar carrying the
  only copy button on the page. The `stable_idle_unscoped_copy_button`
  recovery leg must NOT complete on this DOM because the copy control belongs
  to the user turn, not an assistant answer.

## 2026-12-15: fresh chat, "Ask ChatGPT" composer, no Chat/Work toggle

- `2026-12-15-fresh-chat-ask-composer.html` — captured via
  `yoetz browser extension dump-conversation --run-id 20261215T110359Z_eb5134`
  (fresh https://chatgpt.com/ chat, personal account, instance
  ext_937d13fd52980082ed530899, extension 0.5.119.1), sanitized by the
  extension dump; the local chat UUID is replaced with a placeholder.
  Run 20261215T110359Z_eb5134 failed closed with
  `chat_surface_control_not_found` after 31 polls: the fresh page renders no
  Chat/Work toggle and the composer aria-label is "Ask ChatGPT", which
  `isChatSurfaceComposerAria` accepted only on conversation pages. The
  implicit proof must accept it on fresh pages too (yz-89b).

## 2026-12-15-pro-usage-notice.html (yz-uv4)
Source: live run 20261215T120915Z_2f28aa, gmail profile ext_937d13fd52980082ed530899, GPT-6.3 Astra, Pro effort. The one-time "Pro consumes usage faster" notice mounted as an open role=dialog right after the picker set Pro and ate the send click (prompt stayed in the composer, user_count=0, assistant_count=0). Evidence: /Users/aviv.s/workspace/yoetz-wt-scratch/pro-astra/inspect-2f28aa.json. Sanitized via capture-sanitizer conventions: UUIDs/ids replaced with placeholders (radix-desc-placeholder); dialog title, body, and the Adjust effort / Got it / Close dialog controls preserved. Used by the yz-uv4 fake-page tests (dismiss-then-send; fail-closed when it stays open).
