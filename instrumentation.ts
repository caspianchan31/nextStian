export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startRuntimeMetrics } = await import('./lib/metrics/runtime');
    startRuntimeMetrics();
    const { startRetentionSweeper } = await import('./lib/collab/retention');
    startRetentionSweeper();
    const { startAuditRetentionSweeper } = await import('./lib/audit/retention');
    startAuditRetentionSweeper();
  }
}
