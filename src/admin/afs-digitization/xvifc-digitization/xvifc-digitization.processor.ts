import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { XVIFC_AFS_DIGITIZATION_QUEUE } from 'src/core/constants/queues';
import { XviFcDigitizationJobData } from './xvifc-digitization.constants';
import { XviFcDigitizationQueueService } from './xvifc-digitization-queue.service';

const DEFAULT_CONCURRENCY = 3;

// Each job holds a slot while FastAPI works, and FastAPI runs its background tasks with no concurrency limit of
// its own, so this caps the parallel 16th FC digitization jobs. XVIFC_AFS_DIGITIZATION_CONCURRENCY overrides it.
@Processor(XVIFC_AFS_DIGITIZATION_QUEUE, { concurrency: DEFAULT_CONCURRENCY })
export class XviFcDigitizationProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(XviFcDigitizationProcessor.name);

  constructor(
    private readonly queueService: XviFcDigitizationQueueService,
    private readonly config: ConfigService,
  ) {
    super();
  }

  // Runs after every module is initialised, so the BullMQ worker is guaranteed to exist
  onApplicationBootstrap(): void {
    const concurrency = Number(this.config.get('XVIFC_AFS_DIGITIZATION_CONCURRENCY'));
    this.worker.concurrency = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : DEFAULT_CONCURRENCY;
    this.logger.log(`16th FC digitization worker: concurrency ${this.worker.concurrency}`);
  }

  async process(job: Job<XviFcDigitizationJobData>): Promise<void> {
    await this.queueService.handleJob(job);
    this.logger.log(`16th FC digitization job ${job.id} completed`);
  }
}
