import type { GeoPoint } from '@coursedock/contracts';

export type LocationFailure = 'denied' | 'unavailable' | 'timeout' | 'unsupported';

/** What to tell the person, by what went wrong; each says what they can do about it. */
export const LOCATION_MESSAGES: Record<LocationFailure, string> = {
  denied: 'Location access is blocked for this site. Allow it in your browser’s site settings, then share your location again.',
  unavailable: 'Your device could not work out where it is. Turn on location services and Wi-Fi, then try again.',
  timeout: 'Finding your location took too long. Try again.',
  unsupported: 'This browser cannot share a location. Open the course site in a current browser.',
};

export class LocationError extends Error {
  constructor(public reason: LocationFailure) {
    super(LOCATION_MESSAGES[reason]);
  }
}

/** A position read a moment ago stands in when a fresh reading fails for a passing reason. */
export const LOCATION_FRESH_MS = 5 * 60 * 1000;

// GeolocationPositionError.code: 1 permission denied, 2 position unavailable, 3 timeout.
const REASONS: Record<number, LocationFailure> = { 1: 'denied', 2: 'unavailable', 3: 'timeout' };

/**
 * One reading of where the device is, asked for now rather than taken from the
 * browser's cache. The browser prompts the first time; afterwards it answers
 * by itself for as long as the person leaves the permission in place.
 */
export function currentPosition(geo: Pick<Geolocation, 'getCurrentPosition'> | undefined = globalThis.navigator?.geolocation, timeoutMs = 20_000): Promise<GeoPoint> {
  return new Promise((resolve, reject) => {
    if (!geo) return reject(new LocationError('unsupported'));
    geo.getCurrentPosition(
      (p) => {
        const { latitude, longitude, accuracy } = p.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return reject(new LocationError('unavailable'));
        resolve({ latitude, longitude, accuracyM: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null });
      },
      (e) => reject(new LocationError(REASONS[e.code] ?? 'unavailable')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    );
  });
}

export type KnownLocation = { point: GeoPoint; at: number };

/**
 * The position to send with a reply: a fresh reading, or the one the person
 * shared a moment ago when the device is slow to answer. A refusal is never
 * papered over with an earlier reading.
 */
export async function positionForReply(known: KnownLocation | undefined, read: () => Promise<GeoPoint> = currentPosition, now = Date.now()): Promise<GeoPoint> {
  try {
    return await read();
  } catch (err) {
    const passing = err instanceof LocationError && (err.reason === 'timeout' || err.reason === 'unavailable');
    if (passing && known && now - known.at <= LOCATION_FRESH_MS) return known.point;
    throw err;
  }
}

/** "35 m", "1.2 km": a distance or an accuracy radius as staff read it. */
export const fmtMetres = (m: number) => (m >= 1000 ? `${Number((m / 1000).toFixed(m >= 10_000 ? 0 : 1))} km` : `${Math.round(m)} m`);
