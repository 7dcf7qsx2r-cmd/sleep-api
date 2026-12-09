import { Hono } from 'hono';
import { adminAuthRoutes } from './auth.js';
import { adminUserRoutes } from './users.js';
import { adminSettingsRoutes } from './settings.js';
import { adminProductRoutes } from './products.js';
import { adminOrderRoutes } from './orders.js';
import { adminExpertRoutes } from './experts.js';
import { adminOperationRoutes } from './operations.js';
import { adminUploadRoutes } from './uploads.js';
import { adminSleepInterventionRoutes } from './sleepIntervention.js';
import { adminVoiceMetricsRoutes } from './voiceMetrics.js';
import { adminIotWatchRoutes } from './iotWatch.js';
import { adminIotMonitorRoutes } from './iotMonitor.js';
import { adminCbtiRoutes } from './cbti.js';
import { adminOntologyRoutes } from './ontology.js';
import { adminTtsProviderRoutes } from './ttsProvider.js';
import { adminAsrProviderRoutes, adminTtsStreamingRoutes } from './streamingVoice.js';

export const adminRoutes = new Hono();

adminRoutes.get('/health', (c) => c.json({ ok: true, app: 'sleep-admin-api' }));

adminRoutes.route('/iot-watch', adminIotWatchRoutes);
adminRoutes.route('/iot', adminIotMonitorRoutes);
adminRoutes.route('/auth', adminAuthRoutes);
adminRoutes.route('/users', adminUserRoutes);
adminRoutes.route('/products', adminProductRoutes);
adminRoutes.route('/orders', adminOrderRoutes);
adminRoutes.route('/experts', adminExpertRoutes);
adminRoutes.route('/operations', adminOperationRoutes);
adminRoutes.route('/uploads', adminUploadRoutes);
adminRoutes.route('/sleep-intervention', adminSleepInterventionRoutes);
adminRoutes.route('/voice-metrics', adminVoiceMetricsRoutes);
adminRoutes.route('/cbti', adminCbtiRoutes);
adminRoutes.route('/ontology', adminOntologyRoutes);
adminRoutes.route('/tts-provider/streaming', adminTtsStreamingRoutes);
adminRoutes.route('/tts-provider', adminTtsProviderRoutes);
adminRoutes.route('/asr-provider', adminAsrProviderRoutes);
adminRoutes.route('/', adminSettingsRoutes);
