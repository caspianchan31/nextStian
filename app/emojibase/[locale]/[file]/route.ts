import zhData from 'emojibase-data/zh/data.json';
import zhMessages from 'emojibase-data/zh/messages.json';

/**
 * Emoji data for the page icon picker, served by this site instead of a CDN so self-hosted
 * installs work offline. The picker asks for `/emojibase/<locale>/data.json` and `messages.json`.
 */
const FILES: Record<string, Record<string, unknown>> = {
  zh: { 'data.json': zhData, 'messages.json': zhMessages },
};

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return Object.entries(FILES).flatMap(([locale, files]) => Object.keys(files).map((file) => ({ locale, file })));
}

export async function GET(_request: Request, { params }: RouteContext<'/emojibase/[locale]/[file]'>) {
  const { locale, file } = await params;
  const body = Object.hasOwn(FILES, locale) && Object.hasOwn(FILES[locale], file) ? FILES[locale][file] : undefined;
  if (body === undefined) return new Response('Not found', { status: 404 });
  return Response.json(body, { headers: { 'Cache-Control': 'public, max-age=86400' } });
}
