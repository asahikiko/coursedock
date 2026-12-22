import type { AttendanceCheckin, GeoPoint } from '@coursedock/contracts';
import type { AttendanceSettings, CheckinRow } from '../db/announcements.ts';

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (degrees: number) => (degrees * Math.PI) / 180;

/** Great-circle distance in metres (haversine); over a campus the error is far below any browser's accuracy. */
export function distanceMetres(a: Pick<GeoPoint, 'latitude' | 'longitude'>, b: Pick<GeoPoint, 'latitude' | 'longitude'>): number {
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * A check-in against the venue. `inside` means the reported point is within
 * the radius; `uncertain` that it is outside but its accuracy circle reaches
 * in, which is what a laptop placed by Wi-Fi often reports from the right
 * room; `outside` that even the accuracy circle stays out. Nothing is refused
 * on this: staff read it next to the reply.
 */
export function venueVerdict(settings: AttendanceSettings, point: GeoPoint): Pick<AttendanceCheckin, 'distanceM' | 'venue'> {
  if (!settings.venue) return { distanceM: null, venue: null };
  const distance = distanceMetres(settings.venue, point);
  const venue = distance <= settings.radiusM ? 'inside' : distance - (point.accuracyM ?? 0) <= settings.radiusM ? 'uncertain' : 'outside';
  return { distanceM: Math.round(distance), venue };
}

export function checkinJson(settings: AttendanceSettings, row: CheckinRow): AttendanceCheckin {
  const point = { latitude: row.latitude, longitude: row.longitude, accuracyM: row.accuracy_m };
  return { at: row.created_at, ...point, ip: row.ip, ipCountry: row.ip_country, ...venueVerdict(settings, point) };
}
