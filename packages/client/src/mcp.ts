import { MCP_TEXT_TOOLS, type McpToolInputs, type McpToolName, type McpToolResults } from './generated/mcp.js';

/** The part of a connected `Client` from `@modelcontextprotocol/client` that is used here. */
export interface McpClientLike {
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{
    content?: unknown;
    isError?: boolean;
  }>;
}

export class NextStianToolError extends Error {
  readonly tool: McpToolName;
  /** The `error` field of the tool result, or `tool_error` when the result is not a NextStian error. */
  readonly code: string;
  /** The whole error object, with details such as `currentVersion`. */
  readonly details: Record<string, unknown> | undefined;

  constructor(tool: McpToolName, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'NextStianToolError';
    this.tool = tool;
    this.code = code;
    this.details = details;
  }
}

/** The argument object may be left out when the tool has no required field. */
type ToolArguments<N extends McpToolName> = {} extends McpToolInputs[N]
  ? [args?: McpToolInputs[N]]
  : [args: McpToolInputs[N]];

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const item = content.find((entry) => (entry as { type?: unknown } | null)?.type === 'text');
  return String((item as { text?: unknown } | undefined)?.text ?? '');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createMcpTools(client: McpClientLike) {
  return {
    async call<N extends McpToolName>(name: N, ...[args]: ToolArguments<N>): Promise<McpToolResults[N]> {
      const result = await client.callTool({
        name,
        arguments: (args ?? {}) as Record<string, unknown>,
      });
      const text = textOf(result.content);
      if (result.isError) {
        const error = parseJson(text) as Record<string, unknown> | undefined;
        if (typeof error?.error === 'string') {
          throw new NextStianToolError(name, error.error, String(error.message ?? error.error), error);
        }
        throw new NextStianToolError(name, 'tool_error', text || `Tool ${name} failed`);
      }
      if (MCP_TEXT_TOOLS.includes(name)) return text as McpToolResults[N];
      const value = parseJson(text);
      if (value === undefined) throw new NextStianToolError(name, 'tool_error', `Tool ${name} did not answer with JSON`);
      return value as McpToolResults[N];
    },
  };
}

export type McpTools = ReturnType<typeof createMcpTools>;
