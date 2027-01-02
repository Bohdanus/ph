# Free-compute operations

Current operating instructions for the free-model runner. Historical measurements belong in
[`FREE-COMPUTE.md`](FREE-COMPUTE.md).

## Model policy

The required policy is model-first: order routes by maintained model-strength rank across providers.
Try Nemotron 3 Ultra first, then exact Upstage: Solar Mini 4.5 (`upstage/solar-mini-4-5-free`)
through every eligible, verified-free provider before trying a weaker model. Xing 4.0 is the next explicitly ranked fallback;
unranked models share the final tier and are interleaved by provider. A quarantine or failure excludes
only its provider/model pair. Never bypass pricing, authentication, quota, quarantine, or safety
controls.

On 2026-11-17, the exact OpenRouter Nemotron 3 Ultra `:free` pair was released from its
operator-managed `poor_performance` quarantine at operator direction. This changes no other
provider/model pair. The route still requires exact-zero live
pricing, authentication, and available quota; the exact Kilo route remains approved. Active
quarantines are removed before route ordering. Check
`npm run free:quarantine -- list` for current expiry and refresh catalogs with
`npm run free:models -- --list` before a run.

For Solar Mini 4.5, request high reasoning where supported, a minimum 4,096-token response budget, and a
30-minute inference timeout. The runner defaults to 4,096 tokens; callers may request up to 65,536
subject to the provider's live endpoint ceiling. Kilo has no provider-side token-limit flag and
receives a response-length instruction instead. Verify the resolved route, non-empty text, finish
reason, and cost. The runner ranks Nemotron 3 Ultra first across eligible providers, then Solar Mini 4.5,
then Xing 4.0, and interleaves unranked fallback routes. See [`MODELS.md`](../MODELS.md).

If Solar Mini 4.5 returns `finish_reason: "length"`, the pool retries once with a 1.5x larger token budget,
capped at 65,536. At the maximum budget, no larger retry is possible. Kilo receives the increased
budget as a response-length instruction, not a provider-side token limit.

### Operator-managed quarantine entries

The default shared quarantine file is `.kilo/free-model-quarantine.json`.

The shared local quarantine file may contain manually maintained `permanent_ban` and `provider_ban`
entries. Both apply only to their exact `source:model` pair; `provider_ban` does not disable the
provider's other models. The pool honors these entries for up to 100 UTC calendar years, clamping a
February 29 anniversary to February 28 when the target year is not a leap year. Automatic quarantine
updates and the `free:quarantine add` command accept only transient reasons with a 168-hour maximum;
they preserve an active operator ban for the same pair. Unknown reasons and out-of-range durations
fail closed.

When an older quarantine file is loaded, migration v4 removes only `poor_performance` entries for
the exact Nemotron 3 Ultra `:free` routes on Kilo and OpenRouter, whose temporary outage holds were
released after successful free completions. It preserves other reasons for those routes and does
not change OpenCode entries or any other model/provider pair. The migration runs once and records
`migration_v4` in the local state file.

The CLI defaults to six hours when `--hours` is omitted.

Quarantine loaders prune expired entries and persist that cleanup under the existing file lock.
The low-level `readQuarantineState` helper remains non-mutating; `free:quarantine -- prune` is still
available for an explicit cleanup pass.

## Find credentials safely

If the operator says credentials were saved, search the relevant local chat before concluding they
are absent: use [Kilo chat history](../.skills/kilo-chat-history.md) or [Codex chat history](../.skills/codex-chat-history.md).
Never print key files, dump the environment, include credentials in prompts, or copy secret values
into logs. Report only the provider, path, and whether authentication is available.

## Kilo Code

Use provider/model pinning when a task must stay on Kilo Solar Mini 4.5. Set both `--provider` and `--model` to restrict catalog discovery and inference to one exact route; a missing or quarantined route stops before inference rather than falling through. Passing either flag alone filters only that dimension:

```sh
node scripts/free-model-pool.mjs --prompt-file /tmp/solar-review.txt \
  --provider kilo --model upstage/solar-mini-4-5-free --max-tokens 8192
```

The live catalog verifies that the exact route is currently free. A successful completion reports its source, model, finish reason, usage, and cost when provided. A catalog listing with `configured: null` means Kilo CLI discovery succeeded but authentication was not tested. For Kilo, `--max-tokens` is a response-length instruction rather than a hard output limit.

The shared completion pool selects eligible, verified-free Kilo routes in model-first provider
order and invokes this adapter; Kilo is not a fallback-only route. `kilo run` uses the logged-in Kilo
Gateway OAuth account used by the Kilo Code extension. The adapter discovers `kilo` on `PATH` and
then checks common VS Code, Cursor, and Windsurf extension folders. If discovery misses the installed
CLI, set `KILO_CLI` to its executable path. Check saved provider names with `kilo auth list`; never
read or print the Kilo auth database or JSON file.

Automatic discovery resolves PATH directories and candidate parents, excludes both runner and caller
roots and their ancestor `node_modules/.bin` directories, and rejects aliases that resolve into those
protected paths. It also rejects multiply linked candidates and symlink chains that pass through a
protected path even when the final target is outside. Direct external single-link executables remain
eligible when their resolution chain stays outside protected paths. Missing or inaccessible PATH
entries are skipped; if an ancestor `.bin` or candidate link cannot be inspected, automatic discovery
fails closed. These checks do not pin the executable inode through spawn, so concurrent changes to
writable host paths remain outside this guard. Windows path comparisons are case-insensitive.
Relative `KILO_CLI` overrides resolve from the caller's working directory. On
Windows, bare command overrides use the filtered runtime `PATH` and preserve the caller's order among
supported `PATHEXT` suffixes; `PATHEXT` is used only for lookup and is not passed to the child. An
explicit `KILO_CLI` path is an operator-trusted override.

The child process receives a PATH filtered with those same exclusions. The current Node runtime's
directory is prepended so a launcher using `/usr/bin/env node` selects the Node process already
running the pool.

`kilo run` starts with `--pure` from a fresh temporary project containing only a generated
`free-completion` agent whose wildcard permission denies every tool name. Before creating it, the
adapter resolves the caller environment's configured temporary directory (or the system default)
and refuses to run if that path is inside a Git or Kilo project boundary. The child gets an
ephemeral `HOME`, XDG config/cache/data roots, and temporary directories. Repository and caller
project config, per-user MCP servers, custom agents, session history, and other applications' data
are therefore outside its project and user config paths. Only the caller's Kilo `auth.json` is made
available under the temporary XDG data root while the run writes new session data under the
temporary directory. On Windows, the adapter prefers a verified hard link, preserving the source
file identity and ACL without requiring symlink privilege; when a volume cannot create hard links,
it falls back to a verified symlink. On POSIX, it copies the auth file with mode `0600`. Windows
credentials are never copied into a temporary file with an unverified ACL. `KILO_DB` and caller-supplied
config variables
are not forwarded. Organization or system-managed Kilo policy is outside this isolation; verify its
effective tool policy or skip the Kilo route in managed environments. The prompt is piped through stdin,
keeping it out of process arguments and avoiding Kilo's file-attachment and
external-directory permission checks. Do not add `--auto`: it would broaden permissions beyond the
tool-free profile. The runner verifies a clean JSON completion, rejects tool events, serialized XML
or Kilo function-call text, and reported non-zero cost. Solar Mini 4.5
inference has a 30-minute timeout and Nemotron 3 Ultra 15 minutes; other inference routes use five minutes. Catalog and quota checks
use a separate 15-second timeout. It
uses the public Kilo catalog only for model and exact-zero price discovery; it does not send
inference requests anonymously to the public Gateway endpoint. The child environment is limited to
runtime paths and locale settings; unrelated provider keys and Kilo configuration overrides are
discarded.

The current Kilo CLI has no `--max-tokens` option. For Kilo completions, the runner's
`--max-tokens` value is a response-length instruction; Kilo and the model control the actual
generation budget. The OpenRouter and Groq routes send a provider-side token limit.

### WSL setup and authentication

Use a Kilo CLI installed inside the same WSL distribution as the repository. Windows and WSL have
separate CLI installations and authentication stores; a Windows Kilo login does not authenticate
the WSL CLI. Do not copy `auth.json` between hosts. If `kilo` is missing in WSL, install the
[Kilo CLI](https://kilo.ai/docs/code-with-ai/platforms/cli-reference) with WSL's Node environment:

```sh
npm install --global @kilocode/cli
kilo --version
```

Start `kilo auth login` from an interactive WSL terminal and complete its account sign-in flow as
described in [Kilo's authentication guide](https://kilo.ai/docs/getting-started/setup-authentication).
Then use `kilo auth list` to confirm that a Kilo Gateway entry is present. That command only lists
saved credentials; it does not prove the Gateway will accept them. Likewise, `--list` reports model
catalog and CLI discovery, not a successful inference. `KILO_CLI` selects an executable when automatic
discovery misses it; it does not repair authentication.

Verify the exact free route with one small, tool-free request from a repository worktree:

```sh
printf '%s\n' 'Reply with exactly READY.' > /tmp/kilo-free-smoke.txt
node scripts/free-model-pool.mjs \
  --provider kilo \
  --model upstage/solar-mini-4-5-free \
  --prompt-file /tmp/kilo-free-smoke.txt \
  --max-tokens 300 \
  --output-file /tmp/kilo-free-smoke.result
```

Check the result for the requested Kilo model, `finish_reason: stop`, and `cost: 0`. If it reports an
authentication rejection, stop Kilo inference attempts and repeat `kilo auth login` in that same WSL
environment before trying again. Do not copy credentials from Windows or inspect or print their
contents. See [WSL setup](WSL-SETUP.md) for keeping project tooling inside Linux.

### Free read-only Kilo task agents

Use the repository example at
`docs/examples/kilo-free-review.kilo.json` to configure a coordinator and
read-only review children. The profile pins both roles to Kilo Solar Mini 4.5
`upstage/solar-mini-4-5-free`. The coordinator can read/search and start
the named child; children can only read/search supplied input snapshots. They
have no shell, Git, edit, write, patch, external-directory, or child-task
permission. Each `task` call must pass `provider: kilo` and
`model: upstage/solar-mini-4-5-free` together. The completion runner
does not spawn subagents.

Before launching, confirm the exact route is currently free and check the
process key's account quota:

```sh
node scripts/free-model-pool.mjs --list
node scripts/free-model-pool.mjs --openrouter-quota
```

Prepare a separate project outside the repository, copy the example to its
`kilo.json`, and place only secret-free review instructions and source snapshots
in an `inputs/` directory. Set `PROJECT_DIR` to that project and use the Kilo
CLI's existing host authentication. For Windows-saved Kilo credentials in WSL,
see [WSL setup](WSL-SETUP.md#kilo-code-cli-with-windows-saved-credentials).
Never include keys or credential files in the input directory.

Run the coordinator with the exact free route:

```sh
kilo run --dir "$PROJECT_DIR" --agent free-review-coordinator \
  --model openrouter/upstage/solar-mini-4-5-free --variant high --format json \
  "Read inputs/review-plan.md. Delegate each independent review to free-readonly-reviewer. For every child pass provider=openrouter, model=upstage/solar-mini-4-5-free, and variant=high. Use no paid fallback. Return concise findings with file and symbol or heading evidence."
```

The coordinator and its children consume the provider's free quota. Keep
batches bounded, verify each result resolved to the requested provider/model
and reports zero cost, and stop if Kilo cannot confirm the free route. The first
free option in a model catalog is not proof that the route is eligible or zero
cost.

## OpenRouter

OpenRouter inference uses the process `OPENROUTER_API_KEY` first. On Windows and WSL with interop, the runner can read the current Windows user's User-scope key once when the process key is empty or a quota request returns HTTP 401. After an inference HTTP 401, it adopts only a changed key, rechecks quota, and retries that route once only when the quota is positive. A missing or unchanged key, HTTP 402, zero or unknown quota, or a second 401 stops the source. The runner never reads Kilo's saved OpenRouter credential and never prints or persists a key. For WSL-specific key lookup behavior, see [WSL key setup](WSL-SETUP.md#openrouter-key-for-free-model-tools). Check the account's daily counter without inference:

```sh
node scripts/free-model-pool.mjs --openrouter-quota
```

The runner refreshes OpenRouter's public catalog and requires exact-zero pricing. It probes
`GET /api/v1/key` only when routing reaches the first OpenRouter inference route, then uses the live
`used`, `limit`, and `remaining` counters. The quota probe cannot be disabled: the search CLIs accept
`--probe-openrouter-quota` for compatibility only. OpenRouter notes the tier counter is not enforced for every
account or endpoint and does not gate BYOK; this runner conservatively stops when its live counter
reports zero. If remaining is zero, it stores the UTC date when that quota probe started; if an
inference error carries the exact `openrouter_free_tier_daily` limit source, it stores the UTC date
when that request started. A slow response that crosses midnight therefore does not extend the
quota stop into the next day. OpenRouter is skipped while the stored date is today, even if the refreshed counter
temporarily reports positive remaining. A generic message match alone stops only the current run; a zero live counter
still persists the date. No scheduled reset is required. If the initial probe is
unknown, only one inference request is permitted in that run; a positive post-attempt refresh does
not unlock another attempt. Normal transient retries require a positive initial probe; the only exception is one auth retry after a changed key passes a fresh positive quota check. A positive quota
allows one bounded same-route retry for a transient OpenRouter response (maximum wait 60 seconds).
For an upstream/model-attributable HTTP 429 with a longer `Retry-After`, the pool refreshes daily
quota and skips only that model when the refreshed quota remains positive; zero or unknown quota
stops OpenRouter. Longer waits for other failures stop the source. If a bounded retry also fails,
the pool rotates to another eligible OpenRouter model when a fresh quota check is still positive and
the per-source attempt ceiling permits it. HTTP 402 exhausts OpenRouter for the run. HTTP 401 allows one changed Windows User-scope key lookup and same-route retry after a fresh positive quota check; otherwise the runner stops OpenRouter. An `openrouter_*` limit source or zero `X-RateLimit-Remaining` on a 429 identifies a platform
rate limit and skips the source for that run without blaming the model. A zero daily counter or exact
`openrouter_free_tier_daily` limit source persists the UTC date when its quota probe or inference
request started, respectively. Three confirmed upstream/model rate-limit failures (HTTP 429 or typed
`rate_limit_exceeded`) for the same OpenRouter model in three hours create a two-hour quarantine; 250
confirmed model-attributable failures in seven days create a
seven-day quarantine. Network errors, truncation, empty responses, and unresolved model IDs do not
increment those counters. OpenRouter currently documents 20 requests per minute and 50 daily by
default, rising to 1,000 after qualifying lifetime credit purchases; failed attempts count. These
published limits can change, while `/api/v1/key` remains the account's live daily counter, not the
per-minute limit. See [OpenRouter's free-model limits](https://openrouter.ai/collections/free-models)
and [API rate-limit reference](https://openrouter.ai/docs/api_reference/limits). A quota snapshot can
change when other tools use the account.

OpenRouter can return HTTP 200 with no visible text when a reasoning model spends its output budget
on reasoning. Routes without their own profile default to 1,200 completion tokens unless `--max-tokens` is set. The runner
accepts only non-empty completed text; inspect the returned model and finish reason. Truncation alone
does not update provider failure or quarantine state. OpenRouter's
[error guide](https://github.com/OpenRouterTeam/docs/blob/main/api_reference/errors-and-debugging.mdx)
explains that retrying at the same exhausted budget does not fix reasoning-budget exhaustion.

## OpenCode

The runner calls `opencode run` through the OpenCode CLI; it does not call a generic model HTTP API.
The desktop UI is not required when the CLI is installed. Check authentication with `opencode auth
list` and locate the active data store with `opencode debug paths db`. OpenCode releases may store
credentials in `~/.local/share/opencode/opencode.db` or the older `auth.json`; `opencode.jsonc` is
configuration, not proof that credentials are absent. Do not inspect credential values in the
database or auth file. See the [OpenCode CLI auth guide](https://opencode.ai/docs/cli/) and
[storage guide](https://opencode.ai/docs/troubleshooting/).

For a bare command such as `opencode`, the runner removes PATH entries inside either project root and
ancestor `node_modules/.bin` directories added by npm. It resolves relative and symlinked entries
before filtering, drops missing or inaccessible paths and canonical entries that contain the PATH
delimiter, resolves the command to an absolute executable, and skips executable aliases into this
checkout by canonical path. It also rejects aliases to executables discovered in excluded ancestor
bins by canonical path, including npm bin symlinks. Bare PATH candidates must be regular files with
filesystem metadata proving exactly one hard link. This blocks static hard-link aliases while a link
to the target remains in either protected project. The check does not inspect Linux mount namespaces,
so bind-mounted project aliases are outside this guard. It does not pin the inode through process
creation, so concurrent filesystem changes to a writable PATH directory remain outside this
protection. It also rejects other multiply linked host executables. If an ancestor bin cannot be
inspected, PATH filtering and bare lookup fail closed. On Windows it reads `Path` and
`PATHEXT` without case sensitivity and honors the caller's order among supported executable
extensions. A Windows PATH alias is accepted only when its canonical target has the selected
executable extension, and the shim receives that canonical target to avoid a second alias lookup.
Explicit extensionless Windows path overrides are resolved to the first existing supported
executable in that order before spawning; the child receives only the filtered `PATH`.
Set `OPENCODE_CLI` to an absolute
path when you want to select a specific executable; an explicit path is treated as an
operator-trusted choice.
Other executable directories on the host `PATH` remain part of the operator's trusted environment.

The completion child receives runtime path variables, but uses a per-request temporary `HOME`, XDG
directories, and working directory instead of the operator's OpenCode credentials and project
config. It does not inherit arbitrary provider API-key variables or `OPENCODE_CONFIG_DIR`.
`OPENCODE_PURE` and `OPENCODE_DISABLE_PROJECT_CONFIG` provide additional isolation. Its injected
policies deny tool use, provider/integration selection, integration connections, MCP servers,
plugins, skills, and web search; they allow only the `opencode` provider and free-tier integration.
Use OpenCode 2.2.6 or newer so all of these policy actions are recognized. System-wide OpenCode
config and managed preferences remain machine policy and are still loaded by the CLI. Managed
policies have higher precedence than the injected config and can override its denies, so the runner
does not guarantee tool isolation on a machine whose OpenCode administrator allows tools or
integrations. Provider-owned free models do not require an API key; `opencode auth login` is not
needed for this route.

The runner accepts provider-owned model IDs ending in `-free`, plus the exact Solar Mini 4.5 free ID
only when the catalog marks it `owned_by: opencode`. It denies tool and extension use and requires a clean CLI exit
with non-empty text. The current OpenCode catalog inspection on 2026-11-12 did not list the exact
Solar Mini 4.5 route, so no OpenCode Solar route was eligible in that check.
OpenCode CLI JSON output can omit its final `step_finish` event. For provider-owned model IDs ending
in `-free`, a clean exit with non-empty text is sufficient when no explicit error, tool call, or
non-zero cost was reported. The exact Solar Mini 4.5 free ID does not use this fallback and requires an
explicit terminal event.
The typed `provider.free-limit` event and upstream `FreeUsageLimitError` alias both signal a service
quota for the account, workspace, and network. This remains a source-wide stop when there is no HTTP
status or when an earlier model-specific error came first. Skip OpenCode for the current run without
a long-lived cooldown or retry ([quota guidance](https://github.com/anomalyco/opencode/issues/60935)).
Check `opencode --version` and use v2;
OpenCode v1 no longer supports free models ([free-tier guidance](https://github.com/anomalyco/opencode/issues/59387)).
Other transient/model-specific 429s may receive at most one retry per route. Honor OpenCode's
`retryAfterMs`, `Retry-After-Ms`, and `Retry-After` metadata, including timing nested in
`responseHeaders`; across multiple model 429 events, wait for the longest requested delay. The
wait is capped at 60 seconds, and a longer server delay skips that retry. Both quota error types
skip OpenCode immediately regardless of any retry timing ([retry timing issue](https://github.com/anomalyco/opencode/issues/33955)).

## Groq

The runner reads `GROQ_API_KEY` or comma-separated `GROQ_API_KEYS` from its process environment.
It rotates only explicitly supplied keys after per-key 401/402/429 responses and does not read
key files during inference. `--probe-groq` can check saved-key files separately. Use keys from
distinct Free-plan organizations because Groq limits apply at the organization level. This
machine's saved-key convention is `~/.config/groq/api_key` and `~/.config/groq/api_key_*`.
A successful `/models` request proves the key is accepted, not that the organization is on Groq's Free plan.

To check saved-key authentication without sending an inference request, run
`node scripts/free-model-pool.mjs --probe-groq`. It discovers `api_key` and `api_key_*` in
`~/.config/groq/`; use `--groq-key-dir DIR` to select another directory or
`--groq-key-files PATH1,PATH2` to check explicit files. The report identifies each checked path and
whether its key authenticated; it does not establish that the account has Free-plan access.

For a confirmed Free-plan organization, load the selected key only into the runner process:

```sh
GROQ_API_KEY="$(cat "$HOME/.config/groq/api_key")" \
GROQ_FREE_PLAN=1 \
node scripts/free-model-pool.mjs --prompt-file ./prompt.txt --max-tokens 1200 --output-file ./result.txt
```

Replace the file path with the selected account's file. Set `GROQ_FREE_PLAN=1` only after the
account dashboard confirms Free tier; an API key alone is not evidence of free pricing. See
[Groq rate limits](https://console.groq.com/docs/rate-limits) and
[billing and usage](https://console.groq.com/docs/billing-faqs).
This enables Groq in the automatic pool, but another eligible source may answer first; check the
result's provider/model before treating a run as a Groq smoke test.

**Qwen on Groq (checked 2026-12-09, not yet usable by the runner).** Groq's public docs list
`qwen/qwen3.8-27b` as a _Preview_ model (131,072-token context, 16,384 max completion; preview models
"may be discontinued at short notice"). The rate-limits page shows 30 RPM, 1K RPD, 8K TPM and 200K TPD
for it, but that table is labelled as Developer-plan base limits; the Free-plan values and Free-plan
access were **not** confirmed, and this host has no Groq key to probe with. The runner still permits
only `openai/gpt-oss-120b` on Groq, and the OpenRouter `qwen/qwen3.8-27b:free` route was absent from the
zero-price catalog when checked. To qualify Qwen as an additional free source: (1) with a confirmed
Free-plan key run `GET /openai/v1/models` and confirm the ID is listed for that organization;
(2) send one bounded completion and record `finish_reason`, usage and the 429 headers
(`x-ratelimit-*`), which show the real Free limits; (3) only then add the ID to the runner allowlist
with a unit test. With 8K TPM, expect it to suit small bounded reviews, not bulk sweeps.

**Groq GPT-OSS-120B** is reasoning-capable and fast for bulk text sweeps; verify results before
relying on them. [OpenAI overview](https://openai.com/index/introducing-gpt-oss/).

**No local-model fallback.** Local inference was tested at ~32s for 4.1K tokens and produced truncated output and false claims, so it is not a supported route. Groq is cloud inference, not local processing. Groq says inference data is not retained by default, but reliability and abuse logs may retain inputs and outputs for up to 30 days unless Zero Data Retention is enabled ([data handling](https://console.groq.com/docs/your-data)). In `scripts/free-chat-search.mjs`, `--local-only` is an alias for `--no-summarize`; both skip model inference. The `free-model-pool.mjs` runner does not accept these flags.

## Optional free-subagent wrapper

The host-specific `scripts/free-subagent-launcher.mjs` wrapper can validate a batch
before calling a supplied `agent_manager` function:

```js
import { launchFreeResearchSubagents } from '../scripts/free-subagent-launcher.mjs';

await launchFreeResearchSubagents({
  prompts,
  maxSubagents: prompts.length,
  agentManager,
});
```

The wrapper checks each task's exact model/provider pair against the live free
catalog, requires an available OpenRouter quota when OpenRouter is selected,
requires explicit Free-plan opt-in and a selected key for Groq, and refuses
batches larger than 15. It uses only the `read-only-research` profile and does
not retry launches or rotate keys.

This is an opt-in helper, not a global hook: direct Kilo, Copilot, or other
host task calls do not pass through it automatically. Continue to enforce the
host's read-only tool permissions for every free child; do not launch free
subagents when that boundary cannot be verified. The helper does not establish
provider authentication for Kilo or OpenCode, and a live catalog alone is not
proof that a host task is configured to use that provider.

## Runner commands

```sh
node scripts/free-model-pool.mjs --help
node scripts/free-model-pool.mjs --list
node scripts/free-model-pool.mjs --prompt-file ./prompt.txt --max-tokens 1200 --output-file ./result.txt
node scripts/free-model-pool.mjs --openrouter-quota
node scripts/free-research.mjs --prompt-file ./prompt.txt --url-list ./urls.txt --output-file ./summary.md --max-tokens 1500
```

The inference order follows maintained model-strength ranks across eligible providers: Nemotron 3 Ultra
first, then Solar Mini 4.5, Xing 4.0 next, then the unranked fallback tier interleaved by provider. Catalog checks
can run in parallel; inference is sequential and capped at three attempts per source. It never falls
back to paid models. Kilo 401/402 stops Kilo for the run; a 429 records a
one-hour source cooldown. Groq retires a supplied key on 401/402/429 and stops when all supplied keys
are exhausted. OpenRouter uses the live daily counter and platform headers as described above;
401/402 or a zero platform remaining count skips the source for the run, and transient/upstream
failures receive at most one bounded retry when quota is known positive. `provider.free-limit` skips
OpenCode for the run without a persistent provider cooldown; a transient model-attributable 429 may
be retried once. Non-zero or invalid reported cost and explicit content-policy rejections fail closed
across providers, including Kilo and OpenCode; HTTP 200 with `finish_reason: content_filter` also
stops routing. `--list` refreshes public catalogs and does
not send an inference request.
OpenRouter upstream 429 responses can include typed `error.metadata.error_type` and may include
`error.metadata.provider_code` without platform rate-limit headers; with verified positive daily quota,
the runner keeps that failure attributable to its model and applies a same-route retry if quota remains.
Typed 502 `provider_unavailable`, 503 `provider_overloaded`, and 504 `timeout` errors establish upstream
attribution even when `provider_code` is absent; generic HTTP 500 `server` errors remain unattributed
unless other provider metadata is present.
Because failed requests can consume the daily cap, the runner refreshes quota after a nonterminal failed
or incomplete attempt, including transport and response parsing failures, before another OpenRouter
inference. A zero or unknown refreshed quota stops the source;
terminal safety outcomes do not send another inference. At most one bounded transient retry is allowed per
OpenRouter run. A platform `X-RateLimit-Remaining: 0` still stops OpenRouter for the run. After HTTP 200 is
committed, typed provider errors may appear in top-level `error.metadata` or `choices[].error.metadata`;
transient rate-limit, overloaded, unavailable, and timeout types receive the same retry.
`content_policy_violation` and `refusal` in the typed error metadata stop all provider fallback; see the
[OpenRouter error reference](https://openrouter.ai/docs/api_reference/errors-and-debugging) and
[free-model limits](https://openrouter.ai/collections/free-models).
`--openrouter-quota` reads OpenRouter's daily counter only; it does not report Kilo's separate
IP-based free-model limit. See [MODELS.md](../MODELS.md) for published limits. The URL runner
accepts at most 20 public HTTPS URLs and writes only its condensed result. Quarantine operations are
`npm run free:quarantine -- list|add|release|prune`.

### Chat-history search

Searches local Kilo and Codex databases. Model mode sends the query and excerpts to a free provider
after best-effort redaction; `--local-only` and `--no-summarize` make no model calls. Local output
may contain sensitive text. `--since DATE` and `--directory PATH` scope results; `--offset` pages
candidate sessions per source before matching. Keep filters fixed between pages and use the printed
next offset. Run `npm run free:chat-search -- --help` for options.

```sh
npm run free:chat-search -- --prompt-file ./query.txt --since 2026-10-21 --local-only
```

### Reasoning-model token budgets

Solar Mini 4.5's required profile is high reasoning where supported, at least 4,096 response tokens, and a
30-minute inference timeout. The runner defaults this route to 4,096 tokens; callers may explicitly
request up to 65,536 subject to the endpoint ceiling. Kilo receives a response-length instruction
because its CLI has no provider-side output limit. Nemotron 3 Ultra routes follow the
[profile in MODELS.md](../MODELS.md#current-defaults). Other routes default to 1,200 tokens and five
minutes; GPT-OSS on Groq retains its 1,024-token floor for hidden reasoning tokens. Catalog and quota
calls use 15 seconds.

### Catalog ordering

Rank by model strength before provider. Put Nemotron 3 Ultra first, then the exact Upstage: Solar Mini 4.5 ID across every
eligible provider, Xing 4.0 next, and interleave unranked models within the final tier; route-specific
quarantine removes only that pair. Refresh catalogs for each run rather than assuming a named model or
route remains available. Update the explicit ranking only with evidence-backed model comparisons.

### Report-only failure sweep

`npm run free:sweep` runs the sweep once. It reads recent Kilo SQLite and provider-log records,
Codex rollout metadata, and current OpenRouter catalog/quota health; it does not read OpenRouter
inference logs. It writes a report under `.kilo/sweep-reports/` by default (the directory follows
`FREE_MODEL_QUARANTINE_FILE` when that override is set). The report is local and includes session,
run, and record identifiers, so review it before sharing. It does not copy transcript text, send
history to a model, modify quarantine state, or rotate credentials. The repository does not install
an hourly scheduler; run the command manually or configure an external scheduler yourself.

```sh
npm run free:sweep
```

## Nemotron: first choice, then a cooldown (2026-12-18)

Nemotron 3 Ultra is the strongest free route when it is up, but it is often overloaded. It is ranked ahead of every
other route. When a provider reports that a Nemotron route is out, the pool quarantines that provider/model pair as
`provider_outage` for 3 hours (`NEMOTRON_COOLDOWN_HOURS`), so later runs skip it and then try it again when the hold
expires. Cutoffs, incomplete answers and timeouts create no such hold; [MODELS.md](../MODELS.md#current-defaults) lists
what counts and the route profile. Solar Mini routes other than the exact Solar Mini 4.5 id stay disabled. An explicit
`--model` request is not quarantined by this rule.
