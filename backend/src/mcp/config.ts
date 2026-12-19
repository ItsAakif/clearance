// Minimal MCP process config: only DATABASE_URL is read, optionally from a
// dotenv file. The backend's main env module is intentionally not imported
// because it validates unrelated deployment settings and warns about secrets.

import path from 'node:path';
import dotenv from 'dotenv';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface McpConfig {
  databaseUrl: string;
}

/** Repo-root .env resolved from both src/mcp and dist/mcp. */
export function defaultEnvFilePath(): string {
  return path.resolve(__dirname, '../../../.env');
}

/**
 * Load configuration for the stdio MCP process. Values already present in the
 * process environment win over the file (`override: false`). A missing env file
 * is allowed when DATABASE_URL is already injected by the MCP client.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const configured = typeof env.CLEARANCE_MCP_ENV_FILE === 'string'
    ? env.CLEARANCE_MCP_ENV_FILE.trim()
    : '';
  const envFilePath = configured.length > 0 ? path.resolve(configured) : defaultEnvFilePath();
  dotenv.config({ path: envFilePath, override: false });

  const raw = env.DATABASE_URL ?? process.env.DATABASE_URL;
  const databaseUrl = typeof raw === 'string' ? raw.trim() : '';
  if (databaseUrl.length === 0) {
    throw new ConfigError('DATABASE_URL is required');
  }
  return { databaseUrl };
}
