import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PermissionGuard } from 'src/module/auth/permission.guard';
import { ANNOUNCEMENT_LIMITS } from './announcements.constants';
import { AnnouncementsController } from './announcements.controller';
import { AnnouncementsService } from './announcements.service';

describe('POST announcements: upload limits', () => {
  let app: INestApplication<App>;
  const service = { publish: jest.fn() };
  const pdf = Buffer.from('%PDF-1.7');
  const post = () => request(app.getHttpServer()).post('/announcements');

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AnnouncementsController],
      providers: [{ provide: AnnouncementsService, useValue: service }],
    })
      .overrideGuard(PermissionGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  beforeEach(() => service.publish.mockReset().mockResolvedValue({ id: 'a1' }));
  afterAll(() => app.close());

  it('accepts the longest valid form with a PDF', async () => {
    // The most bytes per character: Hindi text sent as \\uXXXX.
    const escaped = (length: number) => '\\u0915'.repeat(length);
    const states = Array(40).fill('5dcf9d7216a06aed41c748dd');
    const data = `{"title":"${escaped(ANNOUNCEMENT_LIMITS.titleMax)}","message":"${escaped(ANNOUNCEMENT_LIMITS.messageChars)}","audience":"STATES","states":${JSON.stringify(states)},"expiryDate":null}`;
    await post().field('data', data).attach('file', pdf, 'note.pdf').expect(201);
    const [sent, file] = service.publish.mock.calls[0] as [string, { size: number }];
    expect(sent).toBe(data);
    expect(file.size).toBe(pdf.length);
  });

  it('accepts a form with no file', async () => {
    await post().field('data', '{}').expect(201);
    expect(service.publish).toHaveBeenCalledTimes(1);
  });

  it('refuses extra fields, an oversized field and a second file', async () => {
    await post().field('data', '{}').field('more', 'x').expect(400);
    await post()
      .field('data', 'x'.repeat(64 * 1024 + 1))
      .expect(400);
    await post().attach('file', pdf, 'a.pdf').attach('file', pdf, 'b.pdf').expect(400);
    expect(service.publish).not.toHaveBeenCalled();
  });

  it('refuses a file over 5 MB', async () => {
    await post()
      .field('data', '{}')
      .attach('file', Buffer.alloc(ANNOUNCEMENT_LIMITS.fileBytes + 1), 'big.pdf')
      .expect(413);
    expect(service.publish).not.toHaveBeenCalled();
  });
});
