# Engagement signals

What "good" looks like in PostHog for each variant. All are computed by `factory.mjs evaluate` from raw events, the same way for real and simulated users.

| Signal | Definition | Why it matters | Direction |
|---|---|---|---|
| **Step funnel** | Share of new users who reach each onboarding step | Shows exactly which screen loses people | ↑ per step |
| **Onboarding completion** | Users who fire `onboarding_completed` / new users | The activation moment for a B2C app | ↑ (guardrail) |
| **Time to finish onboarding** | Median first open → `onboarding_completed` | Shorter usually means less friction | ↓ |
| **D1 retention** | Active on day 1 after first open (cohort ≥ 2 days old) | Did onboarding give a reason to come back | ↑ |
| **W1 retention** (primary) | Active on any of days 1–7 (cohort ≥ 8 days old) | The habit signal; the number onboarding should move | ↑ |
| **Sessions / user (7d)** | Distinct sessions in the first week | Depth of engagement among those who stay | ↑ |
| **Error session rate** | Sessions with a `$exception` | A variant can't win by breaking things | ↓ (guardrail) |

A shorter onboarding can raise completion and still lower retention (users skip the step that set them up). That is why completion is a guardrail and W1 retention is the primary metric.

**Decision rule.** Primary metric is W1 retention (D1 until a cohort is 8 days old). Two-proportion z-test; a variant wins at p < 0.05 with ≥ 30 eligible users per arm, and only if guardrails hold: error-session rate no more than 10% (+0.5 pt) worse, onboarding completion no more than 2 pt lower. Otherwise: inconclusive, keep both live.

## Events the app sends

| Event | Properties |
|---|---|
| `app_opened` | |
| `onboarding_step_viewed` | `step` (1-based), `step_name` |
| `onboarding_completed` | |
| `$screen`, `core_action` | after onboarding: the thing your app is for |
| `$exception` | from PostHog error tracking |

Super-properties on every event (`posthog.register`): `app_variant` (`control`/`test`, from `EXPO_PUBLIC_VARIANT`), `experiment_id` (from `EXPO_PUBLIC_EXPERIMENT_ID`). Simulated events also carry `simulated: true`; filter on it to separate them in PostHog.

## Simulated engagement

`simulate` generates new users per arm over the last 14 days. Each walks the four onboarding steps (welcome, create account, pick interests, notifications) and continues past step *i* with probability `stepPass[i]`. Users who finish return on day *d* with probability decaying from `ret1` (day 1) to `ret7` (day 7); users who drop out return at `dropoutReturn` × that rate. The model lives in `runs/<id>.json` → `sim`, so the effect size is an explicit input. `selftest` checks that `evaluate` recovers the simulated funnel and lift, and stays quiet (≤ 3/20 false positives) when there is none.
