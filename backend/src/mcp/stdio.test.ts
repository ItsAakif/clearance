import { describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { TOOL_NAMES } from './tools.js';

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const MAIN_TS = path.resolve(__dirname, 'main.ts');
const TSX_CLI = path.resolve(BACKEND_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const UNREACHABLE_DATABASE_URL =
  'postgresql://postgres:supersecret@127.0.0.1:1/clearance?schema=public';

interface TextResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}

function firstText(result: TextResult): string {
  const part = result.content.find((entry) => entry.type === 'text');
  if (!part || typeof part.text !== 'string') {
    throw new Error('expected a text content part');
  }
  return part.text;
}

function parseToolError(result: TextResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  expect(result.content).toHaveLength(1);
  const parsed = JSON.parse(firstText(result)) as {
    error: { code: string; message: string };
  };
  return parsed.error;
}

describe('stdio MCP server smoke', () => {
  it(
    'starts without a DB connection, lists six tools, returns safe errors and exits cleanly',
    async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [TSX_CLI, MAIN_TS],
        cwd: BACKEND_ROOT,
        env: {
          ...process.env,
          DATABASE_URL: UNREACHABLE_DATABASE_URL,
          CLEARANCE_MCP_ENV_FILE: path.join(
            os.tmpdir(),
            `clearance-mcp-missing-${process.pid}-${Date.now()}.env`,
          ),
        },
        stderr: 'pipe',
      });

      const stderrChunks: string[] = [];
      transport.stderr?.on('data', (chunk) => {
        stderrChunks.push(String(chunk));
      });

      const client = new Client({ name: 'clearance-mcp-smoke', version: '1.0.0' });
      try {
        await client.connect(transport);

        const tools = await client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
        for (const tool of tools.tools) {
          expect(tool.description).toContain('untrusted third-party content');
          const schema = tool.inputSchema as unknown as {
            type?: string;
            additionalProperties?: boolean;
          };
          expect(schema.type).toBe('object');
          expect(schema.additionalProperties).toBe(false);
        }

        // Malformed direct schema violation: safe JSON error envelope, no stack.
        const tooLarge = (await client.callTool({
          name: 'search_jobs',
          arguments: { limit: 21 },
        })) as unknown as TextResult;
        const tooLargeError = parseToolError(tooLarge);
        expect(tooLargeError.code).toBe('invalid_input');
        expect(tooLargeError.message).toContain('limit');
        expect(firstText(tooLarge)).not.toContain('\n    at');

        // Unknown key rejection.
        const unknownKey = (await client.callTool({
          name: 'search_jobs',
          arguments: { unknownKey: true },
        })) as unknown as TextResult;
        expect(parseToolError(unknownKey).code).toBe('invalid_input');

        // Valid call reaches the service; unreachable DB maps to safe database_unavailable.
        const dbUnavailable = (await client.callTool({
          name: 'catalogue_stats',
          arguments: {},
        })) as unknown as TextResult;
        const dbError = parseToolError(dbUnavailable);
        expect(dbError).toEqual({
          code: 'database_unavailable',
          message: 'Catalogue database is unavailable',
        });
        const dbText = firstText(dbUnavailable);
        expect(dbText).not.toContain('postgresql://');
        expect(dbText).not.toContain('supersecret');
        expect(dbText).not.toContain('PrismaClient');
        expect(dbText).not.toContain('\n');

        await new Promise((resolve) => setTimeout(resolve, 100));
        const stderr = stderrChunks.join('');
        expect(stderr).toContain('[clearance-mcp] database_unavailable');
        expect(stderr).not.toContain('postgresql://');
        expect(stderr).not.toContain('supersecret');
      } finally {
        await client.close().catch(() => {});
      }
    },
    30_000,
  );
});
