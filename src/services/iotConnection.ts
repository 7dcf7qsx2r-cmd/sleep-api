export type IotConnection = 'online' | 'offline' | 'unknown';

export function brokerReportingConnection(input: {
  heartbeatAt: number; brokerStartedAt: number; connectionAt: number; connected: boolean | null;
}, now: number): IotConnection {
  if (!input.heartbeatAt || Math.abs(now - input.heartbeatAt) > 20_000 ||
      !input.brokerStartedAt || input.connectionAt < input.brokerStartedAt || input.connected == null) return 'unknown';
  return input.connected ? 'online' : 'offline';
}
