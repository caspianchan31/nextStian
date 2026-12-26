import { listKeys } from '@/lib/auth/keys';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { webAdmin } from '@/lib/docs/principal';
import { countRevisions, readCallCount } from '@/lib/docs/revisions';
import { summaries } from '@/lib/docs/service';
import { contentSignature } from '@/lib/docs/signature';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';

export const dynamic = 'force-dynamic';

/** Polled by open pages: counters for the sidebar and a signature of the content. */
export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const docs = await summaries(webAdmin);
    return Response.json(
      {
        signature: contentSignature(docs),
        tools: TOOL_CATALOG.length,
        calls: await readCallCount(),
        keys: (await listKeys()).filter((key) => !key.revokedAt).length,
        revisions: await countRevisions(),
        docs: docs.map(({ path, url, title, heading, version, lastActor }) => ({
          path,
          url,
          title,
          heading,
          version,
          actor: lastActor.name,
        })),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
