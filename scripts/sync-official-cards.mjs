/**
 * Module: @role: CORS制約を受けないNode.js環境から公式サイトへ直接POST検索し、全カードの属性を逆引き補完してdata/cards.jsonを更新する同期スクリプト
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(PROJECT_ROOT, 'data', 'cards.json');
const OFFICIAL_POST_URL = 'https://dcd.aikatsu.com/encore/cardlist/?search=true';
const OFFICIAL_BASE_URL = 'https://dcd.aikatsu.com/encore/cardlist/';
const DISPLAY_ALL = '3';
const CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 15000;

function normalizeSeriesId(rawId) {
  const id = String(rawId || '').trim();
  return id === '629901' ? 'promo' : id;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function buildFormBody(params = {}) {
  const fields = {
    free: '',
    series: '',
    type: '',
    rarity: '',
    category: '',
    brand: '',
    display: DISPLAY_ALL,
    ...params
  };
  return new URLSearchParams(fields).toString();
}

async function postOfficialSearch(params = {}) {
  const res = await fetch(OFFICIAL_POST_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (compatible; AikatsuCatalogSync/1.0)'
    },
    body: buildFormBody(params),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${JSON.stringify(params)}`);
  }
  return res.text();
}

function extractDropdownOptions(html, inputName) {
  const blockRegex = new RegExp(
    `<input[^>]*name="${inputName}"[^>]*>[\\s\\S]*?<ul[^>]*class="dropdown__list"[^>]*>([\\s\\S]*?)<\\/ul>`,
    'i'
  );
  const blockMatch = html.match(blockRegex);
  if (!blockMatch) return [];

  const options = [];
  const seen = new Set();
  const optRegex = /data-value="([^"]*)"[^>]*>([^<]+)</g;
  let m;
  while ((m = optRegex.exec(blockMatch[1])) !== null) {
    const value = decodeHtmlEntities(m[1]);
    const label = decodeHtmlEntities(m[2]);
    if (value && label && !seen.has(value)) {
      seen.add(value);
      options.push({ value, label });
    }
  }
  return options;
}

function extractSelectedValue(html, inputName) {
  const re = new RegExp(`<input[^>]*name="${inputName}"[^>]*value="([^"]*)"`, 'i');
  const m = html.match(re);
  return m ? decodeHtmlEntities(m[1]) : '';
}

function resolveUrl(rawPath) {
  if (!rawPath) return '';
  try {
    return new URL(rawPath, OFFICIAL_BASE_URL).href;
  } catch {
    return rawPath;
  }
}

function extractCardsFromHtml(html) {
  const cards = [];
  const seen = new Set();
  const itemRegex = /<li\s+class="([^"]*cardList__item[^"]*)"[^>]*>([\s\S]*?)<\/li>/gi;
  let m;

  while ((m = itemRegex.exec(html)) !== null) {
    const liClass = m[1];
    const body = m[2];
    const modalMatch = body.match(/data-src="#cardModal-([^"]+)"/i);
    const imgMatch = body.match(/class="cardList__img[^"]*"[^>]*data-src="([^"]+)"/i)
      || body.match(/class="cardList__img[^"]*"[^>]*src="([^"]+)"/i);
    const altMatch = body.match(/class="cardList__img[^"]*"[^>]*alt="([^"]+)"/i);

    const rawToken = (modalMatch && modalMatch[1]) || (altMatch && altMatch[1]) || '';
    if (!rawToken) continue;

    const tokenParts = rawToken.match(
      /^([A-Za-z0-9]+-\d+[A-Za-z0-9]*?)(?:_([A-Za-z0-9]+))?(?:_([A-Za-z0-9]+))?$/
    );
    const cardId = tokenParts
      ? tokenParts[3]
        ? `${tokenParts[1]}_${tokenParts[3]}`
        : tokenParts[1]
      : rawToken;
    const rarity = tokenParts && tokenParts[2] ? tokenParts[2].toUpperCase() : 'N';

    if (seen.has(cardId)) continue;
    seen.add(cardId);

    const frontUrl = resolveUrl(imgMatch ? imgMatch[1] : '');
    const backUrl = frontUrl ? frontUrl.replace(/\.webp$/i, '_b.webp') : '';
    const isSideway = /\bsideway\b/i.test(liClass);

    cards.push({ id: cardId, rarity, imageUrl: frontUrl, backImageUrl: backUrl, isSideway });
  }
  return cards;
}

async function loadExistingMetadata() {
  const map = new Map();
  try {
    const raw = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf8'));
    const groups = Array.isArray(raw) ? raw : [raw];
    groups.forEach((g) => {
      (g.cards || []).forEach((c) => {
        if (c && c.id) map.set(c.id.toUpperCase(), c);
      });
    });
  } catch {
    // 既存JSONがない場合は新規生成
  }
  return map;
}

async function main() {
  console.log('公式サイトからカード一覧を取得中...');
  const existingMeta = await loadExistingMetadata();
  const baseHtml = await postOfficialSearch({});

  const seriesOptions = extractDropdownOptions(baseHtml, 'series');
  const filterOptions = {
    type: extractDropdownOptions(baseHtml, 'type'),
    category: extractDropdownOptions(baseHtml, 'category'),
    brand: extractDropdownOptions(baseHtml, 'brand')
  };

  const allCardsMap = new Map();
  const seriesOrder = new Map();

  for (const s of seriesOptions) {
    const normId = normalizeSeriesId(s.value);
    seriesOrder.set(normId, { id: normId, name: s.label, cards: [] });
    const html = await postOfficialSearch({ series: s.value });
    const cards = extractCardsFromHtml(html);
    console.log(`  [${s.label}] ${cards.length}枚取得`);
    for (const c of cards) {
      const prev = existingMeta.get(c.id.toUpperCase()) || {};
      if (!allCardsMap.has(c.id)) {
        allCardsMap.set(c.id, {
          id: c.id,
          number: prev.number || c.id,
          name: prev.name || c.id,
          rarity: c.rarity || prev.rarity || 'N',
          type: prev.type || '',
          category: prev.category || (c.isSideway ? 'アクセサリー' : ''),
          brand: prev.brand || '',
          imageUrl: c.imageUrl || prev.imageUrl || '',
          backImageUrl: c.backImageUrl || prev.backImageUrl || '',
          obtainMethod: prev.obtainMethod || '',
          isSideway: Boolean(c.isSideway || prev.isSideway),
          seriesId: normId,
          seriesName: s.label
        });
      }
    }
  }

  // 取得失敗時に既存のcards.jsonを空配列で上書き破壊しないためのガード
  if (allCardsMap.size === 0) {
    throw new Error('公式サイトからカードを取得できませんでした（0件）。既存ファイルは維持します。');
  }

  const tasks = [];
  for (const field of ['type', 'category', 'brand']) {
    for (const opt of filterOptions[field]) {
      tasks.push({ field, value: opt.value });
    }
  }

  console.log(`属性の逆引き補完を実行中 (${tasks.length}条件)...`);
  let idx = 0;
  const worker = async () => {
    while (idx < tasks.length) {
      const { field, value } = tasks[idx++];
      try {
        const html = await postOfficialSearch({ [field]: value });
        const selected = extractSelectedValue(html, field);
        if (selected !== value) continue;
        const matched = extractCardsFromHtml(html);
        for (const m of matched) {
          const card = allCardsMap.get(m.id);
          if (card) {
            card[field] = value;
            if (field === 'category' && value === 'アクセサリー') {
              card.isSideway = true;
            }
          }
        }
      } catch (err) {
        console.warn(`  補完スキップ (${field}=${value}): ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, () => worker()));

  for (const card of allCardsMap.values()) {
    if (!card.category) card.category = card.isSideway ? 'アクセサリー' : '未分類';
    if (!card.brand) card.brand = 'ノーブランド';
    if (!seriesOrder.has(card.seriesId)) {
      seriesOrder.set(card.seriesId, { id: card.seriesId, name: card.seriesName, cards: [] });
    }
    seriesOrder.get(card.seriesId).cards.push(card);
  }

  const output = Array.from(seriesOrder.values()).filter((g) => g.cards.length > 0);
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`完了: ${allCardsMap.size}枚のカードを ${OUTPUT_PATH} へ保存しました。`);
}

main().catch((err) => {
  console.error('同期に失敗しました:', err);
  process.exit(1);
});
