/**
 * The pin glyph (contract §32 session pinning). One inline SVG, no icon font
 * and no emoji, so it inherits `currentColor` and stays crisp on both themes.
 *
 * `filled` marks a *pinned* row; the outline version is the row action that
 * pins it. Both use the same silhouette so the row does not shift when toggled.
 */
export function PinIcon({ filled = false, size = 14 }: { filled?: boolean; size?: number }) {
  return (
    <svg
      className="pin-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={filled ? 0 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  );
}
