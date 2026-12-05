# Privacy policy

Last updated: 5 December 2026

This policy covers the AutoJob desktop app and the AutoJob Chrome extension.

## AutoJob Chrome extension

The extension connects the AutoJob desktop app on your computer to the Chrome
tabs the app opens for a task you started.

- **What it accesses.** Only the tabs the AutoJob app opened, and pop-ups those
  tabs open. It reads and fills in those pages for the task. It never attaches
  to tabs you opened yourself.
- **Where data goes.** Page content is sent only to the AutoJob app on the same
  computer, over a local connection (`127.0.0.1`). The extension sends nothing
  to a remote server.
- **What it stores.** The IDs of the tabs that belong to the app, in Chrome's
  session storage, so it can tell them apart from your own tabs. Chrome clears
  this when the browser closes.
- **What it does not do.** It collects no personal data for itself, has no
  analytics or ads, and does not sell or share data with anyone.

## AutoJob desktop app

- **Your data stays on your computer.** Your profile, CV and application
  history are stored locally. There is no AutoJob account and no AutoJob
  server.
- **You choose what leaves it.** The parts needed for a task are sent to the AI
  provider you connected, to Telegram if you turn it on, and to Jev if you add a
  TypeSafe key (optional).
- **Anonymous reports.** To find and fix problems, the app sends anonymous usage
  counts and failure reports (site, error code, a short error description) to
  Sentry. No profile, CV or form answers. Sentry sees the approximate location
  of your connection. Turn it off under **Configuration → Diagnostics**.
- **Backups are yours.** Export everything under **Configuration → Data and
  backups**. Saved passwords and API keys are removed from backups.

## Contact

Questions about this policy: open an
[issue](https://github.com/feritzcan2/AutoJob/issues). For security problems,
use the private channel in [SECURITY](SECURITY.md).
