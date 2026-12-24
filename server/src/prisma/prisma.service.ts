import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { DatabaseConfig } from '../config/configuration';

type AnyTransaction = (arg: unknown, options?: unknown) => Promise<unknown>;

@Injectable()
export class PrismaService extends PrismaClient {
  private readonly commitHooks = new AsyncLocalStorage<Array<() => void>>();

  constructor(
    @Inject(DatabaseConfig.KEY)
    databaseConfig: ConfigType<typeof DatabaseConfig>,
  ) {
    // Supabase's session pooler caps the whole project at 15 clients, and every
    // serverless instance that opens a pool of its own counts against it. Keep
    // each instance small and let idle sockets go quickly.
    const adapter = new PrismaPg({
      connectionString: databaseConfig.url,
      // One connection per instance by default: the session pooler allows 15
      // for the whole project, and every warm function instance counts.
      max: Number(process.env.DATABASE_POOL_MAX ?? 1),
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
    });
    super({
      adapter,
      omit: {
        user: {
          password: true,
        },
      },
    });
    this.patchTransactionForCommitHooks();
  }

  // Runs the hook once the surrounding transaction commits; a rollback
  // discards it. Outside a transaction the write is already durable, so the
  // hook runs immediately.
  afterCommit(hook: () => void): void {
    const hooks = this.commitHooks.getStore();
    if (hooks) {
      hooks.push(hook);
    } else {
      hook();
    }
  }

  // Interactive $transaction callbacks run inside an AsyncLocalStorage scope
  // collecting afterCommit hooks, which flush once the transaction resolves.
  // Patched on the instance: the Prisma runtime may define $transaction as an
  // own property.
  private patchTransactionForCommitHooks(): void {
    const original = this.$transaction.bind(this) as AnyTransaction;
    const patched: AnyTransaction = async (arg, options) => {
      if (typeof arg !== 'function') {
        return original(arg, options);
      }
      const hooks: Array<() => void> = [];
      const result = await this.commitHooks.run(hooks, () =>
        original(arg, options),
      );
      for (const hook of hooks) {
        hook();
      }
      return result;
    };
    this.$transaction = patched as unknown as PrismaClient['$transaction'];
  }
}
