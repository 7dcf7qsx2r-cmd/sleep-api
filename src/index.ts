import { serve } from '@hono/node-server';
import * as Sentry from '@sentry/node';
import { assertProductionConfig, config } from './config.js';
import { createApp } from './app.js';
import { startIotSleepEpochLoop } from './services/iotSleepEpochs.js';
import { startIotReportingLoop } from './services/iotReportingPolicy.js';
import { startIotRawRetentionLoop } from './services/iotRawRetention.js';
import { startPushDispatchLoop } from './services/push.js';
import { registerCbtiPushGate } from './services/cbti/pushGate.js';
import { startCbtiNightLoop } from './services/cbti/nightMonitor.js';
import { startCbtiPlanWorker } from './services/cbti/planWorker.js';
import { reapVoiceQuota } from './services/voiceQuota.js';
import { installRealtimeAsr } from './services/realtimeAsrGateway.js';

assertProductionConfig();

if (config.sentryDsn) {
  Sentry.init({
    dsn: config.sentryDsn,
    environment: config.nodeEnv,
    tracesSampleRate: 0.1,
  });
}

registerCbtiPushGate();
const app = createApp();

const server = serve({
  fetch: app.fetch,
  port: config.port,
}, (info) => {
  console.log(`sleep-api listening on http://localhost:${info.port}`);
  if (!config.deepseekApiKey) {
    console.warn('[sleep-api] DEEPSEEK_API_KEY not set — AI routes will return fallbacks');
  }
  if (!config.usePglite) {
    const reap = () => void reapVoiceQuota().catch((error: unknown) => {
      console.warn('[sleep-api] voice quota cleanup failed', error instanceof Error ? error.name : 'unknown');
    });
    reap();
    setInterval(reap, 60_000).unref();
    startIotSleepEpochLoop();
    startIotReportingLoop();
    startIotRawRetentionLoop();
    console.log('[sleep-api] cis_ip 30s sleep-epoch catch-up started');
    startCbtiNightLoop();
    startCbtiPlanWorker();
    startPushDispatchLoop();
    console.log('[sleep-api] cbti night monitor and push dispatcher started');
  }
});
installRealtimeAsr(server);
