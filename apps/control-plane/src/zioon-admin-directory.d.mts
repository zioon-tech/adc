import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
export const DIRECTORY_PATH: string;
export function directoryQuery(input?: Record<string, unknown>): {
  page: number;
  pageSize: number;
  q: string;
  sort: string;
  order: string;
};
export class ZioonAdminDirectory {
  constructor(options: { pool: Pool; issuer: string; now?: () => number });
  list(input?: Record<string, unknown>): Promise<{
    issuer: string;
    generatedAt: number;
    total: number;
    page: number;
    pageSize: number;
    data: Array<{
      id: string;
      name: string;
      email: string;
      emailVerified: boolean;
      createdAt: number;
      updatedAt: number;
      adc: { ownedDeviceCount: number };
    }>;
  }>;
}
export function registerZioonAdminDirectory(
  app: FastifyInstance,
  options: {
    pool: Pool;
    issuer: string;
    tokenFile?: string | undefined;
  }
): Promise<void>;
