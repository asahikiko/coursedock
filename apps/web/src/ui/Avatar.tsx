import { useEffect, useState } from 'react';

/** Device-pixel-aware variant size the server renders (it snaps up to 48/96/192/384). */
export function avatarSrc(url: string, size: number): string {
  const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
  return `${url}&s=${Math.ceil(size * dpr)}`;
}

/**
 * A round avatar: the account's photo when it has one (a small cached WebP
 * variant from /api/avatars, lazily loaded), otherwise initials on a colour
 * derived from the name. A photo that fails to load falls back to initials.
 */
export function Avatar({ name, src, size = 28, className }: { name: string; src?: string | null; size?: number; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((s) => s[0]!.toUpperCase()).join('') || '?';
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  const photo = src && !failed;
  return (
    <span className={`inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full font-semibold text-white ${className ?? ''}`}
      style={{ width: size, height: size, fontSize: size * 0.4, background: `linear-gradient(135deg, hsl(${hue} 55% 52%), hsl(${(hue + 40) % 360} 60% 42%))` }} aria-hidden>
      {photo ? <img src={avatarSrc(src, size)} width={size} height={size} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" onError={() => setFailed(true)} /> : initials}
    </span>
  );
}
