import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { hasScope, type Principal } from '../auth/types';
import { DEFAULT_SPACE_SLUG } from '../docs/paths';
import { countToolCall } from '../docs/revisions';
import { findSection, listSections } from '../docs/sections';
import * as docs from '../docs/service';
import { assertNoNul, splitFrontmatter } from '../docs/validate';
import { DocsError } from '../errors';

export const PROMPT_NAMES = [
  'review_document',
  'draft_section_patch',
  'summarize_space_overview',
] as const;

const formatOf = (docPath: string): 'md' | 'mdx' => (docPath.endsWith('.md') ? 'md' : 'mdx');

function mapPromptError(error: unknown): never {
  if (error instanceof ProtocolError) throw error;
  if (error instanceof DocsError) {
    // Uniform side-channel-free error for nonexistent, private, or out-of-prefix targets.
    if (error.code === 'not_found' || error.code === 'forbidden') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, docs.NOT_FOUND_MESSAGE);
    }
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
  }
  throw new ProtocolError(ProtocolErrorCode.InternalError, 'Failed to build prompt');
}

function renderTreeLines(nodes: readonly docs.TreeNode[], indent = ''): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    if (node.type === 'folder') {
      lines.push(`${indent}- [folder] ${node.path}/ (${node.title})`);
      if (node.children && node.children.length > 0) {
        lines.push(...renderTreeLines(node.children, `${indent}  `));
      }
    } else {
      lines.push(`${indent}- ${node.path} — "${node.title}" (v${node.version ?? 1})`);
    }
  }
  return lines;
}

/**
 * Registers the 3 built-in document collaboration MCP Prompts (`review_document`,
 * `draft_section_patch`, `summarize_space_overview`) strictly scoped by `principal`'s
 * live `read` permissions, `Key ∩ Creator` role intersection, and `pathPrefixes`.
 */
export function registerDocPrompts(mcp: McpServer, principal: Principal): void {
  // 1. review_document
  mcp.registerPrompt(
    'review_document',
    {
      title: 'Review Document',
      description:
        'Load an authorized document (version, title, outline, and full source) and produce a structured technical, clarity, MDX/Math/Mermaid/OpenAPI syntax, and internal-link review prompt.',
      argsSchema: z.object({
        space: z.string().optional().describe('Target space slug (defaults to "main")'),
        path: z.string().describe('Space-relative document path (e.g. "mcp/overview.mdx")'),
        focus: z.string().optional().describe('Optional specific focus area for the review'),
      }),
    },
    async ({ space, path: docPath, focus }) => {
      if (!hasScope(principal, 'read')) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'This key lacks the "read" scope',
        );
      }

      let targetSpaceId: string | null = null;
      try {
        assertNoNul(space, 'Space');
        assertNoNul(docPath, 'Document path');
        assertNoNul(focus, 'Focus');

        const targetSpace = space?.trim() || DEFAULT_SPACE_SLUG;
        const doc = await docs.readDoc(principal, docPath, targetSpace, {
          onAuthorizedSpace: (spaceId) => {
            targetSpaceId = spaceId;
          },
        });

        const { body } = splitFrontmatter(doc.content);
        let outlineLines = '  (no headings found)';
        try {
          const sections = listSections(body, formatOf(doc.path));
          if (sections.length > 0) {
            outlineLines = sections
              .map((s) => `${'  '.repeat(Math.max(1, s.depth - 1))}- ${s.title} [#${s.id}]`)
              .join('\n');
          }
        } catch {
          outlineLines = '  (outline unavailable)';
        }

        if (targetSpaceId) {
          await countToolCall(targetSpaceId);
        }

        const focusSection = focus?.trim()
          ? `\n## Requested Review Focus\n${focus.trim()}\n`
          : '';

        const text = [
          `You are reviewing a NextStian knowledge-base document.`,
          ``,
          `## Document Metadata`,
          `- Space: \`${doc.spaceSlug}\``,
          `- Path: \`${doc.path}\``,
          `- Title: ${doc.title}`,
          `- Current Version: \`v${doc.version}\``,
          `- URL: \`${doc.url}\``,
          ``,
          `## Document Outline`,
          outlineLines,
          focusSection,
          `## Review Checklist`,
          `1. **Technical accuracy**: Verify claims, code examples, API signatures, and version assumptions.`,
          `2. **Structure & clarity**: Check heading hierarchy, conciseness, and missing prerequisites.`,
          `3. **MDX / Math / Diagram / OpenAPI syntax**: Ensure only allowlisted Fumadocs components (Callout, Cards, Card, Steps, Step, Tabs, Tab, Accordions, Accordion) with quoted string attributes are used, no raw HTML or JS \`{expressions}\`, valid KaTeX math, Mermaid diagrams, and OpenAPI fences.`,
          `4. **Internal link integrity**: Check relative links and \`/docs/${doc.spaceSlug}/...\` paths for broken or mismatched targets.`,
          `5. **Actionable edits**: If fixes are needed, propose targeted updates using \`patch_section\` with \`space: "${doc.spaceSlug}"\`, \`path: "${doc.path}"\`, and \`expectedVersion: ${doc.version}\`.`,
          ``,
          `## Document Source`,
          '```mdx',
          doc.content.trimEnd(),
          '```',
        ].join('\n');

        return {
          description: `Structured review prompt for ${doc.spaceSlug}/${doc.path} (v${doc.version})`,
          messages: [
            {
              role: 'user',
              content: { type: 'text', text },
            },
          ],
        };
      } catch (error) {
        mapPromptError(error);
      }
    },
  );

  // 2. draft_section_patch
  mcp.registerPrompt(
    'draft_section_patch',
    {
      title: 'Draft Section Patch',
      description:
        'Load a target section and current document version to generate an optimistic-lock patch_section drafting workflow prompt.',
      argsSchema: z.object({
        space: z.string().optional().describe('Target space slug (defaults to "main")'),
        path: z.string().describe('Space-relative document path'),
        heading: z.string().describe('Target section heading id or exact title'),
        instruction: z.string().optional().describe('Optional drafting or editing instructions'),
      }),
    },
    async ({ space, path: docPath, heading, instruction }) => {
      if (!hasScope(principal, 'read')) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'This key lacks the "read" scope',
        );
      }

      let targetSpaceId: string | null = null;
      let doc: docs.DocContent;
      try {
        assertNoNul(space, 'Space');
        assertNoNul(docPath, 'Document path');
        assertNoNul(heading, 'Heading');
        assertNoNul(instruction, 'Instruction');

        const targetSpace = space?.trim() || DEFAULT_SPACE_SLUG;
        doc = await docs.readDoc(principal, docPath, targetSpace, {
          onAuthorizedSpace: (spaceId) => {
            targetSpaceId = spaceId;
          },
        });
      } catch (error) {
        mapPromptError(error);
      }

      // Now that the document itself is authorized, locate the requested section.
      let sectionTitle: string;
      let sectionId: string;
      let sectionContent: string;
      try {
        const { body } = splitFrontmatter(doc.content);
        const sections = listSections(body, formatOf(doc.path));
        const section = findSection(sections, heading);
        sectionTitle = section.title;
        sectionId = section.id;
        sectionContent = body.slice(section.contentStart, section.end).trim();
      } catch (error) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          error instanceof DocsError ? error.message : 'Section not found',
        );
      }

      if (targetSpaceId) {
        await countToolCall(targetSpaceId);
      }

      const instructionBlock = instruction?.trim()
        ? `\n## Editing Instruction\n${instruction.trim()}\n`
        : '';

      const exampleCall = JSON.stringify(
        {
          space: doc.spaceSlug,
          path: doc.path,
          heading: sectionTitle,
          mode: 'replace',
          expectedVersion: doc.version,
          content: '<revised section body without repeating the heading line>',
        },
        null,
        2,
      );

      const text = [
        `Draft an updated body for section "${sectionTitle}" (id: \`${sectionId}\`) in \`${doc.spaceSlug}/${doc.path}\`.`,
        ``,
        `## Optimistic Locking Context`,
        `- Space: \`${doc.spaceSlug}\``,
        `- Path: \`${doc.path}\``,
        `- Document Title: ${doc.title}`,
        `- Current Version: \`${doc.version}\` (MUST pass \`expectedVersion: ${doc.version}\` to \`patch_section\`)`,
        `- Target Heading: \`${sectionTitle}\``,
        instructionBlock,
        `## Current Section Content`,
        '```mdx',
        sectionContent || '(empty section)',
        '```',
        ``,
        `## Workflow Rules`,
        `1. Keep the section body valid NextStian MDX (GFM + allowlisted Fumadocs components with string attributes only; no raw HTML or JS expressions).`,
        `2. Do not duplicate the heading line itself—\`patch_section\` preserves the heading line.`,
        `3. Submit the update via \`patch_section\` (or \`batch_write\`) with \`expectedVersion: ${doc.version}\`. If \`version_conflict\` occurs, re-read the document and retry.`,
        ``,
        `## Ready-to-Use \`patch_section\` Payload Template`,
        '```json',
        exampleCall,
        '```',
      ].join('\n');

      return {
        description: `Section patch workflow for ${doc.spaceSlug}/${doc.path} § ${sectionTitle} (v${doc.version})`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text },
          },
        ],
      };
    },
  );

  // 3. summarize_space_overview
  mcp.registerPrompt(
    'summarize_space_overview',
    {
      title: 'Summarize Space Overview',
      description:
        'Summarize the directory tree and recent updates of an authorized space (strictly filtered by path prefixes) to quickly establish knowledge-base context.',
      argsSchema: z.object({
        space: z.string().optional().describe('Target space slug (defaults to "main")'),
      }),
    },
    async ({ space }) => {
      if (!hasScope(principal, 'read')) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'This key lacks the "read" scope',
        );
      }

      let targetSpaceId: string | null = null;
      try {
        assertNoNul(space, 'Space');
        const targetSpace = space?.trim() || DEFAULT_SPACE_SLUG;

        const [tree, docSummaries] = await Promise.all([
          docs.getTree(principal, '', targetSpace, {
            onAuthorizedSpace: (spaceId) => {
              targetSpaceId = spaceId;
            },
          }),
          docs.summaries(principal, '', targetSpace),
        ]);

        if (targetSpaceId) {
          await countToolCall(targetSpaceId);
        }

        const recent = [...docSummaries]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 10);

        const treeText =
          tree.length > 0 ? renderTreeLines(tree).join('\n') : '(no visible documents in this space)';

        const recentText =
          recent.length > 0
            ? recent
                .map(
                  (d) =>
                    `- \`${d.path}\` — **${d.title}** (v${d.version}, ${d.lastAction} by ${d.lastActor.name} at ${d.updatedAt})`,
                )
                .join('\n')
            : '(no recent updates)';

        const text = [
          `Summarize the structure, core topics, and recent activity of NextStian space \`${targetSpace}\` based on the authorized view below.`,
          ``,
          `## Visible Directory Tree (${docSummaries.length} documents)`,
          treeText,
          ``,
          `## Recent Updates (up to 10)`,
          recentText,
          ``,
          `## Output Guidance`,
          `1. Provide a concise executive overview of what this space covers and how its folders are organized.`,
          `2. Highlight the most recently updated documents and any potential documentation gaps.`,
          `3. Cite exact \`space\` and \`path\` values (or \`nextstian://${targetSpace}/<path>\` resource URIs) when referencing documents.`,
        ].join('\n');

        return {
          description: `Knowledge-base overview prompt for space "${targetSpace}" (${docSummaries.length} visible docs)`,
          messages: [
            {
              role: 'user',
              content: { type: 'text', text },
            },
          ],
        };
      } catch (error) {
        mapPromptError(error);
      }
    },
  );
}
