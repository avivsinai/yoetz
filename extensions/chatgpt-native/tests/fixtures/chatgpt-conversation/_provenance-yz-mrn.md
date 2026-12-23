# 2026-12-23-upload-failed-attachment-tile.html

Source: ~/workspace/yoetz-wt-scratch/ent-1223/conv.html, captured 2026-12-23
from run 20261223T124024Z_f93b99 (the Mac slept 5 s after start; the upload
failed while the run waited for Send to become enabled). ONLY the
[data-composer-attachments] element was extracted; the rest of the capture
holds private corporate sidebar titles and was never copied or committed.
Sanitized with extensions/chatgpt-native/src/capture-sanitizer.js
(sanitizeCaptureClone + redactSecrets), no UUIDs present. The filename
"input.md" is the run's own bundle input, not private.

Used by the yz-mrn regression test: a failed attachment tile
(role="alert", "Upload failed", Retry button) plus a disabled Send button
must make clickSend throw upload_failed_before_send immediately, not wait
out the send timeout and blame the Send button.
