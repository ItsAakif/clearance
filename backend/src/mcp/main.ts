// Stdio entrypoint for the read-only Clearance MCP server.
// Startup does not probe the database: Prisma connects lazily on the first
// tool query, so initialize/tools/list work even when the DB is unreachable.
// Stdout is reserved for MCP JSON-RPC; diagnostics go to stderr.

import { PrismaClient } from '@prisma/client';
import { ConfigError, loadConfig } from './config.js';
import { createPrismaCatalogueService } from './catalogueService.js';
import { startStdioServer } from './server.js';

async function main(): Promise<void> {
  let prisma: PrismaClient | undefined;
  try {
    const config = loadConfig();
    prisma = new PrismaClient({
      datasources: { db: { url: config.databaseUrl } },
      log: [],
    });
    const service = createPrismaCatalogueService(prisma);
    const { server, transport } = await startStdioServer(service);

    let shuttingDown = false;
    const shutdown = async (exitCode: number): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await transport.close();
      } catch {
        // best-effort transport shutdown
      }
      try {
        await server.close();
      } catch {
        // best-effort protocol shutdown
      }
      try {
        await service.close();
      } catch {
        // best-effort Prisma disconnect
      }
      process.exit(exitCode);
    };

    transport.onclose = () => {
      void shutdown(0);
    };
    process.stdin.on('end', () => {
      void shutdown(0);
    });
    process.stdin.on('close', () => {
      void shutdown(0);
    });
    process.once('SIGINT', () => {
      void shutdown(0);
    });
    process.once('SIGTERM', () => {
      void shutdown(0);
    });
  } catch (error) {
    try {
      await prisma?.$disconnect();
    } catch {
      // ignore disconnect errors during failed startup
    }
    const message = error instanceof ConfigError ? error.message : 'Failed to start MCP server';
    process.stderr.write(`clearance-mcp: ${message}\n`);
    process.exit(1);
  }
}

void main();
