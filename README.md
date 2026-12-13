# retention-factory

An automatic software factory that A/B tests your app for retention.

```
propose ──► implement ──► (merge → Vercel deploy) ──► launch ──► evaluate ──► promote
 Droid       Droid + PR                               PostHog     PostHog      Droid + PR
```

1. **propose** — Droid reads the app's code for one workflow and picks one change likely to bring users back.
2. **implement** — Droid builds that change behind a PostHog feature flag (control stays untouched) and opens a PR. Merging deploys on Vercel; the flag decides who sees it.
3. **launch** — creates a PostHog experiment on that flag, 50/50.
4. **evaluate** — HogQL query: of users first exposed to each variant, how many were active again `RETURN_AFTER_SEC` later. Two-proportion z-test; calls a winner at p < 0.05 with `MIN_USERS` per arm.
5. **promote** — Droid deletes the flag, keeps the winner, opens a PR.

Every step is appended to `runs/<id>.json` — the ledger is the audit trail.

## Run it

```sh
cp .env.example .env   # fill in
set -a; . ./.env; set +a
node factory.mjs selftest
node factory.mjs propose onboarding      # → prints run id
node factory.mjs implement <id>          # → PR url; merge it
node factory.mjs launch <id>
node factory.mjs evaluate <id>           # re-run until verdict != running
node factory.mjs promote <id>
node factory.mjs status
```

Needs `droid` (Factory CLI, BYOK via Vercel AI Gateway), `gh`, and a git checkout of the app at `APP_DIR` with an `origin` remote connected to a Vercel project.

## Contract with the app

The app is Expo (React Native) in `app/`, web build on Vercel (Root Directory `app`, build `npx expo export -p web`, output `dist`). It must:

- Use `posthog-react-native` (`PostHogProvider`) with `person_profiles: 'always'` so anonymous users are counted.
- Read experiment flags through PostHog (`useFeatureFlag(flag)` / `posthog.getFeatureFlag(flag)`). That emits `$feature_flag_called`, which is how exposure is counted, on web, iOS and Android alike.
- Capture events for real activity (`captureAppLifecycleEvents` + screen events + key actions). Any non-flag event after `RETURN_AFTER_SEC` counts as a return.
- Keep each workflow in its own folder (e.g. `app/app/onboarding/`), so `propose onboarding` has something to read.

Variants live behind flags, so one native build carries both arms; PostHog switches them remotely. Web redeploys on merge; native picks up promoted code via EAS Update or the next build.
