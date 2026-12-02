# AGENTS.md

Operating contract for anyone (human or coding agent) working in this repository.
`runcoder` is a Node.js command-line tool, published to npm as `@setkernel/runcoder`, that runs a
coding model on a Cloud Run GPU in the user's own Google Cloud project and deletes it afterwards.
It runs on other people's machines (macOS, Linux, Windows) against their billing accounts.
Licence: PolyForm Shield 1.0.0 (source-available, `LICENSE.md`).

## Working agreement

- Keep going on steps that don't need the owner; put status notes alongside the next action.
- Stop and ask before publishing to npm, pushing to `main`, or running runcoder against a real
  Google Cloud project (that deploys a GPU and bills).
- Done means `pnpm check` passes; CI runs it on all three systems. A behaviour change that the
  fakes cannot show (a real deploy, a real terminal window on Linux or Windows) also needs a run
  on that system; say so when it has not happened.
- End a run with three headings: **Blocked on owner**, **Changed**, **Found**.

## Commands

```sh
pnpm install
pnpm check   # node --check on every module, then the tests (about 5 minutes, one at a time)
pnpm test    # the tests only
```

## Layout

- `bin/runcoder.mjs`: commands and signal handling; every exit path ends in `cleanup()`.
- `src/session.mjs`: the session (lock, deploy, keep-alive loop, cleanup that deletes the service).
- `src/cloud.mjs`: every gcloud call. `src/tunnel.mjs`: the proxy, model download and warm-up.
- `src/cost.mjs`: billed time from Cloud Monitoring and prices from the Cloud Billing catalog.
- `src/qwen.mjs`, `src/qwen-window.mjs`: Qwen Code's settings and its terminal window.
- `src/setup.mjs`, `src/config.mjs`, `src/ui.mjs`, `src/proc.mjs`.
- `tests/`: runcoder run as a child process against `tests/fake/` (a Node gcloud with sh and
  `.cmd` shims, fake Google APIs, a fake Ollama).

## Rules

- Nothing that bills may outlive the session: every new exit path must reach `cleanup()`, and a
  change to start-up or shutdown needs a test that shows the fake service deleted (`noService`).
- Sign-in stays gcloud's own. No keys, tokens or account names in the repository, the config
  file or the logs.
- The config file is data: never `eval`, `source` or `import` it.
- Run external programs through `src/proc.mjs` (cross-spawn), never a shell string, so Windows
  `.cmd` files and paths with spaces work. Any call only one system has needs the others' branch.
- Costs come from Google's billed time and price list, never from a local estimate.
- Tests never reach Google and never notify the desktop: keep them on the fakes.
