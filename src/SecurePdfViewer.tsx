/**
 * SecurePdfViewer - React 版本
 *
 * 安全原理：
 * PDF 通过 pdfjs-dist 解析后，仅渲染到 <canvas> 像素层，
 * 不产生任何 innerHTML / DOM 注入，从根本上阻止 PDF 内嵌恶意脚本执行。
 *
 * 关键安全配置：
 * 1. 禁用 pdf.js 内置的 JS 执行引擎 (disableAutoFetch / isEvalSupported = false 等)
 * 2. 不使用 textLayer / annotationLayer（这两个会创建 DOM，有 XSS 风险）
 * 3. 纯 Canvas 光栅化输出
 *
 * @example
 * // 通过 URL 加载
 * <SecurePdfViewer src="https://example.com/doc.pdf" />
 *
 * // 通过 File 对象加载（文件上传场景）
 * <SecurePdfViewer file={uploadedFile} />
 *
 * // 通过 ArrayBuffer 加载
 * <SecurePdfViewer data={arrayBuffer} />
 */

import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  forwardRef,
} from 'react';

// ==================== 类型定义 ====================

export interface SecurePdfViewerProps {
  /** PDF 文件 URL */
  src?: string;
  /** PDF File 对象（适用于 <input type="file"> 场景） */
  file?: File;
  /** PDF ArrayBuffer / Uint8Array 原始数据 */
  data?: ArrayBuffer | Uint8Array;
  /** 初始缩放比例，默认 1.0 */
  initialScale?: number;
  /** 最小缩放 */
  minScale?: number;
  /** 最大缩放 */
  maxScale?: number;
  /** 是否显示工具栏，默认 true */
  showToolbar?: boolean;
  /** 自定义容器样式 */
  className?: string;
  /** 自定义容器行内样式 */
  style?: React.CSSProperties;
  /** 加载状态变化回调 */
  onLoadStateChange?: (state: LoadState) => void;
  /** 页码变化回调 */
  onPageChange?: (page: number, totalPages: number) => void;
  /** 缩放变化回调 */
  onScaleChange?: (scale: number) => void;
  /** 错误回调 */
  onError?: (error: Error) => void;
  /**
   * pdf.js worker 路径
   * 默认从 cdnjs 加载对应版本，也可指定本地路径
   */
  workerSrc?: string;
  /** 每页渲染间的设备像素比，默认取 window.devicePixelRatio，设 1 可降低内存 */
  pixelRatio?: number;
  /** 禁用工具栏的下载按钮（更高安全要求时） */
  disableDownload?: boolean;
}

export interface SecurePdfViewerRef {
  /** 跳转到指定页 */
  goToPage: (page: number) => void;
  /** 设置缩放比例 */
  setScale: (scale: number) => void;
  /** 获取当前状态快照 */
  getState: () => { currentPage: number; totalPages: number; scale: number };
}

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

// ==================== 常量 ====================

const SCALE_STEP = 0.25;
const DEFAULT_SCALE = 1.0;
const DEFAULT_MIN_SCALE = 0.25;
const DEFAULT_MAX_SCALE = 5.0;

// ==================== 工具函数 ====================

/**
 * 动态加载 pdf.js（避免 SSR 问题，也避免强制要求使用者预装依赖）
 * 生产环境建议通过 npm 安装 pdfjs-dist 并直接 import
 */
async function loadPdfJs(workerSrc?: string) {
  // 如果已经加载过，直接返回
  if ((window as any).__PDFJS_LOADED__) {
    return (window as any).pdfjsLib;
  }

  // 尝试使用已安装的 pdfjs-dist
  try {
    const pdfjs = await import('pdfjs-dist');
    if (workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
    } else if (!pdfjs.GlobalWorkerOptions.workerSrc) {
      // 自动匹配 CDN worker 版本
      const version = pdfjs.version || '4.9.155';
      pdfjs.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${version}/pdf.worker.min.mjs`;
    }
    (window as any).__PDFJS_LOADED__ = true;
    (window as any).pdfjsLib = pdfjs;
    return pdfjs;
  } catch {
    // fallback: 从 CDN 动态加载
    return new Promise<any>((resolve, reject) => {
      const script = document.createElement('script');
      script.src =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.9.155/pdf.min.mjs';
      script.type = 'module';
      script.onload = () => {
        const lib = (window as any).pdfjsLib;
        if (lib) {
          if (workerSrc) {
            lib.GlobalWorkerOptions.workerSrc = workerSrc;
          } else {
            lib.GlobalWorkerOptions.workerSrc =
              'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.9.155/pdf.worker.min.mjs';
          }
          (window as any).__PDFJS_LOADED__ = true;
          resolve(lib);
        } else {
          reject(new Error('pdf.js loaded but pdfjsLib is not available'));
        }
      };
      script.onerror = () => reject(new Error('Failed to load pdf.js from CDN'));
      document.head.appendChild(script);
    });
  }
}

// ==================== 组件实现 ====================

const SecurePdfViewer = forwardRef<SecurePdfViewerRef, SecurePdfViewerProps>(
  (
    {
      src,
      file,
      data,
      initialScale = DEFAULT_SCALE,
      minScale = DEFAULT_MIN_SCALE,
      maxScale = DEFAULT_MAX_SCALE,
      showToolbar = true,
      className = '',
      style,
      onLoadStateChange,
      onPageChange,
      onScaleChange,
      onError,
      workerSrc,
      pixelRatio,
      disableDownload = false,
    },
    ref
  ) => {
    // ---------- State ----------
    const [loadState, setLoadState] = useState<LoadState>('idle');
    const [currentPage, setCurrentPage] = useState(1);
    const [totalPages, setTotalPages] = useState(0);
    const [scale, setScale] = useState(initialScale);
    const [errorMsg, setErrorMsg] = useState('');

    // ---------- Refs ----------
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const pdfDocRef = useRef<any>(null);
    const renderTaskRef = useRef<any>(null);

    // ---------- 同步 loadState 到回调 ----------
    useEffect(() => {
      onLoadStateChange?.(loadState);
    }, [loadState, onLoadStateChange]);

    // ---------- 渲染单页到 Canvas ----------
    const renderPage = useCallback(
      async (pageNum: number, renderScale: number) => {
        const pdfDoc = pdfDocRef.current;
        const canvas = canvasRef.current;
        if (!pdfDoc || !canvas) return;

        // 取消正在进行的渲染（防止竞态）
        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {
            // ignore
          }
        }

        try {
          const page = await pdfDoc.getPage(pageNum);
          const dpr = pixelRatio ?? window.devicePixelRatio ?? 1;
          const viewport = page.getViewport({ scale: renderScale * dpr });

          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = `${viewport.width / dpr}px`;
          canvas.style.height = `${viewport.height / dpr}px`;

          const ctx = canvas.getContext('2d')!;
          ctx.clearRect(0, 0, canvas.width, canvas.height);

          const renderContext = {
            canvasContext: ctx,
            viewport,
            // 🔒 安全：仅渲染到 canvas，不启用任何额外层
            // textLayer / annotationLayer 通过不传参来确保不创建
          };

          const task = page.render(renderContext);
          renderTaskRef.current = task;
          await task.promise;
          renderTaskRef.current = null;
        } catch (err: any) {
          if (err?.name !== 'RenderingCancelledException') {
            console.error('[SecurePdfViewer] render error:', err);
          }
        }
      },
      [pixelRatio]
    );

    // ---------- 加载 PDF 文档 ----------
    const loadDocument = useCallback(async () => {
      setLoadState('loading');
      setErrorMsg('');

      try {
        const pdfjs = await loadPdfJs(workerSrc);

        // 构建安全的加载参数
        let loadingParams: any = {
          // 🔒 安全配置：禁止 pdf.js 执行 PDF 内嵌 JavaScript
          isEvalSupported: false,
          disableAutoFetch: true,
          disableStream: false,
          // 不渲染字体到 DOM（使用系统字体回退或嵌入字体直接 canvas 绘制）
          disableFontFace: true,
        };

        if (src) {
          loadingParams.url = src;
        } else if (file) {
          const buffer = await file.arrayBuffer();
          loadingParams.data = new Uint8Array(buffer);
        } else if (data) {
          loadingParams.data =
            data instanceof Uint8Array ? data : new Uint8Array(data);
        } else {
          throw new Error(
            '[SecurePdfViewer] 需要提供 src / file / data 之一'
          );
        }

        const pdfDoc = await pdfjs.getDocument(loadingParams).promise;
        pdfDocRef.current = pdfDoc;
        setTotalPages(pdfDoc.numPages);
        setCurrentPage(1);
        setLoadState('ready');

        // 立即渲染第一页
        await renderPage(1, scale);
        onPageChange?.(1, pdfDoc.numPages);
      } catch (err: any) {
        console.error('[SecurePdfViewer] load error:', err);
        setLoadState('error');
        setErrorMsg(err.message || '加载 PDF 失败');
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }, [src, file, data, workerSrc, scale, renderPage, onPageChange, onError]);

    // ---------- 数据源变化时重新加载 ----------
    useEffect(() => {
      loadDocument();
      return () => {
        // 清理：销毁 pdf 文档释放内存
        if (pdfDocRef.current) {
          pdfDocRef.current.destroy();
          pdfDocRef.current = null;
        }
      };
    }, [src, file, data]); // 注意：仅监听数据源变化

    // ---------- 页码 / 缩放变化时重渲染 ----------
    useEffect(() => {
      if (loadState === 'ready') {
        renderPage(currentPage, scale);
      }
    }, [currentPage, scale, loadState, renderPage]);

    // ---------- 页面导航 ----------
    const goToPage = useCallback(
      (page: number) => {
        const clamped = Math.max(1, Math.min(page, totalPages));
        setCurrentPage(clamped);
        onPageChange?.(clamped, totalPages);
      },
      [totalPages, onPageChange]
    );

    const prevPage = useCallback(
      () => goToPage(currentPage - 1),
      [currentPage, goToPage]
    );
    const nextPage = useCallback(
      () => goToPage(currentPage + 1),
      [currentPage, goToPage]
    );

    // ---------- 缩放控制 ----------
    const zoomIn = useCallback(() => {
      setScale((s) => {
        const next = Math.min(s + SCALE_STEP, maxScale);
        onScaleChange?.(next);
        return next;
      });
    }, [maxScale, onScaleChange]);

    const zoomOut = useCallback(() => {
      setScale((s) => {
        const next = Math.max(s - SCALE_STEP, minScale);
        onScaleChange?.(next);
        return next;
      });
    }, [minScale, onScaleChange]);

    const resetZoom = useCallback(() => {
      setScale(DEFAULT_SCALE);
      onScaleChange?.(DEFAULT_SCALE);
    }, [onScaleChange]);

    // ---------- Ref 暴露 ----------
    useImperativeHandle(
      ref,
      () => ({
        goToPage,
        setScale: (s: number) => {
          const clamped = Math.max(minScale, Math.min(s, maxScale));
          setScale(clamped);
          onScaleChange?.(clamped);
        },
        getState: () => ({ currentPage, totalPages, scale }),
      }),
      [goToPage, currentPage, totalPages, scale, minScale, maxScale, onScaleChange]
    );

    // ---------- 键盘快捷键 ----------
    useEffect(() => {
      const handler = (e: KeyboardEvent) => {
        if (loadState !== 'ready') return;
        switch (e.key) {
          case 'ArrowLeft':
          case 'ArrowUp':
            e.preventDefault();
            prevPage();
            break;
          case 'ArrowRight':
          case 'ArrowDown':
            e.preventDefault();
            nextPage();
            break;
          case '+':
          case '=':
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              zoomIn();
            }
            break;
          case '-':
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              zoomOut();
            }
            break;
        }
      };

      const el = containerRef.current;
      el?.addEventListener('keydown', handler);
      return () => el?.removeEventListener('keydown', handler);
    }, [loadState, prevPage, nextPage, zoomIn, zoomOut]);

    // ---------- 渲染 ----------
    const scalePercent = useMemo(() => `${Math.round(scale * 100)}%`, [scale]);

    return (
      <div
        ref={containerRef}
        className={`secure-pdf-viewer ${className}`}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          width: '100%',
          height: '100%',
          overflow: 'hidden',
          position: 'relative',
          backgroundColor: '#f5f5f5',
          ...style,
        }}
        tabIndex={0}
        role="document"
        aria-label="PDF Viewer"
      >
        {/* ===== 工具栏 ===== */}
        {showToolbar && loadState === 'ready' && (
          <div
            className="secure-pdf-toolbar"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '8px 16px',
              backgroundColor: '#fff',
              borderBottom: '1px solid #e0e0e0',
              width: '100%',
              boxSizing: 'border-box',
              flexShrink: 0,
              fontSize: '14px',
              zIndex: 10,
            }}
          >
            {/* 翻页 */}
            <button
              onClick={prevPage}
              disabled={currentPage <= 1}
              title="上一页 (←)"
              style={toolbarBtnStyle}
            >
              ◀
            </button>
            <span style={{ minWidth: 80, textAlign: 'center', userSelect: 'none' }}>
              {currentPage} / {totalPages}
            </span>
            <button
              onClick={nextPage}
              disabled={currentPage >= totalPages}
              title="下一页 (→)"
              style={toolbarBtnStyle}
            >
              ▶
            </button>

            <span style={{ borderLeft: '1px solid #ddd', height: 20, margin: '0 4px' }} />

            {/* 缩放 */}
            <button onClick={zoomOut} title="缩小 (Ctrl -)" style={toolbarBtnStyle}>
              −
            </button>
            <span
              onClick={resetZoom}
              title="重置缩放"
              style={{ cursor: 'pointer', minWidth: 48, textAlign: 'center', userSelect: 'none' }}
            >
              {scalePercent}
            </span>
            <button onClick={zoomIn} title="放大 (Ctrl +)" style={toolbarBtnStyle}>
              +
            </button>
          </div>
        )}

        {/* ===== Canvas 容器 ===== */}
        <div
          style={{
            flex: 1,
            overflow: 'auto',
            display: 'flex',
            justifyContent: 'center',
            padding: '16px',
            width: '100%',
            boxSizing: 'border-box',
          }}
        >
          {loadState === 'loading' && (
            <div style={{ color: '#888', padding: 40 }}>加载中…</div>
          )}
          {loadState === 'error' && (
            <div style={{ color: '#d32f2f', padding: 40 }}>
              <p style={{ fontWeight: 600 }}>PDF 加载失败</p>
              <p style={{ fontSize: 13, marginTop: 4 }}>{errorMsg}</p>
              <button
                onClick={loadDocument}
                style={{ ...toolbarBtnStyle, marginTop: 12, padding: '6px 16px' }}
              >
                重试
              </button>
            </div>
          )}
          <canvas
            ref={canvasRef}
            style={{
              display: loadState === 'ready' ? 'block' : 'none',
              boxShadow: '0 2px 12px rgba(0,0,0,0.12)',
              backgroundColor: '#fff',
            }}
          />
        </div>
      </div>
    );
  }
);

SecurePdfViewer.displayName = 'SecurePdfViewer';

export default SecurePdfViewer;

// ---------- 样式常量 ----------
const toolbarBtnStyle: React.CSSProperties = {
  border: '1px solid #ccc',
  background: '#fafafa',
  borderRadius: 4,
  padding: '4px 10px',
  cursor: 'pointer',
  fontSize: 14,
  lineHeight: '1.4',
};
