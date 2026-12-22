import clsx from 'clsx';

/**
 * The course mark, carried over from v1: a one-dimensional manifold with three
 * points on it (accent) and two off-manifold points (alt magenta). With
 * `animate`, the curve draws itself and the points settle one by one — the
 * "latent space" moment used on the login page and the empty thread.
 * Styles live in index.css under `.brand-mark` / `.latent-hero`.
 */
export function BrandMark({ size = 22, animate = false, className }: { size?: number; animate?: boolean; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden
      className={clsx('brand-mark', animate && 'latent-hero', className)}
    >
      <path className="mark-curve" d="M2.5 17C8 3 14 21 21.5 5" />
      <circle className="mark-pt" cx="2.5" cy="17" r="1.8" />
      <circle className="mark-pt" cx="11.3" cy="11.8" r="1.8" />
      <circle className="mark-pt" cx="21.5" cy="5" r="1.8" />
      <circle className="mark-pt alt" cx="7" cy="6.5" r="1.5" />
      <circle className="mark-pt alt" cx="17" cy="17.5" r="1.5" />
    </svg>
  );
}

/** The wordmark next to the mark: use the accent for Dock. */
export function BrandWordmark({ className }: { className?: string }) {
  return (
    <span className={clsx('brand-wordmark', className)}>
      Course<em>Dock</em>
    </span>
  );
}
