// MCP SDK adapter: the only MCP module that imports the SDK. Registers the
// transport-neutral tools from tools.ts on an McpServer and connects a stdio
// transport. All diagnostics/protocol framing stay with the SDK; stdout is
// reserved for JSON-RPC.

import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toJSONSchema, type ZodType } from 'zod/v4';
import type { CatalogueReadService } from './catalogueService.js';
import { createTools } from './tools.js';

const JSON_SCHEMA_TARGET = 'draft-2020-12';

interface JsonSchemaOptions {
  target?: string;
}

type ZodValidateResult = ReturnType<ZodType['~standard']['validate']>;

interface SdkStandardSchema {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: 'zod';
    readonly validate: (value: unknown) => ZodValidateResult;
    readonly jsonSchema: {
      readonly input: (options?: JsonSchemaOptions) => Record<string, unknown>;
      readonly output: (options?: JsonSchemaOptions) => Record<string, unknown>;
    };
  };
}

/**
 * Adapt a Zod v4 schema (from the installed zod/v4 subpath) to the SDK's
 * StandardSchemaWithJSON registration shape. Runtime validation and JSON Schema
 * conversion both come from the same Zod schema; this bridge exists because the
 * installed Zod 3.25.x `zod/v4` typing does not declare `~standard.jsonSchema`.
 */
export function toSdkInputSchema(schema: ZodType): SdkStandardSchema {
  return {
    '~standard': {
      version: 1,
      vendor: 'zod',
      // The transport-neutral handler validates with this same schema so every
      // invalid-input failure, including malformed SDK calls, returns the
      // documented JSON tool error envelope. The schema still drives tools/list
      // JSON Schema generation through jsonSchema.input below.
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        input: (options?: JsonSchemaOptions) =>
          toJSONSchema(schema, {
            target: options?.target === 'draft-7' ? 'draft-7' : JSON_SCHEMA_TARGET,
            io: 'input',
          }) as unknown as Record<string, unknown>,
        output: (options?: JsonSchemaOptions) =>
          toJSONSchema(schema, {
            target: options?.target === 'draft-7' ? 'draft-7' : JSON_SCHEMA_TARGET,
            io: 'output',
          }) as unknown as Record<string, unknown>,
      },
    },
  };
}

export function createMcpServer(service: CatalogueReadService): McpServer {
  const server = new McpServer({ name: 'clearance-jobs', version: '1.0.0' });

  for (const tool of createTools(service)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: toSdkInputSchema(tool.inputSchema),
      },
      async (args: unknown) => {
        const result = await tool.execute(args);
        return {
          content: result.content.map((part) => ({ type: 'text' as const, text: part.text })),
          ...(result.isError ? { isError: true } : {}),
        };
      },
    );
  }

  return server;
}

export interface StartedStdioServer {
  server: McpServer;
  transport: StdioServerTransport;
}

export async function startStdioServer(service: CatalogueReadService): Promise<StartedStdioServer> {
  const server = createMcpServer(service);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return { server, transport };
}
