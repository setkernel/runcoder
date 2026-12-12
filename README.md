# runcoder

A private open coding model on a Google Cloud Run GPU, from start to delete in one command.

`runcoder` starts a GPU server in your own Google Cloud project, downloads an open model
([Qwen 3.8 27B](https://ollama.com/library/qwen3.8) by default) onto it, opens
[Qwen Code](https://github.com/QwenLM/qwen-code) in your project folder, and deletes the server
when you are done. You pay Google only for the minutes the server exists, and runcoder shows what
each session cost from Google's own billing data.

It works on macOS, Linux and Windows. Sign-in is gcloud's own: runcoder has no account, no key
and no server of its own.

## What you need

- [Node.js](https://nodejs.org) 22 or later.
- The [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (`gcloud`), logged in with
  `gcloud auth login`.
- A Google Cloud project with billing turned on. Google AI Pro and Ultra plans include a monthly
  Google Cloud credit that covers a few hours a month (see [Cost](#cost)).

## Install and set up

```sh
npm install --global @setkernel/runcoder
runcoder setup
```

(`pnpm add --global @setkernel/runcoder` works the same.) npm and pnpm may say they skipped an
install script for `@qwen-code/audio-capture`, Qwen Code's voice input; runcoder does not use it.

`runcoder setup` checks Node.js and gcloud, offers `gcloud auth login` if you are not logged in,
lists your projects to pick one, checks that billing is on and reads its currency, and asks
before turning on the three APIs it uses (Cloud Run, Cloud Monitoring, and IAM for the service
account below; turning them on costs nothing). In the same question it offers to create
`runcoder-server@PROJECT.iam.gserviceaccount.com`, a service account with no roles that the GPU
server runs as, so the model server can reach nothing else in your project; it saves that in the
config file. Creating it needs the Service Account Admin role or Owner; without it, setup says so
and the server runs as the project's default service account. It then asks for your monthly
credit, if you have one, and prints the hourly rate.
Without a keyboard: `runcoder setup --project my-project --credit 14.25 --yes`.

## Use

```sh
runcoder ~/code/my-project
```

1. It deploys the server (Cloud Run, one GPU, `us-central1`, then `europe-west4` if that region
   has no GPU free) and opens a private tunnel to it. Qwen Code reaches it through a small relay
   on `127.0.0.1:11435` (the tunnel is on 11436), so runcoder can see when you are using it.
2. It downloads the model to the server (about 10 minutes for 30 GB), loads it onto the GPU and
   times a test answer.
3. It opens Qwen Code in a new terminal window, in your folder, pointed at the server.
4. The first window stays as the control panel: every 10 minutes it prints the time and cost so
   far. **Press q there (or Ctrl+C, or close the window) and it deletes the server**, then prints
   what the session cost. q works from the deploy on, also while the model downloads (not during
   the setup and session questions before it). While the session runs, r reopens Qwen Code where
   you left off. **On Windows, press q or Ctrl+C rather than closing the window**: Windows ends a
   closed console's programs about 10 seconds later, which can be before the delete is done. If
   you closed it anyway, run `runcoder down`.

If the folder has earlier Qwen Code sessions, runcoder asks whether to continue the latest
(c), pick one (p), or start fresh (Enter). `-c`, `-p` and `-n` answer that in advance.

Other commands:

| Command | What it does |
| --- | --- |
| `runcoder status` | Whether a runcoder server exists (so whether anything can bill), and the credit left. |
| `runcoder credit` | This billing month's sessions with Google's billed minutes and cost. `--left AMOUNT` saves the balance from Billing > Credits. |
| `runcoder down` | Delete the server, in whatever Cloud Run region it is, without starting anything. Use it if a run was killed. |
| `runcoder models`, `runcoder model NAME` | The models runcoder knows; pick one for the next session (see [Choosing a model and GPU](#choosing-a-model-and-gpu)). |
| `runcoder help` | All commands and options. |

## Safety

Something that bills by the second must never be left running. runcoder deletes the server when:

- you press q, press Ctrl+C, or close its window (on Windows, see the note under "Use" above);
- Qwen Code has been closed for 15 minutes and nothing else is using the model
  (`RUNCODER_QWEN_IDLE_MINUTES`);
- the model has not been used for 30 minutes (`RUNCODER_IDLE_MINUTES`). Ten minutes before, it
  notifies you; any request from Qwen Code (or e in its window) cancels that;
- the session reaches 150 minutes (`RUNCODER_MAX_MINUTES`) and you are not using it. Ten minutes
  before, it notifies you; press e to add another 60 minutes (`RUNCODER_EXTEND_MINUTES`). If
  Qwen Code sent a request in the last 10 minutes, or an answer is still being written, it never
  stops you: it adds the 60 minutes by itself and says so. `RUNCODER_EXTEND_MINUTES=0` makes the
  limit hard;
- the monthly credit runs out during the session and you don't press y to go on (see [Cost](#cost));
- the model is lost and its new download is not done within 45 minutes
  (`RUNCODER_PULL_TIMEOUT_MINUTES`; see below);
- the tunnel stops and does not come back within about two minutes;
- the server was deleted elsewhere (`runcoder down` in another window, or the Cloud console): the
  session says so and ends;
- a setting is out of its range (checked before anything starts; the message names the setting
  and its range);
- anything goes wrong during start-up.

Every 30 seconds (`RUNCODER_TICK`) runcoder checks the model through the tunnel, and reopens the
tunnel if it stopped. One failed check is not enough: it tries three times, 5 seconds apart. Then:

- if the server answers but no longer has the model (Cloud Run restarted it, for example after
  this computer slept), runcoder downloads the model again, notifies you, and carries on once it is
  loaded. The server bills during that download, as it did during the first;
- if the server does not answer, runcoder says so and checks again at the next tick. It does not
  delete the server for that by itself, so a short outage does not end your session; the idle and
  time limits above still apply.

The delete is retried five times. If it still cannot confirm the server is gone, it says so in
capitals and tells you to run `runcoder down`. The server has `--max-instances=1` and
`--min-instances=0`, so even a server that was somehow left behind scales to zero (and stops
billing) once nothing has used it for about 15 minutes. Only one runcoder session runs at a time
per computer, and your computer is kept awake while it runs.

## Cost

runcoder reads two things from Google, so its numbers match your bill rather than a guess:

- **billed time**: Cloud Monitoring's `billable_instance_time` for every Cloud Run service in the
  project, per session (all of it uses the credit, also runs under another `RUNCODER_SERVICE`; a
  service runcoder did not make is counted at runcoder's full-GPU size, so keep the project for
  runcoder);
- **prices**: the Cloud Billing price list, in your billing account's currency. Each run is priced
  at its own region's prices; a run in a region the list has no price for shows as "price
  unknown" in `runcoder credit` and is left out of the totals.

The default server (an NVIDIA RTX PRO 6000 GPU with 20 vCPU and 80 GiB) is billed for the GPU,
the CPU and the memory. Cloud Run's free tier (240,000 vCPU-seconds and 450,000 GiB-seconds a
month, per billing account) pays for the CPU and memory of roughly the first 2.8 hours each
month, so the rate goes up once it is used. In December 2026 in Canadian dollars that was
**CA$1.87 an hour, then CA$4.54**; `runcoder setup` prints yours.

A monthly credit of CA$14.25 (Google AI Pro, in Canada) therefore buys about 4¾ billed hours a
month, about 4 hours of coding once the download is counted. Google publishes no API for credit
balances, so runcoder tracks the credit from the amount you give it and its own billed sessions;
other spending on the same billing account uses the credit too.

Credits that stack up and carry over (Google Developer Program credits are granted monthly and
each lasts about a year) are better tracked as a balance: add up "Remaining value" on Billing >
Credits and run `runcoder credit --left 14.84`. runcoder then subtracts what Cloud Run bills from
that moment on, instead of a monthly amount. That page runs up to a day behind, so read it a day
after your last session (runcoder lists the last 24 hours' runs when you save it). When a new
credit arrives, save the new balance; runcoder reminds you after a month. Cloud Monitoring keeps
billed time for six weeks, so a balance older than that has to be read again. When the credit looks used up,
runcoder asks before starting (and refuses without a keyboard unless `RUNCODER_ALLOW_PAID=1`).

If the credit runs out during a session, runcoder pauses to ask, with a desktop notification,
because from then on your card pays. Press y in its window to keep going (it shows the rate);
any other key, or no answer within 5 minutes (`RUNCODER_CREDIT_ANSWER_MINUTES`), deletes
everything. Those minutes of waiting are billed, about CA$0.38 at the full rate. Without a
keyboard it shuts down, unless `RUNCODER_ALLOW_PAID=1`. A session you already said yes to at the
start is not asked again.
Set `RUNCODER_FREE_TIER=0` if other Cloud Run services on the billing account use the free tier.

## Choosing a model and GPU

Cloud Run gives each server one GPU of one of these sizes, nothing bigger:

| GPU | Memory | Settings | GPU price, December 2026 (CAD, us-central1) |
| --- | --- | --- | --- |
| NVIDIA RTX PRO 6000 (default) | 96 GB | `RUNCODER_GPUS=1`, 20 CPU, 80Gi | CA$1.87 an hour |
| Half an RTX PRO 6000 (Cloud Run preview; us-central1 only) | 48 GB | `RUNCODER_GPUS=0.5`, 10 CPU, 40Gi | about CA$0.94 an hour (see below) |
| NVIDIA L4 | 24 GB | `RUNCODER_GPU=nvidia-l4`, `RUNCODER_CPU=8`, `RUNCODER_MEMORY=32Gi` | CA$0.96 an hour |

CPU and memory are billed on top, after Cloud Run's free tier (see [Cost](#cost)). runcoder checks
the GPU, CPU and memory against Cloud Run's limits before it starts anything.

To switch model, pick one by name; the next session uses it:

```
runcoder models          # the list below, with the one set now
runcoder model qwen4     # or its number; with no name it asks
```

That writes `RUNCODER_MODEL`, `RUNCODER_IMAGE` and `RUNCODER_GPUS` to the config file and keeps
every other setting. The list (Ollama library tags with tool calls, which Qwen Code needs; sizes
checked December 2026):

| Name | Ollama tag | Size | GPU | Notes |
| --- | --- | --- | --- | --- |
| `qwen4` | `qwen4:35b-a3b` | 37 GB | half | Qwen's newest, best on Qwen's own coding benchmarks; about 145 tokens a second |
| `qwen3.8` (default) | `qwen3.8:27b-q8_0` | 30 GB | half | Run most with runcoder (about 48 tokens a second on a full GPU) |
| `qwen3-coder` | `qwen3-coder:30b-a3b-q8_0` | 33 GB | half | Qwen's coding model, a year older |
| `glm-4.7-flash` | `glm-4.7-flash:q8_0` | 32 GB | half | Z.ai's small GLM |
| `nemotron` | `nemotron-3.5-lightning:30b-a3b-q8_0` | 35 GB | half | NVIDIA's; 1M-token context |
| `gpt-oss` | `gpt-oss:120b` | 65 GB | full | OpenAI's open model |
| `qwen4-abliterated` | `hf.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:UD-Q4_K_XL` | 36 GB | half | Qwen4 with refusals removed, from Hugging Face; about 130 tokens a second; see below |

Speeds measured on half an RTX PRO 6000 on 2026-12-05, after warm-up. The server runs with flash
attention and an 8-bit conversation cache, which reads a 17,000-token prompt about 5,000 tokens a
second (2,000 without them) for about 7% slower writing; coding tools send long prompts, so this is
the faster choice. Downloads arrive at about 60 MB/s whatever the source or number of connections
(Cloud Run's network), so a 36 GB model takes about 10 minutes; Ollama's `nvfp4` builds do not run
on Cloud Run's Linux GPUs.

`qwen4-abliterated` is Qwen4 with its refusals edited out by a Hugging Face user (SC117); its card
calls it a research release and measured no coding or tool-call quality. Hugging Face holds it as
two parts, which `ollama pull` cannot take, so the server builds it: it installs curl, streams each
part from Hugging Face into Ollama (which checks each part's SHA-256), and creates the model with the
official Qwen4's chat renderer and tool-call parser. The download shows as "part 1 of 2" and a running
total of GB.

Only `qwen3.8` has had a real session with runcoder so far. Any other Ollama model works too: set
`RUNCODER_MODEL` (and `RUNCODER_GPUS`, `RUNCODER_IMAGE` if it needs them) in the config file. On an
L4, for example, `qwen3.8:27b-q4_K_M` (18 GB) fits.

**Half a GPU is a Cloud Run preview.** Google offers it only in `us-central1` for now, so runcoder
tries no other region with it, and deploys it with `gcloud beta run deploy` (Cloud Run accepts it only
on a service marked as beta). If `gcloud beta` is missing, install it with
`gcloud components install beta`.

**Half-GPU pricing is an assumption.** Google lists no separate price for half a GPU and counts its
quota in thousandths of a GPU, so runcoder prices it at half the full GPU's price. Compare
`runcoder credit` (it marks those sessions "half GPU") with Billing > Reports in the Cloud console
after your first half-GPU session. Each session is priced at the size it ran: runcoder writes the
size into the Cloud Run revision name.

## Privacy

Your code and prompts go from Qwen Code through the tunnel (`gcloud run services proxy`, which
signs each request with your gcloud login) to the model on your own Cloud Run service. The
service refuses requests without your login (`--no-allow-unauthenticated`), and runs as its own
service account with no roles, so it cannot reach anything else in your project. The relay on
this computer answers only requests addressed to `127.0.0.1` or `localhost` on its port, so a web
page cannot use it under another name. Cloud Run's request
log records each request's time, path and size, not its contents. Nothing goes to setkernel or
any other third party, and the server, the downloaded model and its memory are deleted at the end
of each session. Qwen Code's own usage statistics, telemetry and update check are off.

What Google still records, in your own project: Cloud Run's request log (each request's time,
path and size; kept 30 days), the model server's warnings and errors (its other output, such as
prompt sizes and timings, is dropped), and the admin record of each deploy (which model ran, on
which GPU). Google runs the hardware, so your prompts pass through its machines' memory during a
session; Google Cloud's terms say it does not use customer data. Only a model on your own computer
is fully private.

## Settings

`runcoder setup` writes the config file. Any of these can go there as `KEY=value`, or be set in
the environment for one run (`RUNCODER_MAX_MINUTES=60 runcoder .`). An empty value counts as not
set, so the default applies.

| Setting | Default | |
| --- | --- | --- |
| `RUNCODER_PROJECT` | (setup asks) | Google Cloud project |
| `RUNCODER_MONTHLY_CREDIT` | `0` | Monthly credit to track; 0 turns tracking off |
| `RUNCODER_CREDIT_LEFT`, `RUNCODER_CREDIT_AT` | none | Credit balance and when it was read (`runcoder credit --left` writes both); used instead of the monthly credit |
| `RUNCODER_CURRENCY` | (setup reads it) | The billing account's currency |
| `RUNCODER_REGIONS` | `us-central1 europe-west4` | Regions to try, in order |
| `RUNCODER_MODEL` | `qwen3.8:27b-q8_0` | Any [Ollama](https://ollama.com/library) model that fits the GPU |
| `RUNCODER_CONTEXT` | `131072` | Context window, in tokens |
| `RUNCODER_GPU` | `nvidia-rtx-pro-6000` | Cloud Run GPU type (`nvidia-l4` is the other) |
| `RUNCODER_GPUS` | `1` | `0.5` for half an RTX PRO 6000 (48 GB) |
| `RUNCODER_CPU`, `RUNCODER_MEMORY` | `20`, `80Gi` (`10`, `40Gi` with half a GPU) | Must suit the GPU (Cloud Run's rules) |
| `RUNCODER_MAX_MINUTES` | `150` | Time limit for one session |
| `RUNCODER_EXTEND_MINUTES` | `60` | What e adds at the limit warning; `0` turns extending off |
| `RUNCODER_QWEN_IDLE_MINUTES` | `15` | Shut down this long after Qwen Code closes |
| `RUNCODER_IDLE_MINUTES` | `30` | Shut down after this long without a request from Qwen Code; `0` turns it off |
| `RUNCODER_PULL_TIMEOUT_MINUTES` | `45` | Shut down if the model's download is not done within this long |
| `RUNCODER_TICK` | `30` | Seconds between checks on the server and the timers |
| `RUNCODER_PORT` | `11435` | Local relay Qwen Code talks to (1 to 65534); the tunnel uses the port above it |
| `RUNCODER_OPEN` | `auto` | `none` prints the Qwen Code command instead of opening a window |
| `RUNCODER_FREE_TIER` | `1` | `0` if the Cloud Run free tier is used elsewhere |
| `RUNCODER_ALLOW_PAID` | `0` | `1` lets a run without a keyboard go past the credit |
| `RUNCODER_CREDIT_ANSWER_MINUTES` | `5` | Time to answer when the credit runs out mid-session |
| `RUNCODER_SERVICE` | `runcoder` | Cloud Run service name |
| `RUNCODER_SERVICE_ACCOUNT` | (setup creates it) | The service account the server runs as; empty runs it as the project's default one |
| `RUNCODER_IMAGE` | `ollama/ollama:0.40.19@sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4` | Server image, pinned by digest |
| `RUNCODER_CONFIG` | the config file under "Where things are" | Another config file to read; set it in the environment |

To change the server image, set `RUNCODER_IMAGE` in the config file (`runcoder model NAME` also
sets it). It takes a tag, such as `ollama/ollama:0.40.19`, or a tag pinned to one build by its
digest, such as `ollama/ollama:0.40.19@sha256:...`. With a digest, a tag pushed again later cannot
change what the next session deploys. Read the digest with
`docker buildx imagetools inspect ollama/ollama:0.40.19 --format '{{.Manifest.Digest}}'`.
The default and every image in `runcoder models` are pinned this way; a new Ollama version means a
new tag and digest in `src/models.mjs` (and in `src/config.mjs` for the default).

runcoder checks the settings before it starts anything: minutes 0 or more, `RUNCODER_TICK` above
0, `RUNCODER_CONTEXT` a whole number above 0, `RUNCODER_GPU` one of the two types above, and at
least one region. `runcoder down` works whatever they say.

Where things are:

| | macOS and Linux | Windows |
| --- | --- | --- |
| Config | `~/.config/runcoder/config` | `%APPDATA%\runcoder\config` |
| Logs, lock, price cache | `~/.local/state/runcoder` | `%LOCALAPPDATA%\runcoder\state` |
| Qwen Code settings and sessions | `~/.local/share/runcoder/qwen-home` | `%LOCALAPPDATA%\runcoder\data\qwen-home` |

The `XDG_*` variables move them on any system. Each run writes a full log, kept 60 days; the
path is printed on any error.

## Uninstall

```sh
runcoder down
npm uninstall --global @setkernel/runcoder
```

Then delete the three folders above, and turn off the Cloud Run and Cloud Monitoring APIs in your
project if nothing else uses them.

## Development

```sh
pnpm install
pnpm check   # syntax pass, then the tests
```

The tests run runcoder for real against a fake `gcloud`, fake Google APIs and a fake model server,
so nothing reaches Google and nothing bills; one test starts the installed Qwen Code. CI runs them
on Linux, macOS and Windows.

## Licence

[PolyForm Shield 1.0.0](LICENSE.md): free to use, change and share, except to build a product
that competes with it.
