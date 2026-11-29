/**
 * 无损矢量 PDF 反色核心引擎（基于 pdf-lib 原地修改）
 *
 * 原理：
 * 不进行光栅化，保留原页面所有矢量文字、图片、书签目录和超链接。
 * 对选中的页面原地执行三层叠加：
 *   1. 底层：覆盖整个 MediaBox 的纯白矩形（补齐 PDF 默认透明背景）
 *   2. 中间层：将原页面内容流封装为 Form XObject（隔离图形状态，防止污染）
 *   3. 顶层：设置 ExtGState 混合模式为 /Difference，覆盖纯白矩形（|Cb - 1| = 1 - Cb）
 */
(function (globalScope) {
  'use strict';

  function getPDFLib() {
    if (typeof globalScope.PDFLib !== 'undefined') {
      return globalScope.PDFLib;
    }
    if (typeof require === 'function') {
      return require('../vendor/pdf-lib.min.js');
    }
    throw new Error('PDFLib 未加载');
  }

  /**
   * 向上查找页面继承的字典属性（如 /Resources 或 /MediaBox）
   */
  function lookupInherited(context, pageNode, keyName) {
    let current = pageNode;
    const visited = new Set();
    while (current && !visited.has(current)) {
      visited.add(current);
      const val = current.get(keyName);
      if (val !== undefined) {
        return val;
      }
      const parentRef = current.get(getPDFLib().PDFName.of('Parent'));
      current = parentRef ? context.lookup(parentRef) : null;
    }
    return undefined;
  }

  /**
   * 解码单个内容流为 Uint8Array
   */
  function extractStreamBytes(PDFLib, stream) {
    if (stream instanceof PDFLib.PDFRawStream) {
      try {
        return PDFLib.decodePDFRawStream(stream).decode();
      } catch (_err) {
        return stream.getContents();
      }
    }
    if (typeof stream.getUnencodedContents === 'function') {
      return stream.getUnencodedContents();
    }
    if (typeof stream.getContents === 'function') {
      return stream.getContents();
    }
    return new Uint8Array(0);
  }

  /**
   * 合并多个 Uint8Array，中间以换行符分隔
   */
  function concatByteArrays(chunks) {
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];

    let totalLen = 0;
    for (let i = 0; i < chunks.length; i++) {
      totalLen += chunks[i].length + (i > 0 ? 1 : 0);
    }
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) {
        merged[offset++] = 10; // '\n'
      }
      merged.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return merged;
  }

  /**
   * 读取页面的全部原始内容流字节
   */
  function readPageContentBytes(PDFLib, context, pageNode) {
    const contentsObj = pageNode.get(PDFLib.PDFName.of('Contents'));
    if (!contentsObj) {
      return new Uint8Array(0);
    }
    const resolved = context.lookup(contentsObj);
    if (!resolved) {
      return new Uint8Array(0);
    }

    const chunks = [];
    if (resolved instanceof PDFLib.PDFArray) {
      for (let i = 0; i < resolved.size(); i++) {
        const item = context.lookup(resolved.get(i));
        if (item) {
          chunks.push(extractStreamBytes(PDFLib, item));
        }
      }
    } else {
      chunks.push(extractStreamBytes(PDFLib, resolved));
    }
    return concatByteArrays(chunks);
  }

  /**
   * 格式化数字，避免科学计数法写入 PDF 内容流
   */
  function fmtNum(n) {
    if (!Number.isFinite(n)) return '0';
    return Number(n.toFixed(4)).toString();
  }

  /**
   * 规范化去灰底（ColorDodge）RGB 参数，范围限制在 [0, 0.75] 防止除零
   */
  function resolveWhitenRgb(options) {
    if (!options) return null;
    const clamp = (v) => Math.max(0, Math.min(0.75, Number(v) || 0));

    if (options.whitenColor) {
      const r = clamp(options.whitenColor.r);
      const g = clamp(options.whitenColor.g);
      const b = clamp(options.whitenColor.b);
      if (r > 0 || g > 0 || b > 0) {
        return { r, g, b };
      }
      return null;
    }

    if (typeof options.whiten === 'number' && options.whiten > 0) {
      const t = clamp(options.whiten);
      return { r: t, g: t, b: t };
    }

    return null;
  }

  /**
   * 检查 pageOrder 是否为合法且不同于默认顺序 [0, 1, ..., n-1] 的排列
   */
  function isCustomPageOrder(pageOrder, totalPages) {
    if (!Array.isArray(pageOrder) || pageOrder.length !== totalPages) {
      return false;
    }
    const seen = new Set();
    let changed = false;
    for (let i = 0; i < totalPages; i++) {
      const idx = pageOrder[i];
      if (!Number.isInteger(idx) || idx < 0 || idx >= totalPages || seen.has(idx)) {
        return false;
      }
      seen.add(idx);
      if (idx !== i) changed = true;
    }
    return changed;
  }

  /**
   * 在重排页面前，将可能继承自中间 /Pages 节点的属性显式固化到页面字典
   */
  function materializeInheritedPageProps(PDFLib, context, pageNode) {
    const { PDFName } = PDFLib;
    const keys = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
    for (const k of keys) {
      const name = PDFName.of(k);
      if (pageNode.get(name) === undefined) {
        const inherited = lookupInherited(context, pageNode, name);
        if (inherited !== undefined) {
          pageNode.set(name, inherited);
        }
      }
    }
  }

  /**
   * 对指定页码集合执行原地无损反色（支持可选的 /ColorDodge 去灰底增强与页面重排）
   *
   * @param {Uint8Array|ArrayBuffer} pdfBytes 原始 PDF 字节
   * @param {Set<number>|number[]} selectedPages 需要反色的 0-based 原页码集合
   * @param {(done: number, total: number) => void | { whiten?: number, whitenColor?: { r: number, g: number, b: number }, pageOrder?: number[] }} [optionsOrProgress]
   * @param {(done: number, total: number) => void} [maybeProgress] 进度回调
   * @returns {Promise<Uint8Array>} 处理后的完整 PDF 字节
   */
  async function invertPdfPages(pdfBytes, selectedPages, optionsOrProgress, maybeProgress) {
    const PDFLib = getPDFLib();
    const { PDFDocument, PDFName } = PDFLib;

    let options = null;
    let onProgress = maybeProgress;
    if (typeof optionsOrProgress === 'function') {
      onProgress = optionsOrProgress;
    } else if (optionsOrProgress && typeof optionsOrProgress === 'object') {
      options = optionsOrProgress;
    }

    const whitenRgb = resolveWhitenRgb(options);
    const selectedSet =
      selectedPages instanceof Set ? selectedPages : new Set(selectedPages);

    const pdfDoc = await PDFDocument.load(pdfBytes, {
      ignoreEncryption: true,
    });
    const context = pdfDoc.context;
    const pages = pdfDoc.getPages();
    const totalSelected = selectedSet.size;
    const needReorder = isCustomPageOrder(options && options.pageOrder, pages.length);

    if (totalSelected === 0 && !needReorder) {
      return pdfDoc.save({ useObjectStreams: true });
    }

    // 共享一个 /Difference 混合模式的 ExtGState 间接对象
    const gsInvRef =
      totalSelected > 0
        ? context.register(
            context.obj({
              Type: 'ExtGState',
              BM: 'Difference',
            })
          )
        : null;

    // 若开启去灰底增强，共享一个 /ColorDodge 混合模式的 ExtGState
    const gsDodgeRef =
      totalSelected > 0 && whitenRgb
        ? context.register(
            context.obj({
              Type: 'ExtGState',
              BM: 'ColorDodge',
            })
          )
        : null;

    const transparencyGroup = () =>
      context.obj({
        Type: 'Group',
        S: 'Transparency',
        CS: 'DeviceRGB',
        I: false,
        K: false,
      });

    let processed = 0;

    for (let i = 0; i < pages.length; i++) {
      if (!selectedSet.has(i)) continue;

      const page = pages[i];
      const pageNode = page.node;
      const { x, y, width, height } = page.getMediaBox();
      const x1 = x + width;
      const y1 = y + height;

      // 1. 提取原页面内容流并封装为 Form XObject
      const originalBytes = readPageContentBytes(PDFLib, context, pageNode);
      const origResources =
        lookupInherited(context, pageNode, PDFName.of('Resources')) ||
        context.obj({});

      const formStream = context.flateStream(originalBytes, {
        Type: 'XObject',
        Subtype: 'Form',
        FormType: 1,
        BBox: [x, y, x1, y1],
        Resources: origResources,
        Group: transparencyGroup(),
      });
      const formRef = context.register(formStream);

      // 2. 为页面设置 RGB 透明组与新的独立资源字典（避免与原资源命名冲突）
      pageNode.set(PDFName.of('Group'), transparencyGroup());
      const extGStateMap = { GSInv: gsInvRef };
      if (gsDodgeRef) {
        extGStateMap.GSDodge = gsDodgeRef;
      }
      pageNode.set(
        PDFName.of('Resources'),
        context.obj({
          XObject: {
            FmOrig: formRef,
          },
          ExtGState: extGStateMap,
        })
      );

      // 3. 构造绘制指令流：纯白底 -> 原页面 Form -> /Difference 纯白遮罩 [-> /ColorDodge 去灰底]
      const rect = `${fmtNum(x)} ${fmtNum(y)} ${fmtNum(width)} ${fmtNum(height)} re`;
      const bgOps = `q\n1 1 1 rg\n${rect}\nf\nQ\n`;
      const fgOps = `q\n/FmOrig Do\nQ\n`;
      const overlayOps = `q\n/GSInv gs\n1 1 1 rg\n${rect}\nf\nQ\n`;

      const contentRefs = [
        context.register(context.flateStream(bgOps)),
        context.register(context.flateStream(fgOps)),
        context.register(context.flateStream(overlayOps)),
      ];

      if (whitenRgb) {
        const dodgeOps = `q\n/GSDodge gs\n${fmtNum(whitenRgb.r)} ${fmtNum(whitenRgb.g)} ${fmtNum(whitenRgb.b)} rg\n${rect}\nf\nQ\n`;
        contentRefs.push(context.register(context.flateStream(dodgeOps)));
      }

      pageNode.set(PDFName.of('Contents'), context.obj(contentRefs));

      processed++;
      if (typeof onProgress === 'function') {
        onProgress(processed, totalSelected);
      }
      // 每处理 15 页让出主线程，保持浏览器进度条流畅响应
      if (processed % 15 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    // 4. 若用户拖拽调整了页面顺序，则原地重排页面树
    if (needReorder) {
      for (let i = 0; i < pages.length; i++) {
        materializeInheritedPageProps(PDFLib, context, pages[i].node);
      }
      while (pdfDoc.getPageCount() > 0) {
        pdfDoc.removePage(0);
      }
      for (let i = 0; i < options.pageOrder.length; i++) {
        pdfDoc.addPage(pages[options.pageOrder[i]]);
      }
    }

    return pdfDoc.save({ useObjectStreams: true });
  }

  /**
   * 解析用户输入的页码范围字符串（1-based），如 "1-3, 5, 8-10"
   *
   * @param {string} input
   * @param {number} totalPages
   * @returns {{ pages: Set<number>, error: string | null }} 0-based 页码集合
   */
  function parsePageRange(input, totalPages) {
    const pages = new Set();
    const trimmed = (input || '').trim();
    if (!trimmed) {
      return { pages, error: null };
    }

    const tokens = trimmed.split(/[,，、\s]+/).filter(Boolean);
    for (const token of tokens) {
      const rangeMatch = token.match(/^(\d+)\s*[-–—~]\s*(\d+)$/);
      if (rangeMatch) {
        let start = parseInt(rangeMatch[1], 10);
        let end = parseInt(rangeMatch[2], 10);
        if (start > end) {
          const tmp = start;
          start = end;
          end = tmp;
        }
        if (start < 1 || end > totalPages) {
          return {
            pages: new Set(),
            error: `页码范围 ${token} 超出总页数（1–${totalPages}）`,
          };
        }
        for (let p = start; p <= end; p++) {
          pages.add(p - 1);
        }
      } else if (/^\d+$/.test(token)) {
        const p = parseInt(token, 10);
        if (p < 1 || p > totalPages) {
          return {
            pages: new Set(),
            error: `页码 ${p} 超出总页数（1–${totalPages}）`,
          };
        }
        pages.add(p - 1);
      } else {
        return {
          pages: new Set(),
          error: `无法识别的页码格式：“${token}”`,
        };
      }
    }

    return { pages, error: null };
  }

  /**
   * 对 RGBA 像素数组原地执行与 PDF /Difference + /ColorDodge 完全等价的变换
   * 使用 256 项查表法（LUT），高分辨率画布也能在数毫秒内完成
   *
   * @param {Uint8ClampedArray|Uint8Array} rgbaData
   * @param {{ r: number, g: number, b: number } | null} whitenRgb
   */
  function applyInvertAndWhitenPixels(rgbaData, whitenRgb) {
    const buildLut = (w) => {
      const lut = new Uint8Array(256);
      const denom = w > 0 ? Math.max(0.25, 1 - w) : 1;
      for (let v = 0; v < 256; v++) {
        const inv = 255 - v;
        lut[v] = w > 0 ? Math.min(255, Math.round(inv / denom)) : inv;
      }
      return lut;
    };

    const lutR = buildLut(whitenRgb ? whitenRgb.r : 0);
    const lutG = buildLut(whitenRgb ? whitenRgb.g : 0);
    const lutB = buildLut(whitenRgb ? whitenRgb.b : 0);

    for (let i = 0; i < rgbaData.length; i += 4) {
      rgbaData[i] = lutR[rgbaData[i]];
      rgbaData[i + 1] = lutG[rgbaData[i + 1]];
      rgbaData[i + 2] = lutB[rgbaData[i + 2]];
    }
  }

  /**
   * 将 Canvas 编码为 JPEG Uint8Array
   */
  function canvasToJpegBytes(canvas, quality) {
    return new Promise((resolve, reject) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              reject(new Error('Canvas 编码 JPEG 失败'));
              return;
            }
            blob.arrayBuffer().then(
              (buf) => resolve(new Uint8Array(buf)),
              reject
            );
          },
          'image/jpeg',
          quality
        );
      } else {
        try {
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          const base64 = dataUrl.split(',')[1];
          const bin = atob(base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
          }
          resolve(bytes);
        } catch (err) {
          reject(err);
        }
      }
    });
  }

  /**
   * 拍照式最终封装（扁平化）：逐页高分辨率渲染为静态 JPEG 并按原物理尺寸封装为标准 PDF
   * 彻底摆脱阅读器/打印机对 PDF 透明混合模式的依赖，100% 所见即所得
   *
   * @param {object} pdfJsDoc 已加载的 pdf.js 文档实例
   * @param {Set<number>|number[]} selectedPages 需要反色的 0-based 原页码集合
   * @param {{ whiten?: number, whitenColor?: { r: number, g: number, b: number }, pageOrder?: number[], dpi?: number, jpegQuality?: number }} [options]
   * @param {(done: number, total: number) => void} [onProgress]
   * @returns {Promise<Uint8Array>}
   */
  async function exportFlattenedPdf(pdfJsDoc, selectedPages, options, onProgress) {
    const PDFLib = getPDFLib();
    const { PDFDocument } = PDFLib;

    const opts = options || {};
    const selectedSet =
      selectedPages instanceof Set ? selectedPages : new Set(selectedPages);
    const whitenRgb = resolveWhitenRgb(opts);
    const dpi = Math.max(72, Math.min(600, Number(opts.dpi) || 300));
    const jpegQuality = Math.max(0.5, Math.min(0.98, Number(opts.jpegQuality) || 0.93));
    const isIOS =
      typeof navigator !== 'undefined' &&
      /iPad|iPhone|iPod/.test(navigator.userAgent || '');
    // iOS Safari 单画布硬件像素上限约 16.7M，桌面端放宽至 50M 以完整支持 600 DPI A4
    const MAX_EDGE_PX = isIOS ? 4096 : 8192;
    const MAX_AREA_PX = isIOS ? 16000000 : 50000000;

    const totalPages = pdfJsDoc.numPages;
    const order =
      Array.isArray(opts.pageOrder) && opts.pageOrder.length === totalPages
        ? opts.pageOrder
        : Array.from({ length: totalPages }, (_, i) => i);

    const outDoc = await PDFDocument.create();

    for (let pos = 0; pos < order.length; pos++) {
      const origIdx = order[pos];
      const pdfJsPage = await pdfJsDoc.getPage(origIdx + 1);
      const baseVp = pdfJsPage.getViewport({ scale: 1 });

      // 按目标 DPI 计算渲染倍率，同时受限于单边与总像素安全上限
      const desiredScale = dpi / 72;
      const maxEdge = Math.max(baseVp.width, baseVp.height, 1);
      const baseArea = Math.max(baseVp.width * baseVp.height, 1);
      const scale = Math.min(
        desiredScale,
        MAX_EDGE_PX / maxEdge,
        Math.sqrt(MAX_AREA_PX / baseArea)
      );
      const vp = pdfJsPage.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));

      const ctx = canvas.getContext('2d', {
        alpha: false,
        willReadFrequently: true,
      });

      // 先铺纯白底
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await pdfJsPage.render({ canvasContext: ctx, viewport: vp }).promise;

      if (selectedSet.has(origIdx)) {
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        applyInvertAndWhitenPixels(imgData.data, whitenRgb);
        ctx.putImageData(imgData, 0, 0);
      }

      const jpgBytes = await canvasToJpegBytes(canvas, jpegQuality);

      // 立刻释放离屏画布显存/内存
      canvas.width = 0;
      canvas.height = 0;
      if (typeof pdfJsPage.cleanup === 'function') {
        pdfJsPage.cleanup();
      }

      const embeddedJpg = await outDoc.embedJpg(jpgBytes);
      const outPage = outDoc.addPage([baseVp.width, baseVp.height]);
      outPage.drawImage(embeddedJpg, {
        x: 0,
        y: 0,
        width: baseVp.width,
        height: baseVp.height,
      });

      if (typeof onProgress === 'function') {
        onProgress(pos + 1, order.length);
      }

      // 每页让出主线程，保证进度条刷新与页面流畅
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    return outDoc.save({ useObjectStreams: true });
  }

  /**
   * 读取 JPEG 文件的 EXIF Orientation（1 = 正常，2~8 = 需要旋转/翻转）
   */
  function getJpegExifOrientation(bytes) {
    if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      return 1;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    while (offset + 4 < bytes.length) {
      const marker = view.getUint16(offset, false);
      offset += 2;
      if (marker === 0xffe1) {
        // EXIF APP1
        if (offset + 8 > bytes.length) return 1;
        if (view.getUint32(offset + 2, false) !== 0x45786966) return 1; // "Exif"
        const tiffStart = offset + 8;
        if (tiffStart + 8 > bytes.length) return 1;
        const little = view.getUint16(tiffStart, false) === 0x4949;
        const firstIfdOffset = view.getUint32(tiffStart + 4, little);
        const dirStart = tiffStart + firstIfdOffset;
        if (dirStart + 2 > bytes.length) return 1;
        const entries = view.getUint16(dirStart, little);
        for (let i = 0; i < entries; i++) {
          const entryOffset = dirStart + 2 + i * 12;
          if (entryOffset + 12 > bytes.length) break;
          if (view.getUint16(entryOffset, little) === 0x0112) {
            return view.getUint16(entryOffset + 8, little);
          }
        }
        return 1;
      }
      if ((marker & 0xff00) !== 0xff00) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2) break;
      offset += segLen;
    }
    return 1;
  }

  function isPdfFile(file) {
    if (!file) return false;
    return (
      file.type === 'application/pdf' ||
      /\.pdf$/i.test(file.name || '')
    );
  }

  function isImageFile(file) {
    if (!file) return false;
    return (
      (file.type && file.type.startsWith('image/')) ||
      /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(file.name || '')
    );
  }

  /**
   * 通过浏览器解码图片（自动应用 EXIF 旋转）并输出为规范化的 JPEG 字节
   */
  async function rasterizeImageFileToJpeg(file, quality = 0.94) {
    let source;
    let width;
    let height;
    let needsRevokeUrl = null;

    if (typeof createImageBitmap === 'function') {
      source = await createImageBitmap(file);
      width = source.width;
      height = source.height;
    } else {
      needsRevokeUrl = URL.createObjectURL(file);
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(`无法解码图片：${file.name}`));
        img.src = needsRevokeUrl;
      });
      width = source.naturalWidth || source.width;
      height = source.naturalHeight || source.height;
    }

    try {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const bytes = await canvasToJpegBytes(canvas, quality);
      canvas.width = 0;
      canvas.height = 0;
      return bytes;
    } finally {
      if (source && typeof source.close === 'function') {
        source.close();
      }
      if (needsRevokeUrl) {
        URL.revokeObjectURL(needsRevokeUrl);
      }
    }
  }

  /**
   * 按 A4 比例（长边 841.89 pt）计算图片对应的 PDF 物理页面尺寸，保持原纵横比不裁切
   */
  function computeImagePageSize(imgWidth, imgHeight) {
    const A4_LONG = 841.89;
    const w = Math.max(1, imgWidth);
    const h = Math.max(1, imgHeight);
    const scale = A4_LONG / Math.max(w, h);
    return {
      width: Number((w * scale).toFixed(2)),
      height: Number((h * scale).toFixed(2)),
    };
  }

  /**
   * 将单张图片嵌入目标 PDFDocument 的新页面
   */
  async function embedImageFileAsPage(pdfDoc, file) {
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    const name = (file.name || '').toLowerCase();
    const isPng =
      file.type === 'image/png' ||
      name.endsWith('.png') ||
      (rawBytes.length >= 4 &&
        rawBytes[0] === 0x89 &&
        rawBytes[1] === 0x50 &&
        rawBytes[2] === 0x4e &&
        rawBytes[3] === 0x47);
    const isJpeg =
      file.type === 'image/jpeg' ||
      name.endsWith('.jpg') ||
      name.endsWith('.jpeg') ||
      (rawBytes.length >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xd8);

    let embedded;
    if (isPng) {
      try {
        embedded = await pdfDoc.embedPng(rawBytes);
      } catch (_err) {
        const fallbackJpg = await rasterizeImageFileToJpeg(file);
        embedded = await pdfDoc.embedJpg(fallbackJpg);
      }
    } else if (isJpeg && getJpegExifOrientation(rawBytes) === 1) {
      try {
        embedded = await pdfDoc.embedJpg(rawBytes);
      } catch (_err) {
        const fallbackJpg = await rasterizeImageFileToJpeg(file);
        embedded = await pdfDoc.embedJpg(fallbackJpg);
      }
    } else {
      // 带 EXIF 旋转的手机照片或 WebP/GIF/BMP 等格式，经浏览器解码归正后嵌入
      const normalizedJpg = await rasterizeImageFileToJpeg(file);
      embedded = await pdfDoc.embedJpg(normalizedJpg);
    }

    const { width, height } = computeImagePageSize(embedded.width, embedded.height);
    const page = pdfDoc.addPage([width, height]);
    page.drawImage(embedded, { x: 0, y: 0, width, height });
  }

  /**
   * 将用户选择的一个或多个文件（PDF / 图片 / 混合）统一转换为工作 PDF 字节
   * - 单个 PDF：直接原样返回，完整保留原书签目录与超链接
   * - 图片或多个文件：按自然文件名顺序合并为标准 PDF
   *
   * @param {File[]|FileList} fileList
   * @returns {Promise<{ bytes: Uint8Array, displayName: string, totalSize: number }>}
   */
  async function buildPdfFromFiles(fileList) {
    const PDFLib = getPDFLib();
    const { PDFDocument } = PDFLib;

    const validFiles = Array.from(fileList || []).filter(
      (f) => isPdfFile(f) || isImageFile(f)
    );
    if (validFiles.length === 0) {
      throw new Error('UNSUPPORTED_FILE');
    }

    const totalSize = validFiles.reduce((sum, f) => sum + (f.size || 0), 0);

    // 单个 PDF：零拷贝直接透传，保留完整原文档结构
    if (validFiles.length === 1 && isPdfFile(validFiles[0])) {
      const bytes = new Uint8Array(await validFiles[0].arrayBuffer());
      return {
        bytes,
        displayName: validFiles[0].name,
        totalSize,
      };
    }

    // 多文件按自然文件名排序（例如 IMG_2.jpg 排在 IMG_10.jpg 前）
    const orderedFiles =
      validFiles.length > 1
        ? validFiles
            .slice()
            .sort((a, b) =>
              (a.name || '').localeCompare(b.name || '', undefined, {
                numeric: true,
                sensitivity: 'base',
              })
            )
        : validFiles;

    const mergedDoc = await PDFDocument.create();

    for (const file of orderedFiles) {
      if (isPdfFile(file)) {
        const srcBytes = new Uint8Array(await file.arrayBuffer());
        const srcDoc = await PDFDocument.load(srcBytes, {
          ignoreEncryption: true,
        });
        const copiedPages = await mergedDoc.copyPages(
          srcDoc,
          srcDoc.getPageIndices()
        );
        for (const p of copiedPages) {
          mergedDoc.addPage(p);
        }
      } else if (isImageFile(file)) {
        await embedImageFileAsPage(mergedDoc, file);
      }
    }

    const bytes = await mergedDoc.save({ useObjectStreams: true });
    const firstBase =
      (orderedFiles[0].name || 'images').replace(/\.[^.]+$/, '') || 'images';
    const displayName =
      orderedFiles.length === 1
        ? `${firstBase}.pdf`
        : `${firstBase} 等 ${orderedFiles.length} 个文件.pdf`;

    return {
      bytes,
      displayName,
      totalSize: bytes.length,
    };
  }

  const exported = {
    invertPdfPages,
    exportFlattenedPdf,
    applyInvertAndWhitenPixels,
    buildPdfFromFiles,
    parsePageRange,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    globalScope.PDFInverter = exported;
  }
})(typeof window !== 'undefined' ? window : globalThis);


