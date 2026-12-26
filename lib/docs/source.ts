import { cache } from 'react';
import { connection } from 'next/server';
import { loader, llms, type MetaData, type PageData, type StaticSource } from 'fumadocs-core/source';
import { createFromSource } from 'fumadocs-core/search/server';
import { structure } from 'fumadocs-core/mdx-plugins/remark-structure';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { docsDir, isWithinPrefixes } from './paths';
import { webAdmin, type Principal } from './principal';
import { summaries, type DocSummary } from './service';
import { splitFrontmatter } from './validate';

export interface DocPageData extends PageData {
  title: string;
  description?: string;
  full?: boolean;
  body: string;
  format: 'md' | 'mdx';
  summary: DocSummary;
}

type Source = StaticSource<{ pageData: DocPageData; metaData: MetaData }>;

async function metaFiles(folder = ''): Promise<Source['files']> {
  const out: Source['files'] = [];
  const directory = path.join(/* turbopackIgnore: true */ docsDir(), folder);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await metaFiles(relative)));
    else if (entry.name === 'meta.json') {
      try {
        const data = JSON.parse(await readFile(path.join(/* turbopackIgnore: true */ directory, entry.name), 'utf8'));
        out.push({ type: 'meta', path: relative, data });
      } catch (error) {
        console.error(`Ignoring invalid ${relative}:`, (error as Error).message);
      }
    }
  }
  return out;
}

/**
 * A Fumadocs loader over content/docs as it is on disk right now, limited to
 * what `principal` may read.
 */
export async function buildSource(principal: Principal = webAdmin) {
  const docs = await summaries(principal);
  const folders = new Set(docs.flatMap((doc) => doc.path.split('/').map((_, i, all) => all.slice(0, i).join('/'))));
  folders.add('');
  const files: Source['files'] = (await metaFiles()).filter((file) => {
    const folder = path.posix.dirname(file.path);
    return folders.has(folder === '.' ? '' : folder);
  });
  for (const summary of docs) {
    if (!isWithinPrefixes(summary.path, principal.pathPrefixes)) continue;
    const content = await readFile(path.join(/* turbopackIgnore: true */ docsDir(), summary.path), 'utf8').catch(() => null);
    if (content === null) continue;
    const { yaml, body } = splitFrontmatter(content);
    files.push({
      type: 'page',
      path: summary.path,
      data: {
        title: summary.title,
        description: summary.description,
        full: /^full:\s*true\s*$/m.test(yaml),
        body,
        format: summary.path.endsWith('.md') ? 'md' : 'mdx',
        summary,
      },
    });
  }
  return loader({ files } satisfies Source, { baseUrl: '/docs' });
}

export type Loader = Awaited<ReturnType<typeof buildSource>>;
export type Page = ReturnType<Loader['getPages']>[number];

/**
 * For pages and public routes: always request time, so pages, llms.txt and search
 * reflect the latest write. React's cache only dedupes within one server render.
 */
export const getSource = cache(async () => {
  await connection();
  return buildSource();
});

export function createLlms(source: () => Promise<Loader>) {
  return llms(source, {
    renderPage: async (page) => {
      const description = page.data.description ? `\n\n> ${page.data.description}` : '';
      return `# ${page.data.title} (${page.url})${description}\n\n${page.data.body.trim()}\n`;
    },
  });
}

export const docsLlms = createLlms(getSource);

type SearchApi = ReturnType<typeof createFromSource>;

const globalSearch = globalThis as typeof globalThis & { __nextstianSearch?: Map<string, SearchApi> };
const searchCache = (globalSearch.__nextstianSearch ??= new Map<string, SearchApi>());

/** The index is rebuilt whenever any page path or version in `source` differs. */
export function searchServer(source: Loader): SearchApi {
  const signature = source
    .getPages()
    .map((page) => `${page.data.summary.path}@${page.data.summary.docId}@${page.data.summary.version}`)
    .sort()
    .join('|');
  let server = searchCache.get(signature);
  if (!server) {
    server = createFromSource(source, {
      buildIndex: (page) => ({
        id: page.url,
        url: page.url,
        title: page.data.title,
        description: page.data.description,
        structuredData: structure(page.data.body),
      }),
    });
    searchCache.set(signature, server);
    if (searchCache.size > 8) searchCache.delete(searchCache.keys().next().value!);
  }
  return server;
}
