import clsx from 'clsx';

import { setLang, t } from '../lib/i18n';
import { useLang } from '../lib/useLang';

/**
 * 顶栏语言入口：主题按钮左侧的两段式切换（中文 / English）。
 *
 * - ≥1024px 显示完整词 `中文` / `English`，高度与主题按钮一致（28px）；
 * - <1024px 收缩成 `中` / `EN` 两段，仍保留 44px 触控高度，不挤压模型/状态；
 * - 点击立即 `setLang()`：写 `localStorage['nini.web.lang']` 并把
 *   `<html lang>` 同步成 `zh-CN` / `en`；`useLang()` 订阅让整棵控制台重渲染。
 */
export function LangToggle() {
  const lang = useLang();

  return (
    <div className="lang-picker" role="group" aria-label={t('lang.group')} data-lang={lang}>
      <button
        type="button"
        className={clsx('lang-btn', lang === 'zh' && 'is-active')}
        data-lang-choice="zh"
        aria-pressed={lang === 'zh'}
        aria-label={t('lang.zh')}
        title={t('lang.switchTo', { lang: t('lang.zh') })}
        onClick={() => setLang('zh')}
      >
        <span className="lang-btn-long">中文</span>
        <span className="lang-btn-short" aria-hidden="true">
          中
        </span>
      </button>
      <button
        type="button"
        className={clsx('lang-btn', lang === 'en' && 'is-active')}
        data-lang-choice="en"
        aria-pressed={lang === 'en'}
        aria-label={t('lang.en')}
        title={t('lang.switchTo', { lang: t('lang.en') })}
        onClick={() => setLang('en')}
      >
        <span className="lang-btn-long">English</span>
        <span className="lang-btn-short" aria-hidden="true">
          EN
        </span>
      </button>
    </div>
  );
}
