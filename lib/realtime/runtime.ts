import { isRealtimeEnabled } from './config';
import { createUpgradeHandler } from './entry';
import { startRealtime } from './rooms';
import { realtimeGlobals } from './status';

/** Started once per process from instrumentation.ts; does nothing while the switch is off. */
export async function startRealtimeRuntime(): Promise<void> {
  if (!isRealtimeEnabled() || realtimeGlobals.__nextstianRealtimeUpgrade) return;
  if (!realtimeGlobals.__nextstianRealtimeEntry) {
    console.warn('[realtime] NEXTSTIAN_REALTIME=1 needs the realtime start entry (server.mjs); single-user editing stays on.');
    return;
  }
  try {
    const realtime = await startRealtime();
    const upgrade = createUpgradeHandler(realtime);
    realtimeGlobals.__nextstianRealtimeUpgrade = (request, socket, head) => void upgrade(request, socket, head);
    realtimeGlobals.__nextstianRealtimeJoin = (principal, pageId) => realtime.join(principal, pageId);
    realtimeGlobals.__nextstianRealtimeStop = () => {
      delete realtimeGlobals.__nextstianRealtimeJoin;
      return realtime.stop();
    };
  } catch (error) {
    console.error('[realtime] start_failed', error instanceof Error ? error.message : String(error));
  }
}
