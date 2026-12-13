// Sentry for the worker and the API routes. With SENTRY_DSN unset the SDK stays off.
import * as Sentry from '@sentry/node';

for (const f of ['.env', '.env.local']) try { process.loadEnvFile(new URL(f, import.meta.url)); } catch {}
const env = process.env;
Sentry.init({
  dsn: env.SENTRY_DSN,
  environment: env.VERCEL_ENV || (env.SANDBOX_URL_API ? 'sandbox' : 'development'),
  tracesSampleRate: env.VERCEL_ENV === 'production' ? 0.1 : 1.0,
  integrations: [Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] })], // worker console errors → Sentry Logs
});

// Vercel turns a thrown handler error into a 500 itself, so report it here and flush before the function freezes.
export const withSentry = (fn) => async (req) => {
  try { return await fn(req); }
  catch (e) { Sentry.captureException(e); throw e; }
  finally { await Sentry.flush(2000); }
};
export { Sentry };
