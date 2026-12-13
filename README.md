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

## For Ayub: what the Expo app needs

Push to `AyubM/expo-demo-app` (`main`). Saahith already has write access. Once these are in, we run `node factory.mjs base` and the dashboard shows the real onboarding.

- [ ] **Expo web works**: `npx expo export -p web` produces `dist/index.html`. In `app.json`, set `"web": { "bundler": "metro", "output": "single" }`. Vercel builds it with exactly that command.
- [ ] **Onboarding lives in its own folder**, e.g. `app/onboarding/` (expo-router), one screen per step.
- [ ] **Every tappable element has a label**: visible text, or `accessibilityLabel`. Use `accessibilityRole="button"` on `Pressable`s. The flow walker taps buttons and links, so anything without a role or label is invisible to it.
- [ ] **PostHog is set up with the variant tag**. Copy this:

```tsx
// app/_layout.tsx
import { PostHogProvider, usePostHog } from 'posthog-react-native';
import { useEffect } from 'react';

const variant = process.env.EXPO_PUBLIC_VARIANT ?? 'control';            // set per deploy by the factory
const experimentId = process.env.EXPO_PUBLIC_EXPERIMENT_ID ?? 'none';

function TagVariant() {
  const posthog = usePostHog();
  useEffect(() => { posthog.register({ app_variant: variant, experiment_id: experimentId }); }, [posthog]);
  return null;
}

export default function RootLayout() {
  return (
    <PostHogProvider
      apiKey={process.env.EXPO_PUBLIC_POSTHOG_KEY!}
      options={{ host: 'https://us.i.posthog.com', personProfiles: 'always', captureAppLifecycleEvents: true }}
      autocapture={{ captureScreens: true, captureTouches: true }}>
      <TagVariant />
      {/* <Stack /> */}
    </PostHogProvider>
  );
}
```

- [ ] **Onboarding events fire on every step**:

```tsx
const posthog = usePostHog();
useEffect(() => { posthog.capture('onboarding_step_viewed', { step: 2, step_name: 'create_account' }); }, []);
// on the last screen, when the user finishes:
posthog.capture('onboarding_completed');
```

  Steps are 1-based and in order (`welcome`, `create_account`, `pick_interests`, `enable_notifications`, or whatever ours are). After onboarding, fire something for the core action (`posthog.capture('core_action')`) so return visits count.
- [ ] **`.env`**: `EXPO_PUBLIC_POSTHOG_KEY=phc_...` (also add it in the Vercel project's env vars). Send Saahith the PostHog **project ID** and a **personal API key** with `query:read` for `evaluate`. Don't commit keys.
- [ ] **No login wall in onboarding** for the web build, or a demo account that skips it. The walker can't get past real auth.

## Contract with the app

The app is Expo (React Native) in its own repo ([AyubM/expo-demo-app](https://github.com/AyubM/expo-demo-app)), web build on Vercel (build `npx expo export -p web`, output `dist`). It must:

- Use `posthog-react-native` (`PostHogProvider`) with `person_profiles: 'always'` so anonymous users are counted.
- Send the events and super-properties listed in [METRICS.md](METRICS.md).
- Keep each workflow in its own folder (e.g. `app/onboarding/`), so `propose onboarding` has something to read.
