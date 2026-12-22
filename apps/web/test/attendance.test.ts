import { describe, it, expect } from 'vitest';
import type { AnnouncementReply } from '@coursedock/contracts';
import { LOCATION_FRESH_MS, LocationError, currentPosition, fmtMetres, positionForReply } from '../src/chat/geolocation.ts';
import { attendanceCsv, mapUrl } from '../src/announcements/format.ts';

type Geo = Parameters<typeof currentPosition>[0];
const answering = (coords: Partial<GeolocationCoordinates>): Geo => ({ getCurrentPosition: (ok) => ok({ coords: coords as GeolocationCoordinates, timestamp: 0 } as GeolocationPosition) });
const failing = (code: number): Geo => ({ getCurrentPosition: (_ok, fail) => fail?.({ code, message: '' } as GeolocationPositionError) });

describe('currentPosition', () => {
  it('reads one position and keeps the accuracy the browser gave', async () => {
    expect(await currentPosition(answering({ latitude: 12.283, longitude: 104.1371, accuracy: 35.4 }))).toEqual({ latitude: 12.283, longitude: 104.1371, accuracyM: 35.4 });
    expect(await currentPosition(answering({ latitude: 0, longitude: 0, accuracy: NaN }))).toEqual({ latitude: 0, longitude: 0, accuracyM: null });
  });

  it('asks for a fresh, precise reading', async () => {
    let asked: PositionOptions | undefined;
    await currentPosition({ getCurrentPosition: (ok, _fail, options) => { asked = options; ok({ coords: { latitude: 1, longitude: 2, accuracy: 3 } } as GeolocationPosition); } }, 5000);
    expect(asked).toEqual({ enableHighAccuracy: true, timeout: 5000, maximumAge: 0 });
  });

  it('names why it failed', async () => {
    await expect(currentPosition(failing(1))).rejects.toMatchObject({ reason: 'denied' });
    await expect(currentPosition(failing(2))).rejects.toMatchObject({ reason: 'unavailable' });
    await expect(currentPosition(failing(3))).rejects.toMatchObject({ reason: 'timeout' });
    await expect(currentPosition(answering({ latitude: NaN, longitude: 1 }))).rejects.toMatchObject({ reason: 'unavailable' });
    // Passing null stands for a browser without the API (undefined would fall back to the real one).
    await expect(currentPosition(null as unknown as Geo)).rejects.toMatchObject({ reason: 'unsupported' });
  });
});

describe('positionForReply', () => {
  const shared = { latitude: 12.283, longitude: 104.1371, accuracyM: 30 };
  const fresh = { latitude: 12.2831, longitude: 104.1372, accuracyM: 12 };
  const now = 1_000_000_000;

  it('prefers a fresh reading over the one shared earlier', async () => {
    expect(await positionForReply({ point: shared, at: now - 1000 }, async () => fresh, now)).toEqual(fresh);
  });

  it('falls back to a recent reading only when the device was slow, never when the student refused', async () => {
    const slow = async () => { throw new LocationError('timeout'); };
    const refused = async () => { throw new LocationError('denied'); };
    expect(await positionForReply({ point: shared, at: now - 60_000 }, slow, now)).toEqual(shared);
    await expect(positionForReply({ point: shared, at: now - LOCATION_FRESH_MS - 1 }, slow, now)).rejects.toMatchObject({ reason: 'timeout' });
    await expect(positionForReply(undefined, slow, now)).rejects.toMatchObject({ reason: 'timeout' });
    await expect(positionForReply({ point: shared, at: now - 1000 }, refused, now)).rejects.toMatchObject({ reason: 'denied' });
  });
});

describe('the staff view', () => {
  const reply = (over: Partial<AnnouncementReply>): AnnouncementReply => ({
    userId: 1, email: 'amy@example.edu', displayName: 'Amy', instituteLabel: 'DEMO', chatId: 9, firstReplyAt: '2026-09-29T02:05:00.000Z', late: null,
    messages: [{ content: 'Present', createdAt: '2026-09-29T02:05:00.000Z' }], checkin: null, ...over,
  });

  it('writes distances the way people say them', () => {
    expect([fmtMetres(34.6), fmtMetres(999), fmtMetres(1240), fmtMetres(12_400)]).toEqual(['35 m', '999 m', '1.2 km', '12 km']);
  });

  it('exports one row per reply, with the check-in when one was taken', () => {
    const csv = attendanceCsv([
      reply({ checkin: { at: '2026-09-29T02:05:00.000Z', latitude: 12.2832, longitude: 104.1373, accuracyM: 35.4, ip: '192.0.2.30', ipCountry: 'HK', distanceM: 30, venue: 'inside' } }),
      reply({ userId: 2, email: 'ta@example.edu', displayName: 'Lee, "TA"', messages: [{ content: 'Room\nis full', createdAt: '2026-09-29T02:06:00.000Z' }] }),
    ]);
    const [header, amy, ta] = csv.split('\r\n');
    expect(header).toBe('Name,Email,Institute,Replied at,Checked in at,Venue,Distance (m),Latitude,Longitude,Accuracy (m),IP address,IP country,Reply');
    expect(amy).toBe('Amy,amy@example.edu,DEMO,2026-09-29T02:05:00.000Z,2026-09-29T02:05:00.000Z,At the venue,30,12.2832,104.1373,35,192.0.2.30,HK,Present');
    expect(ta).toBe('"Lee, ""TA""",ta@example.edu,DEMO,2026-09-29T02:05:00.000Z,,,,,,,,,"Room\nis full"');
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('keeps a student’s words from running as a spreadsheet formula', () => {
    const csv = attendanceCsv([reply({ displayName: '=HYPERLINK("http://x")', messages: [{ content: '+1 here', createdAt: '' }] })]);
    expect(csv.split('\r\n')[1]).toBe('"\'=HYPERLINK(""http://x"")",amy@example.edu,DEMO,2026-09-29T02:05:00.000Z,,,,,,,,,\'+1 here');
  });

  it('links a check-in to its point on the map', () => {
    expect(mapUrl({ latitude: 12.2832, longitude: 104.1373 })).toBe('https://www.openstreetmap.org/?mlat=12.2832&mlon=104.1373#map=18/12.2832/104.1373');
  });
});
