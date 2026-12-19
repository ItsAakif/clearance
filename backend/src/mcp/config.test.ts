import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, defaultEnvFilePath, loadConfig } from './config.js';

const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
const ORIGINAL_ENV_FILE = process.env.CLEARANCE_MCP_ENV_FILE;
const tempDirs: string[] = [];

function tempEnvFile(contents: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clearance-mcp-config-'));
  tempDirs.push(dir);
  const file = path.join(dir, '.env');
  writeFileSync(file, contents, 'utf8');
  return file;
}

afterEach(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
  if (ORIGINAL_ENV_FILE === undefined) delete process.env.CLEARANCE_MCP_ENV_FILE;
  else process.env.CLEARANCE_MCP_ENV_FILE = ORIGINAL_ENV_FILE;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP config', () => {
  it('resolves the default env file to the repository root from src/mcp and dist/mcp', () => {
    const expectedRoot = path.resolve(__dirname, '..', '..', '..');
    expect(defaultEnvFilePath()).toBe(path.join(expectedRoot, '.env'));
    const fromDist = path.resolve(__dirname, '..', '..', 'dist', 'mcp');
    expect(path.resolve(fromDist, '..', '..', '..', '.env')).toBe(path.join(expectedRoot, '.env'));
  });

  it('loads DATABASE_URL from CLEARANCE_MCP_ENV_FILE when the process env has none', () => {
    const file = tempEnvFile('DATABASE_URL=postgresql://postgres:postgres@localhost:5433/clearance\n');
    delete process.env.DATABASE_URL;
    process.env.CLEARANCE_MCP_ENV_FILE = file;
    expect(loadConfig()).toEqual({
      databaseUrl: 'postgresql://postgres:postgres@localhost:5433/clearance',
    });
  });

  it('lets an injected process env DATABASE_URL win over the file (override false)', () => {
    const file = tempEnvFile('DATABASE_URL=postgresql://from-file/db\n');
    process.env.DATABASE_URL = 'postgresql://injected/db';
    process.env.CLEARANCE_MCP_ENV_FILE = file;
    expect(loadConfig()).toEqual({ databaseUrl: 'postgresql://injected/db' });
  });

  it('trims DATABASE_URL and throws a safe ConfigError when missing', () => {
    const file = tempEnvFile('OTHER=value\n');
    delete process.env.DATABASE_URL;
    process.env.CLEARANCE_MCP_ENV_FILE = file;
    expect(() => loadConfig()).toThrow(ConfigError);
    expect(() => loadConfig()).toThrow('DATABASE_URL is required');
  });

  it('allows a missing env file when DATABASE_URL is already in the environment', () => {
    const missing = path.join(os.tmpdir(), `clearance-mcp-missing-${Date.now()}.env`);
    process.env.CLEARANCE_MCP_ENV_FILE = missing;
    process.env.DATABASE_URL = '  postgresql://injected/db  ';
    expect(loadConfig()).toEqual({ databaseUrl: 'postgresql://injected/db' });
  });

  it('does not print the URL in errors', () => {
    const file = tempEnvFile('OTHER=value\n');
    delete process.env.DATABASE_URL;
    process.env.CLEARANCE_MCP_ENV_FILE = file;
    try {
      loadConfig();
      throw new Error('expected loadConfig to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain('postgresql://');
      expect((error as Error).message).not.toContain('DATABASE_URL=');
    }
  });
});
