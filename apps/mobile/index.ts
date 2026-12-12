// MUST stay the first import: the SDK's E2E handshake (contract v1.3 §17) draws
// X25519 keys from `crypto.getRandomValues`, and React Native/Hermes has no
// WebCrypto of its own. This polyfill has to install before any module that may
// reach for it.
import 'react-native-get-random-values';

import { registerRootComponent } from 'expo';
import { TurboModuleRegistry } from 'react-native';

import App from './App';
import { enableSmoothLayout } from './src/layout/smooth-native';

/**
 * Does the native CSPRNG module the polyfill wraps actually exist?
 * `true` / `false` when we can tell, `null` when the runtime gives us no way to
 * check (tests) — in which case we leave the polyfill alone.
 */
function hasNativeRandomValues(): boolean | null {
  const registry = TurboModuleRegistry as unknown as {
    get?(name: string): unknown;
    getEnforcing?(name: string): unknown;
  };
  try {
    if (typeof registry?.get === 'function' && registry.get('RNGetRandomValues') != null) {
      return true;
    }
    if (typeof registry?.getEnforcing === 'function') {
      registry.getEnforcing('RNGetRandomValues');
      return true;
    }
    return null;
  } catch {
    return false;
  }
}

// Fail closed. `react-native-get-random-values` silently falls back to
// Math.random() when its native module is missing (Expo Go, unlinked builds), and
// a predictable E2E key is worse than not connecting at all. Replace the fallback
// with a throwing function so the failure is loud and the SDK's message wins.
if (hasNativeRandomValues() === false) {
  const source = (
    globalThis as {
      crypto?: { getRandomValues?: (array: ArrayBufferView) => ArrayBufferView };
    }
  ).crypto;
  if (source && typeof source.getRandomValues === 'function') {
    source.getRandomValues = function missingNativeModule(): never {
      throw new Error(
        'RNGetRandomValues 原生模块缺失：relay 的端到端加密需要它，请用 dev build 运行（Expo Go 不支持）',
      );
    };
  }
  console.error(
    '[nini] 缺少 RNGetRandomValues 原生模块：E2E 加密不可用（已禁用 Math.random 回退），请用 dev build',
  );
}

// T754: 原地更新的布局过渡（iOS 旧架构要先打开那个开关，Android 默认可用）。
// 必须在第一帧之前调一次，provider 的 dispatch 之后才会真的触发动画。
enableSmoothLayout();
registerRootComponent(App);
