import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
} from '@nestjs/common';
import { SkipProtocolGate } from '../common/protocol/skip-protocol-gate.decorator';
import { TasksService } from './tasks.service';

/**
 * The three daily jobs, reachable over HTTP.
 *
 * A container runs them from @nestjs/schedule; a serverless host has no
 * long-lived process to keep a timer in, so a platform scheduler calls these
 * instead. Vercel Cron sends `Authorization: Bearer $CRON_SECRET` when that
 * variable is set, which is the only thing that gets in here.
 */
@Controller('api/tasks')
@SkipProtocolGate()
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  private assertCron(authorization?: string): void {
    const secret = process.env.CRON_SECRET?.trim();
    if (!secret || authorization !== `Bearer ${secret}`) {
      throw new ForbiddenException();
    }
  }

  @Get('cleanup/tokens')
  async cleanupTokens(@Headers('authorization') authorization?: string) {
    this.assertCron(authorization);
    await this.tasks.handleExpiredTokenCleanup();
    return { ran: 'expired-token-cleanup' };
  }

  @Get('cleanup/trash')
  async cleanupTrash(@Headers('authorization') authorization?: string) {
    this.assertCron(authorization);
    await this.tasks.handleTrashCleanup();
    return { ran: 'trash-cleanup' };
  }

  @Get('cleanup/sync')
  async cleanupSync(@Headers('authorization') authorization?: string) {
    this.assertCron(authorization);
    await this.tasks.handleSyncMaintenance();
    return { ran: 'sync-maintenance' };
  }
}
