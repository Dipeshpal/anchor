import {
  Controller,
  Header,
  MessageEvent,
  NotFoundException,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { SyncEventsService } from './sync-events.service';

@Controller('api/sync')
@UseGuards(AuthGuard)
export class SyncEventsController {
  constructor(private readonly syncEvents: SyncEventsService) {}

  // The JWT is checked at connect and then trusted for the stream's lifetime,
  // bounded by the max stream age.
  @Sse('events')
  @Header('X-Accel-Buffering', 'no')
  events(@CurrentUser('id') userId: string): Observable<MessageEvent> {
    // A function instance cannot hold a stream open: the platform ends it at 60
    // seconds, and the in-process fan-out only works on a single instance.
    // Answering 404 is the contract the client already reads as "this server
    // never pushes", so it falls back to its polling loop instead of hanging.
    if (process.env.VERCEL) {
      throw new NotFoundException('Live sync is not available on this host');
    }
    return this.syncEvents.stream(userId);
  }
}
