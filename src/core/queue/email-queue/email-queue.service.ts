import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { EmailJob } from '../../aws-ses/email-job.type';
import { EMAIL_QUEUE } from './email-queue.constant';

@Injectable()
export class EmailQueueService {
  logger = new Logger(EmailQueueService.name);

  constructor(@InjectQueue(EMAIL_QUEUE) private readonly queue: Queue<EmailJob>) {}

  /**
   * `retries` (optional): how many more times BullMQ retries a job the mail server rejected, with exponential
   * backoff from 30 s. Without it a job is tried once (the queue default).
   */
  async addEmailJob(payload: EmailJob, options: { retries?: number } = {}): Promise<void> {
    const job = await this.queue.add(
      'emailJob',
      payload,
      options.retries ? { attempts: options.retries + 1, backoff: { type: 'exponential', delay: 30_000 } } : undefined,
    );
    const to = Array.isArray(payload.to) ? `[${payload.to.join(', ')}]` : payload.to;
    this.logger.log(`Queued job ${job.id}: "${payload.subject}" → ${to}`);
  }
}
