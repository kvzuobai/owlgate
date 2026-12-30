// SEO: per-route static HTML for owlgate.xyz. Run after every edit of app/owlgate/index.html, before deploy.
// 1) patches index.html head (title, canonical, JSON-LD, hidden h1) - idempotent
// 2) writes trade.html, xl.html, pool.html (nginx try_files $uri $uri.html serves them) with their own title/description/canonical/h1
// 3) rewrites sitemap.xml with lastmod
// Usage: node tools/seo-pages.js [--check]
const fs = require('fs'), path = require('path');
const D = path.join(__dirname, '../app/owlgate'), F = n => path.join(D, n);
const SITE = 'https://owlgate.xyz';
const HOME = { path: '/', title: 'OwlGate - TapeOut mining rig market on BNB Chain',
  desc: 'Trade TapeOut (tapeout.net) mining rigs that mine BEM on BNB Chain: live prices, fair price from real sales, one-tap buy, floor sweep.',
  h1: 'TapeOut mining rig market: live prices, fair price from real sales, buy and sweep on BNB Chain' };
const PAGES = {
  trade: { title: 'Buy TapeOut rigs - fair price, one-tap buy and floor sweep | OwlGate',
    desc: 'Buy TapeOut mining rigs on BNB Chain. Each rig shows a fair price from real recent sales of rigs with the same CPU and power.',
    h1: 'Buy TapeOut mining rigs at a fair price' },
  xl: { title: 'TapeOut Rig vouchers on X Layer - buy, list, offers | OwlGate',
    desc: 'Market for TapeOut Rig vouchers on X Layer: buy, list and make offers. Seller pays a 0.75% fee only when an order fills.',
    h1: 'TapeOut Rig voucher market on X Layer' },
  pool: { title: 'TapeOut mining pool stats on-chain - rigs built, mining, BEM/day | OwlGate',
    desc: 'Live on-chain stats of the TapeOut mining pool: TapeOut and Behemoth transistors, rigs built, rigs mining and BEM mined per day.',
    h1: 'TapeOut mining pool stats, live on-chain' },
  zh: { lang: 'zh-Hans', title: 'OwlGate - TapeOut 矿机交易市场（BNB Chain）',
    desc: '在 BNB Chain 上买卖 TapeOut（tapeout.net）BEM 矿机：实时价格，合理价来自同 CPU、同算力矿机的真实成交；一键购买、扫地板。X Layer 上的 TapeOut Rig 券也能交易。',
    h1: 'TapeOut 矿机交易市场：实时价格，按真实成交计算合理价' },
};
// s83 SEO-3/4: visible Q&A above the footer (served HTML, so Google gets real text). Wording = docs.html approved lines only.
const QA = {
  en: ['TapeOut rigs on OwlGate', 'OwlGate is a market for TapeOut (tapeout.net) mining rigs, which mine BEM on BNB Chain.', [
    ['What is the fair price of a TapeOut rig?', 'The median price of recent sales of rigs with the same CPU and the same mining power. OwlGate compares each listing with it.'],
    ['How do I buy a rig?', 'Connect your wallet, pick a rig, check the price and fee in the confirm card, then sign the buy in your own wallet on BNB Chain.'],
    ['What is a TapeOut Rig voucher on X Layer?', 'An ERC-721 on X Layer that stands for one rig locked in the TapeOut Rig Bridge on BNB Chain. The rig keeps mining; its BEM goes to whoever holds the voucher. On OwlGate you can buy, list and make offers on vouchers.']]],
  zh: ['OwlGate 上的 TapeOut 矿机', 'OwlGate 是 TapeOut（tapeout.net）矿机的交易市场，这些矿机在 BNB Chain 上挖 BEM。', [
    ['TapeOut 矿机的合理价是什么？', '相同 CPU、相同算力矿机近期成交的中位价。OwlGate 把每个挂单与它对比。'],
    ['怎么买矿机？', '连接钱包，选择矿机，在确认卡片里查看价格和手续费，然后在你自己的钱包里签名购买（BNB Chain）。'],
    ['X Layer 上的 TapeOut Rig 凭证是什么？', 'X Layer 上的 ERC-721，代表一台锁定在 BNB Chain 上 TapeOut Rig Bridge 中的矿机。矿机继续挖矿，BEM 发给凭证持有人。在 OwlGate 可以购买、挂单和出价。']]] };
const qaHtml = l => { const [h, i, qs] = QA[l]; return `<section id="seoQ" lang="${l === 'zh' ? 'zh-Hans' : 'en'}"><h2>${h}</h2><p>${i}</p>${qs.map(([q, a]) => `<h3>${q}</h3><p>${a}</p>`).join('')}</section>`; };
const QA_CSS = '#seoQ{max-width:1240px;margin:24px auto 0;padding:16px;border-top:1px solid var(--line);color:var(--mut);font-size:13px;line-height:1.55}#seoQ h2{font-size:14px;color:var(--fg);margin:0 0 6px}#seoQ h3{font-size:13px;color:var(--fg);margin:12px 0 2px}#seoQ p{margin:0;max-width:760px}html[lang^=zh] #seoQ[lang=en],html[lang=en] #seoQ[lang^=zh]{display:none}';
const esc = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const one = (s, re, to, what) => { const m = s.match(re); if (!m) throw new Error('SEO FAIL: not found ' + what); return s.replace(re, to); };

let src = fs.readFileSync(F('index.html'), 'utf8');
// --- 1. patch index.html (idempotent)
src = one(src, /<title>[^<]*<\/title>/, `<title>${HOME.title}</title>`, 'title');
if (!src.includes('rel="canonical"')) src = src.replace('</title>', `</title>\n<link rel="canonical" href="${SITE}/">`);
if (!src.includes('application/ld+json')) src = src.replace(/(<link rel="canonical"[^>]*>)/, `$1\n<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"OwlGate","url":"${SITE}/","description":"Market for TapeOut mining rigs on BNB Chain and TapeOut Rig vouchers on X Layer."}</script>`);
if (!src.includes('.vh{')) src = src.replace('</style>', '.vh{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}</style>');
if (!src.includes('id="seoH"')) src = one(src, /<\/header>/, `</header>\n<h1 class="vh" id="seoH">${HOME.h1}</h1>`, 'header');
src = one(src, /<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(HOME.desc)}">`, 'home desc');
src = src.replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${esc(HOME.desc)}">`);
if (!src.includes('#seoQ{')) src = src.replace('</style>', QA_CSS + '</style>');
src = src.includes('<section id="seoQ"') ? src.replace(/<section id="seoQ"[\s\S]*?<\/section>/, qaHtml('en')) : one(src, /<footer>/, qaHtml('en') + '\n<footer>', 'footer');
const HREF = `<link rel="alternate" hreflang="en" href="${SITE}/"><link rel="alternate" hreflang="zh-Hans" href="${SITE}/zh"><link rel="alternate" hreflang="x-default" href="${SITE}/">`;
if (!src.includes('hreflang="zh-Hans"')) src = src.replace(/(<link rel="canonical"[^>]*>)/, `$1\n${HREF}`);
// /zh starts the app in Chinese (Google renders JS, so the indexed /zh page is ZH)
if (!src.includes("location.pathname==='/zh'")) src = one(src, /if\(!LANG\)LANG=\/\^zh\/i\.test\(navigator\.language\)\?'zh':'en';/, m => m + "if(location.pathname==='/zh')LANG='zh';", 'LANG init');
const check = process.argv.includes('--check');
if (!check) fs.writeFileSync(F('index.html'), src);

// --- 2. route pages
for (const [k, p] of Object.entries(PAGES)) {
  let h = src;
  h = one(h, /<title>[^<]*<\/title>/, `<title>${esc(p.title)}</title>`, k + ' title');
  h = one(h, /<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${SITE}/${k}">`, k + ' canonical');
  h = one(h, /<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(p.desc)}">`, k + ' desc');
  h = h.replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${SITE}/${k}">`)
       .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${esc(p.title)}">`)
       .replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${esc(p.desc)}">`)
       .replace(/<script type="application\/ld\+json">[^<]*<\/script>\n?/, '');
  h = one(h, /<h1 class="vh" id="seoH">[^<]*<\/h1>/, `<h1 class="vh" id="seoH">${esc(p.h1)}</h1>`, k + ' h1');
  if (p.lang) { h = one(h, /<html lang="en">/, `<html lang="${p.lang}">`, k + ' html lang'); h = one(h, /<section id="seoQ"[\s\S]*?<\/section>/, qaHtml('zh'), k + ' qa'); }
  else h = h.replace(HREF + '\n', ''); // hreflang only on the EN/ZH home pair
  if (!check) fs.writeFileSync(F(k + '.html'), h); else if (!fs.existsSync(F(k + '.html')) || fs.readFileSync(F(k + '.html'), 'utf8') !== h) { console.error('SEO DRIFT: ' + k + '.html is stale - run node tools/seo-pages.js'); process.exitCode = 1; }
}

// --- 3. sitemap
const day = new Date().toISOString().slice(0, 10);
const urls = ['/', '/zh', '/trade', '/xl', '/pool', '/docs', '/llms.txt'];
const sm = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `<url><loc>${SITE}${u}</loc><lastmod>${day}</lastmod></url>`).join('\n')}\n</urlset>\n`;
if (!check) fs.writeFileSync(F('sitemap.xml'), sm);
console.log('SEO OK', check ? '(check only)' : 'written: index.html, ' + Object.keys(PAGES).map(k => k + '.html').join(', ') + ', sitemap.xml');
