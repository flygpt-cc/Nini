/**
 * 唯一的「生成」入口 —— 而且只有 `media.generate` 在时才有。
 *
 * 位缺席时渲染的是**原因**（「未配置生成器」），不是一个看起来能按的灰按钮，
 * 更不是转圈。位在时真实地发一次请求，并且只在请求进行中才显示「生成中…」。
 */

import { useState } from 'react';

import { t } from '../lib/i18n';
import { generateBlockReason, type MediaCapabilities } from '../lib/media';
import type { GenerateResult } from '../lib/mediaRuntime';

export interface MediaGenerateRowProps {
  caps: MediaCapabilities;
  onGenerate(): Promise<GenerateResult>;
}

export function MediaGenerateRow({ caps, onGenerate }: MediaGenerateRowProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (generateBlockReason(caps)) {
    return (
      <p className="media-generator-missing" data-media-generate="blocked">
        {t('media.generator.missing')}
      </p>
    );
  }
  return (
    <div className="media-generate-row">
      <button
        type="button"
        className="btn media-generate"
        data-media-generate="1"
        aria-busy={busy || undefined}
        disabled={busy}
        onClick={() => {
          if (busy) return;
          setBusy(true);
          setError(null);
          void onGenerate()
            .then((result) => {
              if (!result.ok) setError(t('media.generate.failed'));
            })
            .finally(() => setBusy(false));
        }}
      >
        {busy ? t('media.generate.busy') : t('media.generate')}
      </button>
      {error ? (
        <span className="media-generate-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
