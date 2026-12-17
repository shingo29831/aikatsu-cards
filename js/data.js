/**
 * Module: @role: カードマスターデータの初期定義、正規化、および裏面画像URL・入手方法の解決を担うデータモジュール
 */
(function (global) {
  'use strict';

  function ensureModule(globalKey, requirePath) {
    if (global[globalKey]) return global[globalKey];
    if (typeof require === 'function') {
      try {
        require(requirePath);
      } catch (_e) {
        // ブラウザ環境ではscriptタグ経由で解決
      }
    }
    return global[globalKey] || {};
  }

  const catalogModule = ensureModule('AikatsuCatalogData', './catalog-data.js');
  const syncModule = ensureModule('AikatsuOfficialSync', './official-sync.js');

  const OFFICIAL_CARDLIST_URL =
    syncModule.OFFICIAL_CARDLIST_URL || 'https://dcd.aikatsu.com/encore/cardlist/?search=true';
  const OFFICIAL_CARDLIST_BASE =
    syncModule.OFFICIAL_CARDLIST_BASE || 'https://dcd.aikatsu.com/encore/cardlist/';
  const LOCAL_CATALOG_PATH = syncModule.LOCAL_CATALOG_PATH || 'data/cards.json';

  /** 公式HTMLの .cardModal__infoTxt から抽出したプロモカード入手方法マップ */
  const PROMO_OBTAIN_MAP = catalogModule.PROMO_OBTAIN_MAP || {};

  /**
   * 初期マスターデータ（file:// 直開き時でも動作するようフォールバックとして保持）
   */
  const DEFAULT_MASTER_DATA = catalogModule.DEFAULT_MASTER_DATA || { id: 'promo', name: 'プロモーションカード', cards: [] };

  /**
   * ネットワーク・ローカルJSON双方が取得不可の場合でも全シリーズを復元できる内蔵カタログデータ
   */
  const FALLBACK_CATALOG_DATA = catalogModule.FALLBACK_CATALOG_DATA || [];

  /**
   * 表面のimageUrlから裏面画像URL (_b.webp) を導出する
   * @param {string} frontUrl
   * @returns {string}
   */
  function deriveBackImageUrl(frontUrl) {
    if (!frontUrl) return '';
    if (/_b\.webp$/i.test(frontUrl)) return frontUrl;
    return frontUrl.replace(/\.webp$/i, '_b.webp');
  }

  /**
   * 単一シリーズオブジェクトまたは複数シリーズ配列を正規化し、フラットなカード一覧とシリーズ一覧を返す
   * @param {Object|Array} rawData
   * @returns {{ seriesList: Array<{id: string, name: string}>, cards: Array<Object>, rawStructure: Object|Array }}
   */
  function normalizeCardData(rawData) {
    if (!rawData) {
      throw new Error('カードデータが空です。');
    }

    let datasets = [];
    if (Array.isArray(rawData)) {
      if (rawData.length > 0 && rawData[0] && Array.isArray(rawData[0].cards)) {
        datasets = rawData;
      } else {
        datasets = [{ id: 'custom', name: '追加カード', cards: rawData }];
      }
    } else if (typeof rawData === 'object' && Array.isArray(rawData.cards)) {
      datasets = [rawData];
    } else {
      throw new Error('カード図鑑データの形式が正しくありません。正しいカード一覧ファイルを指定してください。');
    }

    const seriesMap = new Map();
    const cards = [];
    const seenCardIds = new Set();

    datasets.forEach((seriesObj, idx) => {
      const defaultSeriesId = String(seriesObj.id || `series_${idx + 1}`);
      const defaultSeriesName = String(seriesObj.name || defaultSeriesId);

      (seriesObj.cards || []).forEach((card) => {
        if (!card || !card.id) return;
        const id = String(card.id).trim();
        if (seenCardIds.has(id)) return;
        seenCardIds.add(id);

        const inferred = inferSeriesFromNumber(card.number || id);
        const seriesId = String(card.seriesId || seriesObj.id || inferred.seriesId || defaultSeriesId);
        const seriesName = String(card.seriesName || seriesObj.name || inferred.seriesName || defaultSeriesName);

        if (!seriesMap.has(seriesId)) {
          seriesMap.set(seriesId, { id: seriesId, name: seriesName });
        }

        const rarity = String(card.rarity || 'N').trim();
        const category = String(card.category || '').trim();
        const rawImage = String(card.imageUrl || '').trim() || `../images/cardlist/card/${id}_${rarity}.webp`;
        const imageUrl = resolveOfficialUrl(rawImage, OFFICIAL_CARDLIST_BASE);

        cards.push({
          id,
          number: String(card.number || id).trim(),
          name: String(card.name || id).trim(),
          rarity,
          type: String(card.type || '').trim(),
          category,
          brand: String(card.brand || 'ノーブランド').trim(),
          imageUrl,
          backImageUrl: card.backImageUrl
            ? resolveOfficialUrl(String(card.backImageUrl), OFFICIAL_CARDLIST_BASE)
            : deriveBackImageUrl(imageUrl),
          obtainMethod: String(card.obtainMethod || PROMO_OBTAIN_MAP[id.toUpperCase()] || '').trim(),
          isSideway: Boolean(card.isSideway || category === 'アクセサリー'),
          seriesId,
          seriesName
        });
      });
    });

    return {
      seriesList: Array.from(seriesMap.values()),
      cards,
      rawStructure: rawData
    };
  }

  function resolveOfficialUrl(rawPath, baseUrl) {
    if (!rawPath) return '';
    const trimmed = String(rawPath).trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    try {
      return new URL(trimmed, baseUrl || OFFICIAL_CARDLIST_BASE).href;
    } catch (_e) {
      return trimmed;
    }
  }


  function inferSeriesFromNumber(cardNumber, officialSeriesMap) {
    const num = String(cardNumber || '').toUpperCase();
    if (num.startsWith('EP-')) {
      return {
        seriesId: 'promo',
        seriesName: (officialSeriesMap && officialSeriesMap.get('629901')) || 'プロモーションカード'
      };
    }
    const match = num.match(/^E(\d+)-/);
    if (match) {
      const bulletNo = match[1];
      const officialCode = `629${String(bulletNo).padStart(3, '0')}`;
      return {
        seriesId: officialCode,
        seriesName: (officialSeriesMap && officialSeriesMap.get(officialCode)) || `${bulletNo}弾`
      };
    }
    return { seriesId: 'other', seriesName: 'その他' };
  }


  function buildMetadataMap(catalogData) {
    const map = new Map();
    const registerSource = (source) => {
      if (!source) return;
      try {
        const normalized = normalizeCardData(source);
        normalized.cards.forEach((card) => {
          map.set(card.id.toUpperCase(), card);
          if (card.number) {
            map.set(card.number.toUpperCase(), card);
          }
        });
      } catch (_e) {
        // 不正構造のデータソースはスキップ
      }
    };
    registerSource(FALLBACK_CATALOG_DATA);
    registerSource(catalogData);
    return map;
  }


  function getSyncModule() {
    return ensureModule('AikatsuOfficialSync', './official-sync.js');
  }

  function parseOfficialCardListHtml(htmlText, metadataMap, baseUrl, parseOptions) {
    return getSyncModule().parseOfficialCardListHtml(htmlText, metadataMap, baseUrl, parseOptions);
  }

  function fetchTextWithTimeout(url, fetchFn, timeoutMs, fetchInit) {
    return getSyncModule().fetchTextWithTimeout(url, fetchFn, timeoutMs, fetchInit);
  }

  function fetchOfficialHtmlWithFallback(targetUrl, fetchImpl, options) {
    return getSyncModule().fetchOfficialHtmlWithFallback(targetUrl, fetchImpl, options);
  }

  function fetchLocalCatalogJson(fetchImpl) {
    return getSyncModule().fetchLocalCatalogJson(fetchImpl);
  }

  function loadOfficialAndCatalogCards(options) {
    return getSyncModule().loadOfficialAndCatalogCards(options);
  }

  global.AikatsuCardData = {
    DEFAULT_MASTER_DATA,
    FALLBACK_CATALOG_DATA,
    PROMO_OBTAIN_MAP,
    OFFICIAL_CARDLIST_URL,
    OFFICIAL_CARDLIST_BASE,
    LOCAL_CATALOG_PATH,
    deriveBackImageUrl,
    normalizeCardData,
    resolveOfficialUrl,
    inferSeriesFromNumber,
    buildMetadataMap,
    parseOfficialCardListHtml,
    fetchTextWithTimeout,
    fetchOfficialHtmlWithFallback,
    fetchLocalCatalogJson,
    loadOfficialAndCatalogCards
  };
})(typeof window !== 'undefined' ? window : globalThis);
