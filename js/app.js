/**
 * アプリケーション コアロジック (app.js)
 *
 * 全24店舗・4列カンバンビューおよび「分析対象」プロファイル管理の統合制御。
 * セキュリティ方針:
 * - innerHTML / outerHTML / eval / new Function は一切使用せず、DOM API と textContent のみで構築
 * - Clickjacking 防御 (フレーム内実行の遮断)
 * - IndexedDB / localStorage 復元データ・URLハッシュ・ユーザー入力に対する厳格な境界検証
 * - 非同期ファイル読込・プロファイル切替競合に対する世代IDガード
 */

(function () {
  'use strict';

  // Clickjacking 対策: 外部サイトの iframe 内での埋め込み実行を遮断
  if (window.top !== window.self) {
    if (document.body) {
      document.body.replaceChildren();
    }
    return;
  }

  const config = window.RadarAppConfig;

  // リソース境界・バリデーション定数
  const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;
  const MAX_PROFILES_COUNT = 50;
  const MAX_PROFILE_NAME_LENGTH = 30;
  const MAX_FILE_NAME_LENGTH = 255;
  const MAX_PERSISTED_ROWS = 3000;
  const MAX_PERSISTED_COLS = 50;
  const MAX_CELL_STRING_LENGTH = 1000;
  const STORAGE_SCHEMA_VERSION = 1;

  // 分析対象の初期設定（デフォルトは「全店」「既存店」の2つ）
  const DEFAULT_PROFILE_NAME = '全店';
  const INITIAL_SEED_PROFILES = Object.freeze(['全店', '既存店']);

  const FORBIDDEN_PROFILE_KEYS = new Set([
    '__proto__',
    'constructor',
    'prototype',
    'tostring',
    'valueof',
    'hasownproperty'
  ]);

  const THEME_STORAGE_KEY = 'radar_chart_theme';
  const VALID_THEMES = Object.freeze(['dark', 'light']);
  const ALLOWED_TOAST_TYPES = Object.freeze(['info', 'error', 'success']);
  const ALLOWED_RESET_TARGETS = Object.freeze(['current', 'all']);

  // アプリケーション状態
  let analysisProfiles = Array.from(INITIAL_SEED_PROFILES);
  let currentProfile = DEFAULT_PROFILE_NAME;
  let currentCsvFileName = '';
  let profileDialogMode = 'add'; // 'add' | 'rename'

  // 非同期競合・二重実行防止管理
  let activeOperationSeq = 0;
  let isSavingProfile = false;
  let isDeletingProfile = false;
  let isResettingData = false;

  /**
   * ASCII制御文字およびBidi制御文字を除去し、最大長で安全にスライスする
   * @param {unknown} raw
   * @param {number} maxLen
   * @returns {string}
   */
  function sanitizePlainText(raw, maxLen) {
    if (raw === null || raw === undefined) return '';
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
      return '';
    }
    const cleaned = String(raw)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '')
      .trim();
    return typeof maxLen === 'number' && maxLen > 0 ? cleaned.slice(0, maxLen) : cleaned;
  }

  /**
   * 分析対象名の厳格なパース・バリデーション ("Parse, Don't Validate")
   * @param {unknown} rawInput
   * @returns {{ ok: true, value: string } | { ok: false, error: string }}
   */
  function parseProfileName(rawInput) {
    if (typeof rawInput !== 'string') {
      return { ok: false, error: '分析対象名を入力してください。' };
    }
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: '分析対象名を入力してください。' };
    }
    if (trimmed.length > MAX_PROFILE_NAME_LENGTH) {
      return { ok: false, error: `分析対象名は${MAX_PROFILE_NAME_LENGTH}文字以内で入力してください。` };
    }
    if (/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069<>"'&]/.test(trimmed)) {
      return { ok: false, error: '使用できない文字や記号（< > " \' & 等）が含まれています。' };
    }
    if (FORBIDDEN_PROFILE_KEYS.has(trimmed.toLowerCase())) {
      return { ok: false, error: 'システム予約語は分析対象名に使用できません。' };
    }
    return { ok: true, value: trimmed };
  }

  /**
   * ストレージ復元データのランタイム構造・境界検証
   * @param {unknown} rawRecord
   * @returns {{ schemaVersion: number, matrix: Array<Array<string|number|boolean>>, fileName: string, savedAt: string } | null}
   */
  function sanitizePersistedState(rawRecord) {
    if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
      return null;
    }

    const fileName = Object.hasOwn(rawRecord, 'fileName')
      ? sanitizePlainText(rawRecord.fileName, MAX_FILE_NAME_LENGTH)
      : '';

    let sourceMatrix = null;
    if (Object.hasOwn(rawRecord, 'matrix') && Array.isArray(rawRecord.matrix)) {
      sourceMatrix = rawRecord.matrix;
    } else if (Object.hasOwn(rawRecord, 'csvText') && typeof rawRecord.csvText === 'string') {
      // 旧形式 (csvText) からの安全な移行パース
      try {
        if (window.SafeCsvParser && typeof window.SafeCsvParser.parse === 'function') {
          sourceMatrix = window.SafeCsvParser.parse(rawRecord.csvText);
        }
      } catch (_e) {
        return null;
      }
    }

    if (!Array.isArray(sourceMatrix) || sourceMatrix.length === 0) {
      return null;
    }

    const rowLimit = Math.min(sourceMatrix.length, MAX_PERSISTED_ROWS);
    const cleanMatrix = [];

    for (let r = 0; r < rowLimit; r++) {
      const row = sourceMatrix[r];
      if (!Array.isArray(row)) continue;
      const colLimit = Math.min(row.length, MAX_PERSISTED_COLS);
      const cleanRow = [];
      for (let c = 0; c < colLimit; c++) {
        const cell = row[c];
        if (cell === null || cell === undefined) {
          cleanRow.push('');
        } else if (typeof cell === 'number') {
          cleanRow.push(Number.isFinite(cell) ? cell : 0);
        } else if (typeof cell === 'boolean') {
          cleanRow.push(cell);
        } else if (typeof cell === 'string') {
          cleanRow.push(sanitizePlainText(cell, MAX_CELL_STRING_LENGTH));
        } else {
          cleanRow.push('');
        }
      }
      if (cleanRow.length > 0) {
        cleanMatrix.push(cleanRow);
      }
    }

    if (cleanMatrix.length === 0) {
      return null;
    }

    const savedAt = (Object.hasOwn(rawRecord, 'savedAt') && typeof rawRecord.savedAt === 'string')
      ? sanitizePlainText(rawRecord.savedAt, 40)
      : new Date().toISOString();

    return {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      matrix: cleanMatrix,
      fileName: fileName,
      savedAt: savedAt
    };
  }

  /**
   * 安全なトーストメッセージの表示
   * @param {string} message
   * @param {'info'|'error'|'success'} [type='info']
   */
  function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const safeType = ALLOWED_TOAST_TYPES.includes(type) ? type : 'info';
    const toast = document.createElement('div');
    toast.className = `toast toast-${safeType}`;
    toast.textContent = sanitizePlainText(message, 200);
    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('toast-fadeout');
      setTimeout(() => {
        if (toast.parentNode) {
          toast.parentNode.removeChild(toast);
        }
      }, 300);
    }, 4000);
  }

  // ==========================================================================
  // ハイブリッド・ストレージマネージャー (IndexedDB + localStorage フォールバック)
  // 分析対象プロファイルごとのデータ完全分離対応
  // ==========================================================================
  const RadarStorage = (function () {
    const DB_NAME = 'RadarChartAppDB';
    const DB_VERSION = 1;
    const STORE_NAME = 'radar_store';
    const PROFILES_META_KEY = '__analysis_profiles_meta__';
    const PROFILE_STATE_PREFIX = 'profile_state::';
    const LEGACY_STATE_KEY = 'csv_state';
    const LS_PREFIX = 'rc_';

    function openDB() {
      return new Promise(function (resolve, reject) {
        if (!window.indexedDB) {
          return reject(new Error('IndexedDB not supported'));
        }
        try {
          const req = indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = function (e) {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME);
            }
          };
          req.onsuccess = function (e) { resolve(e.target.result); };
          req.onerror = function (e) { reject(e.target.error || new Error('IndexedDB open failed')); };
        } catch (err) {
          reject(err);
        }
      });
    }

    function rawGet(key) {
      return openDB().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(key);
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error); };
        });
      }).catch(function () {
        try {
          const raw = localStorage.getItem(LS_PREFIX + key);
          return raw ? JSON.parse(raw) : undefined;
        } catch (_e) {
          return undefined;
        }
      });
    }

    function rawSet(key, val) {
      return openDB().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const req = store.put(val, key);
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { reject(req.error); };
        });
      }).catch(function () {
        try {
          localStorage.setItem(LS_PREFIX + key, JSON.stringify(val));
          return true;
        } catch (_e) {
          return false;
        }
      });
    }

    function rawDelete(key) {
      const idbPromise = openDB().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const req = store.delete(key);
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { reject(req.error); };
        });
      }).catch(function () {
        return false;
      });

      try {
        localStorage.removeItem(LS_PREFIX + key);
      } catch (_e) {
        // localStorage アクセス不可時は無視
      }

      return idbPromise;
    }

    function normalizeProfilesList(rawList) {
      if (!Array.isArray(rawList)) return [];
      const seen = new Set();
      const cleaned = [];
      for (let i = 0; i < rawList.length; i++) {
        if (cleaned.length >= MAX_PROFILES_COUNT) break;
        const parsed = parseProfileName(rawList[i]);
        if (parsed.ok && !seen.has(parsed.value)) {
          seen.add(parsed.value);
          cleaned.push(parsed.value);
        }
      }
      return cleaned;
    }

    function getStateKey(profileName) {
      const parsed = parseProfileName(profileName);
      const safeName = parsed.ok ? parsed.value : DEFAULT_PROFILE_NAME;
      return PROFILE_STATE_PREFIX + safeName;
    }

    async function getProfiles() {
      const stored = await rawGet(PROFILES_META_KEY);
      if (stored === undefined || stored === null) {
        // 初回起動時: デフォルトの「全店」「既存店」をストレージにシード保存
        const initial = Array.from(INITIAL_SEED_PROFILES);
        await rawSet(PROFILES_META_KEY, initial);
        return initial;
      }

      const cleaned = normalizeProfilesList(stored);
      if (cleaned.length === 0) {
        const fallback = Array.from(INITIAL_SEED_PROFILES);
        await rawSet(PROFILES_META_KEY, fallback);
        return fallback;
      }

      if (!Array.isArray(stored) || cleaned.length !== stored.length) {
        await rawSet(PROFILES_META_KEY, cleaned);
      }
      return cleaned;
    }

    async function saveProfiles(profilesList) {
      const cleaned = normalizeProfilesList(profilesList);
      const finalList = cleaned.length > 0 ? cleaned : [DEFAULT_PROFILE_NAME];
      return rawSet(PROFILES_META_KEY, finalList);
    }

    async function loadProfileState(profileName) {
      const stateKey = getStateKey(profileName);
      const record = await rawGet(stateKey);
      const sanitized = sanitizePersistedState(record);
      if (sanitized) {
        return sanitized;
      }

      // 旧バージョン互換: 「全店」プロファイル未保存時に旧 csv_state があれば自動移行
      if (profileName === DEFAULT_PROFILE_NAME) {
        const legacyRecord = await rawGet(LEGACY_STATE_KEY);
        const migrated = sanitizePersistedState(legacyRecord);
        if (migrated) {
          await rawSet(stateKey, migrated);
          await rawDelete(LEGACY_STATE_KEY);
          return migrated;
        }
      }

      return null;
    }

    async function saveProfileState(profileName, matrix, fileName) {
      const stateKey = getStateKey(profileName);
      const dto = sanitizePersistedState({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        matrix: matrix,
        fileName: fileName,
        savedAt: new Date().toISOString()
      });
      if (!dto) return false;
      return rawSet(stateKey, dto);
    }

    async function deleteProfileState(profileName) {
      const stateKey = getStateKey(profileName);
      await rawDelete(stateKey);
      if (profileName === DEFAULT_PROFILE_NAME) {
        await rawDelete(LEGACY_STATE_KEY);
      }
      return true;
    }

    async function clearAllProfilesData() {
      // 1. IndexedDB 内の分析対象一覧メタキー以外をすべて削除
      try {
        const db = await openDB();
        await new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          if (typeof store.getAllKeys === 'function') {
            const req = store.getAllKeys();
            req.onsuccess = function () {
              const keys = req.result || [];
              keys.forEach(function (k) {
                if (k !== PROFILES_META_KEY) {
                  store.delete(k);
                }
              });
            };
          } else if (typeof store.openCursor === 'function') {
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = function (e) {
              const cursor = e.target.result;
              if (cursor) {
                if (cursor.key !== PROFILES_META_KEY) {
                  cursor.delete();
                }
                cursor.continue();
              }
            };
          }
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function (e) { reject(e.target.error || new Error('IndexedDB clear failed')); };
          tx.onabort = function () { reject(new Error('IndexedDB clear aborted')); };
        });
      } catch (_e) {
        // IndexedDB 未使用環境では localStorage 側のみクリーンアップ
      }

      // 2. localStorage フォールバック領域の同期削除（プロファイル一覧とテーマは保護）
      try {
        if (window.localStorage) {
          const keysToRemove = [];
          const protectedMetaKey = LS_PREFIX + PROFILES_META_KEY;
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (
              k &&
              k !== protectedMetaKey &&
              k !== THEME_STORAGE_KEY &&
              k.indexOf(LS_PREFIX) === 0
            ) {
              keysToRemove.push(k);
            }
          }
          keysToRemove.forEach(function (k) {
            localStorage.removeItem(k);
          });
        }
      } catch (_e) {
        // localStorage アクセス不可時は無視
      }

      return true;
    }

    return Object.freeze({
      getProfiles,
      saveProfiles,
      loadProfileState,
      saveProfileState,
      deleteProfileState,
      clearAllProfilesData
    });
  })();

  // ==========================================================================
  // ダッシュボード描画ロジック
  // ==========================================================================

  /**
   * 全店計ダッシュボードセクションのレンダリング
   * @param {Object} totalStoreData
   */
  function renderTotalStoreSection(totalStoreData) {
    const section = document.getElementById('total-store-section');
    if (!section) return;

    section.replaceChildren();

    const theme = config.totalStoreTheme;
    if (!theme || !totalStoreData) return;

    const card = document.createElement('article');
    card.className = 'store-kanban-card total-store-card';
    card.setAttribute('data-store', totalStoreData.storeName);
    card.setAttribute('role', 'region');
    card.style.maxWidth = '800px';
    card.style.width = '100%';

    const cardHeader = document.createElement('div');
    cardHeader.className = 'card-header';
    cardHeader.style.justifyContent = 'center';
    cardHeader.style.borderBottom = '1px solid rgba(255,255,255,0.1)';
    cardHeader.style.paddingBottom = '0.5rem';
    cardHeader.style.marginBottom = '1rem';

    const storeNameEl = document.createElement('h2');
    storeNameEl.className = 'card-store-name';
    storeNameEl.style.fontSize = '1.5rem';
    storeNameEl.textContent = totalStoreData.storeName;

    cardHeader.appendChild(storeNameEl);
    card.appendChild(cardHeader);

    // チャートと表を横並びにするためのラッパー
    const contentWrapper = document.createElement('div');
    contentWrapper.style.display = 'flex';
    contentWrapper.style.flexDirection = 'row';
    contentWrapper.style.justifyContent = 'center';
    contentWrapper.style.alignItems = 'center';
    contentWrapper.style.flexWrap = 'wrap';
    contentWrapper.style.gap = '2rem';
    contentWrapper.style.width = '100%';

    // 1. チャート領域（左側）
    const chartArea = document.createElement('div');
    chartArea.className = 'card-chart-area';
    chartArea.style.flex = '1';
    chartArea.style.minWidth = '300px';
    contentWrapper.appendChild(chartArea);

    new window.StoreRadarChart(chartArea, totalStoreData, config, theme);

    // 2. データ表（テーブル）領域（右側）
    const tableArea = document.createElement('div');
    tableArea.className = 'card-table-area';
    tableArea.style.flex = '1';
    tableArea.style.minWidth = '250px';
    contentWrapper.appendChild(tableArea);

    new window.StoreMetricsTable(tableArea, totalStoreData, config);

    card.appendChild(contentWrapper);
    section.appendChild(card);
  }

  /**
   * 店舗カード（レーダーチャート＋項目別データ表の1セット）を生成する
   * @param {Object} store
   * @param {Object} category
   * @returns {HTMLElement}
   */
  function createStoreCard(store, category) {
    const card = document.createElement('article');
    card.className = 'store-kanban-card';
    card.setAttribute('aria-label', `${store.storeName} 実績カード`);
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');

    // カードヘッダー
    const cardHeader = document.createElement('div');
    cardHeader.className = 'card-header';

    const nameSpan = document.createElement('h2');
    nameSpan.className = 'card-store-name';
    nameSpan.textContent = store.storeName;
    cardHeader.appendChild(nameSpan);

    let subLabel = '';
    if (store.isCategoryTotal) {
      subLabel = store.isCleared ? '店舗計' : `${store.storeCount}店舗平均`;
    } else if (store.code) {
      subLabel = `#${store.code}`;
    }
    if (subLabel) {
      const codeSpan = document.createElement('span');
      codeSpan.className = 'card-store-code';
      codeSpan.textContent = subLabel;
      cardHeader.appendChild(codeSpan);
    }
    card.appendChild(cardHeader);

    // 1. レーダーチャート領域
    const chartArea = document.createElement('div');
    chartArea.className = 'card-chart-area';
    card.appendChild(chartArea);
    new window.StoreRadarChart(chartArea, store, config, category);

    // 2. 項目別データ表領域
    const tableArea = document.createElement('div');
    tableArea.className = 'card-table-area';
    card.appendChild(tableArea);
    new window.StoreMetricsTable(tableArea, store, config);

    // クリック時およびキーボード操作時の拡大モーダル表示
    card.addEventListener('click', () => {
      openStoreModal(store, category);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openStoreModal(store, category);
      }
    });

    return card;
  }

  /**
   * 4列カンバンボードのレンダリング
   * @param {Array} kanbanCategories
   */
  function renderKanbanBoard(kanbanCategories) {
    const board = document.getElementById('kanban-board');
    if (!board) return;

    board.replaceChildren();

    kanbanCategories.forEach((category) => {
      const column = document.createElement('section');
      column.className = 'kanban-column';
      column.setAttribute('data-category', category.id);
      column.setAttribute('aria-label', `${category.name} 列`);

      const colHeader = document.createElement('div');
      colHeader.className = 'kanban-column-header';

      const badge = document.createElement('span');
      badge.className = 'kanban-category-badge';
      badge.style.color = category.badgeColor;
      badge.style.backgroundColor = category.badgeBg;
      badge.textContent = category.name;

      const countBadge = document.createElement('span');
      countBadge.className = 'kanban-count-badge';
      countBadge.textContent = `${category.stores.length}店舗`;

      colHeader.appendChild(badge);
      colHeader.appendChild(countBadge);
      column.appendChild(colHeader);

      const cardsContainer = document.createElement('div');
      cardsContainer.className = 'kanban-cards-container';

      // 列最上部のカテゴリ店舗計カード
      const categoryTotal = window.SafeCsvParser.buildCategoryTotal(category, config);
      const categoryTotalCard = createStoreCard(categoryTotal, category);
      categoryTotalCard.classList.add('category-total-card');
      if (category.badgeBorder) {
        categoryTotalCard.style.setProperty('--category-accent', category.badgeBorder);
      }
      cardsContainer.appendChild(categoryTotalCard);

      // 各店舗カード
      category.stores.forEach((store) => {
        cardsContainer.appendChild(createStoreCard(store, category));
      });

      column.appendChild(cardsContainer);

      // 列最下部のカテゴリ別全店舗数値一覧表
      const summarySection = document.createElement('div');
      summarySection.className = 'kanban-column-summary-section';

      const summaryHeader = document.createElement('div');
      summaryHeader.className = 'column-summary-header';

      const summaryTitle = document.createElement('h3');
      summaryTitle.className = 'column-summary-title';
      summaryTitle.textContent = `${category.name} 数値実績一覧`;

      summaryHeader.appendChild(summaryTitle);
      summarySection.appendChild(summaryHeader);

      const tableWrapper = document.createElement('div');
      tableWrapper.className = 'column-summary-table-wrapper';
      summarySection.appendChild(tableWrapper);

      new window.CategorySummaryTable(tableWrapper, category, config, (clickedStore) => {
        openStoreModal(clickedStore, category);
      });

      column.appendChild(summarySection);
      board.appendChild(column);
    });

    requestAnimationFrame(() => {
      alignCardsContainersHeight();
    });
  }

  /**
   * 各列のカードコンテナ高さを最大列に揃え、下部一覧表開始位置を横一列に整列
   */
  function alignCardsContainersHeight() {
    const containers = Array.from(document.querySelectorAll('.kanban-cards-container'));
    if (containers.length === 0) return;

    containers.forEach((c) => {
      c.style.minHeight = '';
    });

    let maxHeight = 0;
    containers.forEach((c) => {
      if (c.offsetHeight > maxHeight) {
        maxHeight = c.offsetHeight;
      }
    });

    if (maxHeight > 0) {
      containers.forEach((c) => {
        c.style.minHeight = `${maxHeight}px`;
      });
    }
  }

  /**
   * 店舗詳細ポップアップモーダルを開く（拡大表示）
   * @param {Object} store
   * @param {Object} category
   */
  function openStoreModal(store, category) {
    const modalOverlay = document.getElementById('store-modal-overlay');
    const badgeEl = document.getElementById('modal-category-badge');
    const codeEl = document.getElementById('modal-store-code');
    const nameEl = document.getElementById('modal-store-name');
    const chartContainer = document.getElementById('modal-chart-container');
    const tableContainer = document.getElementById('modal-table-container');

    if (!modalOverlay || !badgeEl || !nameEl || !chartContainer || !tableContainer) return;

    badgeEl.textContent = category.name;
    badgeEl.setAttribute('data-category', category.id);
    badgeEl.style.color = category.badgeColor;
    badgeEl.style.backgroundColor = category.badgeBg;
    badgeEl.style.borderColor = category.badgeBorder || category.badgeColor;

    if (codeEl) {
      codeEl.textContent = store.code ? `#${store.code}` : '';
    }
    nameEl.textContent = store.storeName;

    new window.StoreRadarChart(chartContainer, store, config, category, {
      size: 420,
      margin: 64,
      strokeWidth: (config.chartOptions && config.chartOptions.strokeWidth !== undefined)
        ? config.chartOptions.strokeWidth
        : 0.8,
      levels: 5
    });

    new window.StoreMetricsTable(tableContainer, store, config);

    modalOverlay.style.display = 'flex';
    modalOverlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }

  /**
   * 店舗詳細ポップアップモーダルを閉じる
   */
  function closeStoreModal() {
    const modalOverlay = document.getElementById('store-modal-overlay');
    if (!modalOverlay) return;

    modalOverlay.style.display = 'none';
    modalOverlay.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  /**
   * 画面のボード表示のみを初期クリーン状態（数値未読込状態）へリセットする
   * ※ ストレージは変更しない純粋なUIリセット関数
   */
  function resetDashboardViewToEmpty() {
    currentCsvFileName = '';
    closeStoreModal();

    const categories = config.categories || [];
    const clearedCategories = categories.map((cat) => {
      const clearedStores = cat.stores.map((s) => {
        const emptyMetrics = Object.create(null);
        (config.metrics || []).forEach((m) => {
          emptyMetrics[m.key] = null;
          emptyMetrics[m.id] = null;
        });
        return {
          storeName: s.name,
          csvName: s.name,
          code: '',
          dailySales: null,
          metrics: emptyMetrics,
          categoryId: cat.id,
          categoryName: cat.name,
          isCleared: true
        };
      });

      return {
        id: cat.id,
        name: cat.name,
        badgeColor: cat.badgeColor,
        badgeBg: cat.badgeBg,
        badgeBorder: cat.badgeBorder,
        chartColor: cat.chartColor,
        stores: clearedStores
      };
    });

    const emptyTotalMetrics = Object.create(null);
    (config.metrics || []).forEach((m) => {
      emptyTotalMetrics[m.key] = null;
      emptyTotalMetrics[m.id] = null;
    });

    const clearedTotalStore = {
      storeName: '全店計',
      csvName: '全店計',
      code: '',
      metrics: emptyTotalMetrics,
      categoryId: 'total',
      categoryName: '全店計',
      isCleared: true
    };

    window.RadarAppTotalStoreData = clearedTotalStore;
    renderTotalStoreSection(clearedTotalStore);
    renderKanbanBoard(clearedCategories);
    updateLoadedFileName('');
  }

  // ==========================================================================
  // 分析対象プロファイル管理（切り替え・追加・名称変更・削除・データクリア）
  // ==========================================================================

  /**
   * URLハッシュ (#target=... または互換 #store=...) から分析対象名を安全に取得
   * @returns {string|null}
   */
  function getHashProfile() {
    const hash = window.location.hash || '';
    if (hash.length > 200) return null;
    const match = hash.match(/(?:^|[#&])(?:target|store)=([^&]+)/);
    if (!match || !match[1]) return null;
    try {
      const decoded = decodeURIComponent(match[1]);
      const parsed = parseProfileName(decoded);
      return parsed.ok ? parsed.value : null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * 現在の分析対象名をURLハッシュに反映
   * @param {string} profileName
   */
  function setHashProfile(profileName) {
    const parsed = parseProfileName(profileName);
    if (!parsed.ok) return;
    const newHash = '#target=' + encodeURIComponent(parsed.value);
    if (window.location.hash !== newHash) {
      window.history.replaceState(null, '', newHash);
    }
  }

  /**
   * 分析対象セレクトボックスの描画更新
   */
  function renderProfileSelect() {
    const select = document.getElementById('select-analysis-profile');
    if (!select) return;

    select.replaceChildren();

    analysisProfiles.forEach((profileName) => {
      const opt = document.createElement('option');
      opt.value = profileName;
      opt.textContent = profileName;
      if (profileName === currentProfile) {
        opt.selected = true;
      }
      select.appendChild(opt);
    });
  }

  /**
   * 指定された分析対象の保存済みデータをストレージから読み込み描画
   * @param {string} targetProfile
   * @param {number} opSeq 呼び出し時点の世代ID
   * @param {boolean} showRestoreNotice 復元トーストを表示するかどうか
   */
  async function restoreProfileData(targetProfile, opSeq, showRestoreNotice = false) {
    try {
      const savedState = await RadarStorage.loadProfileState(targetProfile);
      // 非同期待機中に別操作（別プロファイル切替・ファイル読込等）が発生していた場合は破棄
      if (opSeq !== activeOperationSeq || targetProfile !== currentProfile) {
        return;
      }

      if (savedState && Array.isArray(savedState.matrix) && savedState.matrix.length > 0) {
        currentCsvFileName = savedState.fileName || '';
        loadAndProcessMatrix(savedState.matrix, currentCsvFileName, true, targetProfile, opSeq);
        if (showRestoreNotice) {
          const label = currentCsvFileName || '保存データ';
          showToast(`分析対象「${targetProfile}」のデータ（${label}）を復元しました。`, 'info');
        }
      } else {
        resetDashboardViewToEmpty();
      }
    } catch (_err) {
      if (opSeq === activeOperationSeq) {
        resetDashboardViewToEmpty();
      }
    }
  }

  /**
   * 分析対象プロファイルの初期化
   */
  async function initProfiles() {
    const opSeq = ++activeOperationSeq;
    try {
      const profiles = await RadarStorage.getProfiles();
      analysisProfiles = (Array.isArray(profiles) && profiles.length > 0)
        ? profiles
        : Array.from(INITIAL_SEED_PROFILES);

      // Allowlist 検証: URLハッシュが登録済み分析対象に含まれる場合のみ選択
      const hashTarget = getHashProfile();
      if (hashTarget && analysisProfiles.includes(hashTarget)) {
        currentProfile = hashTarget;
      } else {
        currentProfile = analysisProfiles[0] || DEFAULT_PROFILE_NAME;
        setHashProfile(currentProfile);
      }

      renderProfileSelect();
      await restoreProfileData(currentProfile, opSeq, true);
    } catch (_e) {
      analysisProfiles = Array.from(INITIAL_SEED_PROFILES);
      currentProfile = DEFAULT_PROFILE_NAME;
      renderProfileSelect();
    }
  }

  /**
   * 分析対象を切り替える
   * @param {string} nextProfile
   * @param {boolean} [announce=true]
   */
  async function switchProfile(nextProfile, announce = true) {
    const parsed = parseProfileName(nextProfile);
    if (!parsed.ok || !analysisProfiles.includes(parsed.value)) {
      renderProfileSelect();
      return;
    }
    if (parsed.value === currentProfile) {
      return;
    }

    const opSeq = ++activeOperationSeq;
    currentProfile = parsed.value;
    setHashProfile(currentProfile);
    renderProfileSelect();

    resetDashboardViewToEmpty();
    await restoreProfileData(currentProfile, opSeq, false);

    if (announce && opSeq === activeOperationSeq) {
      showToast(`分析対象を「${currentProfile}」に切り替えました。`, 'info');
    }
  }

  /**
   * HTML <dialog> を安全に開くヘルパー
   * @param {HTMLDialogElement|HTMLElement|null} dialog
   */
  function showModalDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      dialog.setAttribute('open', '');
    }
  }

  /**
   * HTML <dialog> を安全に閉じるヘルパー
   * @param {HTMLDialogElement|HTMLElement|null} dialog
   */
  function closeModalDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === 'function') {
      if (dialog.open) {
        dialog.close();
      }
    } else {
      dialog.removeAttribute('open');
    }
  }

  /**
   * 分析対象 追加・名称変更ダイアログを開く
   * @param {'add'|'rename'} mode
   */
  function openProfileDialog(mode) {
    profileDialogMode = mode === 'rename' ? 'rename' : 'add';
    const dialog = document.getElementById('profile-dialog');
    const titleEl = document.getElementById('profile-dialog-title');
    const inputEl = document.getElementById('input-profile-name');
    const errorEl = document.getElementById('profile-error-message');

    if (!dialog || !inputEl) return;

    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }

    if (profileDialogMode === 'add') {
      if (titleEl) titleEl.textContent = '新規分析対象を追加';
      inputEl.value = '';
      inputEl.placeholder = '例: 新店、改装店、予算比';
    } else {
      if (titleEl) titleEl.textContent = '分析対象名を変更';
      inputEl.value = currentProfile;
      inputEl.placeholder = '新しい分析対象名を入力';
    }

    showModalDialog(dialog);
    inputEl.focus();
    inputEl.select();
  }

  function closeProfileDialog() {
    if (isSavingProfile) return;
    closeModalDialog(document.getElementById('profile-dialog'));
  }

  function showProfileDialogError(msg) {
    const errorEl = document.getElementById('profile-error-message');
    if (!errorEl) return;
    errorEl.textContent = msg;
    errorEl.classList.remove('hidden');
  }

  /**
   * ダイアログからの分析対象 追加 / 名称変更 保存処理
   */
  async function saveProfileFromDialog() {
    if (isSavingProfile) return;
    const inputEl = document.getElementById('input-profile-name');
    if (!inputEl) return;

    const parsed = parseProfileName(inputEl.value);
    if (!parsed.ok) {
      showProfileDialogError(parsed.error);
      return;
    }

    const newName = parsed.value;

    if (profileDialogMode === 'add') {
      if (analysisProfiles.length >= MAX_PROFILES_COUNT) {
        showProfileDialogError(`分析対象は最大${MAX_PROFILES_COUNT}件まで登録できます。`);
        return;
      }
      if (analysisProfiles.includes(newName)) {
        showProfileDialogError('同名の分析対象が既に存在します。');
        return;
      }

      isSavingProfile = true;
      try {
        ++activeOperationSeq;
        analysisProfiles.push(newName);
        await RadarStorage.saveProfiles(analysisProfiles);

        currentProfile = newName;
        setHashProfile(currentProfile);
        renderProfileSelect();
        resetDashboardViewToEmpty();
      } finally {
        isSavingProfile = false;
      }

      closeProfileDialog();
      showToast(`新規分析対象「${newName}」を追加しました。`, 'success');
    } else {
      const oldName = currentProfile;
      if (newName === oldName) {
        closeProfileDialog();
        return;
      }
      if (analysisProfiles.includes(newName)) {
        showProfileDialogError('同名の分析対象が既に存在します。');
        return;
      }

      isSavingProfile = true;
      try {
        ++activeOperationSeq;
        const existingState = await RadarStorage.loadProfileState(oldName);
        if (existingState) {
          await RadarStorage.saveProfileState(newName, existingState.matrix, existingState.fileName);
        }
        await RadarStorage.deleteProfileState(oldName);

        const idx = analysisProfiles.indexOf(oldName);
        if (idx !== -1) {
          analysisProfiles[idx] = newName;
        } else {
          analysisProfiles.push(newName);
        }
        await RadarStorage.saveProfiles(analysisProfiles);

        currentProfile = newName;
        setHashProfile(currentProfile);
        renderProfileSelect();
      } finally {
        isSavingProfile = false;
      }

      closeProfileDialog();
      showToast(`分析対象名を「${newName}」に変更しました。`, 'success');
    }
  }

  /**
   * 分析対象 削除確認ダイアログを開く
   */
  function openDeleteProfileDialog() {
    if (analysisProfiles.length <= 1) {
      showToast('これ以上分析対象を削除できません（最低1件必要です）。', 'error');
      return;
    }

    const dialog = document.getElementById('delete-confirm-dialog');
    const targetNameEl = document.getElementById('delete-target-profile-name');
    if (!dialog) return;

    if (targetNameEl) {
      targetNameEl.textContent = currentProfile;
    }

    showModalDialog(dialog);
  }

  function closeDeleteProfileDialog() {
    if (isDeletingProfile) return;
    closeModalDialog(document.getElementById('delete-confirm-dialog'));
  }

  /**
   * 現在の分析対象を削除し、先頭の分析対象へ安全に遷移
   */
  async function executeDeleteProfile() {
    if (isDeletingProfile) return;
    if (analysisProfiles.length <= 1) {
      closeDeleteProfileDialog();
      showToast('これ以上分析対象を削除できません（最低1件必要です）。', 'error');
      return;
    }

    isDeletingProfile = true;
    const targetName = currentProfile;
    const opSeq = ++activeOperationSeq;

    try {
      await RadarStorage.deleteProfileState(targetName);
      analysisProfiles = analysisProfiles.filter((p) => p !== targetName);
      if (analysisProfiles.length === 0) {
        analysisProfiles = [DEFAULT_PROFILE_NAME];
      }
      await RadarStorage.saveProfiles(analysisProfiles);

      currentProfile = analysisProfiles[0];
      setHashProfile(currentProfile);
      renderProfileSelect();
    } finally {
      isDeletingProfile = false;
    }

    closeDeleteProfileDialog();
    resetDashboardViewToEmpty();
    await restoreProfileData(currentProfile, opSeq, false);
    showToast(`分析対象「${targetName}」を削除しました。`, 'info');
  }

  // ==========================================================================
  // データクリア確認ダイアログ（現在の分析対象のみ / 全分析対象一括）
  // ==========================================================================

  function getSelectedResetTarget() {
    const dialog = document.getElementById('reset-confirm-dialog');
    if (!dialog) return 'current';
    const checked = dialog.querySelector('input[name="reset-target-option"]:checked');
    if (!checked || typeof checked.value !== 'string') return null;
    return ALLOWED_RESET_TARGETS.includes(checked.value) ? checked.value : null;
  }

  function syncResetDialogSelectionUI() {
    const dialog = document.getElementById('reset-confirm-dialog');
    if (!dialog) return;
    const target = getSelectedResetTarget();
    dialog.querySelectorAll('.reset-option-card').forEach((card) => {
      const radio = card.querySelector('input[name="reset-target-option"]');
      card.classList.toggle('is-selected', Boolean(radio && radio.checked));
    });

    const confirmBtn = document.getElementById('btn-confirm-reset-dialog');
    if (confirmBtn) {
      confirmBtn.textContent = target === 'all'
        ? '全分析対象を一括クリア'
        : `「${currentProfile}」の数値をクリア`;
    }
  }

  function openResetConfirmDialog() {
    if (isResettingData) return;
    const dialog = document.getElementById('reset-confirm-dialog');
    if (!dialog) {
      // フォールバック: ダイアログ要素が無い場合は現在の分析対象のみクリア
      ++activeOperationSeq;
      resetDashboardViewToEmpty();
      RadarStorage.deleteProfileState(currentProfile).catch(() => {});
      showToast(`分析対象「${currentProfile}」の数値をクリアしました。`, 'info');
      return;
    }

    const currentTitleEl = document.getElementById('reset-current-option-title');
    if (currentTitleEl) {
      currentTitleEl.textContent = `現在の分析対象「${currentProfile}」の数値をクリア`;
    }

    const currentRadio = document.getElementById('radio-reset-current');
    if (currentRadio) {
      currentRadio.checked = true;
    }
    syncResetDialogSelectionUI();
    showModalDialog(dialog);

    const cancelBtn = document.getElementById('btn-cancel-reset-dialog');
    if (cancelBtn) cancelBtn.focus();
  }

  function closeResetConfirmDialog() {
    if (isResettingData) return;
    closeModalDialog(document.getElementById('reset-confirm-dialog'));
  }

  async function executeResetData() {
    if (isResettingData) return;
    const target = getSelectedResetTarget();
    if (!target) {
      showToast('クリア対象が正しく選択されていません。', 'error');
      return;
    }

    isResettingData = true;
    ++activeOperationSeq;

    const confirmBtn = document.getElementById('btn-confirm-reset-dialog');
    const cancelBtn = document.getElementById('btn-cancel-reset-dialog');
    const closeBtn = document.getElementById('btn-close-reset-dialog');
    if (confirmBtn) confirmBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;

    try {
      if (target === 'all') {
        await RadarStorage.clearAllProfilesData();
      } else {
        await RadarStorage.deleteProfileState(currentProfile);
      }

      const fileInput = document.getElementById('csv-file-input');
      if (fileInput) fileInput.value = '';
      resetDashboardViewToEmpty();
    } finally {
      isResettingData = false;
      if (confirmBtn) confirmBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (closeBtn) closeBtn.disabled = false;
    }

    closeResetConfirmDialog();

    if (target === 'all') {
      showToast('全分析対象の数値を一括クリアしました（分析対象一覧・店舗構成は維持されています）。', 'info');
    } else {
      showToast(`分析対象「${currentProfile}」の数値をクリアしました。`, 'info');
    }
  }

  /**
   * 分析対象プロファイルおよびダイアログのイベントバインド
   */
  function setupProfileAndResetEvents() {
    const selectEl = document.getElementById('select-analysis-profile');
    if (selectEl) {
      selectEl.addEventListener('change', (e) => {
        switchProfile(e.target.value, true);
      });
    }

    const btnAdd = document.getElementById('btn-add-profile');
    if (btnAdd) {
      btnAdd.addEventListener('click', () => openProfileDialog('add'));
    }

    const btnRename = document.getElementById('btn-rename-profile');
    if (btnRename) {
      btnRename.addEventListener('click', () => openProfileDialog('rename'));
    }

    const btnDelete = document.getElementById('btn-delete-profile');
    if (btnDelete) {
      btnDelete.addEventListener('click', openDeleteProfileDialog);
    }

    // 追加・名称変更ダイアログ
    const profileDialog = document.getElementById('profile-dialog');
    const btnCloseProfile = document.getElementById('btn-close-profile-dialog');
    const btnCancelProfile = document.getElementById('btn-cancel-profile-dialog');
    const btnSaveProfile = document.getElementById('btn-save-profile-dialog');
    const inputProfileName = document.getElementById('input-profile-name');

    if (btnCloseProfile) btnCloseProfile.addEventListener('click', closeProfileDialog);
    if (btnCancelProfile) btnCancelProfile.addEventListener('click', closeProfileDialog);
    if (btnSaveProfile) btnSaveProfile.addEventListener('click', saveProfileFromDialog);

    if (inputProfileName) {
      inputProfileName.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveProfileFromDialog();
        } else if (e.key === 'Escape') {
          closeProfileDialog();
        }
      });
    }

    if (profileDialog) {
      profileDialog.addEventListener('click', (e) => {
        if (e.target === profileDialog) closeProfileDialog();
      });
    }

    // 削除確認ダイアログ
    const deleteDialog = document.getElementById('delete-confirm-dialog');
    const btnCloseDelete = document.getElementById('btn-close-delete-dialog');
    const btnCancelDelete = document.getElementById('btn-cancel-delete-dialog');
    const btnConfirmDelete = document.getElementById('btn-confirm-delete-dialog');

    if (btnCloseDelete) btnCloseDelete.addEventListener('click', closeDeleteProfileDialog);
    if (btnCancelDelete) btnCancelDelete.addEventListener('click', closeDeleteProfileDialog);
    if (btnConfirmDelete) btnConfirmDelete.addEventListener('click', executeDeleteProfile);

    if (deleteDialog) {
      deleteDialog.addEventListener('click', (e) => {
        if (e.target === deleteDialog) closeDeleteProfileDialog();
      });
    }

    // データクリア確認ダイアログ
    const resetDialog = document.getElementById('reset-confirm-dialog');
    const btnCloseReset = document.getElementById('btn-close-reset-dialog');
    const btnCancelReset = document.getElementById('btn-cancel-reset-dialog');
    const btnConfirmReset = document.getElementById('btn-confirm-reset-dialog');

    if (btnCloseReset) btnCloseReset.addEventListener('click', closeResetConfirmDialog);
    if (btnCancelReset) btnCancelReset.addEventListener('click', closeResetConfirmDialog);
    if (btnConfirmReset) btnConfirmReset.addEventListener('click', executeResetData);

    if (resetDialog) {
      resetDialog.querySelectorAll('input[name="reset-target-option"]').forEach((radio) => {
        radio.addEventListener('change', syncResetDialogSelectionUI);
      });
      resetDialog.addEventListener('click', (e) => {
        if (e.target === resetDialog) closeResetConfirmDialog();
      });
      resetDialog.addEventListener('cancel', (e) => {
        if (isResettingData) {
          e.preventDefault();
        }
      });
    }

    // URLハッシュ変更時の同期（Allowlist検証を通過した登録済み分析対象のみ切替）
    window.addEventListener('hashchange', () => {
      const hashTarget = getHashProfile();
      if (hashTarget && hashTarget !== currentProfile && analysisProfiles.includes(hashTarget)) {
        switchProfile(hashTarget, false);
      }
    });
  }

  // ==========================================================================
  // テーマ切替・全画面表示切替
  // ==========================================================================

  /**
   * テーマ（ライト/ダーク）の初期化と切り替えイベントリスナー設定
   */
  function initThemeToggle() {
    const themeBtn = document.getElementById('btn-theme-toggle');
    const labelEl = document.getElementById('theme-toggle-label');
    if (!themeBtn) return;

    let currentTheme = 'dark';
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved && VALID_THEMES.includes(saved)) {
        currentTheme = saved;
      }
    } catch (_e) {
      currentTheme = 'dark';
    }

    function applyTheme(theme) {
      const isLight = theme === 'light';
      if (isLight) {
        document.documentElement.setAttribute('data-theme', 'light');
        themeBtn.setAttribute('aria-label', 'ダークモードに切り替え');
        themeBtn.setAttribute('title', 'ダークモードに切り替えます');
        themeBtn.setAttribute('aria-pressed', 'true');
        if (labelEl) labelEl.textContent = 'ダーク';
      } else {
        document.documentElement.removeAttribute('data-theme');
        themeBtn.setAttribute('aria-label', 'ライトモードに切り替え');
        themeBtn.setAttribute('title', 'ライトモードに切り替えます');
        themeBtn.setAttribute('aria-pressed', 'false');
        if (labelEl) labelEl.textContent = 'ライト';
      }
    }

    applyTheme(currentTheme);

    themeBtn.addEventListener('click', () => {
      currentTheme = currentTheme === 'light' ? 'dark' : 'light';
      applyTheme(currentTheme);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, currentTheme);
      } catch (_e) {
        // 保存失敗時はメモリ上のみで継続
      }
    });
  }

  /**
   * 全画面表示切り替え機能の初期化
   */
  function initFullscreenToggle() {
    const fsBtn = document.getElementById('btn-fullscreen-toggle');
    if (!fsBtn) return;

    const isFullscreenSupported = Boolean(
      document.fullscreenEnabled ||
      document.webkitFullscreenEnabled ||
      document.mozFullScreenEnabled ||
      document.msFullscreenEnabled
    );

    if (!isFullscreenSupported) {
      fsBtn.style.display = 'none';
      return;
    }

    function isFullscreenActive() {
      return Boolean(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement
      );
    }

    function updateFullscreenUI() {
      const active = isFullscreenActive();
      fsBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      fsBtn.setAttribute('title', active ? '全画面表示を解除します' : '全画面表示に切り替えます');
      fsBtn.setAttribute('aria-label', active ? '全画面表示を解除' : '全画面表示に切り替え');
    }

    function toggleFullscreen() {
      if (!isFullscreenActive()) {
        const docEl = document.documentElement;
        const requestMethod = docEl.requestFullscreen ||
                              docEl.webkitRequestFullscreen ||
                              docEl.mozRequestFullScreen ||
                              docEl.msRequestFullscreen;
        if (requestMethod) {
          const promise = requestMethod.call(docEl);
          if (promise && promise.catch) {
            promise.catch(() => {
              showToast('全画面表示への切り替えが拒否されました', 'info');
            });
          }
        }
      } else {
        const exitMethod = document.exitFullscreen ||
                           document.webkitExitFullscreen ||
                           document.mozCancelFullScreen ||
                           document.msExitFullscreen;
        if (exitMethod) {
          const promise = exitMethod.call(document);
          if (promise && promise.catch) {
            promise.catch(() => {
              showToast('全画面表示の解除に失敗しました', 'info');
            });
          }
        }
      }
    }

    fsBtn.addEventListener('click', toggleFullscreen);

    const fsEvents = ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'];
    fsEvents.forEach((evt) => {
      document.addEventListener(evt, () => {
        updateFullscreenUI();
        requestAnimationFrame(() => {
          alignCardsContainersHeight();
        });
      });
    });

    updateFullscreenUI();
  }

  // =========================================================================
  // CSV / Excel ファイル処理・プロファイル別永続化・カンバン描画ロジック
  // =========================================================================

  /**
   * アップロードされたファイルの対象期間と店舗名をヘッダーに安全に表示
   * @param {string} fileName
   * @param {Array<Array<any>>|null} [matrix=null]
   */
  function updateLoadedFileName(fileName, matrix = null) {
    const displayEl = document.getElementById('loaded-file-display');
    const nameEl = document.getElementById('loaded-file-name');
    if (!displayEl || !nameEl) return;

    const safeName = sanitizePlainText(fileName, MAX_FILE_NAME_LENGTH);
    if (safeName || (Array.isArray(matrix) && matrix.length > 0)) {
      let displayLabel = safeName;
      if (window.SafeCsvParser && typeof window.SafeCsvParser.extractFileMetadata === 'function') {
        const meta = window.SafeCsvParser.extractFileMetadata(matrix || [], safeName);
        if (meta) {
          displayLabel = sanitizePlainText(`${meta.periodLabel} ${meta.storeName}`, 120);
        }
      }
      nameEl.textContent = displayLabel;
      displayEl.title = safeName
        ? `分析対象: ${currentProfile} / 読み込み中ファイル: ${safeName}`
        : `分析対象: ${currentProfile} / 読み込み中データ: ${displayLabel}`;
      displayEl.style.display = 'inline-flex';
    } else {
      nameEl.textContent = '';
      displayEl.style.display = 'none';
      displayEl.removeAttribute('title');
    }
  }

  /**
   * 2次元配列マトリックスから店舗データを構築してカンバン・全店計を描画し、現在の分析対象に保存
   * @param {Array<Array<any>>} matrix
   * @param {string} [fileName='']
   * @param {boolean} [isRestore=false]
   * @param {string} [targetProfile=currentProfile]
   * @param {number} [opSeq=activeOperationSeq]
   */
  function loadAndProcessMatrix(
    matrix,
    fileName = '',
    isRestore = false,
    targetProfile = currentProfile,
    opSeq = activeOperationSeq
  ) {
    try {
      // 非同期競合ガード: 読込中にプロファイルが切り替わっていた場合は描画・上書きを行わない
      if (opSeq !== activeOperationSeq || targetProfile !== currentProfile) {
        return;
      }

      if (!matrix || !Array.isArray(matrix) || matrix.length === 0) {
        throw new Error('有効なデータ行が存在しません。');
      }

      const safeFileName = sanitizePlainText(fileName || currentCsvFileName || '', MAX_FILE_NAME_LENGTH);
      const storeMap = window.SafeCsvParser.extractStores(matrix, config);
      const kanbanCategories = window.SafeCsvParser.buildKanban(storeMap, config);
      const totalStoreData = window.SafeCsvParser.buildTotalStore(storeMap, config, matrix);

      window.RadarAppTotalStoreData = totalStoreData;

      // 構成比合計が正確に 100.0% になるよう最大剰余方式 (Largest Remainder Method) で計算
      const allStores = [];
      let totalSales = 0;
      kanbanCategories.forEach((cat) => {
        cat.stores.forEach((store) => {
          if (!store.isCleared && !store.isMissing && store.dailySales !== undefined && store.dailySales !== null) {
            allStores.push(store);
            totalSales += store.dailySales;
          }
        });
      });

      if (totalSales > 0) {
        let totalAssigned = 0;
        allStores.forEach((store) => {
          const exactRatio = (store.dailySales / totalSales) * 1000;
          store._floorRatio = Math.floor(exactRatio);
          store._remainder = exactRatio - store._floorRatio;
          totalAssigned += store._floorRatio;
        });

        const shortfall = 1000 - totalAssigned;
        const sortedStores = [...allStores].sort((a, b) => b._remainder - a._remainder);
        for (let i = 0; i < shortfall; i++) {
          if (i < sortedStores.length) {
            sortedStores[i]._floorRatio += 1;
          }
        }

        allStores.forEach((store) => {
          store.salesCompRatioStr = (store._floorRatio / 10).toFixed(1) + '%';
          store.salesCompRatioNum = store._floorRatio / 10;
        });
      }

      renderTotalStoreSection(totalStoreData);
      renderKanbanBoard(kanbanCategories);
      updateLoadedFileName(safeFileName, matrix);

      if (!isRestore) {
        RadarStorage.saveProfileState(targetProfile, matrix, safeFileName).catch(() => {});
        const totalStores = kanbanCategories.reduce((acc, c) => acc + c.stores.length, 0);
        showToast(`分析対象「${targetProfile}」へデータ読み込み完了（全${totalStores}店舗）`, 'success');
      }
    } catch (err) {
      const safeMsg = (err && typeof err.message === 'string')
        ? sanitizePlainText(err.message, 140)
        : 'データの解析中にエラーが発生しました。';
      showToast(`エラー: ${safeMsg}`, 'error');
    }
  }

  /**
   * CSVおよびExcel(.xlsx, .xls)ファイルを安全に検証・解析
   * @param {File} file
   */
  function processFile(file) {
    if (!file) return;

    const rawFileName = sanitizePlainText(file.name || '', MAX_FILE_NAME_LENGTH);
    const lowerName = rawFileName.toLowerCase();
    const isCsv = lowerName.endsWith('.csv') ||
                  lowerName.endsWith('.txt') ||
                  (file.type && (file.type.includes('csv') || file.type.includes('text')));
    const isExcel = lowerName.endsWith('.xlsx') ||
                    lowerName.endsWith('.xls') ||
                    lowerName.endsWith('.xlsm') ||
                    (file.type && (file.type.includes('spreadsheet') || file.type.includes('excel')));

    if (!isCsv && !isExcel) {
      showToast('CSV形式（.csv）またはExcel形式（.xlsx, .xls）のファイルを選択またはドロップしてください。', 'error');
      return;
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      showToast('ファイルサイズが大きすぎます（20MB以内）。', 'error');
      return;
    }

    const targetProfile = currentProfile;
    const opSeq = ++activeOperationSeq;
    currentCsvFileName = rawFileName;
    showToast(`分析対象「${targetProfile}」に「${rawFileName}」を読み込み中...`, 'info');

    window.SafeCsvParser.parseFile(file).then((matrix) => {
      if (opSeq !== activeOperationSeq || targetProfile !== currentProfile) {
        return;
      }
      loadAndProcessMatrix(matrix, rawFileName, false, targetProfile, opSeq);
    }).catch((err) => {
      if (opSeq !== activeOperationSeq) return;
      const safeMsg = (err && typeof err.message === 'string')
        ? sanitizePlainText(err.message, 140)
        : 'ファイル形式を確認してください。';
      showToast(`ファイルの解析に失敗しました: ${safeMsg}`, 'error');
    });
  }

  window.handleInlineFileDrop = function (e) {
    if (!e) return;
    const dt = e.dataTransfer;
    if (!dt || !dt.files || dt.files.length === 0) return;
    processFile(dt.files[0]);
  };
  window.handleInlineCsvDrop = window.handleInlineFileDrop;

  // =========================================================================
  // アプリケーション初期化
  // =========================================================================

  function init() {
    resetDashboardViewToEmpty();

    const fileInput = document.getElementById('csv-file-input');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        processFile(file);
        fileInput.value = '';
      });
    }

    const clearBtn = document.getElementById('btn-clear-data');
    if (clearBtn) {
      clearBtn.addEventListener('click', openResetConfirmDialog);
    }

    setupProfileAndResetEvents();
    initThemeToggle();
    initFullscreenToggle();

    const closeBtn = document.getElementById('modal-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', closeStoreModal);
    }

    window.addEventListener('resize', () => {
      alignCardsContainersHeight();
    });

    const modalOverlay = document.getElementById('store-modal-overlay');
    if (modalOverlay) {
      modalOverlay.addEventListener('click', (e) => {
        if (e.target === modalOverlay) {
          closeStoreModal();
        }
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const modalEl = document.getElementById('store-modal-overlay');
        if (modalEl && modalEl.getAttribute('aria-hidden') === 'false') {
          closeStoreModal();
        }
      }
    });

    const dropZone = document.getElementById('csv-drop-zone');

    window.addEventListener('dragover', (e) => {
      e.preventDefault();
    });

    window.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) {
        const file = files[0];
        const fileName = (file.name || '').toLowerCase();
        if (
          fileName.endsWith('.csv') ||
          fileName.endsWith('.xlsx') ||
          fileName.endsWith('.xls') ||
          fileName.endsWith('.xlsm') ||
          (file.type && (
            file.type.includes('csv') ||
            file.type.includes('spreadsheet') ||
            file.type.includes('excel') ||
            file.type.includes('text')
          ))
        ) {
          processFile(file);
        }
      }
    });

    if (dropZone) {
      let zoneDragCounter = 0;
      dropZone.addEventListener('dragenter', (e) => {
        e.preventDefault();
        e.stopPropagation();
        zoneDragCounter++;
        dropZone.classList.add('is-drag-over');
      });
      dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = 'copy';
        }
        dropZone.classList.add('is-drag-over');
      });
      dropZone.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        zoneDragCounter--;
        if (zoneDragCounter <= 0) {
          zoneDragCounter = 0;
          dropZone.classList.remove('is-drag-over');
        }
      });
      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        zoneDragCounter = 0;
        dropZone.classList.remove('is-drag-over');
        const files = e.dataTransfer && e.dataTransfer.files;
        if (!files || files.length === 0) return;
        processFile(files[0]);
      });
    }

    // 分析対象プロファイル初期化（デフォルト: 全店・既存店）および保存データ復元
    initProfiles();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
