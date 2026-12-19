// MCP-facing error model. Every failure becomes one of a small closed set of
// safe codes; raw Prisma/Node messages and stacks never cross the tool boundary.
// Bounded, secret-free diagnostics go to stderr only.

import { Prisma } from '@prisma/client';
import {
  CATALOGUE_INVALID_QUERY_CODE,
  CATALOGUE_MAX_OFFSET_PLUS_LIMIT,
  CATALOGUE_PAGE_TOO_DEEP_CODE,
  CatalogueError,
} from '../search/query.js';
import { ValidationError } from '../shared/validation.js';

export const TOOL_ERROR_CODES = [
  'invalid_input',
  'page_too_deep',
  'job_not_found',
  'database_unavailable',
  'internal_error',
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

const DATABASE_UNAVAILABLE_MESSAGE = 'Catalogue database is unavailable';
const INTERNAL_ERROR_MESSAGE = 'An unexpected error occurred';
const INVALID_INPUT_MESSAGE = 'Invalid input';

const CONNECTION_ERROR_CODES = new Set([
  'P1000',
  'P1001',
  'P1002',
  'P1003',
  'P1008',
  'P1010',
  'P1011',
  'P1017',
  'P2021',
  'P2022',
  'P2024',
]);

const CONNECTION_MESSAGE_PATTERN =
  /can't reach database server|timed out fetching a new connection|connection terminated|connection refused|econnrefused|enotfound|etimedout|ehostunreach|econnreset|database server/i;

function isZodError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const shaped = error as { name?: unknown; issues?: unknown };
  return shaped.name === 'ZodError' && Array.isArray(shaped.issues);
}

function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : 'Unknown error');
}

function isDatabaseUnavailable(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) return true;
  if (error instanceof Prisma.PrismaClientRustPanicError) return true;

  const shaped = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  if (!shaped || typeof shaped !== 'object') return false;
  const name = typeof shaped.name === 'string' ? shaped.name : '';
  if (name === 'PrismaClientInitializationError' || name === 'PrismaClientRustPanicError') {
    return true;
  }
  if (name === 'PrismaClientKnownRequestError' && typeof shaped.code === 'string') {
    return CONNECTION_ERROR_CODES.has(shaped.code);
  }
  if (typeof shaped.message === 'string' && CONNECTION_MESSAGE_PATTERN.test(shaped.message)) {
    return true;
  }
  return false;
}

function sanitizeForLog(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[redacted-url]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 240);
}

function logDiagnostic(code: ToolErrorCode, error: unknown): void {
  const err = asError(error);
  const shape = error as { code?: unknown } | null;
  const detailParts = [err.name || 'Error'];
  if (shape && typeof shape.code === 'string' && shape.code.length > 0) {
    detailParts.push(shape.code);
  }
  // Prisma initialization errors can embed invocation source context; log only
  // their bounded name/code instead of the full message.
  const isPrismaError = err.name.startsWith('PrismaClient');
  if (!isPrismaError && err.message) detailParts.push(err.message);
  const detail = sanitizeForLog(detailParts.join(': '));
  try {
    process.stderr.write(`[clearance-mcp] ${code}: ${detail}\n`);
  } catch {
    // Diagnostics are best-effort; never replace the safe tool error.
  }
}

/**
 * Map any thrown value to a safe ToolError. Expected validation and lookup
 * failures stay quiet; database availability and unexpected failures log one
 * bounded, secret-free line to stderr.
 */
export function mapError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;

  if (error instanceof CatalogueError) {
    if (error.code === CATALOGUE_PAGE_TOO_DEEP_CODE) {
      const capText = CATALOGUE_MAX_OFFSET_PLUS_LIMIT.toLocaleString('en-US');
      return new ToolError(
        'page_too_deep',
        `Page is too deep: offset + limit may not exceed ${capText}. Narrow the filters or request an earlier page.`,
      );
    }
    if (error.code === CATALOGUE_INVALID_QUERY_CODE) {
      return new ToolError('invalid_input', INVALID_INPUT_MESSAGE);
    }
  }

  if (error instanceof ValidationError || isZodError(error)) {
    return new ToolError('invalid_input', INVALID_INPUT_MESSAGE);
  }

  if (isDatabaseUnavailable(error)) {
    logDiagnostic('database_unavailable', error);
    return new ToolError('database_unavailable', DATABASE_UNAVAILABLE_MESSAGE);
  }

  logDiagnostic('internal_error', error);
  return new ToolError('internal_error', INTERNAL_ERROR_MESSAGE);
}
