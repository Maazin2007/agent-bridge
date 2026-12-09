# Model guide (December 2026)

Read this before proposing a worker model. The user still picks; this is for good suggestions.
Sources: Hydrogen-low web research (2026-12-09), spot-checked. ✓ = verified against the vendor's own docs;
~ = third-party sources, treat as approximate. Prices are vendor API list prices per million tokens (in / out);
on Cursor they decide how fast a model drains the monthly pool. Re-check when models change (`agent-bridge models`).

## Budgets at a glance (see SKILL.md "Budget policy")

| Budget | Refills | Use for |
|---|---|---|
| Claude (this session) | plan limits | specs, acceptance tests, judgment, final review |
| Antigravity: Gemini pool / Claude+GPT pool | 5-hour window + weekly | default workhorse: exploration, briefs, routine code, most reviews |
| Cursor "Cursor models" pool (Auto, Composer, Grok) | monthly | cheap fast Cursor work; extra included usage ✓ |
| Cursor "other models" pool (Fable, GPT, Gemini, ...) | monthly, then on-demand $ | only when a top model clearly earns it |

## Antigravity (default choice)

| Model | Best at | Watch out | Cost (in/out) |
|---|---|---|---|
| Gemini 4 Hydrogen | fast routine edits, boilerplate, quick research, briefs of small repos | shallow on ambiguous design | ~$1.50 / $7.50 |
| Gemini 4 Neon | balanced: multi-file features, refactors, reviews, briefs | less deep than Carbon on hard edge cases | ~$3 / $15 |
| Gemini 4 Carbon | hard debugging, architecture, security-sensitive work | slower, pricier | ~$4 / $20 |
| Claude Opus 5.5 / Sonnet 5.5 (via agy) | Claude-quality work on the separate Claude+GPT pool | shares that pool's 5h/weekly limit | billed to agy pool, not Claude |
| Orchestrator (Neon/Carbon/Argon) | agy's own multi-agent routing | pricing/behavior unknown; avoid for bridge jobs | unknown |

All Gemini 4 models: ~1M context ~.

## Cursor (deliberate use only)

| Model | Best at | Watch out | Cost (in/out) |
|---|---|---|---|
| Composer 2.5 | fast codebase-aware multi-file edits | weaker on deep design | ~$0.50 in; **Cursor-models pool** ✓ |
| Grok 4.7 / 4.6 / 4.5 | coding, self-correcting agent loops, reviews | 500K context ~; high effort is very slow (13 min review observed) | ~$2 / $6 (4.7 unverified) |
| Claude Fable 5.2 | hardest implementation, architecture, long agentic tasks | priciest; **NO ZDR** on Cursor (provider may keep code) | $8 / $40 ✓ |
| Claude Opus 5.5 | strong daily-driver coding, debugging | | $4 / $20 ✓ |
| Claude Sonnet 5 | fast solid implementation | | $2 / $10 ✓ |
| GPT-6.2 Astra | heavy reasoning, long coding runs | expensive, slow | ~$8 / $40 |
| GPT-6.2 Sol | everyday coding, reviews (different family from Claude/Gemini) | less suited to open-ended design | ~$2 / $10 |
| GPT-5.3 Codex | focused code generation | older generation | ~$1.75 / $14 |
| Muse Spark 1.3 | large-repo analysis, tool calling, 1M context | less proven on subtle edits | ~$1.25 / $4.25 |
| Gemini 4 / 3.8 Flash on Cursor | — | **prefer agy**: same models on the Gemini plan | — |
| Older versions (Fable 5.1/5, Opus 5/4.8, GPT-6.1/6/5.6/5.5, Grok 4.5/4.6) | superseded | Fable 5.1/5 cost *more* than 5.2 ✓ | — |

## Effort and speed variants

- **Effort** (low → medium → high → xhigh → max) buys more reasoning and tool steps per answer: better on hard
  problems, more tokens and time. Default **medium**. Observed: Grok 4.7 high used ~4x the tokens of Neon medium
  for a review with about the same number of real findings.
- **`-fast` variants cost ~2x** (3x above 256K context) on Cursor ✓. Avoid unless the user asks for speed.

## What to suggest

| Task | First choice (agy) | Cursor, only if worth it | Claude itself |
|---|---|---|---|
| Brief / repo map / research | Hydrogen or Neon medium | — | never (bulk reading) |
| Routine implementation, boilerplate, tests | Hydrogen medium | Composer 2.5 | tiny edits already in context |
| Multi-file feature / refactor | Neon medium | Composer 2.5, Sonnet 5 | — |
| Hard bug / tricky concurrency / security fix | Carbon high | Opus 5.5 or Fable 5.2 medium | root-cause analysis, the spec |
| Architecture / design decision | Carbon high (draft) | Fable 5.2 medium (second opinion) | the decision itself |
| Code review (bugs) | Neon medium, or a model from another family than the author | Grok 4.7 medium / GPT-6.2 Sol for cross-family on important changes | final review of the diff |
| Two-reviewer cross-check (risky change) | Neon medium + one Cursor model of another family | as left | verify the disagreements |

Rules of thumb: Gemini models always via agy. Cross-family review = reviewer vendor ≠ author vendor.
A cheaper reviewer is fine for bugs/security; use an equal or stronger one for architecture.
