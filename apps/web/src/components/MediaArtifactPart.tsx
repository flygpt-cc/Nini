/**
 * 把 store 里的两个值接到 `MediaArtifact`：能力位与字节来源。
 *
 * 单独一层：`MediaArtifact` 只吃 props（SSR 可测），这一层负责
 * 「这个服务能不能预览 / 这个连接有没有字节通道」。
 *
 * 选择器只取原始值（`capabilities` 数组、`mode`、两个 url/token 字符串），
 * 派生对象在渲染里算 —— 每次返回新对象的 selector 会让 zustand 每帧都判不等。
 */

import { memo } from 'react';

import { mediaArtifactOf, mediaCaps } from '../lib/media';
import { mediaOriginFor } from '../lib/mediaRuntime';
import type { FilePart } from '../lib/types';
import { useStore } from '../store/useStore';
import { MediaArtifact } from './MediaArtifact';

export const MediaArtifactPart = memo(function MediaArtifactPart({ part }: { part: FilePart }) {
  const artifact = mediaArtifactOf(part);
  const capabilities = useStore((state) => state.server?.capabilities);
  const mode = useStore((state) => state.mode);
  const uploadBaseUrl = useStore((state) => state.uploadBaseUrl);
  const uploadToken = useStore((state) => state.uploadToken);
  if (!artifact) return null;
  return (
    <MediaArtifact
      artifact={artifact}
      caps={mediaCaps(capabilities)}
      origin={mediaOriginFor({ mode, uploadBaseUrl, uploadToken })}
    />
  );
});
