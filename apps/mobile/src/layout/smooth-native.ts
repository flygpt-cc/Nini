/**
 * 平滑更新的 RN 侧（T754）—— 唯一碰 `LayoutAnimation` 的地方。
 *
 * 依赖里没有 reanimated / gesture-handler，所以用 RN 内置的 `LayoutAnimation`：
 * iOS 旧架构要先打开 `setLayoutAnimationEnabledExperimental`，Android 默认可用。
 * 新架构（Fabric）原生实现 LayoutAnimation，那个开关在其中是文档化 no-op 且调用
 * 会打警告，所以有 Fabric 时直接跳过。
 *
 * `enableSmoothLayout()` 在 app 入口（`index.ts`）调一次；`animateNextLayout()`
 * 由 provider 的 dispatch 在**结构性变化**时（见 `layout/smooth.ts`）调用一次，
 * 下一次布局就按 `easeInEaseOut` 过渡。
 */

import { LayoutAnimation, Platform, UIManager } from 'react-native';

let enabled = false;

export function enableSmoothLayout(): void {
  if (enabled) return;
  enabled = true;
  if (Platform.OS !== 'ios') return; // Android 默认可用
  const fabric = (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager;
  if (fabric != null) return; // 新架构：原生支持，开关是 no-op
  const manager = UIManager as unknown as {
    setLayoutAnimationEnabledExperimental?: (on: boolean) => void;
  };
  if (typeof manager.setLayoutAnimationEnabledExperimental === 'function') {
    manager.setLayoutAnimationEnabledExperimental(true);
  }
}

/** Animate **the next** layout pass (call right before the state update). */
export function animateNextLayout(): void {
  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
}
