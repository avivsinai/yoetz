# Security

Report vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/avivsinai/yoetz/security/advisories/new), or by email to **aviv@sinai.dev**. Do not open a public issue. Include what you found, how to reproduce it, and its impact.

In scope: the `yoetz` CLI and `yoetz-core`; the Chrome extension
(`extensions/chatgpt-native/`); the native-messaging host and its local bridge
sockets, capability tokens and state directory (`~/.yoetz`); and the
live-attach and CDP daemons. Out of scope: the provider APIs and the ChatGPT
and Claude websites themselves; report those to their owners.

The maintainer will make a best effort to acknowledge vulnerability reports
within **7 days** and provide a status update within **14 days**. These are not
service-level guarantees. We will coordinate the fix, release window, and
public disclosure with the reporter. Public disclosure should occur only after
a fix release or by mutual agreement.
