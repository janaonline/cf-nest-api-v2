import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { escapeHtml } from 'src/common/utils/html-escape.util';
import { EmailQueueService } from 'src/core/queue/email-queue/email-queue.service';
import { interpolate } from 'src/core/utils/interpolate.util';
import { getPortalUrl } from 'src/core/utils/portal-urls.util';
import { EmailTemplate, EmailTemplateDocument } from 'src/schemas/email-template.schema';
import { COP_DEFAULT_EMAIL_FROM, COP_EMAIL_TEMPLATES, COP_REPLY_DAYS } from './cop-registration.constants';

/** Extra delivery attempts for a CoP email the mail server rejects (30 s, 60 s, 120 s apart). */
const COP_EMAIL_RETRIES = 3;

const p = (text: string) => `<p>${text}</p>`;
const SIGN_OFF = p('Regards,<br />Team CityFinance');

/**
 * Seed wording, from the shared doc "Inputs for CoP Registration Form" (draft email copy). The rows are
 * DB-backed EmailTemplates: seeded only when missing, so later edits made in the database are kept.
 */
const TEMPLATES = [
  {
    slug: COP_EMAIL_TEMPLATES.COMPLETE_PROFILE,
    name: 'CoP: complete your profile',
    subject: 'Complete your Community of Practitioners profile',
    body: [
      p('Dear {{name}},'),
      p(
        'Thank you for registering for the Community of Practitioners. Your mobile number and email address are verified.',
      ),
      p(
        'One step is left: tell us about your work with ULBs. Your Step 1 answers are saved, so you do not need to enter them again.',
      ),
      p('Complete your profile: <a href="{{profileLink}}">{{profileLink}}</a>'),
      p('MoHUA reviews your application only after you complete this step.'),
      SIGN_OFF,
    ].join('\n'),
  },
  {
    slug: COP_EMAIL_TEMPLATES.APPLICATION_RECEIVED,
    name: 'CoP: application received',
    subject: 'CityFinance Community of Practitioners: we’ve received your application',
    body: [
      p('Dear {{name}},'),
      p(
        'Thank you for applying to join the CityFinance Community of Practitioners. We have received your application and it is under consideration.',
      ),
      p('You will hear from us within {{replyDays}} working days. You do not need to do anything until then.'),
      SIGN_OFF,
    ].join('\n'),
  },
];

/**
 * The two Community of Practitioners emails (TS-1625). They keep their numbers from the shared doc, email 2
 * (the "Complete your profile" link) and email 3 (application received); its email 1 was dropped with the
 * experience check.
 */
@Injectable()
export class CopEmailsService implements OnModuleInit {
  private readonly logger = new Logger(CopEmailsService.name);

  constructor(
    @InjectModel(EmailTemplate.name) private readonly templateModel: Model<EmailTemplateDocument>,
    private readonly emailQueue: EmailQueueService,
    private readonly config: ConfigService,
  ) {}

  /** Idempotent: creates each template only if no row has its slug. */
  async onModuleInit(): Promise<void> {
    for (const t of TEMPLATES) {
      try {
        const exists = await this.templateModel.exists({ slug: t.slug });
        if (exists) continue;
        await this.templateModel.create({ ...t, isActive: true });
        this.logger.log(`Email template seeded: ${t.slug}`);
      } catch (err) {
        this.logger.warn(`Could not seed email template ${t.slug}: ${String(err)}`);
      }
    }
  }

  registrationLink(): string {
    return getPortalUrl(this.config, 'cop-registration');
  }

  profileLink(token: string): string {
    // A fragment, so the token is not sent to (or logged by) the web server.
    return `${this.registrationLink()}#profile=${token}`;
  }

  /** Email 2: the link to Step 2. Throws if it could not be queued, so the caller can retry later. */
  async sendCompleteProfile(to: string, name: string, token: string): Promise<void> {
    await this.send(COP_EMAIL_TEMPLATES.COMPLETE_PROFILE, to, {
      name: escapeHtml(name),
      profileLink: this.profileLink(token),
    });
  }

  /** Email 3: Step 2 received. */
  async sendApplicationReceived(to: string, name: string): Promise<void> {
    await this.send(COP_EMAIL_TEMPLATES.APPLICATION_RECEIVED, to, {
      name: escapeHtml(name),
      replyDays: String(COP_REPLY_DAYS),
    });
  }

  private async send(slug: string, to: string, variables: Record<string, string>): Promise<void> {
    const template = await this.templateModel
      .findOne({ slug, isActive: true, isDeleted: { $ne: true } })
      .lean()
      .exec();
    if (!template) throw new Error(`Email template ${slug} is missing or inactive`);
    await this.emailQueue.addEmailJob(
      {
        to,
        from: this.config.get<string>('COP_EMAIL_FROM') || COP_DEFAULT_EMAIL_FROM,
        subject: interpolate(template.subject, variables),
        html: interpolate(template.body, variables),
      },
      // A mail server hiccup after queueing should not lose the link: retried over about 3.5 minutes.
      { retries: COP_EMAIL_RETRIES },
    );
  }
}
