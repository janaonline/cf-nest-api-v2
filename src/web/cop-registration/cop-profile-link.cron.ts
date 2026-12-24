import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CopRegistrationService } from './cop-registration.service';

/**
 * The one-hour rule (TS-1625): every 5 minutes, emails the "Complete your profile" link (email 2) to each
 * practitioner still at Step 1 an hour or more after registering. Safe on several instances at once: each
 * send is claimed atomically, so a person gets email 2 once, whichever instance (or "Do this later") wins.
 */
@Injectable()
export class CopProfileLinkCron {
  private readonly logger = new Logger(CopProfileLinkCron.name);
  private running = false;

  constructor(private readonly copRegistrationService: CopRegistrationService) {}

  @Cron('*/5 * * * *')
  async sendOverdueLinks(): Promise<void> {
    if (this.running) return; // a slow run is still going on this instance
    this.running = true;
    try {
      const sent = await this.copRegistrationService.sendOverdueProfileLinks();
      if (sent) this.logger.log(`Sent ${sent} overdue "Complete your profile" email(s)`);
    } catch (err) {
      this.logger.error(`CoP profile-link job failed: ${String(err)}`);
    } finally {
      this.running = false;
    }
  }
}
