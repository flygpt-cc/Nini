/**
 * Landing page template (pure renderer, no I/O).
 *
 * One template renders every locale page from its catalog
 * (`apps/web/i18n/landing/<code>.json`) plus the locale registry
 * (`apps/web/i18n/landing/locales.json`) and the shared inline CSS
 * (`apps/web/i18n/landing/landing.css`). The generator
 * (`apps/web/scripts/build-landing-i18n.mjs`) owns all filesystem work and
 * validation; this module only turns validated data into HTML.
 *
 * Constraints the template must keep (asserted by landing-page.test.mjs and
 * landing-i18n.test.mjs):
 *   - offline self-contained: one inline <style>, no external fonts/images,
 *     the only executable script is the deferred Cloudflare beacon;
 *   - the language switcher lives outside `<nav class="nav-links">` so the
 *     existing landing nav assertions stay intact;
 *   - JSON-LD FAQ is built from the same `faq.items` array as the visible FAQ;
 *   - catalog strings may use `{code}` / `{/code}` for inline <code> and
 *     `{link}` where the template injects the one repo link of that block.
 */

export const SITE_ORIGIN = 'https://nini.flygpt.cc';

const FAQ_DOC_URL = 'https://github.com/flygpt-cc/Nini/blob/main/docs/FAQ.md';
const SECURITY_DOC_URL =
  'https://github.com/flygpt-cc/Nini/blob/main/docs/adr/0002-relay-security.md';
const CONTRACT_DOC_URL = 'https://github.com/flygpt-cc/Nini/blob/main/docs/protocol/contract-v1.md';
const LICENSE_URL = 'https://github.com/flygpt-cc/Nini/blob/main/LICENSE';
const GITHUB_URL = 'https://github.com/flygpt-cc/Nini';

/** HTML-escape text for element content and attribute values. */
export function esc(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Escaped catalog string with `{code}` markup and an optional `{link}` anchor. */
export function inline(value, linkHtml) {
  let out = esc(value).replaceAll('{code}', '<code>').replaceAll('{/code}', '</code>');
  if (linkHtml !== undefined) {
    const marker = '{link}';
    const at = out.indexOf(marker);
    if (at === -1) throw new Error(`catalog string is missing {link}: ${value}`);
    out = out.slice(0, at) + linkHtml + out.slice(at + marker.length);
  }
  return out;
}

const anchor = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;

const jsonLdFor = (catalog, pageUrl) => ({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      '@id': `${pageUrl}#website`,
      url: pageUrl,
      name: 'Nini',
      inLanguage: catalog.jsonLd.inLanguage,
      description: catalog.jsonLd.websiteDescription,
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${pageUrl}#software`,
      name: 'Nini',
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'macOS, iOS, Android',
      url: pageUrl,
      sameAs: [GITHUB_URL],
      license: LICENSE_URL,
      description: catalog.jsonLd.appDescription,
    },
    {
      '@type': 'FAQPage',
      '@id': `${pageUrl}#faq`,
      mainEntity: catalog.faq.items.map((item) => ({
        '@type': 'Question',
        name: item.question,
        acceptedAnswer: { '@type': 'Answer', text: item.answer },
      })),
    },
  ],
});

const langSwitcher = (locale, locales, a11y, indent) => {
  const pad = ' '.repeat(indent);
  const items = locales
    .map((entry) => {
      const current = entry.code === locale.code ? ' aria-current="page"' : '';
      return `${pad}      <li><a href="${esc(entry.path)}" lang="${esc(entry.code)}" hreflang="${esc(entry.code)}"${current}>${esc(entry.name)}</a></li>`;
    })
    .join('\n');
  return `${pad}<div class="lang-switch" role="navigation" aria-label="${esc(a11y.languageSwitch)}">
${pad}  <details>
${pad}    <summary><span class="lang-current">${esc(locale.name)}</span></summary>
${pad}    <ul class="lang-menu">
${items}
${pad}    </ul>
${pad}  </details>
${pad}</div>`;
};

const experienceChips = (chips, tones) =>
  chips
    .map((text, i) => `<span class="chip${tones[i] ? ` ${tones[i]}` : ''}">${esc(text)}</span>`)
    .join('\n                  ');

/**
 * Render one locale page.
 *
 * @param {object} input
 * @param {object} input.locale   entry from locales.json (code, path, dir, ogLocale, name)
 * @param {object} input.catalog  validated catalog for this locale
 * @param {object[]} input.locales all locale entries (for switcher + hreflang)
 * @param {string} input.css      contents of landing.css (inlined verbatim)
 */
export function renderLandingPage({ locale, catalog: c, locales, css }) {
  const pageUrl = `${SITE_ORIGIN}${locale.path}`;
  const llmsHref = locale.path === '/' ? '/llms.txt' : `${locale.path}llms.txt`;
  const faqLink = anchor(FAQ_DOC_URL, 'docs/FAQ.md');
  const securityLink = anchor(SECURITY_DOC_URL, 'docs/adr/0002-relay-security.md');

  const ogAlternates = locales
    .filter((entry) => entry.code !== locale.code)
    .map((entry) => `    <meta property="og:locale:alternate" content="${esc(entry.ogLocale)}" />`)
    .join('\n');

  const hreflangs = locales
    .map(
      (entry) =>
        `    <link rel="alternate" hreflang="${esc(entry.code)}" href="${esc(`${SITE_ORIGIN}${entry.path}`)}" />`,
    )
    .join('\n');

  const jsonLd = JSON.stringify(jsonLdFor(c, pageUrl), null, 2)
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');

  const indentedCss = css
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => (line.length > 0 ? `      ${line}` : line))
    .join('\n');

  const nav = c.nav;
  const hero = c.hero;
  const mock = hero.mock;
  const product = c.product;
  const exp = c.experiences;
  const model = c.model;
  const security = c.security;
  const quick = c.quick;
  const faq = c.faq;
  const footer = c.footer;

  return `<!doctype html>
<html lang="${esc(locale.code)}" dir="${esc(locale.dir)}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="dark" />
    <meta name="theme-color" content="#0B0B10" />
    <title>${esc(c.meta.title)}</title>
    <meta name="description" content="${esc(c.meta.description)}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Nini" />
    <meta property="og:title" content="${esc(c.meta.ogTitle)}" />
    <meta property="og:description" content="${esc(c.meta.ogDescription)}" />
    <meta property="og:url" content="${esc(pageUrl)}" />
    <meta property="og:locale" content="${esc(locale.ogLocale)}" />
${ogAlternates}
    <meta property="og:image" content="${SITE_ORIGIN}/brand/og-image-1200x630.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${esc(c.meta.twitterTitle)}" />
    <meta name="twitter:description" content="${esc(c.meta.twitterDescription)}" />
    <meta name="twitter:image" content="${SITE_ORIGIN}/brand/og-image-1200x630.png" />
    <link rel="icon" href="/brand/favicon-32.png" sizes="32x32" type="image/png" />
    <link rel="apple-touch-icon" href="/brand/apple-touch-icon-180.png" />
    <link rel="manifest" href="/brand/site.webmanifest" />
    <link rel="canonical" href="${esc(pageUrl)}" />
${hreflangs}
    <link rel="alternate" hreflang="x-default" href="${SITE_ORIGIN}/" />
    <link rel="alternate" type="text/plain" href="${esc(llmsHref)}" title="${esc(c.meta.llmsLinkTitle)}" />
    <!-- 结构化数据：给搜索引擎与 AI 助手读的产品事实（由 catalog 生成，FAQ 与可见 FAQ 同源） -->
    <script type="application/ld+json">
${jsonLd}
    </script>
    <style>
${indentedCss}
    </style>
    <!-- Cloudflare Web Analytics（与 /console、/s/<id>、/ios.html 共用同一计数器） -->
    <script
      defer
      src="https://static.cloudflareinsights.com/beacon.min.js"
      data-cf-beacon='{"token": "a90a214e0bc64ffe84a59f7c7497dccf"}'
    ></script>
  </head>
  <body>
    <a class="skip-link" href="#main">${esc(c.a11y.skipToMain)}</a>

    <header class="nav">
      <div class="wrap nav-inner">
        <a class="brand" href="/" aria-label="${esc(c.a11y.home)}">
          <img src="/brand/mark-dark.svg" width="30" height="30" alt="" />
          <span>nini</span>
        </a>
        <nav class="nav-links" aria-label="${esc(c.a11y.mainNav)}">
          <a href="#product">${esc(nav.product)}</a>
          <a href="#experiences">${esc(nav.experiences)}</a>
          <a href="#model">${esc(nav.model)}</a>
          <a href="#security">${esc(nav.security)}</a>
          <a href="#faq">${esc(nav.faq)}</a>
          <a href="#start">${esc(nav.start)}</a>
          <a class="nav-cta" href="/console">${esc(nav.console)}</a>
        </nav>
${langSwitcher(locale, locales, c.a11y, 8)}
      </div>
    </header>

    <main id="main">
      <!-- 1. Hero：一个主承诺 + 一句产品定义 + CTA + 产品视觉 -->
      <section class="hero" id="hero" aria-labelledby="hero-title">
        <div class="wrap hero-grid">
          <div>
            <p class="eyebrow">${esc(hero.eyebrow)}</p>
            <h1 id="hero-title">
              <span class="h1-line">${esc(hero.h1Line1)}</span><span class="h1-line">${esc(hero.h1Line2)}</span>
            </h1>
            <p class="lead">${esc(hero.lead)}</p>
            <div class="actions">
              <a class="btn primary" href="/console">${esc(hero.ctaConsole)}</a>
              <a class="btn" href="/install.sh">${esc(hero.ctaInstall)}</a>
              <a class="btn ghost" href="/console/?mock=1">${esc(hero.ctaMock)}</a>
            </div>
            <ul class="trust" aria-label="${esc(c.a11y.heroTrust)}">
              ${hero.trust.map((item) => `<li>${esc(item)}</li>`).join('\n              ')}
            </ul>
          </div>

          <div class="stage" role="img" aria-label="${esc(c.a11y.heroStage)}">
            <div class="win">
              <div class="win-bar">
                <span class="traffic" aria-hidden="true"><i></i><i></i><i></i></span>
                <span class="win-title">${esc(mock.winTitle)}</span>
                <span class="pill live">${esc(mock.live)}</span>
              </div>
              <div class="win-body">
                <div class="bubble user">
                  <span class="who">${esc(mock.whoUser)}</span>
                  ${esc(mock.userText)}
                </div>
                <div class="bubble">
                  <span class="who">${esc(mock.whoBot)}</span>
                  ${esc(mock.botText)}
                </div>
                <div class="tool-row">
                  <span class="tool-ic" aria-hidden="true">&gt;_</span>
                  <span class="tool-cmd">bash · pnpm -C apps/web test</span>
                  <span class="wait">${esc(mock.waitApproval)}</span>
                </div>
                <div class="progress">
                  <span class="done">${esc(mock.steps[0])}</span>
                  <span class="sep" aria-hidden="true"></span>
                  <span class="done">${esc(mock.steps[1])}</span>
                  <span class="sep" aria-hidden="true"></span>
                  <span class="current">${esc(mock.steps[2])}</span>
                  <span class="sep" aria-hidden="true"></span>
                  <span>${esc(mock.steps[3])}</span>
                </div>
              </div>
            </div>

            <div class="phone">
              <div class="phone-body">
                <div class="phone-head">
                  <span>${esc(mock.phoneHead)}</span>
                  <span class="pill amber">${esc(mock.phonePending)}</span>
                </div>
                <div>
                  <div class="perm-label">${esc(mock.permLabel)}</div>
                  <div class="perm-code">pnpm -C apps/web test</div>
                  <div class="perm-actions">
                    <span class="pbtn primary">${esc(mock.permAllow)}</span>
                    <span class="pbtn">${esc(mock.permAllowTurn)}</span>
                    <span class="pbtn">${esc(mock.permMore)}</span>
                  </div>
                </div>
                <div class="phone-foot">${esc(mock.phoneFoot)}</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 2. 产品定义：一张图讲清楚 Nini 是什么 -->
      <section id="product" aria-labelledby="product-title">
        <div class="wrap">
          <div class="section-head">
            <p class="eyebrow">${esc(product.eyebrow)}</p>
            <h2 id="product-title">${esc(product.title)}</h2>
            <p class="lead">${esc(product.lead)}</p>
          </div>

          <div class="flow" aria-label="${esc(c.a11y.productFlow)}">
            <article class="card flow-card base">
              <p class="flow-kicker">${esc(product.flow.base.kicker)}</p>
              <h3>${esc(product.flow.base.title)}</h3>
              <p>${esc(product.flow.base.body)}</p>
              <div class="flow-chips">
                <span class="chip accent">${esc(product.flow.base.chips[0])}</span>
                <span class="chip">${esc(product.flow.base.chips[1])}</span>
              </div>
            </article>
            <span class="flow-arrow" aria-hidden="true">→</span>
            <article class="card flow-card">
              <p class="flow-kicker">${esc(product.flow.experiences.kicker)}</p>
              <h3>${esc(product.flow.experiences.title)}</h3>
              <p>${esc(product.flow.experiences.body)}</p>
              <div class="flow-chips">
                <span class="chip accent">${esc(product.flow.experiences.chips[0])}</span>
                <span class="chip">${esc(product.flow.experiences.chips[1])}</span>
                <span class="chip">${esc(product.flow.experiences.chips[2])}</span>
              </div>
            </article>
            <span class="flow-arrow" aria-hidden="true">→</span>
            <article class="card flow-card assets">
              <p class="flow-kicker">${esc(product.flow.assets.kicker)}</p>
              <h3>${esc(product.flow.assets.title)}</h3>
              <p>${esc(product.flow.assets.body)}</p>
              <div class="flow-chips">
                <span class="chip green">${esc(product.flow.assets.chips[0])}</span>
                <span class="chip">${esc(product.flow.assets.chips[1])}</span>
                <span class="chip">${esc(product.flow.assets.chips[2])}</span>
              </div>
            </article>
          </div>

          <div class="clients-row" aria-label="${esc(c.a11y.clients)}">
            <p class="clients-label">${esc(product.clientsLabel)}</p>
            <span class="client-tag"><strong>${esc(product.clients[0].name)}</strong><span class="st ok">${esc(product.clients[0].status)}</span></span>
            <span class="client-tag"><strong>${esc(product.clients[1].name)}</strong><span class="st src">${esc(product.clients[1].status)}</span></span>
            <span class="client-tag"><strong>${esc(product.clients[2].name)}</strong><span class="st dev">${esc(product.clients[2].status)}</span></span>
            <span class="client-tag"><strong>${esc(product.clients[3].name)}</strong><span class="st dev">${esc(product.clients[3].status)}</span></span>
            <span class="client-tag"><strong>${esc(product.clients[4].name)}</strong><span class="st dev">${esc(product.clients[4].status)}</span></span>
            <p class="clients-note">${esc(product.clientsNote)}</p>
          </div>
        </div>
      </section>

      <!-- 3. 三大体验场景：对话 / 创作 / 娱乐 -->
      <section class="experiences" id="experiences" aria-labelledby="experiences-title">
        <div class="wrap">
          <div class="section-head">
            <p class="eyebrow">${esc(exp.eyebrow)}</p>
            <h2 id="experiences-title">${esc(exp.title)}</h2>
            <p class="lead">${esc(exp.lead)}</p>
          </div>

          <div class="exp-list">
            <article class="exp">
              <div class="exp-text">
                <div class="exp-meta">
                  <span class="exp-tag">${esc(exp.conversation.tag)}</span>
                  <span class="status ok">${esc(exp.conversation.status)}</span>
                </div>
                <h3>${esc(exp.conversation.title)}</h3>
                <p>${esc(exp.conversation.body)}</p>
                <div class="flow-chips">
                  ${experienceChips(exp.conversation.chips, ['green', 'accent', ''])}
                </div>
              </div>
              <div class="exp-visual">
                <div class="mini-panel" aria-hidden="true">
                  <div class="mini-head">
                    <span class="mini-dot"></span>${esc(exp.conversation.visual.head)}
                  </div>
                  <div class="mini-row">
                    <span class="mini-mono">&gt;_</span>
                    <span class="mini-cmd">${esc(exp.conversation.visual.cmd)}</span>
                    <span class="mini-wait">${esc(exp.conversation.visual.wait)}</span>
                  </div>
                  <div class="mini-actions">
                    <span class="mini-btn primary">${esc(exp.conversation.visual.allow)}</span>
                    <span class="mini-btn">${esc(exp.conversation.visual.allowTurn)}</span>
                    <span class="mini-btn">${esc(exp.conversation.visual.more)}</span>
                  </div>
                  <div class="mini-foot">${esc(exp.conversation.visual.foot)}</div>
                </div>
              </div>
            </article>

            <article class="exp flip">
              <div class="exp-text">
                <div class="exp-meta">
                  <span class="exp-tag">${esc(exp.creation.tag)}</span>
                  <span class="status build">${esc(exp.creation.status)}</span>
                </div>
                <h3>${esc(exp.creation.title)}</h3>
                <p>${esc(exp.creation.body)}</p>
                <div class="flow-chips">
                  ${experienceChips(exp.creation.chips, ['', 'accent', 'amber'])}
                </div>
              </div>
              <div class="exp-visual">
                <div class="mini-panel" aria-hidden="true">
                  <div class="mini-head">
                    <span class="mini-dot accent"></span>${esc(exp.creation.visual.head)}
                  </div>
                  <div class="pipe">
                    <span class="pipe-step">${esc(exp.creation.visual.steps[0])}</span>
                    <span class="arrow">→</span>
                    <span class="pipe-step accent">${esc(exp.creation.visual.steps[1])}</span>
                    <span class="arrow">→</span>
                    <span class="pipe-step">${esc(exp.creation.visual.steps[2])}</span>
                  </div>
                  <div class="mini-foot">${esc(exp.creation.visual.foot)}</div>
                </div>
              </div>
            </article>

            <article class="exp">
              <div class="exp-text">
                <div class="exp-meta">
                  <span class="exp-tag">${esc(exp.entertainment.tag)}</span>
                  <span class="status build">${esc(exp.entertainment.status)}</span>
                </div>
                <h3>${esc(exp.entertainment.title)}</h3>
                <p>${esc(exp.entertainment.body)}</p>
                <div class="flow-chips">
                  ${experienceChips(exp.entertainment.chips, ['green', '', 'accent'])}
                </div>
              </div>
              <div class="exp-visual">
                <div class="mini-panel" aria-hidden="true">
                  <div class="mini-head">
                    <span class="mini-dot"></span>${esc(exp.entertainment.visual.head)}
                  </div>
                  <div class="game-frame">
                    <span class="pill live">${esc(exp.entertainment.visual.pill)}</span>
                    <div class="game-title">${esc(exp.entertainment.visual.gameTitle)}<span>${esc(exp.entertainment.visual.gameSubtitle)}</span></div>
                    <span class="game-foot">${esc(exp.entertainment.visual.gameFoot)}</span>
                  </div>
                  <div class="mini-foot">${esc(exp.entertainment.visual.foot)}</div>
                </div>
              </div>
            </article>
          </div>
        </div>
      </section>

      <!-- 4. 为什么不一样 / 新的互联网模式 -->
      <section class="model" id="model" aria-labelledby="model-title">
        <div class="wrap">
          <div class="section-head">
            <p class="eyebrow">${esc(model.eyebrow)}</p>
            <h2 id="model-title">${esc(model.title)}</h2>
          </div>
          <p class="statement">${esc(model.statement)}</p>
          <div class="model-points">
${model.points
  .map(
    (point) => `            <article class="model-point">
              <span class="model-k">${esc(point.kicker)}</span>
              <h3>${esc(point.title)}</h3>
              <p>${esc(point.body)}</p>
            </article>`,
  )
  .join('\n')}
          </div>
          <p class="model-note">
            <strong>${esc(model.noteStrong)}</strong>${esc(model.noteBody)}
          </p>
        </div>
      </section>

      <!-- 5. 少而可信的保障带 + 折叠边界说明 -->
      <section id="security" aria-labelledby="security-title">
        <div class="wrap">
          <div class="section-head">
            <p class="eyebrow">${esc(security.eyebrow)}</p>
            <h2 id="security-title">${esc(security.title)}</h2>
            <p class="lead">${esc(security.lead)}</p>
          </div>
          <div class="trust-strip">
${security.points
  .map(
    (point) => `            <article class="trust-item">
              <h3><span class="tick" aria-hidden="true">✓</span>${esc(point.title)}</h3>
              <p>${esc(point.body)}</p>
            </article>`,
  )
  .join('\n')}
          </div>

          <details class="bounds">
            <summary>${esc(security.boundsSummary)}</summary>
            <div class="bounds-body">
              <ul class="bounds-list">
${security.bounds.map((item) => `                <li>${esc(item)}</li>`).join('\n')}
              </ul>
            </div>
          </details>
          <p class="security-foot">${inline(security.foot, securityLink)}</p>
        </div>
      </section>

      <!-- 6. 快速开始 -->
      <section class="quick" id="start" aria-labelledby="start-title">
        <div class="wrap">
          <div class="section-head">
            <p class="eyebrow">${esc(quick.eyebrow)}</p>
            <h2 id="start-title">${esc(quick.title)}</h2>
            <p class="lead">${esc(quick.lead)}</p>
          </div>
          <div class="quick-grid">
            <ol class="steps">
${quick.steps
  .map(
    (step, i) => `              <li>
                <span class="step-n">${i + 1}</span>
                <div>
                  <h3>${esc(step.title)}</h3>
                  <p>${inline(step.body)}</p>
                </div>
              </li>`,
  )
  .join('\n')}
            </ol>

            <div>
              <div class="code-card">
                <div class="code-card-head">
                  <span>${esc(quick.codeCard.label)}</span>
                  <span>${esc(quick.codeCard.duration)}</span>
                </div>
                <pre class="codeblock" dir="ltr"><code>${esc(quick.commands)}</code></pre>
              </div>
              <p class="import-note">
                <strong>${esc(quick.importStrong)}</strong>${inline(quick.importBody)}
              </p>
              <div class="actions">
                <a class="btn primary" href="/console">${esc(hero.ctaConsole)}</a>
                <a class="btn ghost" href="/console/?mock=1">${esc(hero.ctaMock)}</a>
                <a class="btn ghost" href="${GITHUB_URL}">${esc(quick.ctaGithub)}</a>
              </div>
              <p class="fine">${esc(quick.fine)}</p>
            </div>
          </div>
        </div>
      </section>
      <!-- 7. 常见问题：与头部 FAQPage 结构化数据逐条对应，便于搜索引擎与 AI 助手直接摘录 -->
      <section id="faq" aria-labelledby="faq-title">
        <div class="wrap">
          <div class="section-head">
            <p class="eyebrow">${esc(faq.eyebrow)}</p>
            <h2 id="faq-title">${esc(faq.title)}</h2>
            <p class="lead">${esc(faq.lead)}</p>
          </div>
          <div class="faq-list">
${faq.items
  .map(
    (item) => `            <details class="faq-item">
              <summary>${esc(item.question)}</summary>
              <div class="faq-answer">
                <p>${esc(item.answer)}</p>
              </div>
            </details>`,
  )
  .join('\n')}
          </div>
          <p class="faq-more">${inline(faq.more, faqLink)}</p>
        </div>
      </section>
    </main>

    <footer>
      <div class="wrap">
        <div class="footer-inner">
          <div class="brand">
            <img src="/brand/mark-dark.svg" width="24" height="24" alt="" />
            <span>nini</span>
          </div>
          <nav class="footer-links" aria-label="${esc(c.a11y.footerLinks)}">
            <a href="/console">${esc(footer.links.console)}</a>
            <a href="/console/?mock=1">${esc(footer.links.mock)}</a>
            <a href="/install.sh">${esc(footer.links.install)}</a>
            <a href="${GITHUB_URL}">${esc(footer.links.github)}</a>
            <a href="${LICENSE_URL}">${esc(footer.links.license)}</a>
            <a href="${SECURITY_DOC_URL}">${esc(footer.links.security)}</a>
            <a href="${CONTRACT_DOC_URL}">${esc(footer.links.protocol)}</a>
          </nav>
        </div>
        <p class="footer-disclaimer">${esc(footer.disclaimer)}</p>
      </div>
    </footer>
  </body>
</html>
`;
}
