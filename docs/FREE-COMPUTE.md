# Free and Low-Cost Model Compute

**Policy and routing checked: 2026-11-12. OpenRouter free-model limits rechecked: 2026-11-11.**
Catalogs, pricing, terms, and quotas change; refresh before use. The dated observations below are
point-in-time results, not a fresh availability check.

## Current model policy

Nemotron 3 Ultra is tried first when a verified-free route is available. The exact Upstage: Solar Mini
4.5 model, `upstage/solar-mini-4-5-free`, is next: try every eligible Solar Mini 4.5 provider/model pair
before any weaker model. A route-specific quarantine or provider failure excludes only that pair; after all Solar Mini 4.5
routes fail or are quarantined, continue by the maintained model-strength ranks across providers.
Xing 4.0 is the next explicitly ranked model; unranked models share the final tier and are interleaved
by provider. See [`MODELS.md`](../MODELS.md) for current route and rank details.

Kilo and OpenRouter require exact-zero pricing, OpenCode requires provider-owned `-free` IDs, and
Groq requires an explicit Free-plan opt-in and permits only `openai/gpt-oss-120b`. Never fall back to
paid inference. Catalog eligibility does not prove authentication or capacity; inspect non-empty
result text, resolved model/provider, `finish_reason`, and reported usage/cost. HTTP 200 alone is not
a completed response.

Groq's catalog omits pricing, so only `openai/gpt-oss-120b` is permitted after `GROQ_API_KEY` and an
explicit Free-plan opt-in. A key alone does not establish free pricing.
On 2026-10-27, all three saved Groq keys returned HTTP 200 from `/models`; with the operator
confirming all three were Free-tier, one real runner completion returned `GROQ_LIVE_OK` with
`finish_reason=stop` and one Groq request. OpenCode's headless CLI returned `LIVE_OK` once without the
desktop UI; its V2 JSON stream omitted the final `step_finish`. The adapter accepts a clean exit with
text from a catalog-verified `-free` model and surfaces provider error codes. Later, OpenCode returned
`provider.free-limit` HTTP 429. The runner uses the CLI, not a generic HTTP API; that account-quota
event skips OpenCode for the current run without a long-lived cooldown or retry, and the account
quota was exhausted before a positive completion through the adapter could be repeated.

OpenRouter uses a lazy `GET /api/v1/key` check and its live daily `used`, `limit`, and `remaining`
values. Its local exhaustion marker is keyed by UTC date, so the runner becomes eligible after the
server-side quota rolls over at 00:00 UTC; no scheduled reset job is needed. If the quota probe is
unknown, the runner permits at most one inference attempt and does not use the quota-present retry
path. OpenRouter 401/402 and platform 429s with zero remaining requests skip the source; a verified
positive quota permits one bounded retry, with at most three inference attempts per source. Platform
429s skip OpenRouter without blaming a model; only confirmed upstream/model failures can trigger
bounded model quarantine. Kilo 401/402 stops Kilo for the run, and Kilo 429s use a separate one-hour
source cooldown, not a model quarantine. Non-zero or invalid cost and content-policy rejections stop
fallback across providers. Migration v4 cleared the obsolete `poor_performance` quarantine entries
for those exact routes after the earlier successful smokes. On 2026-11-12, operator direction
reinstated a source-specific 168-hour `poor_performance` quarantine for
`openrouter:nvidia/nemotron-3-ultra-550b-a55b:free`, through `2026-11-19T02:03:21.539Z`. The exact
Kilo route remains approved and is not covered by this hold. Check `npm run free:quarantine -- list`
for the active local state. Other active reasons are preserved and continue to follow normal expiry
and operator-review rules. New outages use the normal source/model quarantine rules.

## Observed results

Each row records a historical or dated observation; none establishes current provider capacity.

| Route                          | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Former preferred Kilo route    | Repeated use in Kilo history; a previous smoke returned an OK marker at $0. A follow-up returned 429 (quota/capacity). Published Kilo cap: up to 200 requests/hour/IP. [Limits](https://kilo.ai/docs/gateway/usage-and-billing)                                                                                                                                                                                                                                                                                           |
| Kilo live catalog / completion | The 2026-10-25 zero-priced catalog listed the then-preferred Kilo model. A one-sentence smoke returned `finish_reason=length`; the next Kilo model returned 429, then OpenRouter's free route returned its daily 429. Catalog eligibility did not guarantee capacity or a usable completion. Stop after provider quota errors; do not retry or fall through to paid routes.                                                                                                                                               |
| OpenRouter exact `:free` IDs   | On 2026-10-23, 17 catalog IDs had zero input/output prices. Nemotron 3 Ultra, Cohere North Mini Code, and Dots3-Note Preview returned short completions at $0. On 2026-11-11, Kilo history recorded a completed Nemotron 3 Ultra response routed through OpenRouter with 6,140 output tokens and $0 reported cost. Quota and capacity remain time-sensitive. [Catalog](https://openrouter.ai/collections/free-models/)                                                                                                    |
| OpenRouter `openrouter/free`   | Selected Liquid LFM2.5-2.6B; spent 420 reasoning tokens over 51s and returned no final text (`finish_reason=length`). Use exact IDs when possible.                                                                                                                                                                                                                                                                                                                                                                        |
| Other OpenRouter probes        | Earlier Kilo-family model probes, Gemma 4, and Xing returned 429; Inkling Small returned 403 (harness restricted). Outcomes may change.                                                                                                                                                                                                                                                                                                                                                                                   |
| Kilo pool failures             | Historical probes: `kilo-auto/free` and `recursive/flint-v1.0:free` returned empty output; `nvidia/nemotron-3.5-super-vl:free` returned HTTP 502 and remains a separate variant. Migration v4 clears only the former Kilo and OpenRouter Nemotron 3 Ultra `poor_performance` holds after successful exact-route smokes; other active reasons are preserved. The runner admits the exact Nemotron ID on OpenCode only when its live catalog marks it provider-owned; the 2026-11-12 catalog check did not list that route. |

### Codex free-route check (2026-10-24)

The live catalog listed the then-preferred Kilo model, Xing 4.0, Dots 3 Note Preview, Liquid LFM 2.5 2.6B, and Nemotron 3.5 Lightning at zero input/output price. A harmless 64-token smoke resolved to that Kilo route, returned `finish_reason: stop`, 56 total tokens, and reported $0. This confirms that the route worked for a short prompt at that time; it does not establish ongoing capacity.

At 14:27 UTC on 2026-10-24, a follow-up harmless smoke again resolved to the then-preferred Kilo route and returned `FREE_ROUTE_OK` with `finish_reason: stop`, 52 prompt tokens, 4 completion tokens, 56 total tokens, and reported cost $0 (`is_byok: true`; upstream inference cost was $0). This confirms one short completion worked during the recovery run; it does not establish tool-using subagent access, broader capacity, or future availability.

A larger 47 KB source-security-review prompt did not complete: the then-preferred Kilo route timed out, Kilo Xing returned HTTP 429, and OpenRouter Flint returned its daily free-model limit response. No route produced a completed answer, and there was no paid fallback. Stop after quota/capacity failures rather than rotating accounts or repeatedly retrying. `scripts/free-model-pool.mjs` is a completion client, not a tool-using subagent; the Codex host did not expose a verified free-provider route for subagents during this check. Before trusting an inference result, inspect the resolved provider/model, nonempty final text, `finish_reason`, and usage when reported. A catalog row or HTTP 200 alone is not enough.

### Codex route recheck (2026-10-25)

A refreshed catalog again listed multiple zero-priced Kilo and OpenRouter models. A harmless prompt through `scripts/free-model-pool.mjs` completed on the then-preferred Kilo route with `FREE_ROUTE_OK`, `finish_reason: stop`, 51 prompt tokens, 4 completion tokens, 55 total tokens, and reported cost `0` (`is_byok: true`). A separate OpenRouter-only smoke resolved `recursive/flint-v1.0:free` but returned HTTP 429 (`free-models-per-day`); the provider was not retried. The `kilo` and `opencode` CLIs were absent from this Codex shell. The completion runner therefore supplied verified free inference, but no free tool-using subagent route. These are point-in-time observations, not guarantees of future quota or capacity.

A 104 KB read-only code-review prompt did not complete: the then-preferred Kilo route timed out, Xing4 returned HTTP 429, and OpenRouter Flint returned HTTP 429. The runner stopped without a paid fallback. Keep large review prompts bounded, and stop using a provider for the run after its timeout or quota response.

A bounded review of roughly 3,978 prompt tokens did complete through the then-preferred Kilo route with `finish_reason: stop`, 213 completion tokens, and reported cost `$0` (`is_byok: true`). It raised a possible hook bypass, but checking the source showed the call was inside the `mainPath` guard, so that finding was a false positive. The route supplied useful zero-cost inference; verify its claims against source before treating them as findings.

Free-model research returned false quota claims, including NVIDIA production use and Hugging Face credits; other suggested free API quotas lacked official sources. Treat answers as leads; verify quotas with provider docs.

## Free test compute

For broad E2E, the public `Bohdanus/ph` mirror runs standard GitHub-hosted runners. GitHub documents runner minutes as free for public repositories; artifact storage is a separate allowance. This was the most reliable free route found for cross-platform E2E and GitHub-compatible Linux visual baselines. See [`E2E-MIRROR.md`](E2E-MIRROR.md) and recheck [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) if repository visibility, runner type, or artifact retention changes.

The SSH `e2e` EC2 host is useful for targeted Linux/ARM64 checks, but its Free Tier status was not verified in the AWS account dashboard. AWS eligibility depends on account age and plan; never infer it from the instance type or old 750-hour examples. Check the actual [EC2 Free Tier usage](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html) and [AWS Free Tier plan](https://docs.aws.amazon.com/us_en/awsaccountbilling/latest/aboutv2/free-tier.html). Host details and limits are in [`FREE-REMOTE-COMPUTE.md`](FREE-REMOTE-COMPUTE.md).

## Other free capacity

Provider rows are docs research unless an observed result is explicitly stated.

| Provider                         | Published free allowance/access                                        | Notes                                                                                                                                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenRouter `:free` variants      | 20/min; 50/day default; up to 1,000/day.                               | Quota probe reads only the daily counter; it does not report the 20/min cap. [Policy](https://openrouter.ai/collections/free-models).                                                                    |
| Gemini API                       | Gemini 3.1 Flash-Lite lists free Standard and Batch input/output.      | Project quotas apply. [Pricing](https://ai.google.dev/gemini-api/docs/pricing) · [Limits](https://ai.google.dev/gemini-api/docs/rate-limits)                                                             |
| Google Antigravity CLI           | $0 Individual plan; dynamic weekly quota.                              | CLI supports async subagents and `/usage`; Teamwork and third-party access are paid. [Plans](https://www.antigravity.google/docs/plans) · [Subagents](https://www.antigravity.google/docs/cli-subagents) |
| NVIDIA NIM                       | Free hosted developer access for prototyping.                          | May be rate limited; no fixed quota or unbounded gateway verified. [FAQ](https://docs.api.nvidia.com/nim/docs/product)                                                                                   |
| Alibaba Model Studio             | Eligible new accounts: typically 1M combined tokens/model for 90 days. | Region/model eligibility applies; enable **Free Quota Only**. [Quota](https://help.aliyun.com/en/model-studio/new-free-quota)                                                                            |
| Cohere trial                     | 1,000 calls/month; North Mini Code: 20 RPM.                            | [Limits](https://docs.cohere.com/v2/docs/rate-limits)                                                                                                                                                    |
| Cerebras                         | Free API tier; 8K context.                                             | Numeric allowance not published. [Pricing](https://inference-docs.cerebras.ai/support/pricing)                                                                                                           |
| Mistral                          | Free mode, no card, limited monthly usage.                             | Account-specific limits. [Free mode](https://docs.mistral.ai/getting-started/quickstarts/studio/activate-and-generate-api-key)                                                                           |
| Cloudflare Workers AI            | 10,000 neurons/day on Workers Free.                                    | Neurons are not tokens; some models require paid Workers. [Pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)                                                                      |
| Hugging Face Inference Providers | No free monthly credits.                                               | Requires purchased credits or PRO. [Pricing](https://huggingface.co/docs/inference-providers/pricing)                                                                                                    |

OpenRouter policy raises the daily cap to 1,000 after $10 in credit purchases; the higher cap starts at $9 to absorb top-up fees. Other $0 models skip these caps but may face per-model limits set by OpenRouter or a provider.

Chat-history search reads local databases, but model mode sends the query for term extraction and
matching excerpts for summarization to the selected provider. Redaction is best-effort; do not
summarize sensitive history with a cloud provider. In `scripts/free-chat-search.mjs`,
`--local-only` is an alias for `--no-summarize`; both skip model inference and keep results local.
The `free-model-pool.mjs` runner does not accept these flags. See
[chat-search details](FREE-COMPUTE-OPERATIONS.md#chat-history-search).

## Optional free-subagent wrapper

`scripts/free-subagent-launcher.mjs` is an opt-in wrapper for host-supplied
`agent_manager` calls. It validates each task against the live provider catalog,
checks the OpenRouter quota when that provider is selected, requires Groq's
explicit Free-plan opt-in, caps batches at 15, and uses the
`read-only-research` profile. It does not retry launches or rotate keys.

The wrapper is not a global hook: direct Kilo, Copilot, or other host task calls
do not invoke it automatically. Continue to enforce the host's read-only tool
permissions for every free child; do not launch free subagents when that
boundary cannot be verified. The helper does not establish provider
authentication for Kilo or OpenCode, and a live catalog alone is not proof that
a host task is configured to use that provider.

## Parallel batch runs

`npm run free:review-batch -- --prompts <dir-or-files...> --out-dir <dir>` runs many read-only
review prompts through `scripts/free-model-pool.mjs` at once. Several pool runs sharing one state
file fail with `Quarantine state lock is held by process ...`, so each job gets its own pair of
state files (`FREE_MODEL_QUARANTINE_FILE`, `FREE_MODEL_POOL_STATE_FILE`) in a per-run temporary
directory that is removed afterward. Jobs therefore start from empty state and do not read or
update the shared quarantine or cooldown data.

- Options: `--concurrency N` (default 3, max 6), `--retries R` (default 1, max 5), `--provider`
  (default `kilo`), `--model` (default Upstage: Solar Mini 4.5), `--max-tokens` (default 8192). A directory
  contributes its `.txt` files; prompt `X.txt` writes `X.out` (plus `X.err` on failure).
- A job is ok only when the pool exits 0 and the output has a completion after the header. Timeout,
  lock, error-line, tool-call, empty and fragment (no letters, or under 24 bytes other than a
  `NONE`-style answer) outputs are retried, then recorded as failed with the reason in `summary.json`.
  Pool errors are looked for only in the header and stderr, so a review that quotes an error message
  still counts. `done.flag` is written last; wait for it rather than for partial files.
- Use a fresh `--out-dir` per run. The run takes it exclusively (`.batch.lock`); a second run on the
  same directory refuses to start. `summary.json` and `done.flag` carry a run id, and each job records
  its prompt and output SHA-256; a prompt or output that changed before the summary fails that job
  (`prompt-changed`, `output-changed`). Check the run id before using a summary. The command prints one line per job, never prompt text,
  and exits non-zero if any job failed. A job whose provider is unavailable fails alone; the rest run.
- Run it as ONE tracked background command, not one shell per prompt. Run jobs sequentially (one
  after another) only with `--concurrency 1`.
- Empty or 164-byte output (the header alone) means failure, never "no findings". Re-run or review
  that chunk another way.
- Chunk each prompt to about 9 KB at function boundaries; larger prompts time out or truncate more
  often even with the 30-minute Solar Mini 4.5 timeout.
- Free models are read-only review only: verify every finding before acting, and never let a batch
  edit, land, or decide.

## Usage notes

- OpenRouter credentials are read from `OPENROUTER_API_KEY` in the environment. Never put keys in files, arguments, or logs, and never rotate accounts to bypass limits.
- Batch large text sweeps into bounded independent chunks; ask for concise results with source links or paths.
- OpenRouter's free-model daily tier is based on lifetime credits purchased, not current balance. Do not assume a 50- or 1,000-request cap: the runner uses the live `used`, `limit`, and `remaining` values from `GET /api/v1/key`. Additional API keys do not raise the account limit. The endpoint exposes only a point-in-time daily counter, not the 20-RPM limit or upstream capacity.
- OpenCode free chat models reject generic HTTP clients; the runner invokes `opencode run` as the supported harness, denies tool use, and disables default plugins for the completion. The public model catalog exposes no prices, so it accepts provider-owned IDs ending in `-free`, plus exact Solar Mini 4.5 free ID only when `owned_by` is `opencode`. The 2026-11-12 live catalog check did not list that Solar route. `provider.free-limit` skips OpenCode for the run without a long-lived cooldown or retry. [Models](https://dev.opencode.ai/v2/docs/console/models/) · [CLI](https://dev.opencode.ai/v2/docs/cli/commands/) · [Permissions](https://dev.opencode.ai/v2/docs/permissions/)
- Groq's model catalog exposes model IDs but no free-price field. The runner therefore requires an explicit Free-plan opt-in and uses only `openai/gpt-oss-120b`; published limits are organization-level and the live account dashboard remains authoritative. [Models](https://console.groq.com/docs/models) · [Limits](https://console.groq.com/docs/rate-limits)
- Solar Mini 4.5 routes request high reasoning where supported, at least 4,096 response tokens, and a
  30-minute timeout. The runner defaults the route to 4,096 tokens; callers may explicitly request up to 65,536 subject to the live endpoint ceiling. Other routes default to 1,200 tokens and five minutes; Kilo receives its budget as a response-length instruction. [Reasoning docs](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)
- OpenRouter reasoning tokens count against `max_tokens`. The runner accepts only non-empty completed text, records usage metadata, and never treats truncation alone as a provider failure.
- Use batch/caching only when the selected provider documents it and the request has a verified $0 route.
- OpenRouter 401/402 exhausts the source for the run. Before its first inference route, the runner lazily checks the live daily counter. Zero remaining requests persist the UTC date when that quota probe started, while exact `openrouter_free_tier_daily` inference metadata persists the request-start date. OpenRouter is skipped while the stored date matches the current UTC date. If the check is unknown, only one inference request is allowed and the positive-quota retry is disabled. A platform 429 identified by a zero `X-RateLimit-Remaining` skips OpenRouter for that run without model attribution. Confirmed model/upstream failures, not transport or truncation errors, update model counters. Do not rotate accounts or IPs to evade limits. [OpenRouter limit handling](https://openrouter.ai/docs/api-reference/limits)
- **OpenRouter quota check:** `GET /api/v1/key` is called lazily before the first OpenRouter inference route; `--openrouter-quota` can query it separately without inference. The response's `free_model_daily_requests.used`, `limit`, and `remaining` values are point-in-time; it does not report the 20-RPM limit and may race with other requests or be non-enforcing for exempt accounts/endpoints. Probe failures or malformed data are treated as unknown; exact per-model pricing checks remain mandatory.
- **Catalog discovery:** `node scripts/free-model-pool.mjs --list` reads public Kilo, OpenRouter, and OpenCode catalogs plus the Groq model catalog when a key is configured. It marks whether provider credentials or the Groq free-plan opt-in are configured; this does not check quota or capacity.
- **Request counter:** `node scripts/free-model-pool.mjs --openrouter-quota` prints server-side daily `used`, `limit`, and `remaining` without inference. Query before and after fan-out to include other tools and concurrent free subagents. The inference runner also prints per-run attempted requests; those attempts do not replace the server counter.

## OpenRouter Free Models — Recommended (Nov 2026)

Benchmarks from TeamDay (Nov 6), RefusalRate (Nov 2), Branolabs (Nov 21), codyvolckmar (Oct 4). Free endpoints churn; re-verify before committing.

| Model ID                                             | Benchmarks                                             | Availability         | Best For                                      |
| ---------------------------------------------------- | ------------------------------------------------------ | -------------------- | --------------------------------------------- |
| `nvidia/nemotron-3.5-super-vl:free`                  | 20/20 answered & passed, 106 tok/s, 1M ctx, multimodal | ✅ Best uptime       | General reasoning + coding, agentic workflows |
| `cohere/north-mini-code:free`                        | 20/20 answered, 18/20 passed, no training on prompts   | ✅ Reliable          | Privacy-sensitive coding, no-prompt-training  |
| `nvidia/nemotron-3-ultra-550b-a55b:free`             | 20/20 passed, 29 tok/s, 1M ctx, 550B/55B MoE           | ✅ Reliable but slow | Long-context orchestration, deep research     |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 17/17 passed, 95 tok/s, audio+video+image              | ✅ Good              | Perception sub-agent, multimodal input        |

### Excluded (flaky / low pass rate / withdrawn)

- `thinkingmachines/inkling-small:free` — 80.2% SWE-bench but 403 on some endpoints
- `recursive/flint-v1.0:free` — 8/20 answered (intermittent)
- `dots-studio/dots-3-note-preview:free` — 13/20 passed
- `nvidia/nemotron-3.5-lightning:free` — 12/20 passed
- `qwen/qwen3.8-27b:free` — variable availability
- Poolside Laguna, Gemma 4, Inkling, Content Safety — withdrawn or 0/20 answered

## Delegation policy for paid agents

Delegate to free subagents by default; keep the paid agent for judgment, edits and publishing.
Free models are medium-confidence: they miss things and state false things fluently, so a free
result is a lead to verify, never evidence on its own.

| Tier                      | Examples                                                                                                                                             | Rule                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Delegate freely           | Repo or chat search, log triage, listing call sites, summarising long files or docs, URL research, first-pass review of a diff, drafting test cases  | Read-only free child; return a short file-based summary; spot-check 2–3 claims against source       |
| Delegate, then verify all | Review findings, root-cause hypotheses, doc drafts, shader or maths audits                                                                           | Treat every finding as unverified; reproduce each one before acting or reporting                    |
| Paid agent only           | Code edits, migrations or DDL, anything that touches King state, merges and pushes, security or RLS decisions, deleting files, final review sign-off | No free child writes, decides or approves; a free review may _add_ findings, never _clear_ a change |

Rules of thumb: give each child one bounded question and an output cap; run independent children in
parallel (max 15); never paste a free model's conclusion into a ticket, ADR or review as fact
without the reproduction; if all free routes fail or the read-only boundary cannot be verified,
stop or get explicit operator authorization; never fall back to paid delegation silently.

## Token-Saving Patterns

The dominant token cost in orchestrated work is the **root conversation context**, not
the free model's API call. The patterns below keep large or repetitive content out of
the conversation so free compute stays practical for long-running campaigns.

| Pattern                        | How it helps                                                        | How to apply here                                                                                          |
| ------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| File-based research handoff    | A subagent fetches and condenses; root reads only the summary file  | `scripts/free-research.mjs --output-file` or `--prompt-file` with `--output-file` on `free-model-pool.mjs` |
| Parallel read-only subagents   | Multiple research threads, each with its own context window         | Use bounded live free `task` models allowed by `MODELS.md`; never exceed 15 concurrent agents              |
| Bounded output caps            | Prevents a free model from emitting a wall of raw text              | Always pass `--max-tokens`; inspect `finish_reason` for truncated results                                  |
| Reuse fetched evidence         | Avoid re-fetching the same URLs across passes                       | No cache is implemented; retain a source checklist and reuse saved evidence instead of repeating searches  |
| Grep then read                 | Search within content before loading it fully                       | The AWS free-terms subagent used targeted grep on a saved fetch; apply that pattern to all research        |
| Never bulk webfetch in root    | Each `webfetch` result enters the conversation                      | Delegate all URL fetches to a subagent or to `free-research.mjs`                                           |
| Never bulk chat-search in root | `kilo_local_recall` returns matched snippets that still cost tokens | Search inside a subagent; return only the relevant session IDs + 1-line summaries                          |
| Deduplicate evidence           | Don't re-verify the same source across passes                       | Track verified URLs in a checklist file; skip on subsequent sweeps                                         |

### Codex Chat Gotchas (from free-compute research session)

The session `ses_e95bcfdcfffexvg2k2FBPlDWOm` did extensive free-compute research but burned
excessive root-context tokens. Key lessons that every orchestrator should apply:

1. **The configured Exa allowance was exhausted.** In this session, it returned HTTP 402
   after about four queries and reported $10.01 used. This is an account-specific observation,
   not a verified universal Exa monthly cap. It blocked the search provider, not provider
   documentation; the session pivoted to direct fetches of primary docs.
2. **Bulk `webfetch` in root context is the single biggest token drain.** The chat did 20+
   `webfetch` calls directly, loading full HTML/markdown into the conversation. The operator
   explicitly said: "you are searching too deep. go slower and delegate all next fan-off
   research (if any) to free models. This chat used too much tokens."
3. **Free model results are unreliable for factual claims.** The research returned false
   quota claims (NVIDIA production use, Hugging Face free credits). Always verify important
   findings against primary sources.
4. **`OpenRouter/openrouter/free` can return empty completions.** A smoke routed to
   Liquid LFM2.5-2.6B spent 420 reasoning tokens and returned no final text
   (`finish_reason=length`). Prefer exact `:free` IDs: the router selects its concrete model
   only after the request, so checking the resolved model cannot prevent a paid charge.
   Reasoning controls are not a token-cost workaround: excluding reasoning hides it from the
   response but does not remove its token cost, and some models reject disabling it. The
   runner accepts only stopped, non-empty completions and otherwise rotates candidates.
5. **Kilo's preferred free route can 429 even within the 200 req/hour/IP cap.** Rate limits can differ by
   account/IDE. Always handle 429 gracefully.
6. **Beam was absent from the live Kilo catalog at the time of the session.** Do not configure
   it as a working fallback until it reappears in a fresh catalog and is tested.
7. **OpenCode free chat models require the OpenCode harness.** Generic HTTP clients receive 403; the runner uses `opencode run` with tool permissions denied. [Models](https://dev.opencode.ai/v2/docs/console/models/) · [Harness restrictions](https://dev.opencode.ai/v2/docs/console/harnesses/)
8. **Cerebras is a $5 promotional credit, not recurring free.** Stop when the credit expires.
9. **GitHub Models is retired** (as of 2026-07-30). Do not recommend it.
10. **Colab free runtimes prohibit SSH/remote control, web services, distributed workers.**
    Never use Colab as a background worker or CI runner.
11. **Hugging Face ZeroGPU is not a T4.** The official docs describe RTX Pro 6000 Blackwell-backed
    dynamic hardware and a 5-minute daily quota for free accounts, resetting 24 hours after first
    use. It is a narrow Spaces quota, not general-purpose GPU capacity. [ZeroGPU docs](https://huggingface.co/docs/hub/spaces-zerogpu)
12. **AWS Free Tier terms depend on account creation date and plan.** Some accounts receive
    time-limited credits or usage allowances; older accounts may have different terms. Do not
    generalize the current offer or old 750-hours/month examples. Check the account dashboard and
    official [EC2 Free Tier usage](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html)
    and [AWS Free Tier](https://docs.aws.amazon.com/us_en/awsaccountbilling/latest/aboutv2/free-tier.html)
    docs before treating a host as no-cost.

**Rule of thumb:** bulk URL fetches and chat searches belong in a verified free read-only
delegate with a file-based evidence handoff. `free-research.mjs` handles public URL lists;
it is not a chat-history search tool. If the host cannot guarantee a free route, do not
silently switch bulk research to a paid model.
