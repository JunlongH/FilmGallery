import React, { useEffect, useRef, useState } from 'react';
import { setRollPreset, listPresets, createPreset, updatePreset, deletePreset as deletePresetApi, getFilmCurveProfiles } from '../../api';
import { isComputeAvailable, smartFilmlabPreview, smartRenderPositive, smartExportPositive, localCpuRender, processCanvasWithRenderCoreAsync } from '../../services';
import { getCurveLUT, parseCubeLUT, getMaxSafeRect, getPresetRatio, readHistogramSample, sizePreviewCanvas } from './utils';
import FilmLabControls from './FilmLabControls';
import FilmLabCanvas from './FilmLabCanvas';
import PiRecipeCompare from './PiRecipeCompare';
import { prepareFilmSourceBlob } from '../../services/CpuRenderService';
import PhotoSwitcher from './PhotoSwitcher';
import { isWebGLAvailable, processImageWebGL, disposeWebGL, _resetWebGLAvailableCache } from './FilmLabWebGL';
import { useAIPanel } from '../AIPanel/AIPanelContext';
import { authFetch, getApiBase, getAuthSessionId } from '../../api/core';

// 使用统一渲染核心 (via CRACO alias)
import {
  RenderCore,
  computeWBGains,
  serializeCube,
  FILM_CURVE_PROFILES,
  PARAMS_VERSION,
  PREVIEW_MAX_WIDTH_CLIENT,
  DEFAULT_HSL_PARAMS,
  DEFAULT_SPLIT_TONE_PARAMS,
  getEffectiveInverted,
  buildCombinedLUT,
  requiresServerDecode,
} from '@filmgallery/shared';

function portableLut(lut) {
  if (!lut?.data || lut.intensity === 0) return null;
  return { ...lut, data: Array.from(lut.data) };
}

// Match the JPEG working pixels while keeping areas outside a rotated scan transparent.
function drawScanOnBlack(ctx, image, width, height) {
  ctx.fillStyle = '#000';
  ctx.fillRect(-width / 2, -height / 2, width, height);
  ctx.drawImage(image, -width / 2, -height / 2, width, height);
}

const fullScan = { x: 0, y: 0, w: 1, h: 1 };

function boundedCrop(rect = fullScan) {
  const x = Math.max(0, Math.min(1, rect?.x || 0));
  const y = Math.max(0, Math.min(1, rect?.y || 0));
  return { x, y, w: Math.max(0, Math.min(1 - x, rect?.w ?? 1)), h: Math.max(0, Math.min(1 - y, rect?.h ?? 1)) };
}

function drawScanRegion(canvas, image, geometry, crop = fullScan, smooth = true) {
  const { rotatedW, rotatedH, rad, scaledW, scaledH } = geometry;
  const { x, y, w, h } = crop || fullScan;
  const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!(w > 0 && h > 0)) return;
  ctx.save();
  ctx.imageSmoothingEnabled = smooth;
  ctx.scale(canvas.width / (rotatedW * w), canvas.height / (rotatedH * h));
  ctx.translate((0.5 - x) * rotatedW, (0.5 - y) * rotatedH);
  ctx.rotate(rad);
  drawScanOnBlack(ctx, image, scaledW, scaledH);
  ctx.restore();
}

export default function FilmLab({ 
  imageUrl, 
  onClose, 
  onSave, 
  onFinishBatchParams,
  rollId, 
  photoId, 
  onPhotoUpdate,
  sourceType = 'original', // 'original' | 'negative' | 'positive' - 当前编辑的源类型
  // PhotoSwitcher 相关 props（可选）
  photos = null,           // 当前卷的所有照片
  onPhotoChange = null,    // 切换照片回调
  showPhotoSwitcher = false // 是否显示 PhotoSwitcher
}) {
  const canvasRef = useRef(null);
  const [editorRoot, setEditorRoot] = useState(null);
  const origCanvasRef = useRef(null); // Original (unprocessed) canvas for compare mode
  const [image, setImage] = useState(null);
  const [sourceLoadError, setSourceLoadError] = useState(null);
  const [sourceAttempt, setSourceAttempt] = useState(0);
  const sourceIdentity = React.useMemo(() => ({ imageUrl, photoId, sourceType }), [imageUrl, photoId, sourceType]);
  const displayedSourceRef = useRef(null);
  const [localRawSource, setLocalRawSource] = useState(null);
  const [fineRawPreview, setFineRawPreview] = useState(false);
  const [paintedRawPreviewUrl, setPaintedRawPreviewUrl] = useState(null);
  
  // PhotoSwitcher 状态
  const [photoSwitcherCollapsed, setPhotoSwitcherCollapsed] = useState(true);
  
  // Parameters
  const [inverted, setInverted] = useState(false); // Default to false as requested
  const [inversionMode, setInversionMode] = useState('linear'); // 'linear' | 'log'
  const [linearDomainInversion, setLinearDomainInversion] = useState(false);
  // P3: filmType 死状态已删除（旧 "legacy, kept for backwards compat" 但全项目无消费者）
  
  // Film Curve (independent of inversion)
  const [filmCurveEnabled, setFilmCurveEnabled] = useState(false);
  const [filmCurveProfile, setFilmCurveProfile] = useState('default'); // Profile key
  const [filmCurveProfiles, setFilmCurveProfiles] = useState([]); // All available profiles (built-in + custom)
  
  const [isPicking, setIsPickingRaw] = useState(false);
  const [isPickingBase, setIsPickingBaseRaw] = useState(false);
  const [isPickingWB, setIsPickingWBRaw] = useState(false);

  // P2-3: picker 互斥 — 三个 picker 同时最多一个激活
  // 旧实现 3 个独立 useState，toggling 时不清其他 → 可同时激活 Base+WB picker
  const setIsPicking = (v) => {
    if (v) { setIsPickingBaseRaw(false); setIsPickingWBRaw(false); }
    setIsPickingRaw(v);
  };
  const setIsPickingBase = (v) => {
    if (v) { setIsPickingRaw(false); setIsPickingWBRaw(false); }
    setIsPickingBaseRaw(v);
  };
  const setIsPickingWB = (v) => {
    if (v) { setIsPickingRaw(false); setIsPickingBaseRaw(false); }
    setIsPickingWBRaw(v);
  };
  const [pickedColor, setPickedColor] = useState(null);
  const [exposure, setExposure] = useState(0); // -100 to 100
  const [contrast, setContrast] = useState(0); // -100 to 100
  const [highlights, setHighlights] = useState(0); // -100 to 100
  const [shadows, setShadows] = useState(0); // -100 to 100
  const [whites, setWhites] = useState(0); // -100 to 100
  const [blacks, setBlacks] = useState(0); // -100 to 100
  const [temp, setTemp] = useState(0); // -100 to 100 (Blue <-> Yellow)
  const [tint, setTint] = useState(0); // -100 to 100 (Green <-> Magenta)
  
  // RGB Gains (for manual color balance)
  const [red, setRed] = useState(1.0);
  const [green, setGreen] = useState(1.0);
  const [blue, setBlue] = useState(1.0);

  // Film Base Correction (Pre-Inversion, independent of scene WB)
  // Linear mode (gains) - legacy, compatible with old presets
  const [baseRed, setBaseRed] = useState(1.0);
  const [baseGreen, setBaseGreen] = useState(1.0);
  const [baseBlue, setBaseBlue] = useState(1.0);
  // Mode and log domain parameters
  const [baseMode, setBaseMode] = useState('log'); // 'linear' | 'log' - default to log for better accuracy
  const [baseDensityR, setBaseDensityR] = useState(0.0);
  const [baseDensityG, setBaseDensityG] = useState(0.0);
  const [baseDensityB, setBaseDensityB] = useState(0.0);
  const [basePickHint, setBasePickHint] = useState(null);

  // Density Levels (Log domain auto-levels, independent of post-processing AutoLevels)
  const [densityLevelsEnabled, setDensityLevelsEnabled] = useState(false);
  const [densityLevels, setDensityLevels] = useState({
    red: { min: 0.0, max: 3.0 },
    green: { min: 0.0, max: 3.0 },
    blue: { min: 0.0, max: 3.0 }
  });

  // Rotation
  const [rotation, setRotation] = useState(0);
  const [orientation, setOrientation] = useState(0); // 0, 90, 180, 270
  const [isRotating, setIsRotating] = useState(false);
  // Crop
  const [isCropping, setIsCropping] = useState(false);
  const [cropRect, setCropRect] = useState({ x: 0, y: 0, w: 1, h: 1 }); // Normalized 0-1
  const [committedCrop, setCommittedCrop] = useState({ x: 0, y: 0, w: 1, h: 1 }); // Applied crop (only updated on DONE)
  // Ratio presets: 'free' | 'original' | '1:1' | '3:2' | '4:3' | '16:9'
  const [ratioMode, setRatioMode] = useState('free');
  const [ratioSwap, setRatioSwap] = useState(false); // Lightroom-like X to flip orientation
  const isManualCropRef = useRef(false); // Track if user has manually adjusted crop
  const viewportRef = useRef(null);

  // Curve Points: Object with arrays for each channel
  const defaultCurve = [{x:0, y:0}, {x:255, y:255}];
  const [curves, setCurves] = useState({
    rgb: [...defaultCurve],
    red: [...defaultCurve],
    green: [...defaultCurve],
    blue: [...defaultCurve]
  });
  const [activeChannel, setActiveChannel] = useState('rgb'); // 'rgb', 'red', 'green', 'blue'

  // HSL 调整 (8 色相分区)
  const [hslParams, setHslParams] = useState({ ...DEFAULT_HSL_PARAMS });
  
  // 分离色调 (高光/阴影着色)
  const [splitToning, setSplitToning] = useState({ ...DEFAULT_SPLIT_TONE_PARAMS });

  // 全局饱和度 (Luma-Preserving, Rec.709)
  const [saturation, setSaturation] = useState(0);

  const [histograms, setHistograms] = useState({
    rgb: new Array(256).fill(0),
    red: new Array(256).fill(0),
    green: new Array(256).fill(0),
    blue: new Array(256).fill(0)
  });
  
  // LUTs
  const [lut1, setLut1] = useState(null); // { name, data, size, intensity: 1.0 }
  const [lut2, setLut2] = useState(null);
  const [lutExportSize, setLutExportSize] = useState(33); // 33 or 65
  const [useGPU, setUseGPU] = useState(isWebGLAvailable());
  // X2.0: Surface WebGL failures to the UI instead of silently swallowing.
  // `webglFailReason` is null when WebGL is healthy (or never tried).
  // `webglRetryCountRef` caps auto-retry at 3 transient failures before
  // permanently flipping `useGPU=false` to stop hammering a broken driver.
  const [webglFailReason, setWebglFailReason] = useState(null);
  const webglRetryCountRef = useRef(0);
  const WEBGL_MAX_RETRIES = 3;
  // Note: Server preview (remoteImg) has been removed in favor of client-side WebGL/CPU rendering
  // This eliminates LUT color mismatch issues and reduces network overhead

  // Compare Mode
  // compareMode: 'off' | 'original' | 'split'
  const [compareMode, setCompareMode] = useState('off');
  const [compareSlider, setCompareSlider] = useState(0.5); // 0-1 split position for 'split' mode

  // Presets (stored in backend DB, mirrored to local state)
  const [presets, setPresets] = useState([]); // [{ id?, name, params: { ... } }]
  const processRafRef = useRef(null);
  // P0-2/S.2a: async processImage 的 stale-render 控制
  const renderIdRef = useRef(0);       // 单调递增，每次 processImage 入口自增
  const abortRef = useRef(null);        // AbortController，切换照片/参数时 abort 旧渲染
  const [renderError, setRenderError] = useState(null);  // P3-58: 错误不再静默吞掉
  const [hqBusy, setHqBusy] = useState(false);
  const [gpuBusy, setGpuBusy] = useState(false);
  // Format for Save As (non-destructive local download)
  const [saveAsFormat, setSaveAsFormat] = useState('jpeg'); // 'jpeg' | 'tiff16' | 'both'
  
  const downloadJob = useRef(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  useEffect(() => {
    setDownloadBusy(false);
    return () => { downloadJob.current = null; };
  }, [photoId, imageUrl, sourceType]);
  const [canDownloadTiff, setCanDownloadTiff] = useState(false);
  useEffect(() => {
    let active = true;
    isComputeAvailable().then(available => { if (active) setCanDownloadTiff(available); });
    return () => { active = false; };
  }, [photoId]);

  const rotationOffset = 0; // File decoders return stored pixels for the saved recipe.

  // Optimization: Cache WebGL output
  const processedCanvasRef = useRef(null);
  const lastWebglParamsRef = useRef(null);
  // CPU 双缓冲：offscreen work canvas，避免分块处理时用户看到从上到下逐块刷新
  const cpuWorkCanvasRef = useRef(null);
  // P0-3: 256×256 scratch canvas for histogram readback (12MB → 256KB per frame)
  const histogramScratchRef = useRef(null);
  const histogramCropRef = useRef(null);
  // 追踪当前图片 effect 创建的 blob URL，用于切换照片/卸载时 revoke，避免数 MB/张的泄漏
  // P2-18: 复用直方图数组（避免每帧 4× new Array(256) = 8KB 分配）
  const histBuffersRef = useRef({
    rgb: new Array(256).fill(0),
    red: new Array(256).fill(0),
    green: new Array(256).fill(0),
    blue: new Array(256).fill(0),
  });

  // 当 sourceType 变化时，清除 WebGL 缓存以避免显示旧的渲染结果
  // 这是修复"正片模式下先显示正片然后跳到负片"问题的关键
  useEffect(() => {
    processedCanvasRef.current = null;
    lastWebglParamsRef.current = null;
    
    // 关键修复：当切换到正片模式时，强制将 inverted 状态设为 false
    // 这确保 UI 状态与有效反转状态同步，避免状态不一致导致的闪烁
    if (sourceType === 'positive') {
      setInverted(false);
    }
  }, [sourceType]);

  // P0-2: 组件卸载时释放 WebGL 资源（program + 纹理 + buffer）
  // 旧实现从未调用 disposeWebGL，每次组件卸载泄漏 GL 资源至页面卸载
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (processedCanvasRef.current) {
        disposeWebGL(processedCanvasRef.current);
      }
    };
  }, []);

  // AI 上下文：FilmLab 打开/关闭时 push/pop，编辑参数变化时更新
  const { isOpen: isAIPanelOpen, panelWidth: aiPanelWidth, pushOverlayContext, popOverlayContext, updateOverlayContext } = useAIPanel();
  useEffect(() => {
    pushOverlayContext({
      entityType: 'photo',
      entityId: photoId ? String(photoId) : undefined,
      rollId: rollId ? String(rollId) : undefined,
      viewMode: 'filmlab',
      filmlabParams: { exposure, contrast, highlights, shadows, whites, blacks, temp, tint, saturation, inverted },
    });
    return () => popOverlayContext();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // P1-28: AI 上下文 debounce —— 每滑块变化都触发 updateOverlayContext 导致 AI 面板重渲染
  // 改为 debounce 300ms，避免拖动滑块时 AI 面板每帧重渲染
  const aiContextTimerRef = useRef(null);
  useEffect(() => {
    if (aiContextTimerRef.current) clearTimeout(aiContextTimerRef.current);
    aiContextTimerRef.current = setTimeout(() => {
      updateOverlayContext({
        entityId: photoId ? String(photoId) : undefined,
        rollId: rollId ? String(rollId) : undefined,
        filmlabParams: { exposure, contrast, highlights, shadows, whites, blacks, temp, tint, saturation, inverted },
      });
    }, 300);
    return () => { if (aiContextTimerRef.current) clearTimeout(aiContextTimerRef.current); };
  }, [photoId, rollId, exposure, contrast, highlights, shadows, whites, blacks, temp, tint, saturation, inverted, updateOverlayContext]);

  const curveLUTs = React.useMemo(() => ({
    rgb: getCurveLUT(curves.rgb),
    red: getCurveLUT(curves.red),
    green: getCurveLUT(curves.green),
    blue: getCurveLUT(curves.blue),
  }), [curves]);

  const resolveFilmCurveParams = React.useCallback(() => {
    const profile = filmCurveProfiles?.find(p => p.key === filmCurveProfile) || FILM_CURVE_PROFILES[filmCurveProfile];
    return {
      filmCurveEnabled,
      filmCurveGamma: profile?.gamma ?? 0.6,
      filmCurveGammaR: profile?.gammaR ?? profile?.gamma ?? 0.6,
      filmCurveGammaG: profile?.gammaG ?? profile?.gamma ?? 0.6,
      filmCurveGammaB: profile?.gammaB ?? profile?.gamma ?? 0.6,
      filmCurveDMin: profile?.dMin ?? 0.1,
      filmCurveDMax: profile?.dMax ?? 3.0,
      filmCurveToe: profile?.toe ?? 0,
      filmCurveShoulder: profile?.shoulder ?? 0,
    };
  }, [filmCurveEnabled, filmCurveProfile, filmCurveProfiles]);

  const combinedPreviewLut = React.useMemo(() => {
    if (!(lut1 && (lut1.intensity ?? 1) > 0) && !(lut2 && (lut2.intensity ?? 1) > 0)) return null;
    return buildCombinedLUT(lut1, lut2);
  }, [lut1, lut2]);

  const webglParams = React.useMemo(() => {
    const gains = computeWBGains({ red, green, blue, temp, tint });
    // compute preview-scale consistent with geometry (preview max width)
    const scale = image && image.width ? Math.min(1, PREVIEW_MAX_WIDTH_CLIENT / image.width) : 1;
    // 使用统一的 getEffectiveInverted 函数计算有效反转状态
    const effectiveInvertedValue = getEffectiveInverted(sourceType, inverted);
    // 片基校正 (Pre-Inversion) - 支持线性和对数两种模式
    const baseGains = [baseRed, baseGreen, baseBlue];
    const baseDensity = [baseDensityR, baseDensityG, baseDensityB];
    return {
      inverted: effectiveInvertedValue, inversionMode, linearDomainInversion, gains,
      baseMode, baseGains, baseDensity,
      // Density Levels (Log domain auto-levels)
      densityLevelsEnabled,
      densityLevels,
      exposure, contrast, highlights, shadows, whites, blacks,
      curves, lut1, lut2,
      // HSL and Split Toning params for WebGL preview (serialized for cache comparison)
      hslParams, splitToning,
      saturation,
      // P1-12: 使用 resolveFilmCurveParams() SSOT 替代 8 次 find() 调用
      // 旧实现每字段一次 find（O(n) × 8），新实现一次 find + 展开结果
      filmCurveEnabled, filmCurveProfile,
      ...resolveFilmCurveParams(),
      // Include geometry params to invalidate cache when geometry changes
      rotation, orientation, rotationOffset, isCropping,
      // Serialize committedCrop for comparison
      cropKey: `${committedCrop.x},${committedCrop.y},${committedCrop.w},${committedCrop.h}`,
      // include scale so WebGL output matches geometry.rotatedW used by overlay
      scale,
      // Include sourceType to invalidate cache when source changes
      sourceType
    };
  }, [inverted, inversionMode, linearDomainInversion, exposure, contrast, highlights, shadows, whites, blacks,
      temp, tint, red, green, blue, baseMode, baseRed, baseGreen, baseBlue, baseDensityR, baseDensityG, baseDensityB, 
      densityLevelsEnabled, densityLevels,
      curves, lut1, lut2,
      hslParams, splitToning, saturation, filmCurveEnabled, filmCurveProfile, filmCurveProfiles,
      rotation, orientation, rotationOffset, isCropping, committedCrop, image, sourceType]);

  // P1-18: buildRenderCoreParams SSOT — 4 处 new RenderCore({...}) 参数组装统一调用
  // 旧实现 4 处参数列表 95% 相同，handleSave/downloadClientJPEG 还漏 lut1Intensity 等
  // 新增参数需同步改 4 处的维护陷阱消除
  // X.3 (P0-8): spread resolveFilmCurveParams() so the CPU save/export path
  // receives the resolved gamma/dMin/dMax/toe/shoulder from the active profile
  // (including user-defined custom profiles not in FILM_CURVE_PROFILES).
  // Without this, RenderCore's _prepareFilmCurveContext silently returned
  // {enabled:false} for custom profiles → save/export dropped the film curve
  // while the WebGL preview correctly applied it.
  const buildRenderCoreParams = React.useCallback(() => {
    const effectiveInvertedValue = getEffectiveInverted(sourceType, inverted);
    return {
      exposure, contrast, highlights, shadows, whites, blacks,
      curves, red, green, blue, temp, tint, lut1, lut2,
      lut1Intensity: lut1?.intensity ?? 1.0,
      lut2Intensity: lut2?.intensity ?? 1.0,
      inverted: effectiveInvertedValue,
      inversionMode,
      linearDomainInversion,
      filmCurveEnabled, filmCurveProfile,
      ...resolveFilmCurveParams(),
      // 片基校正 (Pre-Inversion) - 支持线性和对数两种模式
      baseRed, baseGreen, baseBlue,
      baseMode, baseDensityR, baseDensityG, baseDensityB,
      // 密度色阶 (Density Levels)
      densityLevelsEnabled, densityLevels,
      // HSL / Split Toning / Saturation
      hslParams, splitToning,
      saturation,
    };
  }, [
    sourceType, inverted, inversionMode, linearDomainInversion,
    exposure, contrast, highlights, shadows, whites, blacks,
    curves, red, green, blue, temp, tint, lut1, lut2,
    filmCurveEnabled, filmCurveProfile, filmCurveProfiles,
    baseRed, baseGreen, baseBlue,
    baseMode, baseDensityR, baseDensityG, baseDensityB,
    densityLevelsEnabled, densityLevels,
    hslParams, splitToning, saturation,
  ]);

  const outputLut1 = React.useMemo(() => portableLut(lut1), [lut1]);
  const outputLut2 = React.useMemo(() => portableLut(lut2), [lut2]);
  const currentParams = React.useMemo(() => ({
    ...buildRenderCoreParams(), version: PARAMS_VERSION, lut1: outputLut1, lut2: outputLut2,
    rotation, orientation, cropRect: committedCrop,
  }), [buildRenderCoreParams, outputLut1, outputLut2, rotation, orientation, committedCrop]);

  // EXIF compensation belongs to this source image, never to a batch preset.
  const buildOutputParams = React.useCallback(() => ({
    ...currentParams, sourceType, rotationOffset,
  }), [currentParams, sourceType, rotationOffset]);
  const recipePreviewCrop = React.useMemo(() => boundedCrop(committedCrop), [committedCrop]);

  // React replaces the recipe builder when any color or LUT input changes.
  const renderCoreRef = useRef(null);
  const getRenderCore = React.useCallback(() => {
    if (renderCoreRef.current?.builder !== buildRenderCoreParams) {
      const params = buildRenderCoreParams();
      const core = new RenderCore(params);
      core.prepareLUTs();
      renderCoreRef.current = { builder: buildRenderCoreParams, core };
    }
    return renderCoreRef.current.core;
  }, [buildRenderCoreParams]);

  // Pre-calculate geometry for canvas sizing and crop overlay sync
  const geometry = React.useMemo(() => {
    if (!image) return null;
    const maxWidth = PREVIEW_MAX_WIDTH_CLIENT;
    const scale = Math.min(1, maxWidth / image.width);
    const totalRotation = rotation + orientation + rotationOffset;
    const rad = (totalRotation * Math.PI) / 180;
    const sin = Math.abs(Math.sin(rad));
    const cos = Math.abs(Math.cos(rad));
    const scaledW = image.width * scale;
    const scaledH = image.height * scale;
    // Match WebGL: apply the crop before rounding the final output dimensions.
    const rotatedW = scaledW * cos + scaledH * sin;
    const rotatedH = scaledW * sin + scaledH * cos;
    return { rotatedW, rotatedH, scale, rad, scaledW, scaledH };
  }, [image, rotation, orientation, rotationOffset]);

  // Load presets from backend on mount
  useEffect(() => {
    (async () => {
      try {
        const res = await listPresets();
        if (res && Array.isArray(res.presets)) {
          // Normalize shape: keep id, name, params
          setPresets(res.presets.map(p => ({ id: p.id, name: p.name, params: p.params })));
        }
      } catch (e) {
        console.warn('Failed to load presets from backend', e);
        // Fallback: try localStorage if backend unreachable
        try {
          const raw = localStorage.getItem('filmLabPresets');
          if (raw) setPresets(JSON.parse(raw));
        } catch (e2) {
          console.warn('Failed to load presets from localStorage', e2);
        }
      }
    })();
  }, []);

  // Load film curve profiles on mount
  useEffect(() => {
    (async () => {
      try {
        const result = await getFilmCurveProfiles();
        // API now returns array directly
        const profiles = Array.isArray(result) ? result : (result?.profiles || []);
        setFilmCurveProfiles(profiles);
      } catch (e) {
        console.warn('Failed to load film curve profiles', e);
      }
    })();
  }, []);

  // Auto-disable filmCurve when inversion is turned off
  useEffect(() => {
    if (!inverted && filmCurveEnabled) {
      setFilmCurveEnabled(false);
    }
  }, [inverted]);

  // Keep localStorage as a lightweight cache/backup
  const persistPresets = (next) => {
    setPresets(next);
    try { localStorage.setItem('filmLabPresets', JSON.stringify(next)); } catch(e){ console.warn('Persist presets failed', e); }
  };

  const savePreset = async (name) => {
    if (!name) return;

    // P0-4: 使用 serializeAllParams SSOT（含 baseMode/baseDensity/densityLevels/rotation/cropRect）
    // 旧实现漏存半数参数，加载预设后这些参数丢失
    const snap = serializeAllParams();

    // Serialize LUTs (Float32Array -> Array) for JSON storage
    const serializeLut = (lut) => {
      if (!lut) return null;
      return {
        ...lut,
        data: lut.data ? Array.from(lut.data) : null
      };
    };

    const params = {
      ...snap,
      // Portable recipes use the confirmed crop, not an unfinished draft.
      cropRect: snap.committedCrop,
      // LUT 数据需序列化为 JSON 可存储格式（Float32Array → Array）
      lut1: serializeLut(snap.lut1),
      lut2: serializeLut(snap.lut2)
    };

    const existing = presets.find(p => p.name === name);
    try {
      if (existing && existing.id) {
        await updatePreset(existing.id, { name, category: 'filmlab', description: '', params });
        const next = presets.map(p => p.name === name ? { ...p, params } : p);
        persistPresets(next);
      } else {
        const created = await createPreset({ name, category: 'filmlab', description: '', params });
        const withId = existing && existing.id ? presets : presets.filter(p => p.name !== name);
        const next = [...withId, { id: created.id, name, params }];
        persistPresets(next);
      }
    } catch (e) {
      console.error('Failed to save preset to backend, falling back to local only', e);
      const exists = presets.some(p => p.name === name);
      let next;
      if (exists) {
        next = presets.map(p => p.name === name ? { ...p, params } : p);
      } else {
        next = [...presets, { name, params }];
      }
      persistPresets(next);
    }
  };

  const applyPreset = (preset) => {
    if (!preset) return;
    const { params } = preset;
    pushToHistory();
    // 在正片模式下，不应该应用反转设置
    setInverted(sourceType === 'positive' ? false : params.inverted);
    setInversionMode(params.inversionMode ?? 'linear');
    setLinearDomainInversion(params.linearDomainInversion === true);
    setExposure(params.exposure);
    setContrast(params.contrast);
    setHighlights(params.highlights);
    setShadows(params.shadows);
    setWhites(params.whites);
    setBlacks(params.blacks);
    setTemp(params.temp);
    setTint(params.tint);
    setRed(params.red);
    setGreen(params.green);
    setBlue(params.blue);
    // 片基校正 (Pre-Inversion) - 兼容旧预设
    const hasLegacyBaseGains = [params.baseRed, params.baseGreen, params.baseBlue].some(gain => gain != null && gain !== 1);
    setBaseMode(params.baseMode ?? (hasLegacyBaseGains ? 'linear' : 'log'));
    setBaseRed(params.baseRed ?? 1.0);
    setBaseGreen(params.baseGreen ?? 1.0);
    setBaseBlue(params.baseBlue ?? 1.0);
    // Gain-only presets predate the density controls. Preserve their correction
    // if the user switches to Log, while respecting any explicitly saved densities.
    const legacyDensity = gain => !params.baseMode && gain > 0 ? Math.log10(gain) : 0;
    setBaseDensityR(params.baseDensityR ?? legacyDensity(params.baseRed));
    setBaseDensityG(params.baseDensityG ?? legacyDensity(params.baseGreen));
    setBaseDensityB(params.baseDensityB ?? legacyDensity(params.baseBlue));
    if (params.curves) setCurves(JSON.parse(JSON.stringify(params.curves)));
    if (params.densityLevels) setDensityLevels(params.densityLevels);
    setDensityLevelsEnabled(params.densityLevelsEnabled ?? false);
    if (params.rotation != null) setRotation(params.rotation);
    if (params.orientation != null) setOrientation(params.orientation);
    const presetCrop = params.committedCrop || params.cropRect;
    if (presetCrop) { setCropRect(presetCrop); setCommittedCrop(presetCrop); }
    
    // New Params
    setHslParams(params.hslParams || DEFAULT_HSL_PARAMS);
    setSplitToning(params.splitToning || DEFAULT_SPLIT_TONE_PARAMS);
    setSaturation(params.saturation ?? 0);
    setFilmCurveEnabled(!!params.filmCurveEnabled);
    if (params.filmCurveProfile) setFilmCurveProfile(params.filmCurveProfile);

    // Default to clear LUTs if not in preset, or restore
    const restoreLut = (l) => {
      if (!l) return null;
      // If data is array (from JSON), convert to Float32Array
      if (l.data && Array.isArray(l.data)) {
        return { ...l, data: new Float32Array(l.data) };
      }
      return l;
    };
    setLut1(restoreLut(params.lut1));
    setLut2(restoreLut(params.lut2));
  };

  const deletePreset = async (name) => {
    const target = presets.find(p => p.name === name);
    if (target && target.id) {
      try {
        await deletePresetApi(target.id);
      } catch (e) {
        console.warn('Failed to delete preset in backend', e);
        return false;
      }
    }
    persistPresets(presets.filter(p => p.name !== name));
    return true;
  };

  // Placeholder for applying preset to entire roll (requires parent context)
  const applyPresetToRoll = async (preset) => {
    if (!preset) return;
    if (!rollId) {
      applyPreset(preset);
      if (typeof window !== 'undefined') alert('未提供 rollId，已仅对当前图像应用预设。');
      return;
    }
    try {
      const res = await setRollPreset(rollId, { name: preset.name, params: preset.params });
      applyPreset(preset);
      if (res && res.ok && typeof window !== 'undefined') {
        alert(`预设 "${preset.name}" 已保存到整卷（roll ${rollId}）。后续可在访问该卷时默认加载。`);
      }
    } catch (e) {
      console.error('Set roll preset failed', e);
      if (typeof window !== 'undefined') alert('保存整卷预设失败: ' + e.message);
    }
  };

  // History
  const [history, setHistory] = useState([]);
  const [future, setFuture] = useState([]);
  useEffect(() => { setHistory([]); setFuture([]); }, [photoId]);

  // 完整参数快照（SSOT — savePreset/captureSnapshot/currentParams 统一调用）
  // P0-4: 旧 savePreset 漏存 baseMode/baseDensity*/densityLevels/rotation/cropRect，
  //       导致加载预设后半数参数丢失。统一用 serializeAllParams 消除漂移。
  const serializeAllParams = React.useCallback(() => ({
    inverted, inversionMode, linearDomainInversion,
    exposure, contrast, highlights, shadows, whites, blacks,
    temp, tint, red, green, blue,
    baseMode, baseRed, baseGreen, baseBlue,
    baseDensityR, baseDensityG, baseDensityB,
    densityLevelsEnabled, densityLevels,
    filmCurveEnabled, filmCurveProfile,
    hslParams, splitToning, saturation,
    curves, rotation, orientation, cropRect, committedCrop,
    lut1: lut1 ? { ...lut1 } : null,
    lut2: lut2 ? { ...lut2 } : null,
  }), [
    inverted, inversionMode, linearDomainInversion, exposure, contrast, highlights, shadows, whites, blacks,
    temp, tint, red, green, blue, baseMode, baseRed, baseGreen, baseBlue,
    baseDensityR, baseDensityG, baseDensityB, densityLevelsEnabled, densityLevels,
    filmCurveEnabled, filmCurveProfile, hslParams, splitToning, saturation,
    curves, rotation, orientation, cropRect, committedCrop, lut1, lut2,
  ]);

  const captureSnapshot = serializeAllParams;

  const applySnapshot = (snap) => {
    setInverted(sourceType === 'positive' ? false : snap.inverted);
    setInversionMode(snap.inversionMode ?? 'linear');
    setLinearDomainInversion(snap.linearDomainInversion === true);
    setExposure(snap.exposure);
    setContrast(snap.contrast);
    setHighlights(snap.highlights || 0);
    setShadows(snap.shadows || 0);
    setWhites(snap.whites || 0);
    setBlacks(snap.blacks || 0);
    setTemp(snap.temp);
    setTint(snap.tint);
    setRed(snap.red);
    setGreen(snap.green);
    setBlue(snap.blue);
    setBaseMode(snap.baseMode || 'linear');
    setBaseRed(snap.baseRed ?? 1.0);
    setBaseGreen(snap.baseGreen ?? 1.0);
    setBaseBlue(snap.baseBlue ?? 1.0);
    setBaseDensityR(snap.baseDensityR ?? 0);
    setBaseDensityG(snap.baseDensityG ?? 0);
    setBaseDensityB(snap.baseDensityB ?? 0);
    setDensityLevelsEnabled(snap.densityLevelsEnabled ?? false);
    if (snap.densityLevels) setDensityLevels(snap.densityLevels);
    setFilmCurveEnabled(snap.filmCurveEnabled ?? false);
    setFilmCurveProfile(snap.filmCurveProfile || 'default');
    if (snap.hslParams) setHslParams(snap.hslParams);
    if (snap.splitToning) setSplitToning(snap.splitToning);
    setSaturation(snap.saturation ?? 0);
    if (snap.curves) setCurves(snap.curves);
    setRotation(snap.rotation || 0);
    setOrientation(snap.orientation || 0);
    setCropRect(snap.cropRect || { x: 0, y: 0, w: 1, h: 1 });
    setCommittedCrop(snap.committedCrop || snap.cropRect || { x: 0, y: 0, w: 1, h: 1 });
    setLut1(snap.lut1 ? { ...snap.lut1 } : null);
    setLut2(snap.lut2 ? { ...snap.lut2 } : null);
  };

  const pushToHistory = () => {
    setHistory(prev => [...prev, captureSnapshot()]);
    setFuture([]);
  };

  const handleUndo = () => {
    if (history.length === 0) return;
    const previous = history[history.length - 1];
    setFuture(prev => [...prev, captureSnapshot()]);
    setHistory(prev => prev.slice(0, -1));
    applySnapshot(previous);
  };

  const handleRedo = () => {
    if (future.length === 0) return;
    const next = future[future.length - 1];
    setHistory(prev => [...prev, captureSnapshot()]);
    setFuture(prev => prev.slice(0, -1));
    applySnapshot(next);
  };

  const handleReset = () => {
    pushToHistory();
    isManualCropRef.current = false; // Reset manual crop flag
    setInverted(false); // Reset to false
    setInversionMode('linear');
    setLinearDomainInversion(false);
    setExposure(0);
    setContrast(0);
    setHighlights(0);
    setShadows(0);
    setWhites(0);
    setBlacks(0);
    setTemp(0);
    setTint(0);
    setRed(1.0);
    setGreen(1.0);
    setBlue(1.0);
    // 重置片基校正
    setBaseMode('log');
    setBaseRed(1.0);
    setBaseGreen(1.0);
    setBaseBlue(1.0);
    setBaseDensityR(0.0);
    setBaseDensityG(0.0);
    setBaseDensityB(0.0);
    setDensityLevelsEnabled(false);
    setDensityLevels({ red: { min: 0, max: 3 }, green: { min: 0, max: 3 }, blue: { min: 0, max: 3 } });
    setFilmCurveEnabled(false);
    setFilmCurveProfile('default');
    setSaturation(0);
    setRotation(0);
    setOrientation(0);
    setCropRect({ x: 0, y: 0, w: 1, h: 1 });
    setCommittedCrop({ x: 0, y: 0, w: 1, h: 1 });
    setIsCropping(false);
    setRatioMode('free');
    setRatioSwap(false);
    viewportRef.current?.reset();
    setLut1(null);
    setLut2(null);
    setCurves({
      rgb: [{x:0, y:0}, {x:255, y:255}],
      red: [{x:0, y:0}, {x:255, y:255}],
      green: [{x:0, y:0}, {x:255, y:255}],
      blue: [{x:0, y:0}, {x:255, y:255}]
    });
    // 重置 HSL 和分离色调
    setHslParams({ ...DEFAULT_HSL_PARAMS });
    setSplitToning({ ...DEFAULT_SPLIT_TONE_PARAMS });
  };

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSourceLoadError(null);
    const apiBase = getApiBase();
    const sessionId = getAuthSessionId();
    const displayed = displayedSourceRef.current;
    if (displayed?.source === sourceIdentity) {
      if (displayed.fine === fineRawPreview && displayed.attempt === sourceAttempt) return;
    } else {
      displayedSourceRef.current = null;
      setImage(null);
      setRenderError(null);
      ++renderIdRef.current;
      abortRef.current?.abort();
      for (const canvas of [canvasRef.current, origCanvasRef.current]) {
        if (canvas) canvas.width = 1;
      }
    }
    let objectUrl;
    const loadBlob = async blob => {
      if (signal.aborted) return null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.src = objectUrl;
      await img.decode();
      return img;
    };
    const loadProxy = async () => {
      const result = await smartFilmlabPreview({ photoId, sourceType, params: {}, maxWidth: 2000, signal, fineRawPreview });
      if (!result.ok) throw new Error(result.error || '无法解码所选图像');
      if (!signal.aborted) setLocalRawSource(result.supportsFastRawPreview ? sourceIdentity : null);
      return loadBlob(result.blob);
    };
    (async () => {
      try {
        let img;
        if (requiresServerDecode(imageUrl) && photoId) {
          img = await loadProxy();
        } else {
          if (!imageUrl) throw new Error('缺少所选图像的源文件');
          const response = await authFetch(imageUrl, { signal });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const blob = await response.blob();
          try {
            const prepared = await prepareFilmSourceBlob(blob);
            img = await loadBlob(prepared.blob);
          } catch (error) {
            if (!photoId || signal.aborted) throw error;
            img = await loadProxy();
          }
        }
        if (!signal.aborted) {
          displayedSourceRef.current = { source: sourceIdentity, fine: fineRawPreview, attempt: sourceAttempt, apiBase, sessionId };
          setImage(img);
        }
      } catch (error) {
        if (!signal.aborted) setSourceLoadError(error.message || '无法读取图像');
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imageUrl, photoId, sourceType, sourceAttempt, sourceIdentity, fineRawPreview]);

  const updateHistogram = React.useCallback((canvas, region) => {
    if (!canvas.width || !canvas.height) return;
    if (!histogramScratchRef.current) histogramScratchRef.current = document.createElement('canvas');
    let sample;
    try {
      sample = readHistogramSample(canvas, histogramScratchRef.current, region);
    } catch (error) {
      console.warn('[FilmLab] histogram readback failed:', error.message);
      return;
    }

    const { rgb: histRGB, red: histR, green: histG, blue: histB } = histBuffersRef.current;
    histRGB.fill(0); histR.fill(0); histG.fill(0); histB.fill(0);
    let peak = 0;
    for (let i = 0; i < sample.length; i += 4) {
      if (sample[i + 3] === 0) continue;
      const r = sample[i], g = sample[i + 1], b = sample[i + 2];
      const luminance = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      peak = Math.max(peak, ++histR[r], ++histG[g], ++histB[b], ++histRGB[luminance]);
    }
    if (peak) {
      for (let i = 0; i < histRGB.length; i++) {
        histRGB[i] /= peak; histR[i] /= peak; histG[i] /= peak; histB[i] /= peak;
      }
    }
    setHistograms({ rgb: [...histRGB], red: [...histR], green: [...histG], blue: [...histB] });
  }, []);

  useEffect(() => {
    if (!canvasRef.current) return;
    // Trigger redraw when:
    // 1. geometry/compare mode changes
    // 2. webglParams changes (for instant local WebGL/CPU preview)
    // Note: Server preview has been removed - all rendering is now client-side
    // P0-2/S.2a: processImage is now async — rAF callback doesn't await it
    // (stale-render mechanism via renderIdRef + AbortSignal handles cancellation)
    if (processRafRef.current) cancelAnimationFrame(processRafRef.current);
    processRafRef.current = requestAnimationFrame(() => {
      processRafRef.current = null;
      processImage();
    });
    return () => { if (processRafRef.current) { cancelAnimationFrame(processRafRef.current); processRafRef.current = null; } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rotation, orientation, isCropping, isRotating, webglParams]);

  const histogramCrop = isCropping ? cropRect : null;
  useEffect(() => {
    const previous = histogramCropRef.current;
    histogramCropRef.current = histogramCrop;
    if (previous && histogramCrop && previous !== histogramCrop && !isRotating && !processRafRef.current && canvasRef.current) {
      updateHistogram(canvasRef.current, histogramCrop);
    }
  }, [histogramCrop, isRotating, updateHistogram]);

  // Render original (unprocessed) image for compare modes when geometry changes or image loads
  useEffect(() => {
    const canvas = origCanvasRef.current;
    if (!image || !geometry || !canvas || compareMode === 'off') return;
    const crop = isCropping ? fullScan : boundedCrop(committedCrop);
    sizePreviewCanvas(canvas,
      Math.max(1, Math.round(geometry.rotatedW * crop.w)),
      Math.max(1, Math.round(geometry.rotatedH * crop.h)));
    drawScanRegion(canvas, image, geometry, crop);
  }, [image, geometry, isCropping, committedCrop, compareMode]);

  // Consolidated Crop/Rotation Logic (Rewrite)
  useEffect(() => {
    if (!image) return;
    if (!isCropping) return;
    
    // Determine the natural aspect ratio of the rotated image to guide the safe rect calculation.
    // If rotated 90/270, the "safe" area should be portrait-oriented (if original was landscape).
    // We use the rotated bounding box aspect ratio as a proxy for the "visual" aspect ratio.
    const totalRot = rotation + orientation + rotationOffset;
    const rad = (totalRot * Math.PI) / 180;
    const sin = Math.abs(Math.sin(rad));
    const cos = Math.abs(Math.cos(rad));
    const rotW = image.width * cos + image.height * sin;
    const rotH = image.width * sin + image.height * cos;
    const boxRatio = (rotH > 0) ? rotW / rotH : 1;

    // Pass boxRatio as the target aspect for the safe rect in "free" mode, 
    // so it doesn't try to fit a landscape safe-rect into a portrait rotated image.
    const safe = getMaxSafeRect(image.width, image.height, totalRot, boxRatio);
    const aspect = getPresetRatio(ratioMode, image, orientation, ratioSwap);
    
    setCropRect(prev => {
      // If free mode, just ensure we are inside safe area
      if (!aspect) {
         let w = Math.min(prev.w, safe.w);
         let h = Math.min(prev.h, safe.h);
         const cx = prev.x + prev.w / 2;
         const cy = prev.y + prev.h / 2;
         let x = Math.min(Math.max(cx - w / 2, safe.x), safe.x + safe.w - w);
         let y = Math.min(Math.max(cy - h / 2, safe.y), safe.y + safe.h - h);
         return { x, y, w, h };
      }

      // Ratio mode: fit exact ratio within safe area, preserving center
      // Adjust target aspect by box ratio because cropRect is in normalized coordinates
      const effectiveAspect = aspect / boxRatio;

      const cx = prev.x + prev.w / 2;
      const cy = prev.y + prev.h / 2;
      
      // Calculate max dimensions that fit in safe area with correct aspect
      // We want to fit 'effectiveAspect' into 'safe' rect.
      // safe is normalized.
      
      // Try fitting by width (constrained by safe.w)
      let w = safe.w;
      let h = w / effectiveAspect;
      
      // If height exceeds safe height, constrain by height
      if (h > safe.h) {
        h = safe.h;
        w = h * effectiveAspect;
      }
      
      // Now we have the MAXIMUM rect that fits.
      // But we might want to preserve the user's current zoom/crop size if possible?
      // If the user is just rotating, we don't want the crop to jump to full size.
      // But if the user just selected a new ratio, we probably want to maximize it?
      // The useEffect triggers on both.
      
      // Heuristic: If the previous crop was "close" to full size (or invalid aspect), reset to max.
      // If the previous crop was a small specific crop, try to maintain its area?
      
      // Let's try to maintain the 'scale' of the crop relative to the image.
      // Current scale = prev.w (normalized width).
      // We want new w to be close to prev.w, but constrained by aspect.
      
      let targetW = Math.min(prev.w, safe.w);
      let targetH = targetW / effectiveAspect;
      
      if (targetH > safe.h) {
         targetH = safe.h;
         targetW = targetH * effectiveAspect;
      }
      
      // Use the calculated target dimensions
      w = targetW;
      h = targetH;
      
      // Center and clamp
      let x = Math.min(Math.max(cx - w / 2, safe.x), safe.x + safe.w - w);
      let y = Math.min(Math.max(cy - h / 2, safe.y), safe.y + safe.h - h);
      
      return { x, y, w, h };
    });
  }, [isCropping, ratioMode, ratioSwap, rotation, orientation, rotationOffset, image]);


  function readScanSample(crop, maxSize = 256, smooth = true) {
    if (!image || !geometry || displayedSourceRef.current?.source !== sourceIdentity) return null;
    const width = geometry.rotatedW * crop.w;
    const height = geometry.rotatedH * crop.h;
    if (!(width > 0 && height > 0)) return null;
    if (!histogramScratchRef.current) histogramScratchRef.current = document.createElement('canvas');
    const scratch = histogramScratchRef.current;
    const scale = Math.min(1, maxSize / Math.max(width, height));
    sizePreviewCanvas(scratch, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    drawScanRegion(scratch, image, geometry, crop, smooth);
    return scratch.getContext('2d').getImageData(0, 0, scratch.width, scratch.height).data;
  }

  function applyMeasuredWhiteBalance(data, automatic) {
    const solved = getRenderCore().measureWhiteBalance(data, { automatic });
    if (!solved || (solved.temp === temp && solved.tint === tint)) return;
    pushToHistory();
    setTemp(solved.temp);
    setTint(solved.tint);
  }

  const handleCanvasClick = (e) => {
    if ((!isPicking && !isPickingBase && !isPickingWB) || !image || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const clickX = (e.clientX - rect.left) * canvas.width / rect.width;
    const clickY = (e.clientY - rect.top) * canvas.height / rect.height;

    if (isPickingBase || isPickingWB) {
      const crop = isCropping ? fullScan : boundedCrop(committedCrop);
      const w = Math.min(3, canvas.width), h = Math.min(3, canvas.height);
      const x = Math.max(0, Math.min(canvas.width - w, Math.floor(clickX) - 1));
      const y = Math.max(0, Math.min(canvas.height - h, Math.floor(clickY) - 1));
      const data = readScanSample({
        x: crop.x + x / canvas.width * crop.w, y: crop.y + y / canvas.height * crop.h,
        w: w / canvas.width * crop.w, h: h / canvas.height * crop.h,
      }, 3);
      if (!data) return;
      if (isPickingBase) {
        const measured = getRenderCore().measureFilmBase(data);
        if (measured) {
          setBasePickHint(null);
          applyMeasuredFilmBase(measured);
          setIsPickingBase(false);
        }
      } else {
        applyMeasuredWhiteBalance(data, false);
        setIsPickingWB(false);
      }
      return;
    }

    // Regular color picker - sample from the rendered canvas directly
    if (isPicking) {
      // Get pixel directly from the displayed canvas at click location
      const renderedCtx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
      // P0-3: 同 WB picker，保护上界防止 IndexSizeError
      const renderedData = renderedCtx.getImageData(
        Math.max(0, Math.min(canvas.width - 3, Math.floor(clickX - 1))),
        Math.max(0, Math.min(canvas.height - 3, Math.floor(clickY - 1))),
        3, 3
      ).data;
      
      // Average the 3x3 kernel from rendered canvas
      let rRendered = 0, gRendered = 0, bRendered = 0, renderedCount = 0;
      for (let i = 0; i < renderedData.length; i += 4) {
        const a = renderedData[i + 3];
        if (a < 128) continue;
        rRendered += renderedData[i];
        gRendered += renderedData[i + 1];
        bRendered += renderedData[i + 2];
        renderedCount++;
      }
      
      if (renderedCount > 0) {
        rRendered /= renderedCount;
        gRendered /= renderedCount;
        bRendered /= renderedCount;
      }
      
      setPickedColor({ r: rRendered, g: gRendered, b: bRendered });
      setIsPicking(false); // Auto-exit picker mode after pick
      return;
    }
  };

  // ============================================================================
  // Main Image Processing Function
  // ============================================================================
  // Three rendering paths:
  // 1. Server Preview (remoteImg): Use pre-rendered image from server (fastest)
  // ============================================================================
  // processImage - Unified client-side rendering
  // ============================================================================
  // Rendering paths:
  // 1. WebGL Path (useGPU): GPU-accelerated processing (fast, real-time, sync)
  // 2. CPU Path: Fallback pixel-by-pixel processing (async + chunked, P0-2)
  // Note: Server preview has been removed - all rendering is now client-side
  //
  // P0-2/S.2a: async + stale-render 控制
  // - renderIdRef 单调递增，每次入口自增 → 唯一标识本次渲染
  // - abortRef.current?.abort() 取消上一次 in-flight 渲染（统一 AbortSignal 机制）
  // - 每个 await 后检查 renderIdRef.current !== myId → stale 则 return
  // - AbortError 静默；其他错误 setRenderError（P3-58）
  const processImage = async () => {
    // S.2a: stale-render 入口
    const myId = ++renderIdRef.current;
    if (abortRef.current) abortRef.current.abort();
    const myAbort = new AbortController();
    abortRef.current = myAbort;
    const signal = myAbort.signal;
    setRenderError(null);

    try {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // 重要：指定 colorSpace 为 srgb 以匹配 WebGL 输出
    const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
    if (!ctx) return;
    // Nothing to render if base image is not ready
    if (!image) return;
    
    // ========================================================================
    // Client-side rendering (WebGL or CPU)
    // ========================================================================
    if (!geometry) return;
    const { rotatedW, rotatedH } = geometry;

    // In crop mode, show full rotated image. Outside crop mode, preview committed crop.
    const eff = isCropping ? fullScan : boundedCrop(committedCrop);

    // Try WebGL path if GPU is enabled and available
    let sourceForDraw = image;
    let webglSuccess = false;
    
    if (useGPU && isWebGLAvailable()) {
       try {
          // Optimization: Reuse cached WebGL canvas if parameters haven't changed
          if (processedCanvasRef.current && lastWebglParamsRef.current === webglParams) {
             sourceForDraw = processedCanvasRef.current;
             webglSuccess = true;
           } else {
               // P0-1: 复用 processedCanvasRef.current —— 避免每次缓存未命中都新建 canvas+context
               // 旧实现每次 new canvas → 新建 WebGL context（浏览器上限 ~16 个）→ GPU 内存累积
               // 复用后 processImageWebGL._cache（WeakMap by canvas）能命中旧 program/纹理
               // canvas.width/height 由 processImageWebGL 内部按输出尺寸设置（FilmLabWebGL.js:196-197）
               const webglCanvas = processedCanvasRef.current || document.createElement('canvas');
               
              const { gains } = webglParams;
              const combinedLUT = combinedPreviewLut;

              // Pass rotation and crop parameters to WebGL for correct geometry
              const totalRotation = rotation + orientation + rotationOffset;
              const cropRect = isCropping ? null : committedCrop;
              
              // Get Film Curve profile parameters (Q13: per-channel gamma + toe/shoulder)
              // 优先使用 webglParams 中已解析的值（参与缓存键），未解析时回退到默认
              const filmCurveGamma = webglParams.filmCurveGamma ?? 0.6;
              const filmCurveGammaR = webglParams.filmCurveGammaR ?? filmCurveGamma;
              const filmCurveGammaG = webglParams.filmCurveGammaG ?? filmCurveGamma;
              const filmCurveGammaB = webglParams.filmCurveGammaB ?? filmCurveGamma;
              const filmCurveDMin = webglParams.filmCurveDMin ?? 0.1;
              const filmCurveDMax = webglParams.filmCurveDMax ?? 3.0;
              const filmCurveToe = webglParams.filmCurveToe ?? 0;
              const filmCurveShoulder = webglParams.filmCurveShoulder ?? 0;
              
              // webglParams.inverted 已经根据 sourceType 计算过了
                processImageWebGL(webglCanvas, image, {
                  inverted: webglParams.inverted, inversionMode, linearDomainInversion, gains,
                  // 片基校正 (Pre-Inversion) - 支持线性和对数模式
                  baseMode: webglParams.baseMode,
                  baseGains: webglParams.baseGains,
                  baseDensity: webglParams.baseDensity,
                  // 密度色阶 (Log domain auto-levels)
                  densityLevelsEnabled: webglParams.densityLevelsEnabled,
                  densityLevels: webglParams.densityLevels,
                  exposure, contrast, highlights, shadows, whites, blacks,
                  filmCurveEnabled, filmCurveGamma, filmCurveGammaR, filmCurveGammaG, filmCurveGammaB,
                  filmCurveDMin, filmCurveDMax, filmCurveToe, filmCurveShoulder,
                  rotate: totalRotation,
                  cropRect: cropRect,
                  // pass preview scale to ensure WebGL output uses the same downscale as CPU/geometry
                  scale: webglParams.scale,
                  curves: curveLUTs,
                 lut3: combinedLUT,
                 // HSL and Split Toning parameters
                 hslParams,
                 splitToning,
                 saturation
              });
              
              processedCanvasRef.current = webglCanvas;
              lastWebglParamsRef.current = webglParams;
              sourceForDraw = webglCanvas;
              webglSuccess = true;  // 重要：必须设置，否则后续的调试代码不会执行
              // X2.0: healthy render — clear any prior transient failure state.
              if (webglFailReason !== null) setWebglFailReason(null);
              webglRetryCountRef.current = 0;
          }
       } catch(e) {
          webglSuccess = false;
          // X2.0: Surface the failure to the user instead of silently falling
          // back to the 86ms+ CPU path. Cap auto-retry at WEBGL_MAX_RETRIES:
          // once exceeded, flip useGPU=false so subsequent frames skip the
          // throw-and-catch cycle (which itself costs a getContext + texImage2D).
          webglRetryCountRef.current += 1;
          const reason = (e && e.message) ? e.message : String(e);
          console.error('WebGL failed', reason);
          if (webglRetryCountRef.current > WEBGL_MAX_RETRIES) {
            // Persistent failure — stop trying WebGL this session.
            setUseGPU(false);
            webglRetryCountRef.current = 0;
          }
          setWebglFailReason(reason);
       }
    }

    if (!webglSuccess) {
        // CPU path: 双缓冲 —— 在 offscreen work canvas 上绘制+处理，完成后一次性 blit
        // 旧实现直接在显示 canvas 上分块 putImageData，用户看到从上到下逐块刷新
        const outW = Math.max(1, Math.round(rotatedW * eff.w));
        const outH = Math.max(1, Math.round(rotatedH * eff.h));

        // 在 offscreen work canvas 上绘制旋转原图（用户不可见）
        if (!cpuWorkCanvasRef.current) cpuWorkCanvasRef.current = document.createElement('canvas');
        const workCanvas = cpuWorkCanvasRef.current;
        sizePreviewCanvas(workCanvas, outW, outH);
        drawScanRegion(workCanvas, sourceForDraw, geometry, eff);
        await processCanvasWithRenderCoreAsync(workCanvas, buildRenderCoreParams(), {
          signal,
          chunkRows: 64,
        });

        // S.2a: stale check after await —— 若已被新渲染取代，不 blit stale 结果
        if (renderIdRef.current !== myId || signal.aborted) return;

        sourceForDraw = workCanvas;
    }
    sizePreviewCanvas(canvas, sourceForDraw.width, sourceForDraw.height);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(sourceForDraw, 0, 0);
    if (localRawSource === sourceIdentity) setPaintedRawPreviewUrl(image.src);

    if (!isRotating) updateHistogram(canvas, histogramCropRef.current);
    } catch (processImageError) {
      // S.2c: 错误分类处理
      // AbortError: 预期行为（新渲染取消旧渲染），静默 return
      // 其他错误: setRenderError（P3-58：不再静默吞掉，UI 显示错误 + 重试按钮）
      if (signal.aborted || processImageError?.name === 'AbortError') return;
      console.error('[FilmLab] processImage error (caught, UI preserved):', processImageError);
      setRenderError(processImageError);
    }
  } // <-- Close processImage function

  // ============================================================================
  // Server Preview - REMOVED
  // ============================================================================
  // The server preview feature has been removed because:
  // 1. LUT parameters were not sent to server, causing color mismatches
  // 2. WebGL/CPU client-side rendering is fast enough for real-time preview
  // 3. Reduces network overhead and complexity
  // 4. Eliminates synchronization issues between server and client rendering
  //
  // If server preview needs to be re-enabled in the future:
  // - LUT data must be serialized and sent with preview requests
  // - Server must deserialize and apply LUTs via RenderCore
  // - Consider network overhead (~130KB per LUT)
  // ============================================================================


  const handleAutoLevels = () => {
    const data = readScanSample(boundedCrop(isCropping ? cropRect : committedCrop));
    if (!data) return;
    const measured = getRenderCore().measureAutoLevelCurves(data);
    if (measured === curves) return;
    pushToHistory();
    setCurves(measured);
  };

  const handleAutoColor = () => {
    const data = readScanSample(boundedCrop(isCropping ? cropRect : committedCrop));
    if (data) applyMeasuredWhiteBalance(data, true);
  };

  // Curve Editor Constants

  // Crop Interaction - Simplified


  // We no longer auto-resize crop on rotation; user controls size/position.

  const handleLutUpload = (e, index) => {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = ev.target.result;
      try {
        const parsed = parseCubeLUT(text);
        const lutObj = { name: file.name, ...parsed, intensity: 1.0 };

        pushToHistory();
        if (index === 1) setLut1(lutObj);
        else setLut2(lutObj);
      } catch (err) {
        console.error('[FilmLab] LUT 解析失败:', err.message);
        alert(`无法加载 LUT 文件：${err.message}\n请确认是有效的 .cube (3D LUT) 文件。`);
      }
    };
    reader.onerror = () => {
      console.error('[FilmLab] LUT 文件读取失败');
      alert('LUT 文件读取失败，请重试。');
    };
    reader.readAsText(file);
  };

  const generateOutputLUT = () => {
    const content = serializeCube(getRenderCore(), lutExportSize);
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'film-lab-export.cube';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // ============================================================================
  // Render from the selected original, then let the viewer confirm publication.
  // ============================================================================
  const [saveBusy, setSaveBusy] = useState(false);
  const saveJob = useRef(null);
  useEffect(() => {
    setSaveBusy(false);
    return () => { saveJob.current = null; };
  }, [photoId, imageUrl, sourceType]);

  const handleSave = async () => {
    if (!image || !onSave || saveJob.current) return;
    const job = {};
    saveJob.current = job;
    const apiBase = getApiBase();
    const sessionId = getAuthSessionId();
    const isCurrent = () => saveJob.current === job && getApiBase() === apiBase && getAuthSessionId() === sessionId;
    setSaveBusy(true);
    try {
      const params = buildOutputParams();
      const result = photoId
        ? await smartRenderPositive(photoId, params, { format: 'jpeg', sourceType })
        : await localCpuRender({ imageUrl, params, format: 'jpeg', maxWidth: 0 });
      if (!isCurrent()) return;
      if (!result?.ok || !result.blob?.size || result.blob.type !== 'image/jpeg') {
        throw new Error(result?.error || '未能生成 JPEG 正片');
      }
      await onSave(result.blob, isCurrent);
    } catch (error) {
      if (saveJob.current === job) window.alert('保存失败：' + error.message);
    } finally {
      if (saveJob.current === job) {
        saveJob.current = null;
        setSaveBusy(false);
      }
    }
  };

  const exportToLibrary = async (preferLocal) => {
    if (!photoId || saveBusy || hqBusy || gpuBusy) return;
    const setBusy = preferLocal ? setGpuBusy : setHqBusy;
    setBusy(true);
    try {
      const result = await smartExportPositive(photoId, buildOutputParams(), {
        format: 'jpeg', sourceType, preferLocal,
      });
      if (!result?.ok || result.stored === false) {
        throw new Error(result?.error || '正片未写入图库');
      }
      onPhotoUpdate?.();
    } catch (error) {
      window.alert('导出失败：' + error.message);
    } finally {
      setBusy(false);
    }
  };

  const handleHighQualityExport = () => exportToLibrary(false);
  const handleGpuExport = () => exportToLibrary(true);

  const handleDownload = async () => {
    if (!photoId || !image || downloadJob.current) return;
    const job = {};
    downloadJob.current = job;
    setDownloadBusy(true);
    try {
      const params = buildOutputParams();
      const formats = saveAsFormat === 'both' ? ['tiff16', 'jpeg'] : [saveAsFormat];
      const name = `film-lab-${photoId}-${Date.now()}`;
      for (const format of formats) {
        if (downloadJob.current !== job) break;
        const result = await smartRenderPositive(photoId, params, { format, sourceType });
        if (downloadJob.current !== job) break;
        if (!result.ok) throw new Error(result.error);
        const filename = `${name}.${format === 'jpeg' ? 'jpg' : 'tiff'}`;
        if (!await triggerBlobDownload(result.blob, filename)) break;
      }
    } catch (error) {
      if (downloadJob.current === job) window.alert(`下载失败：${error.message || error}`);
    } finally {
      if (downloadJob.current === job) {
        downloadJob.current = null;
        setDownloadBusy(false);
      }
    }
  };

  const triggerBlobDownload = async (blob, filename) => {
    if (window.__electron?.filmLabSaveAs) {
      const result = await window.__electron.filmLabSaveAs({ bytes: await blob.arrayBuffer(), defaultName: filename });
      if (result?.canceled) return false;
      if (!result?.ok) throw new Error(result?.error || '文件保存失败');
      window.__electron.showInFolder?.(result.filePath);
      return true;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  };

  function applyMeasuredFilmBase(measured) {
    if (!measured || (measured.baseRed === baseRed && measured.baseGreen === baseGreen &&
        measured.baseBlue === baseBlue && measured.baseDensityR === baseDensityR &&
        measured.baseDensityG === baseDensityG && measured.baseDensityB === baseDensityB)) return;
    pushToHistory();
    setBaseRed(measured.baseRed);
    setBaseGreen(measured.baseGreen);
    setBaseBlue(measured.baseBlue);
    setBaseDensityR(measured.baseDensityR);
    setBaseDensityG(measured.baseDensityG);
    setBaseDensityB(measured.baseDensityB);
  }

  const handleAutoBase = () => {
    const data = readScanSample(boundedCrop(isCropping ? cropRect : committedCrop), 256, false);
    if (!data) return;
    const measured = getRenderCore().measureFilmBase(data, { automatic: true });
    setBasePickHint(measured ? null : sourceIdentity);
    if (measured) applyMeasuredFilmBase(measured);
  };

  /**
   * 计算密度域直方图并自动检测色阶范围
   * 在 Base Correction 之后、Inversion 之前的密度域进行
   * 注意：必须考虑裁剪区域，只分析裁剪后的图像
   */
  const handleDensityAutoLevels = () => {
    if (!image || !geometry || displayedSourceRef.current?.source !== sourceIdentity) return;
    const crop = boundedCrop(isCropping ? cropRect : committedCrop);
    if (!crop.w || !crop.h) return;
    const scale = Math.min(1, 512 / Math.max(geometry.scaledW, geometry.scaledH));
    const canvas = document.createElement('canvas');
    sizePreviewCanvas(canvas,
      Math.max(1, Math.round(geometry.rotatedW * crop.w * scale)),
      Math.max(1, Math.round(geometry.rotatedH * crop.h * scale)));
    drawScanRegion(canvas, image, geometry, crop);
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);

    const levels = getRenderCore().measureLogDensityLevels(data);
    if (!levels) return;
    pushToHistory();
    setDensityLevels(levels);
    setDensityLevelsEnabled(true);
  };

  /**
   * 重置密度色阶到默认值
   */
  const handleResetDensityLevels = () => {
    pushToHistory();
    setDensityLevels({
      red: { min: 0.0, max: 3.0 },
      green: { min: 0.0, max: 3.0 },
      blue: { min: 0.0, max: 3.0 }
    });
    setDensityLevelsEnabled(false);
  };

  const handleCropDone = () => {
    // Commit current cropRect to committedCrop when DONE is clicked
    pushToHistory();
    setCommittedCrop({ ...cropRect });
    // Stay non-destructive: keep swap state but exit crop mode
    setIsCropping(false);
  };

  // Lightroom-like keyboard: press 'X' to flip aspect orientation while cropping
  useEffect(() => {
    const onKey = (e) => {
      if (!isCropping) return;
      // P0-6: 过滤输入框/文本域/contenteditable，避免预设名/搜索框输入 x 误触发 ratioSwap
      const target = e.target;
      if (target && (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      )) {
        return;
      }
      if (e.key === 'x' || e.key === 'X') {
        setRatioSwap((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isCropping]);


  return (
    <div ref={setEditorRoot} data-agent-ui-block="filmlab" className="iv-overlay" style={{ background: 'rgba(10,10,10,0.98)', display: 'flex', flexDirection: 'row', color: '#eee', right: isAIPanelOpen ? aiPanelWidth : 0 }}>
      <style>{`
        .iv-sidebar {
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        }
        .iv-control-label {
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.8px;
          color: #888;
          font-weight: 600;
        }
        .iv-btn {
          background: #333;
          border: 1px solid #444;
          color: #eee;
          padding: 6px 12px;
          border-radius: 4px;
          cursor: pointer;
          font-size: 12px;
          transition: all 0.2s;
          font-weight: 500;
        }
        .iv-btn:hover {
          background: #444;
          border-color: #555;
        }
        .iv-btn:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
        .iv-btn-primary {
          background: #2e7d32;
          border-color: #1b5e20;
          color: white;
        }
        .iv-btn-primary:hover {
          background: #388e3c;
        }
        .iv-btn-danger {
          background: #c62828;
          border-color: #b71c1c;
        }
        .iv-btn-danger:hover {
          background: #d32f2f;
        }
        .iv-btn-icon {
          background: transparent;
          border: none;
          color: #666;
          cursor: pointer;
          width: 20px;
          height: 20px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 4px;
          font-size: 14px;
          line-height: 1;
        }
        .iv-btn-icon:hover {
          background: #333;
          color: #fff;
        }
        input[type=range] {
          -webkit-appearance: none;
          width: 100%;
          background: transparent;
        }
        input[type=range]:focus {
          outline: none;
        }
        input[type=range]::-webkit-slider-thumb {
          -webkit-appearance: none;
          height: 12px;
          width: 12px;
          border-radius: 50%;
          background: #eee;
          cursor: pointer;
          margin-top: -4px;
          box-shadow: 0 1px 3px rgba(0,0,0,0.5);
          border: 1px solid #000;
        }
        input[type=range]::-webkit-slider-runnable-track {
          width: 100%;
          height: 4px;
          cursor: pointer;
          background: #444;
          border-radius: 2px;
        }
        input[type=checkbox] {
          accent-color: #2e7d32;
          width: 16px;
          height: 16px;
          cursor: pointer;
        }
        /* Scrollbar */
        .iv-scroll::-webkit-scrollbar {
          width: 6px;
        }
        .iv-scroll::-webkit-scrollbar-track {
          background: #1a1a1a;
        }
        .iv-scroll::-webkit-scrollbar-thumb {
          background: #444;
          border-radius: 3px;
        }
        .iv-scroll::-webkit-scrollbar-thumb:hover {
          background: #555;
        }
      `}</style>

      {(sourceLoadError || renderError) && (
        <div style={{
          position: 'absolute', top: 10, left: '50%', transform: 'translateX(-50%)',
          background: 'rgba(180,30,30,0.95)', color: '#fff', padding: '8px 16px',
          borderRadius: 6, fontSize: 13, zIndex: 1000, display: 'flex', alignItems: 'center', gap: 12,
        }}>
          <span role="alert">{sourceLoadError ? `图像加载失败：${sourceLoadError}` : `渲染失败：${renderError.message || String(renderError)}`}</span>
          <button
            onClick={() => { if (sourceLoadError) setSourceAttempt(n => n + 1); else { setRenderError(null); processImage(); } }}
            style={{ background: '#fff', color: '#b11e1e', border: 'none', padding: '4px 10px', borderRadius: 4, cursor: 'pointer', fontSize: 12 }}
          >重试</button>
        </div>
      )}

      {/* X2.0: WebGL failure banner — surface the silent CPU fallback. */}
      {/* Dismissable: a transient context loss shouldn't nag the user forever. */}
      {webglFailReason && (
        <div style={{
          position: 'absolute', top: sourceLoadError || renderError ? 50 : 10, left: '50%', transform: 'translateX(-50%)',
          background: 'rgba(180,110,20,0.95)', color: '#fff', padding: '6px 14px',
          borderRadius: 6, fontSize: 12, zIndex: 1000, display: 'flex', alignItems: 'center', gap: 10,
          maxWidth: '80vw',
        }}>
          <span>WebGL 不可用（{webglFailReason}），已切换到 CPU 模式（较慢）</span>
          <button
            onClick={() => {
              // Manual retry: clear failure state, reset retry counter,
              // re-probe the driver, and immediately re-render so the user
              // sees the result without having to nudge a slider.
              // v4-review: previously this reset state but didn't trigger
              // a render — the canvas stayed on the CPU image while the
              // banner disappeared, misleading the user.
              _resetWebGLAvailableCache();
              webglRetryCountRef.current = 0;
              setWebglFailReason(null);
              if (!useGPU) setUseGPU(true);
              // Defer processImage to next tick so useGPU state update
              // has flushed before the render reads it.
              setTimeout(() => processImage(), 0);
            }}
            style={{ background: '#fff', color: '#8a5a10', border: 'none', padding: '3px 9px', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
          >重试 WebGL</button>
          <button
            onClick={() => setWebglFailReason(null)}
            style={{ background: 'transparent', color: '#fff', border: '1px solid rgba(255,255,255,0.4)', padding: '3px 9px', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
          >忽略</button>
        </div>
      )}

        <PiRecipeCompare owner={editorRoot}
          image={displayedSourceRef.current?.fine === fineRawPreview && !sourceLoadError ? image : null}
          sourceIdentity={sourceIdentity} loaded={displayedSourceRef.current}
          geometry={geometry} crop={recipePreviewCrop} buildParams={buildRenderCoreParams}
          drawScanRegion={drawScanRegion}
          unknownPolarity={sourceType === 'original' && !inverted}
          unavailable={isCropping ? '请先完成裁切。' : sourceType === 'negative' && !inverted ? '请先启用反转，查看正像。' : null}
          onApply={(nextTemp, nextTint) => { pushToHistory(); setTemp(nextTemp); setTint(nextTint); }}
        />
      <FilmLabCanvas
        canvasRef={canvasRef}
        origCanvasRef={origCanvasRef}
        viewRef={viewportRef}
        isCropping={isCropping}
        rotation={rotation} setRotation={setRotation}
        onRotateStart={() => { setIsRotating(true); }}
        onRotateEnd={() => { setIsRotating(false); }}
        pushToHistory={pushToHistory}
        handleCanvasClick={handleCanvasClick}
        isPicking={isPicking || isPickingBase || isPickingWB}
        cropRect={cropRect}
        setCropRect={setCropRect}
        image={image}
        orientation={orientation}
        rotationOffset={rotationOffset}
        ratioMode={ratioMode}
        ratioSwap={ratioSwap}
        compareMode={compareMode}
        compareSlider={compareSlider}
        setCompareSlider={setCompareSlider}
        expectedWidth={geometry ? Math.round(geometry.rotatedW) : 0}
      />

      {/* PhotoSwitcher - 照片切换器 */}
      {showPhotoSwitcher && rollId && (
        <PhotoSwitcher
          rollId={rollId}
          currentPhotoId={photoId}
          onPhotoChange={onPhotoChange}
          onApplyToBatch={(jobId, count) => {
            alert(`已启动批量应用任务\n任务 ID: ${jobId}\n处理照片: ${count} 张`);
          }}
          currentParams={currentParams}
          collapsed={photoSwitcherCollapsed}
          onToggleCollapse={() => setPhotoSwitcherCollapsed(!photoSwitcherCollapsed)}
        />
      )}

      <FilmLabControls
        onFineRawPreviewChange={localRawSource === sourceIdentity ? setFineRawPreview : undefined}
        fineRawPreview={fineRawPreview}
        rawPreviewLoading={localRawSource === sourceIdentity && !sourceLoadError && !renderError &&
          (displayedSourceRef.current?.fine !== fineRawPreview || paintedRawPreviewUrl !== image?.src)}
        photoId={photoId}
        sourceType={sourceType}
        inverted={inverted} setInverted={setInverted}
        useGPU={useGPU} setUseGPU={setUseGPU}
        inversionMode={inversionMode} setInversionMode={setInversionMode}
        filmCurveEnabled={filmCurveEnabled} setFilmCurveEnabled={setFilmCurveEnabled}
        filmCurveProfile={filmCurveProfile} setFilmCurveProfile={setFilmCurveProfile}
        filmCurveProfiles={filmCurveProfiles} setFilmCurveProfiles={setFilmCurveProfiles}
        baseMode={baseMode} setBaseMode={setBaseMode}
        isPickingBase={isPickingBase} setIsPickingBase={setIsPickingBase}
        handleAutoBase={handleAutoBase}
        showBasePickHint={basePickHint === sourceIdentity}
        // Density Levels (Log domain auto-levels)
        densityLevelsEnabled={densityLevelsEnabled} setDensityLevelsEnabled={setDensityLevelsEnabled}
        densityLevels={densityLevels} setDensityLevels={setDensityLevels}
        handleDensityAutoLevels={handleDensityAutoLevels}
        handleResetDensityLevels={handleResetDensityLevels}
        isPickingWB={isPickingWB} setIsPickingWB={setIsPickingWB}
        handleAutoColor={handleAutoColor}
        handleUndo={handleUndo} handleRedo={handleRedo} handleReset={handleReset}
        history={history} future={future}
        handleAutoLevels={handleAutoLevels}
        isCropping={isCropping} setIsCropping={setIsCropping}
        onCropDone={handleCropDone}
        ratioMode={ratioMode} setRatioMode={setRatioMode}
        ratioSwap={ratioSwap} setRatioSwap={setRatioSwap}
        rotation={rotation} setRotation={setRotation}
        cropRect={cropRect} setCropRect={setCropRect}
        orientation={orientation}
        rotationOffset={rotationOffset}
        onRotateStart={() => { setIsRotating(true); }}
        onRotateEnd={() => { setIsRotating(false); }}
        setOrientation={setOrientation}
        exposure={exposure} setExposure={setExposure}
        contrast={contrast} setContrast={setContrast}
        highlights={highlights} setHighlights={setHighlights}
        shadows={shadows} setShadows={setShadows}
        whites={whites} setWhites={setWhites}
        blacks={blacks} setBlacks={setBlacks}
        temp={temp} setTemp={setTemp}
        tint={tint} setTint={setTint}
        curves={curves} setCurves={setCurves}
        activeChannel={activeChannel} setActiveChannel={setActiveChannel}
        isPicking={isPicking} setIsPicking={setIsPicking}
        pickedColor={pickedColor}
        histograms={histograms}
        pushToHistory={pushToHistory}
        hslParams={hslParams} setHslParams={setHslParams}
        splitToning={splitToning} setSplitToning={setSplitToning}
        saturation={saturation} setSaturation={setSaturation}
        lut1={lut1} setLut1={setLut1}
        lut2={lut2} setLut2={setLut2}
        lutExportSize={lutExportSize} setLutExportSize={setLutExportSize}
        generateOutputLUT={generateOutputLUT}
        handleLutUpload={handleLutUpload}
        compareMode={compareMode} setCompareMode={setCompareMode}
        compareSlider={compareSlider} setCompareSlider={setCompareSlider}
        presets={presets}
        onSavePreset={savePreset}
        onApplyPreset={applyPreset}
        onDeletePreset={deletePreset}
        onApplyPresetToRoll={applyPresetToRoll}
        handleDownload={handleDownload} handleSave={handleSave} saveBusy={saveBusy} onClose={onClose}
        onHighQualityExport={handleHighQualityExport}
        highQualityBusy={hqBusy}
        onGpuExport={handleGpuExport}
        gpuBusy={gpuBusy}
        downloadBusy={downloadBusy} canDownloadTiff={canDownloadTiff}
        exportFormat={saveAsFormat}
        setExportFormat={setSaveAsFormat}
        
        // Batch Render Support
        onFinishBatchParams={onFinishBatchParams}
        currentParams={currentParams}
      />
    </div>
  );
}
