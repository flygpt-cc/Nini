/**
 * The brand mark. Files: `apps/web/public/brand/mark-dark.svg` and
 * `mark-light.svg` (generated from `docs/brand/`, see BRAND.md §1.2 — the
 * `-dark` ink is for dark backgrounds, `-light` for light ones).
 *
 * Two variants, one hidden by CSS in `src/index.css`:
 *
 *   - The console's theme lives on `<html data-theme>` (`src/lib/theme.ts`), not
 *     on the OS media query — a user who picked light on a dark machine must get
 *     the light ink. `<picture media="(prefers-color-scheme: …)">` would follow
 *     the OS instead, so it is the wrong tool here.
 *   - Doing it in CSS also means no React state, no re-render and no flash when
 *     the theme flips: the browser just paints the other `<img>`.
 *
 * `src` is absolute (`/brand/…`, the same shape as the favicon in `index.html`)
 * so a nested SPA route such as `/s/<session>` still resolves it — a relative
 * `./brand/…` would 404 there.
 *
 * Sizes: `md` is 34px and `sm` is 24px, i.e. exactly the boxes the old inline
 * letter placeholder occupied, so no layout moves. The mark is decorative
 * (`aria-hidden`): every place it appears has its own text next to it — the
 * `Nini` wordmark in the top bar, the `<h1>` on the connect page, the boot
 * status label — so exposing it would only duplicate that name.
 */
import clsx from 'clsx';

export function BrandMark({ size = 'md' }: { size?: 'sm' | 'md' }) {
  return (
    <span className={clsx('brand-mark', size === 'sm' && 'is-sm')} aria-hidden="true">
      <img className="brand-mark-img is-dark" src="/brand/mark-dark.svg" alt="" />
      <img className="brand-mark-img is-light" src="/brand/mark-light.svg" alt="" />
    </span>
  );
}
