# Engagement signals

What "good" looks like in PostHog for each variant. All are computed by `factory.mjs evaluate` from raw events, the same way for real and simulated users.

| Signal | Definition | Why it matters | Direction |
|---|---|---|---|
| **Activation** | Users who complete the workflow in their first session | First value moment; best early predictor of retention | ↑ |
| **D1 retention** | Users active on day 1 after first open (cohort ≥ 2 days old) | Did the first visit give a reason to come back | ↑ |
| **W1 retention** (primary) | Users active on any of days 1–7 (cohort ≥ 8 days old) | The habit signal; least noisy single number | ↑ |
| **Completion rate** | `workflow_completed / workflow_started` | Friction inside the workflow | ↑ (guardrail) |
| **Time to value** | Median time from first open to first completion | Faster value → more activation | ↓ |
| **Sessions / user (7d)** | Distinct sessions in the first week | Depth of engagement among those who stay | ↑ |
| **Median session length** | First to last event in a session | Context only; longer can mean confusion | — |
| **Error session rate** | Sessions with a `$exception` | A variant can't win by breaking things | ↓ (guardrail) |

**Decision rule.** Primary metric is W1 retention (D1 until a cohort is 8 days old). Two-proportion z-test; a variant wins at p < 0.05 with ≥ 30 eligible users per arm, and only if guardrails hold: error-session rate no more than 10% (+0.5 pt) worse, completion rate no more than 2 pt lower. Otherwise: inconclusive, keep both live.

## Events the app sends

| Event | Properties |
|---|---|
| `app_opened` / `$screen` | `$screen_name` |
| `workflow_started` | `workflow` |
| `workflow_completed` | `workflow` |
| `workflow_abandoned` | `workflow`, `step` |
| `$exception` | from PostHog error tracking |

Super-properties on every event (`posthog.register`): `app_variant` (`control`/`test`, from `EXPO_PUBLIC_VARIANT`), `experiment_id` (from `EXPO_PUBLIC_EXPERIMENT_ID`). Simulated events also carry `simulated: true`; filter on it to separate them in PostHog.

## Simulated engagement

`simulate` generates users per arm over the last 14 days: each opens the app, starts the workflow, completes it with probability `complete`, and returns on day *d* with probability decaying from `ret1` (day 1) to `ret7` (day 7). The model lives in `runs/<id>.json` → `sim`, so the effect size is an explicit input. `selftest` checks that `evaluate` recovers a simulated lift and stays quiet (≤ 3/20 false positives) when there is none.
