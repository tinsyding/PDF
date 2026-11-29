(function () {
  'use strict';

  const {
    invertPdfPages,
    exportFlattenedPdf,
    buildPdfFromFiles,
    parsePageRange,
  } = window.PDFInverter;
  const pdfjsLib = window.pdfjsLib;

  if (pdfjsLib && pdfjsLib.GlobalWorkerOptions) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  }

  // ===== DOM 引用 =====
  const uploadSection = document.getElementById('uploadSection');
  const workspaceSection = document.getElementById('workspaceSection');
  const headerFileActions = document.getElementById('headerFileActions');
  const fileInfoChip = document.getElementById('fileInfoChip');
  const changeFileBtn = document.getElementById('changeFileBtn');

  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');

  const selectionSummary = document.getElementById('selectionSummary');
  const exportBtn = document.getElementById('exportBtn');
  const exportBtnText = document.getElementById('exportBtnText');
  const progressTrack = document.getElementById('progressTrack');
  const progressFill = document.getElementById('progressFill');

  const smartSelectBtn = document.getElementById('smartSelectBtn');
  const selectAllBtn = document.getElementById('selectAllBtn');
  const selectNoneBtn = document.getElementById('selectNoneBtn');
  const invertSelectionBtn = document.getElementById('invertSelectionBtn');
  const selectOddBtn = document.getElementById('selectOddBtn');
  const selectEvenBtn = document.getElementById('selectEvenBtn');
  const resetOrderBtn = document.getElementById('resetOrderBtn');
  const rangeForm = document.getElementById('rangeForm');
  const rangeInput = document.getElementById('rangeInput');

  const whitenSlider = document.getElementById('whitenSlider');
  const whitenValue = document.getElementById('whitenValue');
  const autoWhitenBtn = document.getElementById('autoWhitenBtn');
  const resetWhitenBtn = document.getElementById('resetWhitenBtn');
  const enhanceSwatch = document.getElementById('enhanceSwatch');
  const enhanceSwatchDot = document.getElementById('enhanceSwatchDot');
  const enhanceSwatchText = document.getElementById('enhanceSwatchText');
  const pdfWhitenMatrix = document.getElementById('pdfWhitenMatrix');
  const flattenToggle = document.getElementById('flattenToggle');
  const flattenQualityWrap = document.getElementById('flattenQualityWrap');
  const flattenDpiSelect = document.getElementById('flattenDpiSelect');

  const thumbnailGrid = document.getElementById('thumbnailGrid');
  const toastEl = document.getElementById('toast');

  // ===== 应用状态 =====
  const state = {
    fileName: '',
    fileSize: 0,
    pdfBytes: null,       // 保留给 pdf-lib 使用的完整 Uint8Array
    pdfJsDoc: null,       // pdf.js 文档实例
    totalPages: 0,
    pageOrder: [],        // 当前展示顺序对应的 0-based 原页码数组
    cardByOrigIndex: new Map(), // 原页码 -> .page-card DOM 元素
    selected: new Set(),  // 0-based 原页码选中集合
    lastClickedPos: null, // 上次点击的当前展示位置（用于 Shift 连续多选）
    dragSrcOrigIndex: null,
    whiten: 0,            // 手动去灰底强度 (0 ~ 0.45)
    whitenColor: null,    // 自动识别的背景色 { r, g, b } (0 ~ 0.55)
    flatten: false,       // 是否开启兼容模式（静态图像封装）
    flattenDpi: 300,      // 兼容模式质量精度（200 / 300 / 450 / 600）
    detectedDarkPages: null, // 自动扫描缓存的暗底页码数组
    detectedBgColor: null,   // 自动扫描缓存的背景色 { r, g, b }（原色 0~255）
    userTouchedSelection: false,
    userTouchedWhiten: false,
    isAnalyzing: false,
    isExporting: false,
    observer: null,
    renderQueue: [],
    activeRenders: 0,
    renderedPages: new Set(),
    sessionId: 0,         // 防止切换文件后旧渲染任务写入 DOM
  };

  function isOrderModified() {
    for (let i = 0; i < state.pageOrder.length; i++) {
      if (state.pageOrder[i] !== i) return true;
    }
    return false;
  }

  let toastTimer = null;

  function showToast(message, type = 'info', duration = 2600) {
    toastEl.textContent = message;
    toastEl.className = 'toast';
    if (type === 'error') toastEl.classList.add('is-error');
    if (type === 'success') toastEl.classList.add('is-success');
    toastEl.hidden = false;

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, duration);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function buildOutputFileName(origName) {
    const base = origName.replace(/\.pdf$/i, '') || 'document';
    return `${base}_inverted.pdf`;
  }

  // ===== 清理上一份文档资源 =====
  async function cleanupCurrentDocument() {
    state.sessionId++;
    state.renderQueue = [];
    state.activeRenders = 0;
    state.renderedPages.clear();
    state.selected.clear();
    state.pageOrder = [];
    state.cardByOrigIndex.clear();
    state.lastClickedPos = null;
    state.dragSrcOrigIndex = null;
    state.detectedDarkPages = null;
    state.detectedBgColor = null;
    state.userTouchedSelection = false;
    state.userTouchedWhiten = false;
    state.isAnalyzing = false;

    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }

    if (state.pdfJsDoc) {
      try {
        await state.pdfJsDoc.destroy();
      } catch (_err) {
        // 忽略销毁错误
      }
      state.pdfJsDoc = null;
    }

    thumbnailGrid.innerHTML = '';
    rangeInput.value = '';
    resetOrderBtn.hidden = true;
    resetEnhancement(false);
  }

  // ===== 打开并解析 PDF / 图片 =====
  async function loadFiles(fileList) {
    if (!fileList || fileList.length === 0) return;

    try {
      await cleanupCurrentDocument();
      const currentSession = state.sessionId;

      const { bytes: rawBytes, displayName, totalSize } =
        await buildPdfFromFiles(fileList);

      if (currentSession !== state.sessionId) return;

      // 传给 pdf.js 一份拷贝，防止 Worker 转移导致原 buffer 被 detach
      let pdfJsDoc;
      try {
        pdfJsDoc = await pdfjsLib.getDocument({ data: rawBytes.slice() }).promise;
      } catch (workerErr) {
        // file:// 直接打开时部分浏览器禁止本地 Worker，自动降级为单线程解析
        if (window.location.protocol === 'file:') {
          pdfJsDoc = await pdfjsLib.getDocument({
            data: rawBytes.slice(),
            disableWorker: true,
          }).promise;
        } else {
          throw workerErr;
        }
      }

      if (currentSession !== state.sessionId) {
        await pdfJsDoc.destroy();
        return;
      }

      state.fileName = displayName;
      state.fileSize = totalSize;
      state.pdfBytes = rawBytes;
      state.pdfJsDoc = pdfJsDoc;
      state.totalPages = pdfJsDoc.numPages;

      // 初始顺序与全选，随后后台自动识别暗底页并更新选中与去灰底强度
      for (let i = 0; i < state.totalPages; i++) {
        state.pageOrder.push(i);
        state.selected.add(i);
      }

      fileInfoChip.textContent = `${state.fileName} · ${state.totalPages} 页 · ${formatBytes(state.fileSize)}`;
      fileInfoChip.title = state.fileName;

      uploadSection.hidden = true;
      workspaceSection.hidden = false;
      headerFileActions.hidden = false;

      buildThumbnailCards();
      updateSelectionUI();

      // 自动识别暗底页面与去灰底强度
      autoAnalyzeDocument(currentSession, { force: false });
    } catch (err) {
      console.error(err);
      if (err && err.message === 'UNSUPPORTED_FILE') {
        showToast('请选择有效的 PDF 或图片文件（JPG / PNG / WebP 等）', 'error', 3000);
      } else {
        showToast('无法解析该文件，请确认文件未损坏或未加密', 'error', 3600);
      }
    }
  }

  // ===== 构建缩略图网格与懒加载观察器 =====
  function buildThumbnailCards() {
    const fragment = document.createDocumentFragment();

    for (let i = 0; i < state.totalPages; i++) {
      const card = document.createElement('div');
      card.className = 'page-card is-selected';
      card.dataset.index = String(i);
      card.draggable = true;
      card.setAttribute('role', 'listitem');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-pressed', 'true');
      card.setAttribute('aria-label', `第 ${i + 1} 页，已选择反色`);

      card.innerHTML = `
        <div class="thumb-frame is-loading">
          <canvas class="thumb-canvas"></canvas>
          <span class="page-badge">反色</span>
        </div>
        <div class="page-footer">
          <span class="page-num-group">
            <span class="page-num">第 ${i + 1} 页</span>
            <span class="page-orig-tag" hidden></span>
          </span>
          <span class="page-check" aria-hidden="true">
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="2 6.5 4.8 9.2 10 3"></polyline>
            </svg>
          </span>
        </div>
      `;

      state.cardByOrigIndex.set(i, card);
      fragment.appendChild(card);
    }

    thumbnailGrid.appendChild(fragment);

    // IntersectionObserver 懒加载可视区域缩略图
    state.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idx = Number(entry.target.dataset.index);
          state.observer.unobserve(entry.target);
          enqueueThumbnailRender(idx, entry.target);
        }
      },
      { rootMargin: '320px 0px' }
    );

    const cards = thumbnailGrid.querySelectorAll('.page-card');
    cards.forEach((card) => state.observer.observe(card));
  }

  function enqueueThumbnailRender(pageIndex, cardEl) {
    if (state.renderedPages.has(pageIndex)) return;
    state.renderedPages.add(pageIndex);
    state.renderQueue.push({ pageIndex, cardEl, sessionId: state.sessionId });
    drainRenderQueue();
  }

  function drainRenderQueue() {
    const MAX_CONCURRENT = 3;
    while (state.activeRenders < MAX_CONCURRENT && state.renderQueue.length > 0) {
      const task = state.renderQueue.shift();
      if (task.sessionId !== state.sessionId) continue;

      state.activeRenders++;
      renderThumbnail(task.pageIndex, task.cardEl, task.sessionId).finally(() => {
        state.activeRenders--;
        drainRenderQueue();
      });
    }
  }

  async function renderThumbnail(pageIndex, cardEl, sessionId) {
    if (!state.pdfJsDoc || sessionId !== state.sessionId) return;

    try {
      const page = await state.pdfJsDoc.getPage(pageIndex + 1);
      if (sessionId !== state.sessionId) return;

      const baseViewport = page.getViewport({ scale: 1 });
      const targetWidth = 300;
      const scale = Math.min(targetWidth / baseViewport.width, 1.5);
      const viewport = page.getViewport({ scale });

      const frame = cardEl.querySelector('.thumb-frame');
      const canvas = cardEl.querySelector('.thumb-canvas');
      const ctx = canvas.getContext('2d', { alpha: false });

      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);

      // 填充纯白底，与真实 PDF 阅读器视觉一致
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;

      if (sessionId === state.sessionId) {
        frame.classList.remove('is-loading');
      }
    } catch (err) {
      if (sessionId === state.sessionId) {
        console.warn(`渲染第 ${pageIndex + 1} 页缩略图失败:`, err);
      }
    }
  }

  // ===== 选中与排序状态更新 =====
  function syncCardElement(cardEl, displayPos, isSelected) {
    const origIdx = Number(cardEl.dataset.index);
    cardEl.classList.toggle('is-selected', isSelected);
    cardEl.setAttribute('aria-pressed', String(isSelected));
    cardEl.setAttribute(
      'aria-label',
      `第 ${displayPos + 1} 页，${isSelected ? '已选择反色' : '保持原样'}`
    );

    const badge = cardEl.querySelector('.page-badge');
    if (badge) {
      badge.textContent = isSelected ? '反色' : '原样';
    }

    const numEl = cardEl.querySelector('.page-num');
    if (numEl) {
      numEl.textContent = `第 ${displayPos + 1} 页`;
    }

    const origTag = cardEl.querySelector('.page-orig-tag');
    if (origTag) {
      if (origIdx !== displayPos) {
        origTag.textContent = `原${origIdx + 1}`;
        origTag.hidden = false;
      } else {
        origTag.hidden = true;
      }
    }
  }

  function updateSelectionUI() {
    const cards = thumbnailGrid.children;
    for (let pos = 0; pos < cards.length; pos++) {
      const origIdx = Number(cards[pos].dataset.index);
      syncCardElement(cards[pos], pos, state.selected.has(origIdx));
    }

    const reordered = isOrderModified();
    resetOrderBtn.hidden = !reordered;
    selectionSummary.textContent = reordered
      ? `已选 ${state.selected.size} / ${state.totalPages} 页反色 · 已重排`
      : `已选 ${state.selected.size} / ${state.totalPages} 页反色`;
    exportBtn.disabled =
      state.isExporting || (state.selected.size === 0 && !reordered && !state.flatten);
  }

  function handleCardToggle(origIndex, shiftKey) {
    const pos = state.pageOrder.indexOf(origIndex);
    if (pos === -1) return;

    if (shiftKey && state.lastClickedPos !== null) {
      const targetState = !state.selected.has(origIndex);
      const start = Math.min(state.lastClickedPos, pos);
      const end = Math.max(state.lastClickedPos, pos);
      for (let i = start; i <= end; i++) {
        const idx = state.pageOrder[i];
        if (targetState) {
          state.selected.add(idx);
        } else {
          state.selected.delete(idx);
        }
      }
    } else {
      if (state.selected.has(origIndex)) {
        state.selected.delete(origIndex);
      } else {
        state.selected.add(origIndex);
      }
    }
    state.lastClickedPos = pos;
    updateSelectionUI();
  }

  function reorderPage(srcOrigIndex, targetOrigIndex, insertAfter) {
    const fromPos = state.pageOrder.indexOf(srcOrigIndex);
    let toPos = state.pageOrder.indexOf(targetOrigIndex);
    if (fromPos === -1 || toPos === -1 || srcOrigIndex === targetOrigIndex) {
      return;
    }

    const [moved] = state.pageOrder.splice(fromPos, 1);
    toPos = state.pageOrder.indexOf(targetOrigIndex);
    const insertPos = insertAfter ? toPos + 1 : toPos;
    state.pageOrder.splice(insertPos, 0, moved);

    const srcCard = state.cardByOrigIndex.get(srcOrigIndex);
    const targetCard = state.cardByOrigIndex.get(targetOrigIndex);
    if (srcCard && targetCard) {
      if (insertAfter) {
        targetCard.after(srcCard);
      } else {
        targetCard.before(srcCard);
      }
    }

    state.lastClickedPos = null;
    updateSelectionUI();
  }

  function resetPageOrder() {
    state.pageOrder = [];
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < state.totalPages; i++) {
      state.pageOrder.push(i);
      const card = state.cardByOrigIndex.get(i);
      if (card) fragment.appendChild(card);
    }
    thumbnailGrid.appendChild(fragment);
    state.lastClickedPos = null;
    updateSelectionUI();
    showToast('已恢复原始页面顺序', 'info', 1800);
  }

  // ===== 增强模块：去灰底（矢量背景漂白） =====
  function rgbToHex(r, g, b) {
    const toHex = (v) =>
      Math.max(0, Math.min(255, Math.round(v * 255)))
        .toString(16)
        .padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase();
  }

  function getActiveWhitenRgb() {
    if (state.whitenColor) {
      return state.whitenColor;
    }
    if (state.whiten > 0) {
      return { r: state.whiten, g: state.whiten, b: state.whiten };
    }
    return null;
  }

  function updateEnhancementUI() {
    const rgb = getActiveWhitenRgb();

    if (!rgb) {
      thumbnailGrid.style.setProperty('--thumb-invert-filter', 'invert(1)');
      whitenSlider.value = '0';
      whitenValue.textContent = '0%';
      enhanceSwatch.hidden = true;
      resetWhitenBtn.hidden = true;
      return;
    }

    // 与 PDF /ColorDodge(r, g, b) 数学完全等价：output = min(1, Cb / (1 - c))
    const kr = (1 / Math.max(0.25, 1 - rgb.r)).toFixed(4);
    const kg = (1 / Math.max(0.25, 1 - rgb.g)).toFixed(4);
    const kb = (1 / Math.max(0.25, 1 - rgb.b)).toFixed(4);

    if (pdfWhitenMatrix) {
      pdfWhitenMatrix.setAttribute(
        'values',
        `${kr} 0 0 0 0  0 ${kg} 0 0 0  0 0 ${kb} 0 0  0 0 0 1 0`
      );
      thumbnailGrid.style.setProperty(
        '--thumb-invert-filter',
        'invert(1) url(#pdfWhitenFilter)'
      );
    } else {
      const k = Math.max(Number(kr), Number(kg), Number(kb)).toFixed(4);
      thumbnailGrid.style.setProperty(
        '--thumb-invert-filter',
        `invert(1) brightness(${k})`
      );
    }

    const pct = Math.round(Math.max(rgb.r, rgb.g, rgb.b) * 100);
    whitenSlider.value = String(Math.min(45, pct));
    whitenValue.textContent = `${pct}%`;
    resetWhitenBtn.hidden = false;

    if (state.whitenColor) {
      const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
      enhanceSwatchDot.style.backgroundColor = hex;
      enhanceSwatchText.textContent = `底色 ${hex}`;
      enhanceSwatch.hidden = false;
    } else {
      enhanceSwatch.hidden = true;
    }
  }

  function resetEnhancement(notify = true) {
    state.whiten = 0;
    state.whitenColor = null;
    updateEnhancementUI();
    if (notify) {
      showToast('已重置去灰底参数', 'info', 1600);
    }
  }

  /**
   * 采样一页的像素画布（优先复用已渲染缩略图，否则按指定宽度快速离屏渲染）
   */
  async function sampleCanvasForPage(pageIndex, maxWidth = 240) {
    const card = state.cardByOrigIndex.get(pageIndex);
    if (card) {
      const frame = card.querySelector('.thumb-frame');
      const canvas = card.querySelector('.thumb-canvas');
      if (frame && !frame.classList.contains('is-loading') && canvas.width > 0) {
        return canvas;
      }
    }

    if (!state.pdfJsDoc) return null;
    const page = await state.pdfJsDoc.getPage(pageIndex + 1);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(maxWidth / baseVp.width, 1);
    const vp = page.getViewport({ scale });
    const offscreen = document.createElement('canvas');
    offscreen.width = Math.max(1, Math.ceil(vp.width));
    offscreen.height = Math.max(1, Math.ceil(vp.height));
    const ctx = offscreen.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, offscreen.width, offscreen.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return offscreen;
  }

  /**
   * 分析画布像素：判断是否为暗底页，并提取暗色主背景 RGB（0~255）
   */
  function analyzeCanvasBackground(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const { width, height } = canvas;
    const data = ctx.getImageData(0, 0, width, height).data;

    const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 4000)));
    const buckets = new Map();
    let totalSampled = 0;
    let darkPixels = 0;

    const padX = width > 8 ? 2 : 0;
    const padY = height > 8 ? 2 : 0;

    for (let y = padY; y < height - padY; y += step) {
      for (let x = padX; x < width - padX; x += step) {
        totalSampled++;
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum < 115) {
          darkPixels++;
        }

        if (r <= 170 && g <= 170 && b <= 170) {
          const kr = (r >> 2) << 2;
          const kg = (g >> 2) << 2;
          const kb = (b >> 2) << 2;
          const key = (kr << 16) | (kg << 8) | kb;
          let entry = buckets.get(key);
          if (!entry) {
            entry = { count: 0, sumR: 0, sumG: 0, sumB: 0 };
            buckets.set(key, entry);
          }
          entry.count++;
          entry.sumR += r;
          entry.sumG += g;
          entry.sumB += b;
        }
      }
    }

    if (totalSampled === 0) {
      return { isDark: false, dominantRgb: null, dominantDarkRatio: 0, darkRatio: 0 };
    }

    let best = null;
    for (const entry of buckets.values()) {
      if (!best || entry.count > best.count) {
        best = entry;
      }
    }

    const darkRatio = darkPixels / totalSampled;
    const dominantDarkRatio = best ? best.count / totalSampled : 0;
    const isDark = darkRatio >= 0.45 || dominantDarkRatio >= 0.35;

    const dominantRgb =
      best && dominantDarkRatio >= 0.18
        ? {
            r: best.sumR / best.count,
            g: best.sumG / best.count,
            b: best.sumB / best.count,
          }
        : null;

    return { isDark, dominantRgb, dominantDarkRatio, darkRatio };
  }

  /**
   * 根据检测到的原始暗背景色（0~255）应用去灰底参数
   * 返回是否应用了非零漂白
   */
  function applyDetectedBgColor(avgRgb) {
    if (!avgRgb || Math.max(avgRgb.r, avgRgb.g, avgRgb.b) <= 6) {
      state.whiten = 0;
      state.whitenColor = null;
      updateEnhancementUI();
      return false;
    }

    // 叠加约 2% 容差，消除压缩噪点导致的边缘残留灰斑
    const margin = 5 / 255;
    state.whiten = 0;
    state.whitenColor = {
      r: Math.min(0.55, avgRgb.r / 255 + margin),
      g: Math.min(0.55, avgRgb.g / 255 + margin),
      b: Math.min(0.55, avgRgb.b / 255 + margin),
    };
    updateEnhancementUI();
    return true;
  }

  /**
   * 后台快速扫描整份 PDF：自动选中暗底页面 + 自动识别去灰底强度
   */
  async function autoAnalyzeDocument(sessionId, { force = false } = {}) {
    if (!state.pdfJsDoc || sessionId !== state.sessionId) return;

    // 已有缓存结果且手动触发“智能选页”时直接复用
    if (force && state.detectedDarkPages !== null) {
      applySmartAnalysisResult({ force: true });
      return;
    }

    if (state.isAnalyzing) return;
    state.isAnalyzing = true;
    smartSelectBtn.disabled = true;

    const total = state.totalPages;
    const darkPages = [];
    const bgSamples = [];
    let scanned = 0;

    const BATCH_SIZE = 4;
    try {
      for (let start = 0; start < total; start += BATCH_SIZE) {
        if (sessionId !== state.sessionId) return;

        const batch = [];
        for (let i = start; i < Math.min(total, start + BATCH_SIZE); i++) {
          batch.push(
            sampleCanvasForPage(i, 80)
              .then((canvas) => {
                if (!canvas || sessionId !== state.sessionId) return;
                const info = analyzeCanvasBackground(canvas);
                if (info.isDark) {
                  darkPages.push(i);
                  if (info.dominantRgb) {
                    bgSamples.push(info.dominantRgb);
                  }
                }
              })
              .catch(() => {})
          );
        }

        await Promise.all(batch);
        if (sessionId !== state.sessionId) return;

        scanned = Math.min(total, start + BATCH_SIZE);
        if (!state.userTouchedSelection || force) {
          selectionSummary.textContent = `正在识别暗底页面 (${scanned}/${total})...`;
        }
      }

      if (sessionId !== state.sessionId) return;

      darkPages.sort((a, b) => a - b);
      state.detectedDarkPages = darkPages;

      // 取暗底页背景色的中位数，避免个别异常页拉偏
      if (bgSamples.length > 0) {
        const median = (arr) => {
          const sorted = arr.slice().sort((a, b) => a - b);
          return sorted[Math.floor(sorted.length / 2)];
        };
        state.detectedBgColor = {
          r: median(bgSamples.map((c) => c.r)),
          g: median(bgSamples.map((c) => c.g)),
          b: median(bgSamples.map((c) => c.b)),
        };
      } else {
        state.detectedBgColor = null;
      }

      applySmartAnalysisResult({ force });
    } finally {
      if (sessionId === state.sessionId) {
        state.isAnalyzing = false;
        smartSelectBtn.disabled = false;
        updateSelectionUI();
      }
    }
  }

  function applySmartAnalysisResult({ force = false } = {}) {
    const darkPages = state.detectedDarkPages || [];
    const shouldApplySelection = force || !state.userTouchedSelection;
    const shouldApplyWhiten = force || !state.userTouchedWhiten;

    if (darkPages.length > 0) {
      if (shouldApplySelection) {
        state.selected = new Set(darkPages);
        updateSelectionUI();
      }

      let whitened = false;
      if (shouldApplyWhiten && state.detectedBgColor) {
        whitened = applyDetectedBgColor(state.detectedBgColor);
      }

      if (shouldApplySelection) {
        const hex = state.detectedBgColor
          ? rgbToHex(
              state.detectedBgColor.r / 255,
              state.detectedBgColor.g / 255,
              state.detectedBgColor.b / 255
            )
          : '';
        const msg = whitened
          ? `已自动选中 ${darkPages.length} / ${state.totalPages} 个暗底页面，并自动去灰底（${hex}）`
          : `已自动选中 ${darkPages.length} / ${state.totalPages} 个暗底页面`;
        showToast(msg, 'success', 3000);
      }
    } else if (shouldApplySelection) {
      // 未检测到暗底页（例如纯白底文档转暗黑阅读），保留全选
      state.selected.clear();
      for (let i = 0; i < state.totalPages; i++) {
        state.selected.add(i);
      }
      updateSelectionUI();
      showToast('未检测到暗底页面，已默认全选', 'info', 2400);
    }
  }

  async function handleAutoWhiten() {
    if (!state.pdfJsDoc) return;

    const targetIndex =
      state.selected.size > 0 ? Math.min(...state.selected) : 0;

    autoWhitenBtn.disabled = true;
    try {
      const canvas = await sampleCanvasForPage(targetIndex, 240);
      if (!canvas) return;

      const { dominantRgb } = analyzeCanvasBackground(canvas);
      if (!dominantRgb) {
        showToast('未检测到明显深色背景，可手动拖动滑块微调', 'info', 2600);
        return;
      }

      state.userTouchedWhiten = true;
      const applied = applyDetectedBgColor(dominantRgb);
      if (!applied) {
        showToast('当前背景已接近纯黑，无需额外去灰底', 'success', 2400);
        return;
      }

      const rawHex = rgbToHex(
        dominantRgb.r / 255,
        dominantRgb.g / 255,
        dominantRgb.b / 255
      );
      showToast(`已识别背景色 ${rawHex}，已自动漂白为纯白底`, 'success', 2800);
    } catch (err) {
      console.error(err);
      showToast('自动识别背景失败，请手动拖动滑块调节', 'error');
    } finally {
      autoWhitenBtn.disabled = false;
    }
  }

  // ===== 导出反色 PDF =====
  async function handleExport() {
    if (state.isExporting || !state.pdfBytes) return;
    const reordered = isOrderModified();
    if (state.selected.size === 0 && !reordered && !state.flatten) {
      showToast('请至少选择 1 页进行反色或调整页面顺序', 'error');
      return;
    }

    state.isExporting = true;
    exportBtn.disabled = true;
    exportBtnText.textContent = state.flatten ? '正在生成...' : '正在处理...';
    progressTrack.hidden = false;
    progressFill.style.width = '5%';

    try {
      const exportOptions = {
        whiten: state.whiten,
        whitenColor: state.whitenColor,
        pageOrder: state.pageOrder,
        dpi: state.flattenDpi,
        jpegQuality: 0.93,
      };

      const outputBytes = state.flatten
        ? await exportFlattenedPdf(
            state.pdfJsDoc,
            state.selected,
            exportOptions,
            (done, total) => {
              const pct = Math.max(5, Math.round((done / total) * 92));
              progressFill.style.width = `${pct}%`;
              exportBtnText.textContent = `生成中 (${done}/${total})`;
            }
          )
        : await invertPdfPages(
            state.pdfBytes,
            state.selected,
            exportOptions,
            (done, total) => {
              const pct = Math.max(5, Math.round((done / total) * 90));
              progressFill.style.width = `${pct}%`;
              exportBtnText.textContent = `处理中 (${done}/${total})`;
            }
          );

      progressFill.style.width = '100%';
      const blob = new Blob([outputBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const base = state.fileName.replace(/\.pdf$/i, '') || 'document';
      if (state.flatten) {
        link.download = `${base}_compat.pdf`;
      } else {
        link.download =
          state.selected.size > 0
            ? `${base}_inverted.pdf`
            : `${base}_reordered.pdf`;
      }
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      const qualityLabels = { 200: '标准', 300: '高清', 450: '超清', 600: '极致' };
      const summaryParts = [];
      if (state.selected.size > 0) summaryParts.push(`${state.selected.size} 页反色`);
      if (reordered) summaryParts.push('页面重排');
      if (state.flatten) {
        summaryParts.push(`兼容模式·${qualityLabels[state.flattenDpi] || '高清'}`);
      }
      showToast(
        `已完成${summaryParts.join('、')}并开始下载（${formatBytes(outputBytes.length)}）`,
        'success',
        3400
      );
    } catch (err) {
      console.error(err);
      showToast('导出失败：该 PDF 可能受加密保护或结构异常', 'error', 3600);
    } finally {
      state.isExporting = false;
      exportBtnText.textContent = '导出反色 PDF';
      exportBtn.disabled =
        state.selected.size === 0 && !isOrderModified() && !state.flatten;
      setTimeout(() => {
        progressTrack.hidden = true;
        progressFill.style.width = '0%';
      }, 450);
    }
  }

  // ===== 事件绑定 =====
  function isFileDrag(e) {
    if (state.dragSrcOrigIndex !== null) return false;
    const types = e.dataTransfer && e.dataTransfer.types;
    return Boolean(types && Array.from(types).includes('Files'));
  }

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  changeFileBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', (e) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length > 0) {
      loadFiles(files);
    }
    fileInput.value = '';
  });

  // 支持拖放 PDF / 图片文件到上传区或整页窗口（不干扰内部缩略图拖拽排序）
  ['dragenter', 'dragover'].forEach((evt) => {
    window.addEventListener(evt, (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    window.addEventListener(evt, (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (evt === 'drop' || e.relatedTarget === null) {
        dropzone.classList.remove('is-dragover');
      }
    });
  });

  window.addEventListener('drop', (e) => {
    if (!isFileDrag(e)) return;
    const files = e.dataTransfer && e.dataTransfer.files
      ? Array.from(e.dataTransfer.files)
      : [];
    if (files.length > 0) {
      loadFiles(files);
    }
  });

  // 缩略图点击与键盘选页
  thumbnailGrid.addEventListener('click', (e) => {
    const card = e.target.closest('.page-card');
    if (!card) return;
    state.userTouchedSelection = true;
    handleCardToggle(Number(card.dataset.index), e.shiftKey);
  });

  thumbnailGrid.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.page-card');
    if (!card) return;
    e.preventDefault();
    state.userTouchedSelection = true;
    handleCardToggle(Number(card.dataset.index), e.shiftKey);
  });

  // 缩略图拖拽排序
  let lastDropTargetCard = null;
  let lastInsertAfter = false;

  function clearDropIndicators() {
    if (lastDropTargetCard) {
      lastDropTargetCard.classList.remove('drop-before', 'drop-after');
      lastDropTargetCard = null;
    }
  }

  thumbnailGrid.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.page-card');
    if (!card) return;
    state.dragSrcOrigIndex = Number(card.dataset.index);
    card.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', card.dataset.index);
    }
  });

  thumbnailGrid.addEventListener('dragover', (e) => {
    if (state.dragSrcOrigIndex === null) return;
    const card = e.target.closest('.page-card');
    if (!card) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

    const targetOrigIdx = Number(card.dataset.index);
    if (targetOrigIdx === state.dragSrcOrigIndex) {
      clearDropIndicators();
      return;
    }

    const rect = card.getBoundingClientRect();
    const insertAfter = e.clientX > rect.left + rect.width / 2;

    if (lastDropTargetCard && lastDropTargetCard !== card) {
      lastDropTargetCard.classList.remove('drop-before', 'drop-after');
    }
    card.classList.toggle('drop-after', insertAfter);
    card.classList.toggle('drop-before', !insertAfter);
    lastDropTargetCard = card;
    lastInsertAfter = insertAfter;
  });

  thumbnailGrid.addEventListener('dragleave', (e) => {
    if (state.dragSrcOrigIndex === null) return;
    if (!thumbnailGrid.contains(e.relatedTarget)) {
      clearDropIndicators();
    }
  });

  thumbnailGrid.addEventListener('drop', (e) => {
    if (state.dragSrcOrigIndex === null) return;
    e.preventDefault();
    const card = e.target.closest('.page-card') || lastDropTargetCard;
    const srcOrigIdx = state.dragSrcOrigIndex;
    const insertAfter = lastInsertAfter;
    clearDropIndicators();

    if (card) {
      const targetOrigIdx = Number(card.dataset.index);
      reorderPage(srcOrigIdx, targetOrigIdx, insertAfter);
    }
  });

  thumbnailGrid.addEventListener('dragend', () => {
    clearDropIndicators();
    if (state.dragSrcOrigIndex !== null) {
      const srcCard = state.cardByOrigIndex.get(state.dragSrcOrigIndex);
      if (srcCard) srcCard.classList.remove('is-dragging');
      state.dragSrcOrigIndex = null;
    }
  });

  // 移动端长按触摸拖拽排序（长按 260ms 触发，不干扰正常上下滚动与点击）
  const touchDrag = {
    timer: null,
    active: false,
    srcOrigIdx: null,
    srcCard: null,
    ghost: null,
    offsetX: 0,
    offsetY: 0,
    startX: 0,
    startY: 0,
    suppressClickUntil: 0,
  };

  function createTouchGhost(card, rect) {
    const ghost = card.cloneNode(true);
    ghost.classList.remove('is-dragging', 'drop-before', 'drop-after');
    ghost.classList.add('touch-drag-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;

    // 复制原 canvas 像素到浮动预览
    const origCanvas = card.querySelector('.thumb-canvas');
    const ghostCanvas = ghost.querySelector('.thumb-canvas');
    if (origCanvas && ghostCanvas && origCanvas.width > 0 && origCanvas.height > 0) {
      ghostCanvas.width = origCanvas.width;
      ghostCanvas.height = origCanvas.height;
      const ctx = ghostCanvas.getContext('2d');
      if (ctx) ctx.drawImage(origCanvas, 0, 0);
    }

    document.body.appendChild(ghost);
    return ghost;
  }

  function moveTouchGhost(clientX, clientY) {
    if (!touchDrag.ghost) return;
    const x = clientX - touchDrag.offsetX;
    const y = clientY - touchDrag.offsetY;
    touchDrag.ghost.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.04)`;
  }

  function cleanupTouchDrag() {
    clearTimeout(touchDrag.timer);
    touchDrag.timer = null;
    clearDropIndicators();
    if (touchDrag.ghost) {
      touchDrag.ghost.remove();
      touchDrag.ghost = null;
    }
    if (touchDrag.srcCard) {
      touchDrag.srcCard.classList.remove('is-dragging');
      touchDrag.srcCard = null;
    }
    touchDrag.active = false;
    touchDrag.srcOrigIdx = null;
  }

  thumbnailGrid.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) {
        cleanupTouchDrag();
        return;
      }
      const card = e.target.closest('.page-card');
      if (!card) return;

      const touch = e.touches[0];
      touchDrag.startX = touch.clientX;
      touchDrag.startY = touch.clientY;
      touchDrag.srcCard = card;
      touchDrag.srcOrigIdx = Number(card.dataset.index);

      clearTimeout(touchDrag.timer);
      touchDrag.timer = setTimeout(() => {
        if (!touchDrag.srcCard) return;
        const rect = touchDrag.srcCard.getBoundingClientRect();
        touchDrag.active = true;
        touchDrag.offsetX = touchDrag.startX - rect.left;
        touchDrag.offsetY = touchDrag.startY - rect.top;
        touchDrag.srcCard.classList.add('is-dragging');
        touchDrag.ghost = createTouchGhost(touchDrag.srcCard, rect);
        moveTouchGhost(touchDrag.startX, touchDrag.startY);
        if (navigator.vibrate) {
          try {
            navigator.vibrate(15);
          } catch (_err) {}
        }
      }, 260);
    },
    { passive: true }
  );

  thumbnailGrid.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length !== 1) {
        cleanupTouchDrag();
        return;
      }
      const touch = e.touches[0];

      if (!touchDrag.active) {
        // 触发长按前手指移动超过 8px，取消拖拽让位给原生滚动
        const dx = touch.clientX - touchDrag.startX;
        const dy = touch.clientY - touchDrag.startY;
        if (dx * dx + dy * dy > 64) {
          clearTimeout(touchDrag.timer);
          touchDrag.timer = null;
        }
        return;
      }

      e.preventDefault();
      moveTouchGhost(touch.clientX, touch.clientY);

      // 靠近屏幕顶部/底部边缘时自动滚屏
      const edge = 72;
      if (touch.clientY < edge) {
        window.scrollBy(0, -10);
      } else if (touch.clientY > window.innerHeight - edge) {
        window.scrollBy(0, 10);
      }

      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      const targetCard = el && el.closest('.page-card');
      if (!targetCard) return;

      const targetOrigIdx = Number(targetCard.dataset.index);
      if (targetOrigIdx === touchDrag.srcOrigIdx) {
        clearDropIndicators();
        return;
      }

      const rect = targetCard.getBoundingClientRect();
      const insertAfter = touch.clientX > rect.left + rect.width / 2;

      if (lastDropTargetCard && lastDropTargetCard !== targetCard) {
        lastDropTargetCard.classList.remove('drop-before', 'drop-after');
      }
      targetCard.classList.toggle('drop-after', insertAfter);
      targetCard.classList.toggle('drop-before', !insertAfter);
      lastDropTargetCard = targetCard;
      lastInsertAfter = insertAfter;
    },
    { passive: false }
  );

  thumbnailGrid.addEventListener('touchend', () => {
    if (touchDrag.active) {
      const targetCard = lastDropTargetCard;
      const srcOrigIdx = touchDrag.srcOrigIdx;
      const insertAfter = lastInsertAfter;
      touchDrag.suppressClickUntil = Date.now() + 400;
      cleanupTouchDrag();
      if (targetCard) {
        reorderPage(srcOrigIdx, Number(targetCard.dataset.index), insertAfter);
      }
    } else {
      cleanupTouchDrag();
    }
  });

  thumbnailGrid.addEventListener('touchcancel', cleanupTouchDrag);

  // 防止移动端拖拽松手后触发多余的点击切换
  thumbnailGrid.addEventListener(
    'click',
    (e) => {
      if (Date.now() < touchDrag.suppressClickUntil) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    },
    true
  );

  // 快捷选页按钮（按当前展示顺序操作）
  smartSelectBtn.addEventListener('click', () => {
    autoAnalyzeDocument(state.sessionId, { force: true });
  });

  selectAllBtn.addEventListener('click', () => {
    state.userTouchedSelection = true;
    for (let i = 0; i < state.totalPages; i++) state.selected.add(i);
    updateSelectionUI();
  });

  selectNoneBtn.addEventListener('click', () => {
    state.userTouchedSelection = true;
    state.selected.clear();
    updateSelectionUI();
  });

  invertSelectionBtn.addEventListener('click', () => {
    state.userTouchedSelection = true;
    for (let i = 0; i < state.totalPages; i++) {
      if (state.selected.has(i)) {
        state.selected.delete(i);
      } else {
        state.selected.add(i);
      }
    }
    updateSelectionUI();
  });

  selectOddBtn.addEventListener('click', () => {
    state.userTouchedSelection = true;
    state.selected.clear();
    for (let pos = 0; pos < state.pageOrder.length; pos += 2) {
      state.selected.add(state.pageOrder[pos]);
    }
    updateSelectionUI();
  });

  selectEvenBtn.addEventListener('click', () => {
    state.userTouchedSelection = true;
    state.selected.clear();
    for (let pos = 1; pos < state.pageOrder.length; pos += 2) {
      state.selected.add(state.pageOrder[pos]);
    }
    updateSelectionUI();
  });

  resetOrderBtn.addEventListener('click', resetPageOrder);

  // 页码范围应用（按当前展示页码映射）
  rangeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const { pages, error } = parsePageRange(rangeInput.value, state.totalPages);
    if (error) {
      showToast(error, 'error');
      return;
    }
    state.userTouchedSelection = true;
    state.selected = new Set(Array.from(pages, (pos) => state.pageOrder[pos]));
    updateSelectionUI();
    showToast(`已选中 ${state.selected.size} 页`, 'info', 1800);
  });

  // 增强模块事件绑定
  whitenSlider.addEventListener('input', () => {
    state.userTouchedWhiten = true;
    state.whitenColor = null;
    state.whiten = Number(whitenSlider.value) / 100;
    updateEnhancementUI();
  });

  autoWhitenBtn.addEventListener('click', handleAutoWhiten);
  resetWhitenBtn.addEventListener('click', () => {
    state.userTouchedWhiten = true;
    resetEnhancement(true);
  });

  flattenToggle.addEventListener('change', () => {
    state.flatten = flattenToggle.checked;
    flattenQualityWrap.hidden = !state.flatten;
    updateSelectionUI();
  });

  flattenDpiSelect.addEventListener('change', () => {
    state.flattenDpi = Number(flattenDpiSelect.value) || 300;
  });

  exportBtn.addEventListener('click', handleExport);
})();
