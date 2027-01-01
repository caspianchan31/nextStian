export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startRuntimeMetrics } = await import('./lib/metrics/runtime');
    const { startTelemetry } = await import('./lib/telemetry/export');
    startRuntimeMetrics();
    startTelemetry();
    const { startRetentionSweeper } = await import('./lib/collab/retention');
    startRetentionSweeper();
    const { startAuditRetentionSweeper } = await import('./lib/audit/retention');
    startAuditRetentionSweeper();
    const { startAssetPurgeSweeper } = await import('./lib/assets/retention');
    startAssetPurgeSweeper();
    const { startKeyExpiryReminder } = await import('./lib/auth/key-expiry');
    startKeyExpiryReminder();
    const { startWebhookOutboxWorker } = await import('./lib/webhooks/dispatcher');
    startWebhookOutboxWorker();
    if (process.env.NEXTSTIAN_REALTIME?.trim() === '1') {
      const { startRealtimeRuntime } = await import('./lib/realtime/runtime');
      await startRealtimeRuntime();
    }
  }
}
