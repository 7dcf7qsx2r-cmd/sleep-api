import { config } from '../config.js';

type VoiceProviderFeature = 'stt' | 'tts';
type CircuitKey = VoiceProviderFeature | `tts:${string}`;

interface CircuitState {
  consecutiveFailures: number;
  openedAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
}

const FAILURE_THRESHOLD = 5;
const OPEN_MS = 60_000;
const circuits = new Map<CircuitKey, CircuitState>();

// 已发出的请求按原供应商和凭证结算，配置切换不会继承另一家的故障。
function stateFor(key: CircuitKey): CircuitState {
  let state = circuits.get(key);
  if (!state) {
    state = { consecutiveFailures: 0, openedAt: null, lastSuccessAt: null, lastFailureAt: null };
    circuits.set(key, state);
  }
  return state;
}

export function canCallVoiceProvider(
  feature: CircuitKey,
  configured = Boolean(config.siliconflowApiKey),
): boolean {
  if (!configured) return false;
  const state = stateFor(feature);
  if (state.openedAt === null) return true;
  if (Date.now() - state.openedAt >= OPEN_MS) {
    state.openedAt = null;
    return true;
  }
  return false;
}

export function recordVoiceProviderResult(feature: CircuitKey, success: boolean): void {
  const state = stateFor(feature);
  if (success) {
    state.consecutiveFailures = 0;
    state.openedAt = null;
    state.lastSuccessAt = Date.now();
    return;
  }

  state.consecutiveFailures += 1;
  state.lastFailureAt = Date.now();
  if (state.consecutiveFailures >= FAILURE_THRESHOLD) {
    state.openedAt = Date.now();
  }
}

export function getVoiceProviderStatus(
  configured?: Partial<Record<VoiceProviderFeature, boolean>>,
  ttsCircuit: CircuitKey = 'tts',
): Record<VoiceProviderFeature, {
  status: 'available' | 'not_configured' | 'circuit_open';
  retryAfterSec?: number;
  consecutiveFailures: number;
  lastSuccessAt?: string;
  lastFailureAt?: string;
}> {
  const statusFor = (feature: VoiceProviderFeature) => {
    const state = stateFor(feature === 'tts' ? ttsCircuit : feature);
    const diagnostics = {
      consecutiveFailures: state.consecutiveFailures,
      ...(state.lastSuccessAt ? { lastSuccessAt: new Date(state.lastSuccessAt).toISOString() } : {}),
      ...(state.lastFailureAt ? { lastFailureAt: new Date(state.lastFailureAt).toISOString() } : {}),
    };
    const ready = configured?.[feature] ?? Boolean(config.siliconflowApiKey);
    if (!ready) {
      return { status: 'not_configured' as const, ...diagnostics };
    }
    if (state.openedAt !== null && Date.now() - state.openedAt < OPEN_MS) {
      return {
        status: 'circuit_open' as const,
        retryAfterSec: Math.max(1, Math.ceil((OPEN_MS - (Date.now() - state.openedAt)) / 1_000)),
        ...diagnostics,
      };
    }
    return { status: 'available' as const, ...diagnostics };
  };

  return { stt: statusFor('stt'), tts: statusFor('tts') };
}
