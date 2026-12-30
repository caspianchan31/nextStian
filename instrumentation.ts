export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startRuntimeMetrics } = await import('./lib/metrics/runtime');
    startRuntimeMetrics();
  }
}
