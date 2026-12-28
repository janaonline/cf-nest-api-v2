jest.mock('src/core/utils/portal-urls.util', () => ({
  getPortalUrl: (_config: unknown, path: string) => `https://site.test/fc/${path}`,
}));

import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { EmailQueueService } from 'src/core/queue/email-queue/email-queue.service';
import { EmailTemplate } from 'src/schemas/email-template.schema';
import { CopEmailsService } from './cop-emails.service';
import { COP_DEFAULT_EMAIL_FROM, COP_EMAIL_TEMPLATES } from './cop-registration.constants';

const query = (result: unknown) => {
  const q: Record<string, jest.Mock> = {};
  q.lean = jest.fn(() => q);
  q.exec = jest.fn().mockResolvedValue(result);
  return q;
};

describe('CopEmailsService', () => {
  const templateModel = { exists: jest.fn(), create: jest.fn(), findOne: jest.fn() };
  const emailQueue = { addEmailJob: jest.fn() };
  const job = () => (emailQueue.addEmailJob.mock.calls as [Record<string, string>][])[0][0];
  const config = { get: jest.fn() };
  let service: CopEmailsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        CopEmailsService,
        { provide: getModelToken(EmailTemplate.name), useValue: templateModel },
        { provide: EmailQueueService, useValue: emailQueue },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    service = module.get(CopEmailsService);
    emailQueue.addEmailJob.mockResolvedValue(undefined);
    templateModel.findOne.mockReturnValue(
      query({
        subject: 'Hi {{name}}',
        body: '{{name}}|{{profileLink}}|{{replyDays}}',
      }),
    );
  });

  it('seeds the two templates, signed by Team CityFinance', async () => {
    templateModel.exists.mockResolvedValue(null);

    await service.onModuleInit();

    const seeded = templateModel.create.mock.calls.map(([t]: [{ slug: string; body: string }]) => t);
    expect(seeded.map((t) => t.slug)).toEqual([
      COP_EMAIL_TEMPLATES.COMPLETE_PROFILE,
      COP_EMAIL_TEMPLATES.APPLICATION_RECEIVED,
    ]);
    for (const t of seeded) expect(t.body).toContain('Team CityFinance');
  });

  it('seeds only the templates that are missing, keeping edited rows', async () => {
    templateModel.exists.mockImplementation(({ slug }: { slug: string }) =>
      Promise.resolve(slug === COP_EMAIL_TEMPLATES.COMPLETE_PROFILE ? { _id: 1 } : null),
    );

    await service.onModuleInit();

    const seeded = templateModel.create.mock.calls.map(([t]: [{ slug: string }]) => t.slug);
    expect(seeded).toEqual([COP_EMAIL_TEMPLATES.APPLICATION_RECEIVED]);
  });

  it('does not stop the app when seeding fails', async () => {
    templateModel.exists.mockRejectedValue(new Error('db down'));
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });

  it('email 2 escapes the name and goes from the default sender', async () => {
    await service.sendCompleteProfile('a@b.in', '<Asha>', 'tok');

    expect(job()).toMatchObject({ to: 'a@b.in', from: COP_DEFAULT_EMAIL_FROM, subject: 'Hi &lt;Asha&gt;' });
    expect(templateModel.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ slug: COP_EMAIL_TEMPLATES.COMPLETE_PROFILE, isActive: true }),
    );
  });

  it('email 2 carries the link in the page fragment, from the configured sender', async () => {
    config.get.mockImplementation((k: string) => (k === 'COP_EMAIL_FROM' ? 'cop@site.test' : undefined));

    await service.sendCompleteProfile('a@b.in', 'Asha', 'tok');

    const sent = job();
    expect(sent.from).toBe('cop@site.test');
    expect(emailQueue.addEmailJob).toHaveBeenCalledWith(expect.anything(), { retries: 3 });
    expect(sent.html).toContain('https://site.test/fc/cop-registration#profile=tok');
  });

  it('email 3 says when they will hear back', async () => {
    await service.sendApplicationReceived('a@b.in', 'Asha');
    expect(job().html).toContain('|15');
  });

  it('throws when the template is missing or switched off, so callers can retry', async () => {
    templateModel.findOne.mockReturnValue(query(null));
    await expect(service.sendCompleteProfile('a@b.in', 'Asha', 'tok')).rejects.toThrow(/missing or inactive/);
    expect(emailQueue.addEmailJob).not.toHaveBeenCalled();
  });
});
