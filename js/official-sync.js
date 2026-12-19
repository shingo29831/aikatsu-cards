/**
 * Module: @role: 公式サイトからのカードリストHTML取得、DOM解析、およびローカルカタログとの統合ロードを担う通信・解析モジュール
 */
(function (global) {
  'use strict';

  const OFFICIAL_CARDLIST_URL = 'https://dcd.aikatsu.com/encore/cardlist/?search=true&display=3';
  const OFFICIAL_CARDLIST_BASE = 'https://dcd.aikatsu.com/encore/cardlist/';
  const OFFICIAL_SEARCH_POST_URL = 'https://dcd.aikatsu.com/encore/cardlist/?search=true';
  const OFFICIAL_DISPLAY_ALL = '3';
  const LOCAL_CATALOG_PATH = 'data/cards.json';
  const SERIES_CATALOG_PATHS = ['data/cards-series1.json', 'data/cards-promo.json'];

  function getDataHelpers() {
    return global.AikatsuCardData || {};
  }

  function getCatalogConstants() {
    return global.AikatsuCatalogData || getDataHelpers();
  }

  // ローカルカタログの 'promo' IDとの互換性維持のため正規化
  function normalizeOfficialSeriesId(rawSeriesId) {
    const id = String(rawSeriesId || '').trim();
    return id === '629901' ? 'promo' : id;
  }

  function buildOfficialFilterUrl(params, baseUrl) {
    const url = new URL(baseUrl || OFFICIAL_CARDLIST_BASE);
    url.searchParams.set('search', 'true');
    url.searchParams.set('display', OFFICIAL_DISPLAY_ALL);
    Object.entries(params || {}).forEach(([key, val]) => {
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        url.searchParams.set(key, String(val).trim());
      }
    });
    return url.href;
  }

  function buildOfficialSeriesUrl(seriesId, baseUrl) {
    return buildOfficialFilterUrl(seriesId ? { series: seriesId } : {}, baseUrl);
  }

  function buildOfficialSearchFormBody(params) {
    const formValues = {
      free: '',
      series: '',
      type: '',
      rarity: '',
      category: '',
      brand: '',
      display: OFFICIAL_DISPLAY_ALL
    };
    Object.entries(params || {}).forEach(([key, val]) => {
      if (val !== undefined && val !== null) {
        formValues[key] = String(val).trim();
      }
    });
    return new URLSearchParams(formValues).toString();
  }

  // GETパラメータ無視で全件HTMLが返った場合の誤分類を防ぐため選択中フォーム値を検証
  function extractSelectedFilterValueFromHtml(htmlText, fieldName) {
    if (!htmlText || typeof htmlText !== 'string' || !/^[A-Za-z0-9_-]+$/.test(String(fieldName || ''))) {
      return '';
    }
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(htmlText, 'text/html');
      const input = doc.querySelector(
        `input.js-dropdownValue[name="${fieldName}"], input[name="${fieldName}"]`
      );
      return input ? (input.getAttribute('value') || '').trim() : '';
    } catch (_e) {
      return '';
    }
  }

  function extractSelectedSeriesIdFromHtml(htmlText) {
    return extractSelectedFilterValueFromHtml(htmlText, 'series');
  }

  /**
   * 公式カードリストHTML文字列を解析してカード一覧・シリーズグループ・ページURL・弾選択肢を抽出する
   * @param {string} htmlText
   * @param {Map<string, Object>} [metadataMap]
   * @param {string} [baseUrl]
   * @param {{ forcedSeries?: { id: string, name: string } }} [parseOptions]
   * @returns {{ seriesGroups: Array<Object>, cards: Array<Object>, pageUrls: Array<string>, seriesOptions: Array<{ id: string, name: string }>, selectedSeriesId: string }}
   */
  function parseOfficialCardListHtml(htmlText, metadataMap, baseUrl, parseOptions = {}) {
    if (!htmlText || typeof htmlText !== 'string') {
      throw new Error('解析対象のHTMLが空です。');
    }

    const helpers = getDataHelpers();
    const catalog = getCatalogConstants();
    const resolveUrl = helpers.resolveOfficialUrl;
    const deriveBack = helpers.deriveBackImageUrl;
    const inferSeries = helpers.inferSeriesFromNumber;
    const promoMap = (catalog && catalog.PROMO_OBTAIN_MAP) || {};

    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlText, 'text/html');
    const metaLookup = metadataMap instanceof Map ? metadataMap : new Map();

    const extractDropdownOptions = (inputName) => {
      const options = [];
      const seen = new Set();
      const inputEl = doc.querySelector(`input[name="${inputName}"]`);
      // inputが.dropdown外にある旧構造にもフォールバック対応
      const container =
        (inputEl && (inputEl.closest('.dropdown') || inputEl.closest('.searchBox'))) ||
        doc.querySelector(`.searchBox--${inputName}`);
      if (!container) return options;
      container.querySelectorAll('.dropdown__option[data-value]').forEach((btn) => {
        const val = (btn.getAttribute('data-value') || '').trim();
        const label = (btn.textContent || '').trim();
        if (val && label && !seen.has(val)) {
          seen.add(val);
          options.push({ value: val, label });
        }
      });
      return options;
    };

    // 公式サイトの全ドロップダウンから弾数・各種絞り込み選択肢を順序付きで取得
    const officialSeriesMap = new Map();
    const seriesOptions = [];
    extractDropdownOptions('series').forEach((opt) => {
      officialSeriesMap.set(opt.value, opt.label);
      seriesOptions.push({ id: opt.value, name: opt.label });
    });

    const filterOptions = {
      type: extractDropdownOptions('type'),
      rarity: extractDropdownOptions('rarity'),
      category: extractDropdownOptions('category'),
      brand: extractDropdownOptions('brand')
    };

    const selectedSeriesInput = doc.querySelector(
      '.searchBox--series input[name="series"], input.js-dropdownValue[name="series"]'
    );
    const selectedSeriesId = selectedSeriesInput
      ? (selectedSeriesInput.getAttribute('value') || '').trim()
      : '';

    // 別ページへの実URLリンクが存在する場合は抽出
    const pageUrls = [];
    doc.querySelectorAll('.pagerCol a[href]').forEach((a) => {
      const href = (a.getAttribute('href') || '').trim();
      if (href && !/^javascript:/i.test(href) && href !== '#') {
        const resolved = resolveUrl(href, baseUrl || OFFICIAL_CARDLIST_BASE);
        if (resolved && !pageUrls.includes(resolved)) {
          pageUrls.push(resolved);
        }
      }
    });

    // display:none が付与された別ページ分も含めて全カード要素を抽出
    const itemEls = doc.querySelectorAll('.cardListBox .cardList__item, li.cardList__item');
    const extractedCards = [];
    const seenIds = new Set();

    itemEls.forEach((li) => {
      const thumbAnchor = li.querySelector('.cardList__thumb, a[data-src]');
      const thumbImg = li.querySelector('.cardList__img, img');
      const modalTargetId = thumbAnchor
        ? (thumbAnchor.getAttribute('data-src') || '').replace(/^#/, '').trim()
        : '';
      const modalEl =
        li.querySelector('.cardModal') ||
        (modalTargetId ? doc.getElementById(modalTargetId) : null);

      const dataSrc = modalTargetId.replace(/^cardModal-/, '').trim();
      const altToken = thumbImg ? (thumbImg.getAttribute('alt') || '').trim() : '';
      const rawFrontSrc =
        (thumbImg &&
          (thumbImg.getAttribute('data-src') ||
            thumbImg.getAttribute('data-lazy') ||
            thumbImg.getAttribute('data-original') ||
            thumbImg.getAttribute('src'))) ||
        '';
      const fileTokenMatch = rawFrontSrc.match(/\/([^\/]+?)\.webp$/i);
      const rawToken = dataSrc || altToken || (fileTokenMatch ? fileTokenMatch[1] : '');
      if (!rawToken) return;

      const tokenParts = rawToken.match(
        /^([A-Za-z0-9]+-\d+[A-Za-z0-9]*?)(?:_([A-Za-z0-9]+))?(?:_([A-Za-z0-9]+))?$/
      );
      const cardId = tokenParts
        ? tokenParts[3]
          ? `${tokenParts[1]}_${tokenParts[3]}`
          : tokenParts[1]
        : rawToken;
      const parsedRarity = tokenParts && tokenParts[2] ? tokenParts[2].toUpperCase() : '';

      if (seenIds.has(cardId)) return;
      seenIds.add(cardId);

      const frontModalImg = modalEl
        ? modalEl.querySelector('.cardModal__face--front img')
        : null;
      const backModalImg = modalEl
        ? modalEl.querySelector('.cardModal__face--back img')
        : null;

      const frontUrl = resolveUrl(
        (frontModalImg && (frontModalImg.getAttribute('data-src') || frontModalImg.getAttribute('src'))) || rawFrontSrc,
        baseUrl || OFFICIAL_CARDLIST_BASE
      );
      const backUrl =
        resolveUrl(
          backModalImg && (backModalImg.getAttribute('data-src') || backModalImg.getAttribute('src')),
          baseUrl || OFFICIAL_CARDLIST_BASE
        ) || deriveBack(frontUrl);

      let obtainMethod = '';
      if (modalEl) {
        const infoTxtEl = modalEl.querySelector('.cardModal__infoTxt');
        if (infoTxtEl) {
          const clone = infoTxtEl.cloneNode(true);
          clone.querySelectorAll('br').forEach((br) => br.replaceWith(' / '));
          obtainMethod = (clone.textContent || '').replace(/\s+/g, ' ').trim();
        }
      }

      const isSideway =
        li.classList.contains('sideway') ||
        Boolean(modalEl && modalEl.classList.contains('sideway'));

      const meta = metaLookup.get(cardId.toUpperCase()) || {};
      const forced = parseOptions && parseOptions.forcedSeries;
      const inferred = inferSeries(cardId, officialSeriesMap);
      const resolvedRawSeriesId =
        (forced && forced.id) || selectedSeriesId || meta.seriesId || inferred.seriesId;
      const resolvedSeriesId = normalizeOfficialSeriesId(resolvedRawSeriesId);
      const resolvedSeriesName =
        (forced && forced.name) ||
        (selectedSeriesId && officialSeriesMap.get(selectedSeriesId)) ||
        meta.seriesName ||
        inferred.seriesName;
      const category = meta.category || (isSideway ? 'アクセサリー' : '');

      extractedCards.push({
        id: cardId,
        number: meta.number || cardId,
        name: meta.name || cardId,
        rarity: parsedRarity || meta.rarity || 'N',
        type: meta.type || '',
        category,
        brand: meta.brand || '',
        imageUrl: frontUrl || meta.imageUrl || '',
        backImageUrl: backUrl || meta.backImageUrl || deriveBack(frontUrl || meta.imageUrl || ''),
        obtainMethod: obtainMethod || meta.obtainMethod || promoMap[cardId.toUpperCase()] || '',
        isSideway: Boolean(isSideway || meta.isSideway || category === 'アクセサリー'),
        seriesId: resolvedSeriesId,
        seriesName: resolvedSeriesName
      });
    });

    const groupMap = new Map();
    extractedCards.forEach((card) => {
      if (!groupMap.has(card.seriesId)) {
        groupMap.set(card.seriesId, {
          id: card.seriesId,
          name: card.seriesName,
          cards: []
        });
      }
      groupMap.get(card.seriesId).cards.push(card);
    });

    return {
      seriesGroups: Array.from(groupMap.values()),
      cards: extractedCards,
      pageUrls,
      seriesOptions,
      filterOptions,
      selectedSeriesId
    };
  }

  async function fetchTextWithTimeout(url, fetchFn, timeoutMs = 8000, fetchInit = {}) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchFn(url, {
        cache: 'no-store',
        ...fetchInit,
        signal: controller ? controller.signal : undefined
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.text();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchOfficialHtmlWithFallback(targetUrl, fetchImpl, options = {}) {
    const fetchFn = (fetchImpl || global.fetch).bind(global);
    const fetchInit = options.fetchInit || {};
    const isNonGet = Boolean(fetchInit.method && String(fetchInit.method).toUpperCase() !== 'GET');
    const customProxy = options.corsProxyUrl || global.AIKATSU_CORS_PROXY_URL || '';
    const candidates = [];

    if (customProxy) {
      const sep = customProxy.includes('?') ? '&' : '?';
      candidates.push({
        url: `${customProxy}${sep}url=${encodeURIComponent(targetUrl)}`,
        type: 'raw',
        init: fetchInit
      });
    }
    candidates.push({ url: targetUrl, type: 'raw', init: fetchInit });

    if (!options.skipProxies) {
      if (isNonGet) {
        // POST転送対応のCORSプロキシのみを使用
        candidates.push(
          { url: `https://corsproxy.io/?url=${encodeURIComponent(targetUrl)}`, type: 'raw', init: fetchInit }
        );
      } else {
        candidates.push(
          { url: `https://api.allorigins.win/raw?url=${encodeURIComponent(targetUrl)}`, type: 'raw' },
          { url: `https://api.allorigins.win/get?url=${encodeURIComponent(targetUrl)}`, type: 'allorigins-json' },
          { url: `https://corsproxy.io/?url=${encodeURIComponent(targetUrl)}`, type: 'raw' },
          { url: `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(targetUrl)}`, type: 'raw' }
        );
      }
    }

    for (const candidate of candidates) {
      try {
        const text = await fetchTextWithTimeout(candidate.url, fetchFn, 7500, candidate.init || {});
        const html = candidate.type === 'allorigins-json' ? JSON.parse(text).contents : text;
        if (html && html.includes('cardList')) {
          return html;
        }
      } catch (_e) {
        // 次のフォールバック候補へ移行
      }
    }
    throw new Error('公式サイトからカードリストHTMLを取得できませんでした。');
  }

  async function fetchOfficialFilteredHtml(fieldName, fieldValue, fetchImpl, syncState) {
    const targetVal = String(fieldValue || '').trim();
    if (!syncState || !syncState.preferPost) {
      const filterUrl = buildOfficialFilterUrl(
        targetVal ? { [fieldName]: targetVal } : {},
        OFFICIAL_CARDLIST_BASE
      );
      try {
        const html = await fetchOfficialHtmlWithFallback(filterUrl, fetchImpl);
        const selected = extractSelectedFilterValueFromHtml(html, fieldName);
        if (!targetVal || selected === targetVal) {
          return html;
        }
        // GET条件無視を確認したら以降の絞り込みはPOSTへ直行し無駄な通信を削減
        if (syncState) syncState.preferPost = true;
      } catch (_e) {
        // GET失敗時もPOST送信へフォールバック
      }
    }

    const body = buildOfficialSearchFormBody(targetVal ? { [fieldName]: targetVal } : {});
    return fetchOfficialHtmlWithFallback(OFFICIAL_SEARCH_POST_URL, fetchImpl, {
      fetchInit: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
      }
    });
  }

  async function fetchOfficialSeriesHtml(seriesId, fetchImpl, syncState) {
    return fetchOfficialFilteredHtml('series', seriesId, fetchImpl, syncState);
  }

  async function enrichMissingAttributesFromOfficial(
    allCardsMap,
    filterOptions,
    metadataMap,
    fetchImpl,
    syncState
  ) {
    const ENRICH_CONCURRENCY = 4;
    const fields = ['type', 'category', 'brand'];
    const tasks = [];
    const hasMissingField = (field) =>
      Array.from(allCardsMap.values()).some((card) => !card[field]);

    fields.forEach((field) => {
      if (!hasMissingField(field)) return;
      const opts = (filterOptions && filterOptions[field]) || [];
      opts.forEach((opt) => {
        if (!opt || !opt.value) return;
        tasks.push({ field, value: opt.value });
      });
    });

    if (tasks.length === 0) return;

    const applyMatchedCards = (field, value, cards) => {
      cards.forEach((c) => {
        const target = allCardsMap.get(c.id);
        if (target && !target[field]) {
          target[field] = value;
          if (field === 'category' && value === 'アクセサリー') {
            target.isSideway = true;
          }
        }
      });
    };

    let nextIndex = 0;
    // CORSプロキシのレート制限と接続枯渇を防ぐため同時実行数を制限
    let consecutiveFailures = 0;
    const worker = async () => {
      while (nextIndex < tasks.length) {
        if (consecutiveFailures >= 3) break;
        const { field, value } = tasks[nextIndex++];
        if (!hasMissingField(field)) continue;
        try {
          const html = await fetchOfficialFilteredHtml(field, value, fetchImpl, syncState);
          consecutiveFailures = 0;
          const selected = extractSelectedFilterValueFromHtml(html, field);
          if (selected !== value) continue;
          const parsed = parseOfficialCardListHtml(html, metadataMap, OFFICIAL_CARDLIST_BASE);
          applyMatchedCards(field, value, parsed.cards);

          const filterUrl = buildOfficialFilterUrl({ [field]: value }, OFFICIAL_CARDLIST_BASE);
          const extraUrls = (parsed.pageUrls || []).filter((u) => u !== filterUrl);
          if (extraUrls.length > 0) {
            const extraResults = await Promise.allSettled(
              extraUrls.map((u) => fetchOfficialHtmlWithFallback(u, fetchImpl))
            );
            extraResults.forEach((res, idx) => {
              if (res.status === 'fulfilled' && res.value) {
                const extraParsed = parseOfficialCardListHtml(res.value, metadataMap, extraUrls[idx]);
                applyMatchedCards(field, value, extraParsed.cards);
              }
            });
          }
        } catch (_e) {
          consecutiveFailures += 1;
        }
      }
    };

    const workerCount = Math.min(ENRICH_CONCURRENCY, tasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  async function fetchLocalCatalogJson(fetchImpl) {
    const fetchFn = (fetchImpl || global.fetch).bind(global);
    try {
      const res = await fetchFn(LOCAL_CATALOG_PATH, { cache: 'no-store' });
      if (res && res.ok) {
        return await res.json();
      }
    } catch (_e) {
      // 分割カタログファイルの取得へフォールバック
    }

    try {
      const results = await Promise.all(
        SERIES_CATALOG_PATHS.map(async (path) => {
          const r = await fetchFn(path, { cache: 'no-store' });
          return r && r.ok ? r.json() : null;
        })
      );
      const validSeries = results.filter(Boolean);
      if (validSeries.length > 0) {
        return validSeries;
      }
    } catch (_e) {
      // 内蔵カタログへフォールバック
    }
    return null;
  }

  async function loadOfficialAndCatalogCards(options = {}) {
    const helpers = getDataHelpers();
    const catalog = getCatalogConstants();
    const fallbackData = catalog.FALLBACK_CATALOG_DATA;

    const fetchedCatalog =
      options.existingCatalog || (await fetchLocalCatalogJson(options.fetchImpl));
    const localCatalog = fetchedCatalog || fallbackData;
    const metadataMap = helpers.buildMetadataMap(localCatalog);

    try {
      const firstPageHtml = await fetchOfficialHtmlWithFallback(OFFICIAL_CARDLIST_URL, options.fetchImpl);
      const firstParsed = parseOfficialCardListHtml(firstPageHtml, metadataMap, OFFICIAL_CARDLIST_BASE);

      const allCardsMap = new Map();
      const registerCards = (cards, { preferSeries = false } = {}) => {
        cards.forEach((c) => {
          const existing = allCardsMap.get(c.id);
          if (!existing) {
            allCardsMap.set(c.id, c);
            return;
          }
          // 初回全弾取得で 'other' 扱いされた別シリーズカードを弾別取得結果で確定更新
          if (
            preferSeries &&
            c.seriesId &&
            c.seriesId !== 'other' &&
            (existing.seriesId === 'other' || !existing.seriesId)
          ) {
            existing.seriesId = c.seriesId;
            existing.seriesName = c.seriesName || existing.seriesName;
          }
          if (!existing.obtainMethod && c.obtainMethod) {
            existing.obtainMethod = c.obtainMethod;
          }
        });
      };

      const fetchAndRegisterExtraPages = async (
        pageUrls,
        excludeUrl,
        parseOptions,
        registerOptions
      ) => {
        const extraUrls = (pageUrls || []).filter((u) => u !== excludeUrl);
        if (extraUrls.length === 0) return;
        const pageResults = await Promise.allSettled(
          extraUrls.map((pageUrl) => fetchOfficialHtmlWithFallback(pageUrl, options.fetchImpl))
        );
        pageResults.forEach((res, idx) => {
          if (res.status === 'fulfilled' && res.value) {
            const pageParsed = parseOfficialCardListHtml(
              res.value,
              metadataMap,
              extraUrls[idx],
              parseOptions
            );
            registerCards(pageParsed.cards, registerOptions);
          }
        });
      };

      registerCards(firstParsed.cards);
      await fetchAndRegisterExtraPages(firstParsed.pageUrls, OFFICIAL_CARDLIST_URL);

      const syncState = { preferPost: false };

      // ドロップダウンに列挙された未取得の各弾を自動巡回して統合
      const remainingSeries = (firstParsed.seriesOptions || []).filter(
        (s) => s.id && s.id !== firstParsed.selectedSeriesId
      );
      if (remainingSeries.length > 0) {
        const seriesResults = await Promise.allSettled(
          remainingSeries.map((series) =>
            fetchOfficialSeriesHtml(series.id, options.fetchImpl, syncState)
          )
        );
        const extraPageTasks = [];
        seriesResults.forEach((res, idx) => {
          if (res.status === 'fulfilled' && res.value) {
            const targetSeries = remainingSeries[idx];
            const seriesUrl = buildOfficialSeriesUrl(targetSeries.id, OFFICIAL_CARDLIST_BASE);
            const selected = extractSelectedSeriesIdFromHtml(res.value);
            const isMatchedSeries = selected === String(targetSeries.id);
            const parseOptions = isMatchedSeries ? { forcedSeries: targetSeries } : {};
            const registerOptions = { preferSeries: isMatchedSeries };
            const parsed = parseOfficialCardListHtml(
              res.value,
              metadataMap,
              OFFICIAL_CARDLIST_BASE,
              parseOptions
            );
            registerCards(parsed.cards, registerOptions);
            if (parsed.pageUrls && parsed.pageUrls.length > 0) {
              extraPageTasks.push(
                fetchAndRegisterExtraPages(
                  parsed.pageUrls,
                  seriesUrl,
                  parseOptions,
                  registerOptions
                )
              );
            }
          }
        });
        if (extraPageTasks.length > 0) {
          await Promise.allSettled(extraPageTasks);
        }
      }

      if (allCardsMap.size > 0) {
        // メタデータ未登録カードのタイプ・カテゴリ・ブランドを公式検索結果から逆引き補完
        await enrichMissingAttributesFromOfficial(
          allCardsMap,
          firstParsed.filterOptions,
          metadataMap,
          options.fetchImpl,
          syncState
        );
        allCardsMap.forEach((card) => {
          if (!card.category) card.category = card.isSideway ? 'アクセサリー' : '未分類';
          if (!card.brand) card.brand = 'ノーブランド';
        });

        // 公式ドロップダウン順を優先してグループ化し、未取得弾はローカルカタログで補完
        const grouped = new Map();
        (firstParsed.seriesOptions || []).forEach((s) => {
          const normId = normalizeOfficialSeriesId(s.id);
          if (!grouped.has(normId)) {
            grouped.set(normId, { id: normId, name: s.name, cards: [] });
          }
        });

        Array.from(allCardsMap.values()).forEach((card) => {
          if (!grouped.has(card.seriesId)) {
            grouped.set(card.seriesId, {
              id: card.seriesId,
              name: card.seriesName,
              cards: []
            });
          }
          grouped.get(card.seriesId).cards.push(card);
        });

        if (localCatalog) {
          try {
            const normalizedLocal = helpers.normalizeCardData(localCatalog);
            normalizedLocal.cards.forEach((localCard) => {
              if (!allCardsMap.has(localCard.id)) {
                allCardsMap.set(localCard.id, localCard);
                if (!grouped.has(localCard.seriesId)) {
                  grouped.set(localCard.seriesId, {
                    id: localCard.seriesId,
                    name: localCard.seriesName,
                    cards: []
                  });
                }
                grouped.get(localCard.seriesId).cards.push(localCard);
              }
            });
          } catch (_e) {
            // ローカル補完不可時は公式取得分のみで続行
          }
        }

        // 内蔵カタログのみに存在するシリーズ・カードも取りこぼさず補完
        if (fallbackData && fallbackData !== localCatalog) {
          try {
            const normalizedFallback = helpers.normalizeCardData(fallbackData);
            normalizedFallback.cards.forEach((fbCard) => {
              if (!allCardsMap.has(fbCard.id)) {
                allCardsMap.set(fbCard.id, fbCard);
                if (!grouped.has(fbCard.seriesId)) {
                  grouped.set(fbCard.seriesId, {
                    id: fbCard.seriesId,
                    name: fbCard.seriesName,
                    cards: []
                  });
                }
                grouped.get(fbCard.seriesId).cards.push(fbCard);
              }
            });
          } catch (_e) {
            // 補完失敗時はスキップ
          }
        }

        const nonEmptyGroups = Array.from(grouped.values()).filter((g) => g.cards.length > 0);
        return {
          rawStructure: nonEmptyGroups,
          filterOptions: firstParsed.filterOptions,
          source: 'official'
        };
      }
    } catch (_err) {
      // 公式サイト接続不可時はローカルJSON優先で内蔵カタログを統合フォールバック
    }

    if (localCatalog || fallbackData) {
      const mergedGroups = new Map();
      const seenFallbackIds = new Set();
      const sources =
        localCatalog && fallbackData && localCatalog !== fallbackData
          ? [localCatalog, fallbackData]
          : [localCatalog || fallbackData];
      sources.forEach((src) => {
        if (!src) return;
        try {
          const normalized = helpers.normalizeCardData(src);
          normalized.cards.forEach((card) => {
            if (seenFallbackIds.has(card.id)) return;
            seenFallbackIds.add(card.id);
            if (!mergedGroups.has(card.seriesId)) {
              mergedGroups.set(card.seriesId, {
                id: card.seriesId,
                name: card.seriesName,
                cards: []
              });
            }
            mergedGroups.get(card.seriesId).cards.push(card);
          });
        } catch (_e) {
          // 不正ソースはスキップ
        }
      });
      const mergedList = Array.from(mergedGroups.values());
      if (mergedList.length > 0) {
        return {
          rawStructure: mergedList,
          source: fetchedCatalog ? 'local-json' : 'fallback-master'
        };
      }
    }

    throw new Error('カードデータを読み込めませんでした。');
  }

  global.AikatsuOfficialSync = {
    OFFICIAL_CARDLIST_URL,
    OFFICIAL_CARDLIST_BASE,
    LOCAL_CATALOG_PATH,
    SERIES_CATALOG_PATHS,
    normalizeOfficialSeriesId,
    buildOfficialSeriesUrl,
    parseOfficialCardListHtml,
    fetchTextWithTimeout,
    fetchOfficialHtmlWithFallback,
    fetchOfficialSeriesHtml,
    fetchLocalCatalogJson,
    loadOfficialAndCatalogCards
  };
})(typeof window !== 'undefined' ? window : globalThis);
