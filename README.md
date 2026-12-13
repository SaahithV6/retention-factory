# retention-factory

A split-test factory for Expo apps: Factory's Droid iterates on an interface idea until the developer approves it, then both versions go live on Vercel side by side and PostHog shows which one keeps users.

```
propose ──► iterate ⟲ dev feedback ──► approve ──► simulate / real traffic ──► evaluate
 Droid      Droid + Vercel preview      Vercel: control + test     PostHog            METRICS.md
```

1. **propose** — Droid reads one workflow's code and proposes one interface change likely to improve engagement.
2. **iterate** — Droid builds it on `exp/<id>` and deploys a Vercel preview. Not right? `iterate <id> "feedback"` and Droid revises.
3. **approve** — the developer signs off; `main` is deployed as **control** and the branch as **test**, each tagged with `app_variant`.
4. **simulate** — synthetic, clearly labelled users for both arms (see [METRICS.md](METRICS.md)), for demos and for testing the pipeline.
5. **evaluate** — scores both arms on activation, D1/W1 retention, completion, time to value, session depth and errors, with a significance test and guardrails.

Every step is appended to `runs/<id>.json`, which is the audit trail.

## Run it

```sh
cp .env.example .env && set -a && . ./.env && set +a
node factory.mjs selftest
node factory.mjs propose onboarding          # → run id
node factory.mjs iterate <id>                # → preview URL
node factory.mjs iterate <id> "bigger CTA"   # revise until happy
node factory.mjs approve <id>                # → control + test URLs
node factory.mjs simulate <id> 300           # or --local to skip PostHog
node factory.mjs evaluate <id>               # or --local
```

Needs `droid` (Factory CLI, BYOK through Vercel AI Gateway), `vercel` (logged in), `gh`, and the app checkout at `APP_DIR`.

## Contract with the app

The app is Expo (React Native) in its own repo ([AyubM/expo-demo-app](https://github.com/AyubM/expo-demo-app)), web build on Vercel (build `npx expo export -p web`, output `dist`). It must:

- Use `posthog-react-native` (`PostHogProvider`) with `person_profiles: 'always'` so anonymous users are counted.
- Send the events and super-properties listed in [METRICS.md](METRICS.md).
- Keep each workflow in its own folder (e.g. `app/onboarding/`), so `propose onboarding` has something to read.
