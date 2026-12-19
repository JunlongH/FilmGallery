import { getStrictSourcePath } from '@filmgallery/shared/sourcePathResolver';
import { getDownloadFilename } from '@filmgallery/shared/downloadFilename';
import { refreshPhotoVisibility } from '../lib/photoVisibility';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo, lazy, Suspense } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Heart, BookMarked, Trash2 } from 'lucide-react';
import { buildUploadUrl, updatePositiveFromNegative, getSingleDownloadUrl, updatePhoto, deletePhoto, getAlbums, addAlbumPhotos } from '../api';
import { addCacheKey } from '../utils/imageOptimization';
import FilmLab from './FilmLab/FilmLab';
import ErrorBoundary from './ErrorBoundary';
import ModalDialog from './ModalDialog';
import PhotoDetailsSidebar from './PhotoDetailsSidebar.jsx';
import ViewerViewport from './ViewerViewport';
import ViewerPhotoInfo from './ViewerPhotoInfo';
import { agentUi } from './AIPanel/agentUi.mjs';
import { useAIPanel } from './AIPanel/AIPanelContext';
import { authFetch } from '../api/core';
import { albumAdditionCounts, refreshAlbumMembership } from '../lib/albumMembership';

const DigitalDevelop = lazy(() => import('./digital/DigitalDevelop'));
const emptyImages = [];

export default function ImageViewer({ images: sourceImages = emptyImages, index = 0, onClose, onPhotoUpdate, onPhotoDeleted, viewMode = 'positive', roll, batchRenderCallback, preserveIdentity = false }) {
  const [deletedIds, setDeletedIds] = useState(() => new Set());
  const images = useMemo(() => deletedIds.size ? sourceImages.filter(photo => !deletedIds.has(photo.id)) : sourceImages, [sourceImages, deletedIds]);
  const [i, setI] = useState(index);
  const openedPhoto = useRef(images[index]?.id ?? index);
  const [previousImages, setPreviousImages] = useState(images);
  if (previousImages !== images) {
    const id = previousImages[i]?.id;
    const found = id == null ? -1 : images.findIndex(photo => photo.id === id);
    const next = found >= 0 ? found : Math.max(0, Math.min(i, images.length - 1));
    setPreviousImages(images);
    if (next !== i) setI(next);
  }
  const viewportRef = useRef(null);
  const [showInverter, setShowInverter] = useState(false);
  const [showDigitalDevelop, setShowDigitalDevelop] = useState(false);
  const [dialog, setDialog] = useState({ isOpen: false, type: 'alert', title: '', message: '', onConfirm: null });
  const containerRef = useRef();
  const [showDetails, setShowDetails] = useState(false);
  const [infoPhotoId, setInfoPhotoId] = useState(null);
  const [nativeSaveDialogs, setNativeSaveDialogs] = useState(0);
  const [libraryChanged, setLibraryChanged] = useState(false);
  const { isOpen: isAIPanelOpen, panelWidth: aiPanelWidth, pushOverlayContext, popOverlayContext, updateOverlayContext } = useAIPanel();
  const queryClient = useQueryClient();

  // Digital-only action state
  const [showAlbumPicker, setShowAlbumPicker] = useState(false);
  const [albumOptions, setAlbumOptions] = useState(null);
  const [albumMsg, setAlbumMsg] = useState('');
  const [favOverride, setFavOverride] = useState(null);
  const pendingFavorites = useRef(new Set());
  const pendingDeletes = useRef(new Set());
  const imgRef = useRef(null);
  const favToggleRef = useRef(() => {});
  const deletePhotoRef = useRef(() => {});
  const uiBusyRef = useRef(false);
  
  // FilmLab源图像类型选择
  const [showSourceSelector, setShowSourceSelector] = useState(false);
  const [filmLabSourceType, setFilmLabSourceType] = useState('original'); // 'original' | 'negative' | 'positive'

  // Image Context
  const img = (images && images.length > i) ? images[i] : null;
  const isDigital = img?.source_type === 'digital';
  const currentRating = favOverride && favOverride.id === img?.id ? favOverride.rating : (Number(img?.rating) || 0);
  const isFavorite = currentRating !== 0;
  const showInfo = infoPhotoId != null && infoPhotoId === img?.id;
  const viewerBusy = showInverter || showDetails || showInfo || showAlbumPicker || dialog.isOpen || showDigitalDevelop || showSourceSelector || nativeSaveDialogs > 0;
  const goPrevious = useCallback(() => setI(k => Math.max(0, k - 1)), []);
  const goNext = useCallback(() => setI(k => Math.min(images.length - 1, k + 1)), [images.length]);
  const openInfo = useCallback(() => setInfoPhotoId(img?.id ?? null), [img?.id]);

  useLayoutEffect(() => {
    function invalidateLibrary() {
      setLibraryChanged(true);
      setInfoPhotoId(null);
    }
    window.addEventListener('fg-auth-token-changed', invalidateLibrary);
    window.addEventListener('fg-server-changing', invalidateLibrary);
    return () => {
      window.removeEventListener('fg-auth-token-changed', invalidateLibrary);
      window.removeEventListener('fg-server-changing', invalidateLibrary);
    };
  }, []);

  useLayoutEffect(() => {
    if (infoPhotoId !== null && img?.id !== infoPhotoId) setInfoPhotoId(null);
  }, [img?.id, infoPhotoId]);

  useLayoutEffect(() => {
    const owner = containerRef.current;
    if (!owner || img?.id == null || viewerBusy || batchRenderCallback || libraryChanged) return;
    const actions = {};
    if (i > 0) actions.viewer_previous = goPrevious;
    if (i < images.length - 1) actions.viewer_next = goNext;
    actions.viewer_info = openInfo;
    return agentUi.register('viewer', { active: 'viewer_photo', owner, actions });
  }, [img, images, i, viewMode, viewerBusy, batchRenderCallback, libraryChanged, goPrevious, goNext, openInfo]);

  imgRef.current = img;
  favToggleRef.current = toggleDigitalFavorite;
  deletePhotoRef.current = handleDeleteDigitalPhoto;
  uiBusyRef.current = viewerBusy;

  const availableSources = useMemo(() => ({
    original: !!getStrictSourcePath(img, 'original').path,
    negative: !!(img?.negative_rel_path || (img?.full_rel_path && img.full_rel_path !== img.positive_rel_path)),
    positive: !!getStrictSourcePath(img, 'positive').path,
  }), [img]);

  useEffect(() => {
    if (!preserveIdentity) setI(index);
  }, [index, preserveIdentity]);

  const closeViewer = () => preserveIdentity ? onClose?.(imgRef.current?.id) : onClose?.();

  useEffect(() => {
    if (images.length === 0 || i < 0) onClose?.();
  }, [images.length, i, onClose]);

  useEffect(() => {
    setFavOverride(null);
  }, [img?.id, img?.rating]);

  useEffect(() => {
    function onKey(e) {
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      const dialog = t?.closest?.('dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]');
      if (typing || uiBusyRef.current || (dialog && dialog !== containerRef.current) ||
          e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      switch (e.key) {
        case 'Escape': closeViewer(); break;
        case '+': case '=': viewportRef.current?.zoomBy(0.25); break;
        case '-': viewportRef.current?.zoomBy(-0.25); break;
        case 'ArrowLeft': goPrevious(); break;
        case 'ArrowRight': goNext(); break;
        default: {
          if (imgRef.current?.source_type === 'digital' && !e.repeat) {
            if (e.key === 'f' || e.key === 'F') { e.preventDefault(); favToggleRef.current(); }
            if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deletePhotoRef.current(); }
          }
          return;
        }
      }
      e.preventDefault();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goPrevious, goNext, onClose, preserveIdentity]);

  // AI 上下文：ImageViewer 打开/关闭时 push/pop
  useEffect(() => {
    if (!img) return;
    pushOverlayContext({
      entityType: 'photo',
      entityId: String(img.id),
      rollId: img.roll_id ? String(img.roll_id) : undefined,
      viewMode: showInverter ? 'filmlab' : 'viewer',
      photoFilename: img.filename || undefined,
    });
    return () => popOverlayContext();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // 仅挂载/卸载

  // AI 上下文：切换照片时更新
  useEffect(() => {
    if (!img) return;
    updateOverlayContext({
      entityType: 'photo',
      entityId: String(img.id),
      rollId: img.roll_id ? String(img.roll_id) : undefined,
      viewMode: showInverter ? 'filmlab' : 'viewer',
      photoFilename: img.filename || undefined,
    });
  }, [i, img, showInverter, updateOverlayContext]);

  
  // Auto-open FilmLab in Batch Mode
  // Moved up here to avoid conditional hook call (before early return)
  useEffect(() => {
    if (batchRenderCallback && img) {
        // Determine best available source type
        let bestSource = 'original';
        if (availableSources.original) bestSource = 'original';
        else if (availableSources.negative) bestSource = 'negative';
        else if (availableSources.positive) bestSource = 'positive';
        
        setFilmLabSourceType(bestSource);
        setShowInverter(true);
    }
  }, [batchRenderCallback, img, availableSources]);

  // 主图 URL：基于 updated_at 的稳定缓存键（文件未变则命中浏览器 immutable 缓存，
  // 照片更新后 updated_at 变化自动获得新 URL）。避免在渲染体内拼 Date.now()
  // 导致每次 zoom/pan 都重新下载原图。
  const imgUrl = useMemo(() => {
    if (!img) return '';
    let rawCandidate = null;
    if (viewMode === 'negative') {
      if (img.negative_rel_path) rawCandidate = `/uploads/${img.negative_rel_path}`;
      else if (img.full_rel_path) rawCandidate = `/uploads/${img.full_rel_path}`; // legacy fallback
      else if (img.filename) rawCandidate = img.filename; else rawCandidate = img;
    } else {
      if (img.positive_rel_path) rawCandidate = `/uploads/${img.positive_rel_path}`;
      else if (img.full_rel_path) rawCandidate = `/uploads/${img.full_rel_path}`; // legacy fallback
      else if (img.filename) rawCandidate = img.filename; else rawCandidate = img;
    }
    return addCacheKey(buildUploadUrl(rawCandidate), img.updated_at);
  }, [img, viewMode]);
  const thumbPath = viewMode === 'negative'
    ? img?.negative_thumb_rel_path || (!img?.positive_rel_path && !img?.positive_thumb_rel_path ? img?.thumb_rel_path : null)
    : img?.positive_thumb_rel_path || img?.thumb_rel_path;
  const previewUrl = thumbPath ? addCacheKey(buildUploadUrl(`/uploads/${thumbPath}`), img.updated_at) : '';


  const showAlert = (title, message) => {
    setDialog({ isOpen: true, type: 'alert', title, message, onConfirm: () => setDialog(prev => ({ ...prev, isOpen: false })) });
  };
// const img = images[i]; // Moved up for hook dependency
  const showConfirm = (title, message, onConfirm) => {
    setDialog({ 
      isOpen: true, 
      type: 'confirm', 
      title, 
      message, 
      onConfirm: () => {
        onConfirm();
        setDialog(prev => ({ ...prev, isOpen: false }));
      },
      onCancel: () => setDialog(prev => ({ ...prev, isOpen: false }))
    });
  };

  if (!images || images.length === 0) return null;
  if (!img) return null;

  // 获取第一个可用的源类型
  const getFirstAvailableSourceType = () => {
    if (availableSources.original) return 'original';
    if (availableSources.negative) return 'negative';
    if (availableSources.positive) return 'positive';
    return 'original'; // fallback
  };

  // 源类型选择器弹窗
  const handleFilmLabClick = () => {
    // 数码照片走 DigitalDevelop
    if (img?.source_type === 'digital') {
      setShowDigitalDevelop(true);
      return;
    }
    // 如果只有一种源可用，直接打开FilmLab
    const availableCount = Object.values(availableSources).filter(Boolean).length;
    if (availableCount <= 1) {
      // 【修复】设置正确的源类型，而不是使用默认值
      const sourceType = getFirstAvailableSourceType();
      setFilmLabSourceType(sourceType);
      setShowInverter(true);
      return;
    }
    // 否则显示选择器
    setShowSourceSelector(true);
  };

  const openFilmLabWithSource = (sourceType) => {
    setFilmLabSourceType(sourceType);
    setShowSourceSelector(false);
    setShowInverter(true);
  };

  if (showDigitalDevelop) {
    const sourcePath = img?.positive_rel_path
      ? addCacheKey(buildUploadUrl(`/uploads/${img.positive_rel_path}`), img.updated_at)
      : imgUrl;
    return (
      <>
        <span hidden data-agent-ui-block="" />
        <Suspense fallback={null}>
          <ErrorBoundary name="DigitalDevelop">
            <DigitalDevelop
              photoId={img.id}
              imageUrl={sourcePath}
              onClose={() => setShowDigitalDevelop(false)}
              onSaved={() => {
                setShowDigitalDevelop(false);
                if (onPhotoUpdate) onPhotoUpdate();
              }}
            />
          </ErrorBoundary>
        </Suspense>
      </>
    );
  }

  if (showInverter) {
    // 使用选定的源类型（获取严格匹配的源路径）
    const sourceResult = getStrictSourcePath(img, filmLabSourceType);
    
    // 如果源类型无效（正片模式但无正片文件），显示警告并阻止
    if (!sourceResult.path) {
      return (
        <>
          <ModalDialog 
            isOpen={true} 
            type="alert" 
            title="无法打开 FilmLab" 
            message={sourceResult.warning || '所选源类型不可用'}
            onConfirm={() => { setShowInverter(false); }}
          />
        </>
      );
    }

    // 使用 updated_at 作为缓存键：重新导出/保存后 updated_at 变化 → 自动加载新文件；
    // 未变化时命中浏览器 immutable 缓存，避免重复下载大图。
    const targetUrl = sourceResult.path 
        ? addCacheKey(buildUploadUrl(`/uploads/${sourceResult.path}`), img.updated_at)
        : imgUrl;
    
    // 如果有警告但仍然有效，在控制台记录
    if (sourceResult.warning) {
      console.log('[ImageViewer] Source selection warning:', sourceResult.warning);
    }

    return (
      <>
        <ModalDialog 
          isOpen={dialog.isOpen} 
          type={dialog.type} 
          title={dialog.title} 
          message={dialog.message} 
          onConfirm={dialog.onConfirm}
          onCancel={dialog.onCancel}
        />
        <ErrorBoundary name="FilmLab">
        <FilmLab 
          imageUrl={targetUrl}
          rollId={img.roll_id}
          photoId={img.id}
          sourceType={filmLabSourceType}
          onPhotoUpdate={onPhotoUpdate}
          onClose={() => { setShowInverter(false); }} 
          onFinishBatchParams={batchRenderCallback ? (params) => {
              batchRenderCallback(params);
              setShowInverter(false);
              closeViewer();
          } : null}
          // PhotoSwitcher 相关 props
          photos={images}
          showPhotoSwitcher={images.length > 1}
          onPhotoChange={(newPhoto) => {
            // 切换到新照片
            const newIndex = images.findIndex(p => p.id === newPhoto.id);
            if (newIndex !== -1) {
              setI(newIndex);
            }
          }}
          onSave={(blob, isCurrent) => new Promise((resolve, reject) => {
            const closeDialog = () => setDialog(prev => ({ ...prev, isOpen: false }));
            setDialog({
              isOpen: true, type: 'confirm', title: '保存正片',
              message: '将本次调整保存到这张照片的正片？',
              onCancel: () => { closeDialog(); resolve(false); },
              onConfirm: async () => {
                closeDialog();
                if (!isCurrent()) { resolve(false); return; }
                try {
                  const result = await updatePositiveFromNegative(img.id, blob);
                  if (result?.error) throw new Error(result.error);
                  if (isCurrent()) {
                    setShowInverter(false);
                    onPhotoUpdate?.();
                  }
                  resolve(true);
                } catch (error) { reject(error); }
              },
            });
          })}
        />
        </ErrorBoundary>
      </>
    );
  }

  async function toggleDigitalFavorite() {
    if (!img || img.source_type !== 'digital' || pendingFavorites.current.has(img.id)) return;
    pendingFavorites.current.add(img.id);
    const next = isFavorite ? 0 : 1;
    try {
      await updatePhoto(img.id, { rating: next });
      if (imgRef.current?.id === img.id) setFavOverride({ id: img.id, rating: next });
      refreshPhotoVisibility(queryClient, true);
      onPhotoUpdate?.({ id: img.id, rating: next });
    } catch (e) {
      if (imgRef.current?.id === img.id) showAlert('错误', '收藏失败: ' + (e.message || e));
    } finally {
      pendingFavorites.current.delete(img.id);
    }
  }

  async function openAlbumPicker() {
    if (!isDigital) return;
    setShowAlbumPicker(true);
    setAlbumMsg('');
    try {
      const rows = await getAlbums();
      setAlbumOptions(Array.isArray(rows) ? rows : []);
    } catch (e) {
      setAlbumOptions([]);
    }
  }

  async function handleAddToAlbum(album) {
    if (!img) return;
    try {
      const ids = [img.id];
      const result = await addAlbumPhotos(album.id, ids);
      refreshAlbumMembership(queryClient, album.id, ids);
      if (imgRef.current?.id !== img.id) return;
      const { unavailable, present } = albumAdditionCounts(result, ids);
      setAlbumMsg(unavailable ? '这张照片已不可用' : present ? `照片已在「${album.title}」中` : `已加入「${album.title}」`);
    } catch (e) {
      if (imgRef.current?.id === img.id) setAlbumMsg('加入失败: ' + (e.message || e));
    }
  }

  function handleDeleteDigitalPhoto() {
    if (!img || img.source_type !== 'digital' || pendingDeletes.current.has(img.id)) return;
    showConfirm('删除照片', '将从图库中移除该照片（磁盘文件保留）。确定删除吗？', async () => {
      if (imgRef.current?.id !== img.id || pendingDeletes.current.has(img.id)) return;
      pendingDeletes.current.add(img.id);
      try {
        await deletePhoto(img.id);
        setDeletedIds(previous => new Set(previous).add(img.id));
        if (onPhotoDeleted) onPhotoDeleted(img.id);
        else refreshPhotoVisibility(queryClient);
        if (!onPhotoDeleted) onPhotoUpdate?.();
      } catch (e) {
        if (imgRef.current?.id === img.id) showAlert('错误', '删除失败: ' + (e.message || e));
      } finally {
        pendingDeletes.current.delete(img.id);
      }
    });
  }

  const handleDownload = async () => {
    console.log('[DOWNLOAD] Starting download for photo ID:', img.id);
    
    try {
      // 使用统一的下载 API，支持 EXIF 写入
      const downloadUrl = getSingleDownloadUrl(img.id, 'positive', true);
      console.log('[DOWNLOAD] Using unified download URL:', downloadUrl);
      
      const response = await authFetch(downloadUrl);
      
      if (!response.ok) {
        throw new Error(`Server returned ${response.status}`);
      }
      
      const blob = await response.blob();
      console.log('[DOWNLOAD] Received blob size:', blob.size, 'bytes');
      
      const defaultName = getDownloadFilename(response.headers.get('content-disposition'),
        img.original_filename || img.filename || `photo_${img.id}`, blob.type);
      
      if (window.__electron) {
        // Electron: 使用系统保存对话框
        const bytes = await blob.arrayBuffer();
        setNativeSaveDialogs(count => count + 1);
        let saveRes;
        try {
          saveRes = await window.__electron.filmLabSaveAs({ bytes, defaultName });
        } finally {
          setNativeSaveDialogs(count => count - 1);
        }
        if (saveRes?.canceled) return;
        
        if (saveRes && saveRes.error) {
          throw new Error(saveRes.error);
        }
        
        console.log('[DOWNLOAD] ✅ Download with EXIF successful');
      } else {
        // Web: 使用链接下载
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.style.display = 'none';
        a.href = url;
        a.download = defaultName;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
      }
    } catch (e) {
      console.error('Download failed', e);
      showAlert('Error', 'Download failed: ' + e.message);
    }
  };

  return (
    <div
      className="iv-overlay"
      data-agent-ui-viewer=""
      style={{ right: isAIPanelOpen ? aiPanelWidth : 0, '--iv-right': (isAIPanelOpen ? aiPanelWidth : 0) + 'px' }}
      ref={containerRef}
      role="dialog"
      aria-modal="true"
    >
      <ModalDialog 
        isOpen={dialog.isOpen} 
        type={dialog.type} 
        title={dialog.title} 
        message={dialog.message} 
        onConfirm={dialog.onConfirm}
        onCancel={dialog.onCancel}
      />
      <div className="iv-topbar">
        <div className="iv-title">{img.caption || img.frame_number || `Image ${i+1} / ${images.length}`}</div>
        <div className="iv-controls">
          {isDigital && (
            <>
              <button className="iv-btn" onClick={toggleDigitalFavorite} title={isFavorite ? '取消收藏 (F)' : '收藏 (F)'} style={{ display: 'inline-flex', alignItems: 'center', color: isFavorite ? '#f87171' : '#fff' }}>
                <Heart size={15} fill={isFavorite ? 'currentColor' : 'none'} />
              </button>
              <button className="iv-btn" onClick={openAlbumPicker} title="加入相册" style={{ display: 'inline-flex', alignItems: 'center' }}>
                <BookMarked size={15} />
              </button>
              <button className="iv-btn" onClick={handleDeleteDigitalPhoto} title="删除照片 (Delete)" style={{ display: 'inline-flex', alignItems: 'center' }}>
                <Trash2 size={15} />
              </button>
            </>
          )}
          <button className="iv-btn" onClick={openInfo} data-testid="viewer-info" disabled={img.id == null}>照片信息</button>
          <button className="iv-btn" onClick={() => setShowDetails(true)} title="Edit Meta">Edit Meta</button>
          <button className="iv-btn" onClick={handleFilmLabClick} title={img?.source_type === 'digital' ? 'Develop' : 'Film Lab (Invert/Color)'}>{img?.source_type === 'digital' ? 'Develop' : 'Film Lab'}</button>
          <button className="iv-btn" onClick={handleDownload} title="Save to Disk">Download</button>
          <button className="iv-btn" onClick={() => viewportRef.current?.zoomBy(-0.25)}>−</button>
          <button className="iv-btn" onClick={() => viewportRef.current?.reset()}>Reset</button>
          <button className="iv-btn" onClick={() => viewportRef.current?.zoomBy(0.25)}>+</button>
          <button className="iv-btn iv-close" onClick={closeViewer}>Close</button>
        </div>
      </div>
      
      {/* 源图像类型选择器弹窗 */}
      {showSourceSelector && (
        <div data-agent-ui-block="" style={{
          position: 'fixed',
          top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.7)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1100
        }} onClick={() => setShowSourceSelector(false)}>
          <div style={{
            backgroundColor: '#2a2a2a',
            borderRadius: 12,
            padding: '24px 32px',
            minWidth: 320,
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.5)'
          }} onClick={e => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 16px', color: '#fff', fontSize: 18, fontWeight: 600 }}>选择编辑源</h3>
            <p style={{ margin: '0 0 20px', color: '#999', fontSize: 13 }}>选择要在 Film Lab 中编辑的图像源</p>
            
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {/* Original/Raw */}
              <button
                className="iv-btn"
                onClick={() => openFilmLabWithSource('original')}
                disabled={!availableSources.original && !availableSources.negative}
                style={{
                  padding: '12px 16px',
                  textAlign: 'left',
                  background: '#333',
                  opacity: (!availableSources.original && !availableSources.negative) ? 0.4 : 1
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>🎞️ 原始 (Original)</div>
                <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>
                  {availableSources.original ? '使用原始上传的TIFF/Raw文件' : 
                   availableSources.negative ? '使用负片扫描' : '无可用源'}
                </div>
              </button>
              
              {/* Negative */}
              <button
                className="iv-btn"
                onClick={() => openFilmLabWithSource('negative')}
                disabled={!availableSources.negative}
                style={{
                  padding: '12px 16px',
                  textAlign: 'left',
                  background: '#333',
                  opacity: !availableSources.negative ? 0.4 : 1
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>📷 负片 (Negative)</div>
                <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>
                  {availableSources.negative ? '使用负片扫描进行反相处理' : '无负片文件'}
                </div>
              </button>
              
              {/* Positive */}
              <button
                className="iv-btn"
                onClick={() => openFilmLabWithSource('positive')}
                disabled={!availableSources.positive}
                style={{
                  padding: '12px 16px',
                  textAlign: 'left',
                  background: '#333',
                  opacity: !availableSources.positive ? 0.4 : 1
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 500, color: '#fff' }}>✨ 正片 (Positive)</div>
                <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>
                  {availableSources.positive ? '微调已渲染的正片（色调/曲线调整）' : '尚未渲染正片'}
                </div>
              </button>
            </div>
            
            <button
              className="iv-btn"
              onClick={() => setShowSourceSelector(false)}
              style={{ marginTop: 16, width: '100%', padding: '10px', background: '#444' }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* 相册选择器弹窗（数码） */}
      {showAlbumPicker && (
        <div data-agent-ui-block="" style={{
          position: 'fixed',
          top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.7)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1100
        }} onClick={() => setShowAlbumPicker(false)}>
          <div style={{
            backgroundColor: '#2a2a2a',
            borderRadius: 12,
            padding: '24px 32px',
            minWidth: 320,
            maxWidth: 420,
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.5)'
          }} onClick={e => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 16px', color: '#fff', fontSize: 18, fontWeight: 600 }}>加入相册</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
              {albumOptions === null && (
                <div style={{ color: '#999', fontSize: 13 }}>加载中…</div>
              )}
              {albumOptions !== null && albumOptions.length === 0 && (
                <div style={{ color: '#999', fontSize: 13 }}>暂无相册，请先在相册页面创建</div>
              )}
              {(albumOptions || []).map(a => (
                <button
                  key={a.id}
                  className="iv-btn"
                  onClick={() => handleAddToAlbum(a)}
                  style={{ padding: '10px 14px', textAlign: 'left', background: '#333', color: '#fff', fontSize: 14 }}
                >
                  {a.title}{a.photo_count != null ? `（${a.photo_count}）` : ''}
                </button>
              ))}
            </div>
            {albumMsg && (
              <div style={{ marginTop: 12, color: '#4ade80', fontSize: 13 }}>{albumMsg}</div>
            )}
            <button
              className="iv-btn"
              onClick={() => setShowAlbumPicker(false)}
              style={{ marginTop: 16, width: '100%', padding: '10px', background: '#444' }}
            >
              关闭
            </button>
          </div>
        </div>
      )}

      <ViewerViewport key={JSON.stringify([img.id ?? i, viewMode])}
        ref={viewportRef} src={imgUrl} previewSrc={previewUrl}
        eager={!previewUrl && openedPhoto.current === (img.id ?? i)}
        alt={img.caption || ''} disabled={uiBusyRef.current} />

      <div className="iv-footer">
        <button className="iv-btn" onClick={goPrevious} disabled={i===0}>Prev</button>
        <div className="iv-small">{i+1} / {images.length}</div>
        <button className="iv-btn" onClick={goNext} disabled={i===images.length-1}>Next</button>
      </div>

      {showInfo && <ViewerPhotoInfo photo={img} onClose={() => setInfoPhotoId(null)} />}
      {showDetails && (
        <PhotoDetailsSidebar
          key={`photo-details-${img.id}`}
          photo={img}
          roll={roll}
          onClose={() => { if (imgRef.current?.id === img.id) setShowDetails(false); }}
          onSaved={() => {
            if (imgRef.current?.id === img.id) setShowDetails(false);
            onPhotoUpdate?.();
          }}
        />
      )}
    </div>
  );
}
