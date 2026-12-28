import { CopProfileLinkCron } from './cop-profile-link.cron';
import { CopRegistrationService } from './cop-registration.service';

describe('CopProfileLinkCron', () => {
  const service = { sendOverdueProfileLinks: jest.fn() };
  let cron: CopProfileLinkCron;

  beforeEach(() => {
    jest.clearAllMocks();
    cron = new CopProfileLinkCron(service as unknown as CopRegistrationService);
  });

  it('sends the overdue links', async () => {
    service.sendOverdueProfileLinks.mockResolvedValue(2);
    await cron.sendOverdueLinks();
    expect(service.sendOverdueProfileLinks).toHaveBeenCalledTimes(1);
  });

  it('does not start a second run while one is going', async () => {
    let finish!: (n: number) => void;
    service.sendOverdueProfileLinks.mockReturnValue(new Promise<number>((r) => (finish = r)));

    const first = cron.sendOverdueLinks();
    await cron.sendOverdueLinks();
    expect(service.sendOverdueProfileLinks).toHaveBeenCalledTimes(1);

    finish(0);
    await first;
    service.sendOverdueProfileLinks.mockResolvedValue(0);
    await cron.sendOverdueLinks();
    expect(service.sendOverdueProfileLinks).toHaveBeenCalledTimes(2);
  });

  it('never throws, so the schedule keeps running', async () => {
    service.sendOverdueProfileLinks.mockRejectedValue(new Error('db down'));
    await expect(cron.sendOverdueLinks()).resolves.toBeUndefined();
  });
});
