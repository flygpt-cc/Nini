/**
 * The floating bottom dock: queue strip + banners + the composer card.
 *
 * The whole band is an **overlay** at the bottom of the conversation column
 * (`.composer-dock`, `position: absolute`), not a flex row under the
 * transcript. That is what makes the card read as floating: the messages scroll
 * behind it, the page background shows around its corners, and the card never
 * steals height from the transcript.
 *
 * The price is that three consumers need to know exactly how tall the band is:
 *
 *   - `.chat-scroll` (bottom padding = dock height + 12px, so the last message
 *     and the subagent/background tail rows stop above the card);
 *   - `.scroll-jump` ("回到最新", lifted by the same height so the card never
 *     covers it);
 *   - the phone permission sheet and toasts (pinned above the card).
 *
 * So this component measures itself and publishes `--composer-dock-h` on the
 * document element. `Composer` still publishes `--composer-h` (card + bottom
 * margin) and `ContextBar` publishes `--context-bar-h` (the context row); the
 * two are only a degraded fallback for the frame before this observer runs.
 */

import { useEffect, useRef, type ReactNode } from 'react';

export function ComposerDock({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const publish = () => {
      // The dock is the outer box: its height already includes the card's
      // bottom margin (the card's margin is inside the band, exactly where the
      // page background shows through).
      const height = element.getBoundingClientRect().height;
      document.documentElement.style.setProperty(
        '--composer-dock-h',
        `${Math.ceil(height)}px`,
      );
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    // Banners come and go through state, so height also changes without a
    // resize observer event on `window`; the observer covers it, the listener
    // covers safe-area / breakpoint changes that only touch margins.
    window.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
      document.documentElement.style.removeProperty('--composer-dock-h');
    };
  }, []);

  return (
    <div className="composer-dock" data-composer-dock="1" ref={ref}>
      {children}
    </div>
  );
}
