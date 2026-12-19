import { createJobRegistry, jobKey, ownsJob, bindJobAction, saveLocalJobSnapshot, getLocalJobSnapshot, deleteLocalJobSnapshot, saveJobOptions, getJobOptions, deleteJobOptions, saveLocalJobRecipe, getLocalJobRecipe, deleteLocalJobRecipe } from '../../services/backgroundJobs';
/**
 * 批量渲染模态框
 * 
 * @component BatchRenderModal
 * @description 批量 FilmLab 渲染配置界面
 */

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { listLuts, loadLutFromLibrary } from '../../api/luts';
import { getCacheStrategy } from '../../lib';
import BatchExportProgress from './BatchExportProgress';
import { selectRenderPhotoIds } from '../../services/jobProgress';
import {
  createBatchRenderLibrary,
  createBatchRenderDownload,
  getBatchRenderProgress,
  cancelBatchRender,
  pauseBatchRender,
  resumeBatchRender,
  listPresets,
  getPhotos, // Added for hybrid mode
  getApiBase
} from '../../api';
import { authFetch } from '../../api/core';
import ComputeService from '../../services/ComputeService'; // Added for hybrid mode
import { recoverRenderItems, resolveBatchRenderDestination, resolveBatchRecipe } from '../../services/batchRenderPolicy';
import RemoteFileBrowser from '../common/RemoteFileBrowser'; // Added for remote path selection
import useIsDarkMode from '../../hooks/useIsDarkMode';

// ============================================================================
// 常量
// ============================================================================

const renderJobs = createJobRegistry('batch-render');

const OUTPUT_MODE = {
  LIBRARY: 'library',
  DOWNLOAD: 'download',
  NAS: 'nas'
};

const SCOPE = {
  SELECTED: 'selected',
  ALL: 'all',
  NO_POSITIVE: 'no-positive'
};

const PARAMS_SOURCE = {
  PRESET: 'preset',
  CUSTOM: 'custom',
  LUT: 'lut'
};

// ============================================================================
// 组件
// ============================================================================

export default function BatchRenderModal({
  isOpen,
  onClose,
  rollId,
  selectedPhotos = [],
  allPhotos = [],
  onComplete,
  onOpenFilmLab // 可选: 打开 FilmLab 调参
}) {
  const isDark = useIsDarkMode();
  // 状态
  const [outputMode, setOutputMode] = useState(OUTPUT_MODE.LIBRARY);
  const [outputDir, setOutputDir] = useState('');
  const selectedLocalDirectory = useRef(null);
  const [scope, setScope] = useState(SCOPE.SELECTED);
  const [paramsSource, setParamsSource] = useState(PARAMS_SOURCE.PRESET);
  const [selectedPresetId, setSelectedPresetId] = useState(null);
  const [customParams, setCustomParams] = useState(null);
  const [format, setFormat] = useState('jpeg');
  const [quality, setQuality] = useState(95);
  
  // LUT 状态
  // const [lutFile, setLutFile] = useState(null); // unused
  const [lutFileName, setLutFileName] = useState('');
  const [lutIntensity, setLutIntensity] = useState(1.0);
  
  // 预设列表
  const [presets, setPresets] = useState([]);
  
  // 任务状态
  const [jobId, setJobId] = useState(null);
  const jobIdentity = useRef(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [recoveredLocalJob, setRecoveredLocalJob] = useState(null);
  const [recoveryWarning, setRecoveryWarning] = useState(null);
  
  // Local/Hybrid Processing State
  const [isLocalJob, setIsLocalJob] = useState(false);
  const localAbortControllerRef = useRef(null);
  const localJobProgressRef = useRef({
    status: 'idle',
    total: 0, 
    completed: 0, 
    failed: 0, 
    current: null
  });
  const getLocalProgress = useCallback(() => Promise.resolve({ ...localJobProgressRef.current }), []);
  const cancelLocalJob = useCallback(async () => {
    localAbortControllerRef.current?.abort();
    Object.assign(localJobProgressRef.current, { status: 'cancelling' });
  }, []);

  // Remote file browser state (for server path selection in hybrid mode)
  const [showRemoteBrowser, setShowRemoteBrowser] = useState(false);
  const [isRemoteMode, setIsRemoteMode] = useState(() => ComputeService.isHybridMode());
  const [serverCanCompute, setServerCanCompute] = useState(false);

  // Detect if we're in remote/hybrid mode on mount
  useEffect(() => {
    const checkRemoteMode = async () => {
      const caps = await ComputeService.getServerCapabilities();
      // If server is NAS mode, we're in remote/hybrid mode
      setIsRemoteMode(ComputeService.isHybridMode() || caps.mode === 'nas' || !caps.compute);
      setServerCanCompute(caps.compute === true);
    };
    checkRemoteMode();
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const saved = renderJobs.get(jobKey(rollId));
    const savedOptions = saved && getJobOptions('batch-render', rollId, saved.id);
    if (savedOptions) {
      setOutputMode(savedOptions.outputMode || OUTPUT_MODE.LIBRARY);
      setOutputDir(savedOptions.outputDir || '');
      setScope(savedOptions.scope || SCOPE.SELECTED);
      setParamsSource(savedOptions.paramsSource || PARAMS_SOURCE.PRESET);
      setSelectedPresetId(savedOptions.presetId || null);
      setCustomParams(savedOptions.customParams || null);
      setLutFileName(savedOptions.lutFileName || '');
      setLutIntensity(savedOptions.lutIntensity ?? 1);
      setFormat(savedOptions.format || 'jpeg');
      setQuality(savedOptions.quality || 95);
    }
    const snapshot = getLocalJobSnapshot('batch-render-local', rollId);
    setRecoveredLocalJob(snapshot ? { ...snapshot, items: recoverRenderItems(snapshot), inFlightPhotoIds: [], status: ['completed', 'partial'].includes(snapshot.status) ? snapshot.status : 'interrupted' } : null);
    jobIdentity.current = saved ? { key: jobKey(rollId), id: saved.id } : null;
    setJobId(saved?.id || null);
    setIsLocalJob(saved?.local || false);
    if (!saved && !savedOptions) setScope(selectedPhotos.length ? SCOPE.SELECTED : SCOPE.ALL);
    if (saved?.local) {
      localJobProgressRef.current = saved.progress;
      localAbortControllerRef.current = saved.controller;
    }
  }, [isOpen, rollId]);

  useEffect(() => {
    const clearVisibleJob = () => { selectedLocalDirectory.current = null; jobIdentity.current = null; localAbortControllerRef.current = null; setJobId(null); setRecoveredLocalJob(null); setRecoveryWarning(null); };
    window.addEventListener('fg-auth-token-changed', clearVisibleJob);
    window.addEventListener('fg-server-changing', clearVisibleJob);
    return () => {
      window.removeEventListener('fg-auth-token-changed', clearVisibleJob);
      window.removeEventListener('fg-server-changing', clearVisibleJob);
    };
  }, []);

  const guardedActions = useMemo(() => {
    const identity = jobIdentity.current;
    if (!identity || identity.id !== jobId) return {};
    const bind = action => bindJobAction(renderJobs, identity.key, identity.id, rollId, action);
    return {
      identity,
      progress: bind(isLocalJob ? getLocalProgress : getBatchRenderProgress),
      cancel: bind(isLocalJob ? cancelLocalJob : cancelBatchRender),
      pause: isLocalJob ? undefined : bind(pauseBatchRender),
      resume: isLocalJob ? undefined : bind(resumeBatchRender),
    };
  }, [jobId, rollId, isLocalJob, getLocalProgress, cancelLocalJob]);
  
  // 计算各范围的照片数量
  const counts = useMemo(() => {
    const noPositive = allPhotos.filter(p => !p.positive_rel_path);
    return {
      selected: selectedPhotos.length,
      all: allPhotos.length,
      noPositive: noPositive.length
    };
  }, [selectedPhotos, allPhotos]);
  
  // 加载预设
  useEffect(() => {
    if (isOpen) {
      listPresets().then(resp => {
        const data = resp?.presets || [];
        setPresets(data);
        if (data.length > 0 && !selectedPresetId) {
          setSelectedPresetId(data[0].id);
        }
      }).catch(e => console.error('Failed to load presets:', e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);
  
  // 重置范围（如果没有选中照片）
  useEffect(() => {
    if (selectedPhotos.length === 0 && scope === SCOPE.SELECTED) {
      setScope(counts.noPositive > 0 ? SCOPE.NO_POSITIVE : SCOPE.ALL);
    }
  }, [selectedPhotos.length, scope, counts.noPositive]);
  
  // 选择输出目录
  const handleSelectDir = async () => {
    // In remote/hybrid mode when not in Electron, use remote file browser
    if (outputMode === OUTPUT_MODE.NAS) {
      setShowRemoteBrowser(true);
      return;
    }
    
    if (window.__electron && window.__electron.selectDirectory) {
      const scopeKey = jobKey(rollId);
      const dir = await window.__electron.selectDirectory();
      if (dir && scopeKey === jobKey(rollId)) {
        selectedLocalDirectory.current = dir;
        setOutputDir(dir);
      }
    } else if (isRemoteMode) {
      // Remote mode in browser
      setShowRemoteBrowser(true);
    } else {
      // Local browser fallback (dev mode)
      const dir = prompt('请输入输出目录路径:', outputDir || 'D:/Exports');
      if (dir) setOutputDir(dir);
    }
  };

  // Handle remote path selection
  const handleRemotePathSelect = (path) => {
    setOutputDir(path);
  };
  
  // 开始渲染
  const handleStart = async (retryIds = null, resumeSnapshot = null) => {
    const contextKey = jobKey(rollId);
    if (isSubmitting) return;
    const runMode = resumeSnapshot?.outputMode || outputMode;
    const runOutputDir = resumeSnapshot?.outputDir ?? outputDir;
    const runFormat = resumeSnapshot?.format || format;
    const runQuality = resumeSnapshot?.quality ?? quality;
    const runScope = resumeSnapshot?.scope || scope;
    
    // 验证
    if (runMode !== OUTPUT_MODE.LIBRARY && !runOutputDir) {
      alert('请选择输出目录');
      return;
    }
    if (runFormat === 'jpeg' && (!Number.isInteger(runQuality) || runQuality < 1 || runQuality > 100)) {
      alert('JPEG 质量须为 1 至 100 的整数。');
      return;
    }
    if (!resumeSnapshot && paramsSource === PARAMS_SOURCE.PRESET && !selectedPresetId) {
      alert('请选择预设');
      return;
    }
    
    setIsSubmitting(true);
    
    try {
      // The native directory grant ends when the app restarts. Reacquire it
      // before rendering any photo in a recovered local-file job.
      if (runMode === OUTPUT_MODE.DOWNLOAD && window.__electron && selectedLocalDirectory.current !== runOutputDir) {
        const directory = await window.__electron.selectDirectory();
        if (!directory || contextKey !== jobKey(rollId)) return;
        if (directory !== runOutputDir) throw new Error('请选择原任务的目标目录：' + runOutputDir);
        selectedLocalDirectory.current = directory;
      }
      const hybrid = ComputeService.isHybridMode();
      const caps = hybrid ? { compute: false } : await ComputeService.getServerCapabilities();
      if (contextKey !== jobKey(rollId)) return;
      const destination = resolveBatchRenderDestination({
        outputMode: runMode, isRemoteMode: caps.mode === 'nas' || !caps.compute,
        isHybridMode: hybrid, hasElectron: !!window.__electron
      });
      const isDesktopNasExport = destination.compute === 'local' && destination.output === 'nas';
      if (destination.compute === 'server' && !caps.compute) {
        throw new Error('此 NAS 不提供渲染，请在 FilmGallery 桌面客户端中打开这卷照片。');
      }
      // 构建参数
      let photoIds = retryIds || (resumeSnapshot ? [] : runScope === SCOPE.SELECTED
        ? selectedPhotos.map(p => p.id)
        : undefined);
      
      const paramsSourceObj = resumeSnapshot?.paramsSourceObj || (() => {
        switch (paramsSource) {
          case PARAMS_SOURCE.PRESET:
            return { type: 'preset', presetId: selectedPresetId };
          case PARAMS_SOURCE.CUSTOM:
            return { type: 'custom', params: customParams || {} };
          case PARAMS_SOURCE.LUT:
            return { type: 'lut', lutPath: lutFileName, lutIntensity: lutIntensity };
          default:
            return { type: 'preset', presetId: selectedPresetId };
        }
      })();
      
      if (destination.compute === 'local') {
        // Resolve photo IDs if not selected
        if (!photoIds) {
           // Fetch all photos for roll
           const rollPhotos = await getPhotos(rollId);
           if (rollPhotos == null) throw new Error('Failed to fetch roll photos for batch processing');
           photoIds = selectRenderPhotoIds(rollPhotos, runScope);
           if (!photoIds.length) {
             throw new Error('No photos to process');
           }
        }
        
        if (!photoIds || photoIds.length === 0) {
           throw new Error('No photos to process');
        }

        // Resolve the immutable recipe before starting any item.
        const finalParams = await resolveBatchRecipe({
          resumeSnapshot, paramsSource: paramsSourceObj, presets, customParams, lutFileName, lutIntensity,
          getRecipe: getLocalJobRecipe, loadLut: loadLutFromLibrary
        });

        if (contextKey !== jobKey(rollId)) return;
        // Initialize local job
        const localId = 'local-job-' + Date.now();
        const previousItems = recoverRenderItems(resumeSnapshot);
        // Keep the complete immutable recipe in IndexedDB, not localStorage.
        const oldRecipeKey = getLocalJobSnapshot('batch-render-local', rollId)?.recipeKey;
        const recipeKey = resumeSnapshot?.recipeKey || await saveLocalJobRecipe({
          params: finalParams,
          sourceType: paramsSourceObj?.type,
          createdAt: new Date().toISOString()
        });
        if (contextKey !== jobKey(rollId)) {
          if (!resumeSnapshot?.recipeKey) await deleteLocalJobRecipe(recipeKey).catch(() => {});
          return;
        }
        const snapshotParams = resumeSnapshot?.recipeKey ? (resumeSnapshot.params || {}) : {};
        const snapshotParamsSource = paramsSourceObj?.type === PARAMS_SOURCE.CUSTOM
          ? { type: PARAMS_SOURCE.CUSTOM }
          : paramsSourceObj;
        const snapshot = {
          ...(resumeSnapshot || {}), rollId, outputMode: runMode, outputDir: runOutputDir,
          nasExportId: resumeSnapshot?.nasExportId || (window.crypto?.randomUUID?.() || `nas-${Date.now()}-${Math.random().toString(36).slice(2)}`),
          format: runFormat, quality: runQuality, scope: runScope, paramsSourceObj: snapshotParamsSource, recipeKey, params: snapshotParams,
          paramsSource: resumeSnapshot?.paramsSource || paramsSource,
          presetId: resumeSnapshot?.presetId ?? selectedPresetId,
          lutFileName: resumeSnapshot?.lutFileName ?? lutFileName,
          lutIntensity: resumeSnapshot?.lutIntensity ?? lutIntensity,
          photoIds: resumeSnapshot?.photoIds || photoIds, items: previousItems, inFlightPhotoIds: [], status: 'processing'
        };
        const persistSnapshot = () => {
          if (contextKey !== jobKey(rollId)) return false;
          const ok = saveLocalJobSnapshot('batch-render-local', rollId, snapshot);
          setRecoveryWarning(ok ? null : '恢复记录写入失败；此任务可能无法在重启后恢复。请检查应用存储空间。');
          return ok;
        };
        if (!persistSnapshot()) {
          if (!resumeSnapshot?.recipeKey) await deleteLocalJobRecipe(recipeKey).catch(() => {});
          throw new Error('无法保存任务恢复记录，已停止启动渲染。请检查应用存储空间后重试。');
        }
        if (oldRecipeKey && oldRecipeKey !== recipeKey) deleteLocalJobRecipe(oldRecipeKey).catch(() => {});
        setRecoveredLocalJob(null);
        localJobProgressRef.current = {
          status: 'processing',
          total: snapshot.photoIds.length,
          completed: previousItems.filter(item => item.status === 'completed').length,
          failed: previousItems.filter(item => item.status !== 'completed').length,
          current: null
        };
        const controller = new AbortController();
        localAbortControllerRef.current = controller;
        const saved = { id: localId, local: true, controller, progress: localJobProgressRef.current };
        setIsLocalJob(true);
        setJobId(localId);
        renderJobs.set(jobKey(rollId), saved);
        jobIdentity.current = { key: contextKey, id: localId };

        // Start processing in background (don't await)
        ComputeService.batchProcess(photoIds, finalParams, {
           format: runMode === OUTPUT_MODE.LIBRARY ? 'jpeg' : runFormat,
           outputDir: runMode === OUTPUT_MODE.DOWNLOAD ? runOutputDir : undefined,
           uploadToServer: runMode === OUTPUT_MODE.LIBRARY,
           nasDirectory: isDesktopNasExport ? runOutputDir : undefined,
           nasExportId: snapshot.nasExportId,
           quality: runQuality,
           signal: controller.signal,
           maxRetries: 1,
           exclusive: !!retryIds,
           onItemStart: ({ photoId }) => {
             if (contextKey !== jobKey(rollId)) return;
             saved.progress.current = { photoId };
             snapshot.items = snapshot.items.filter(item => String(item.photoId) !== String(photoId));
             saved.progress.failed = snapshot.items.filter(item => item.status !== 'completed').length;
             snapshot.inFlightPhotoIds = [photoId];
             persistSnapshot();
           },
           onItemComplete: ({ photoId, result }) => {
             if (contextKey !== jobKey(rollId)) return;
             snapshot.items.push({ photoId, status: result?.ok ? 'completed' : (result?.uncertain || result?.cancelled || controller.signal.aborted) ? 'uncertain' : 'failed', error: result?.error || null, warning: result?.warning || null, filePath: result?.filePath || null });
             snapshot.inFlightPhotoIds = [];
             persistSnapshot();
           },
           onProgress: (p) => {
             const completed = snapshot.items.filter(item => item.status === 'completed').length;
             const failed = snapshot.items.filter(item => item.status !== 'completed').length;
             Object.assign(saved.progress, p, { total: snapshot.photoIds.length, completed, failed, current: null });
           }
        }).then(() => {
           if (contextKey !== jobKey(rollId)) return;
           snapshot.items = recoverRenderItems(snapshot);
           snapshot.inFlightPhotoIds = [];
           const completed = snapshot.items.filter(item => item.status === 'completed').length;
           const failedItems = snapshot.items.filter(item => item.status !== 'completed').map(item => ({ photoId: item.photoId, error: item.error || (item.status === 'uncertain' ? '处理中断，结果需确认' : '渲染失败'), uncertain: item.status === 'uncertain' }));
           const processedIds = new Set(snapshot.items.map(item => String(item.photoId)));
           const hasPending = snapshot.photoIds.some(id => !processedIds.has(String(id)));
           snapshot.status = failedItems.length || hasPending ? 'partial' : 'completed';
           persistSnapshot();
           Object.assign(saved.progress, {
             status: snapshot.status,
             total: snapshot.photoIds.length,
             completed,
             failed: failedItems.length,
             failedItems,
             formatWarnings: snapshot.items.filter(item => item.warning).length,
             current: null
           });
           if (localAbortControllerRef.current === controller) localAbortControllerRef.current = null;
        }).catch(err => {
           console.error('Local batch failed', err);
           if (contextKey !== jobKey(rollId)) return;
           snapshot.items = recoverRenderItems(snapshot);
           snapshot.inFlightPhotoIds = [];
           Object.assign(saved.progress, {
             status: 'partial',
             total: snapshot.photoIds.length,
             completed: snapshot.items.filter(item => item.status === 'completed').length,
             failed: snapshot.items.filter(item => item.status !== 'completed').length,
             failedItems: snapshot.items.filter(item => item.status !== 'completed').map(item => ({ photoId: item.photoId, error: item.error || '渲染失败', uncertain: item.status === 'uncertain' })),
             current: null
           });
           snapshot.status = 'partial';
           persistSnapshot();
           if (localAbortControllerRef.current === controller) localAbortControllerRef.current = null;
        });

      } else {
        // SERVER MODE (Original Logic)
        let result;
        if (runMode === OUTPUT_MODE.LIBRARY) {
          result = await createBatchRenderLibrary({
            rollId,
            scope: retryIds ? SCOPE.SELECTED : runScope,
            photoIds,
            paramsSource: paramsSourceObj
          });
        } else {
          result = await createBatchRenderDownload({
            rollId,
            scope: retryIds ? SCOPE.SELECTED : runScope,
            photoIds,
            paramsSource: paramsSourceObj,
            outputDir: runOutputDir,
            exclusive: !!retryIds,
            format: runFormat,
            quality: runQuality
          });
        }
        
        if (result.jobId && contextKey === jobKey(rollId)) {
          setIsLocalJob(false);
          setJobId(result.jobId);
          renderJobs.set(jobKey(rollId), { id: result.jobId, local: false });
          saveJobOptions('batch-render', rollId, result.jobId, { outputMode: runMode, outputDir: runOutputDir, scope: runScope, paramsSource, presetId: selectedPresetId, customParams, lutFileName, lutIntensity, format: runFormat, quality: runQuality, paramsSourceObj });
          jobIdentity.current = { key: contextKey, id: result.jobId };
        } else {
          throw new Error(result.error || 'Failed to create job');
        }
      }
    } catch (e) {
      console.error('Failed to start batch render:', e);
      alert('启动批量渲染失败: ' + e.message);
    } finally {
      setIsSubmitting(false);
    }
  };
  
  // 任务完成
  const handleJobComplete = (progress, identity) => {
    if (!identity || jobIdentity.current?.key !== identity.key || jobIdentity.current?.id !== identity.id || !ownsJob(renderJobs, identity.key, identity.id, rollId)) return;
    const wasLocalJob = !!renderJobs.get(identity.key)?.local;
    // 清除 jobId，返回配置界面
    setJobId(null);
    renderJobs.delete(identity.key);
    deleteJobOptions('batch-render', rollId);
    jobIdentity.current = null;
    if (wasLocalJob && progress.status === 'completed' && !(progress.failed || 0)) {
      const recipeKey = getLocalJobSnapshot('batch-render-local', rollId)?.recipeKey;
      deleteLocalJobSnapshot('batch-render-local', rollId);
      deleteLocalJobRecipe(recipeKey).catch(() => {});
      setRecoveredLocalJob(null);
    } else {
      setRecoveredLocalJob(getLocalJobSnapshot('batch-render-local', rollId));
    }
    
    // 弹窗提示
    const warning = progress.formatWarnings
      ? `\n${progress.formatWarnings} 张照片在当前系统保存为 PNG（CPU 不提供 TIFF16 编码）`
      : '';
    const status = progress.status === 'missing' ? '任务已不存在' : progress.status === 'cancelled' ? '已取消' : progress.status === 'failed' ? '渲染失败' : (progress.status === 'partial' || progress.failed) ? '部分完成' : '完成';
    alert(`${status}\n成功处理 ${progress.completed} / ${progress.total} 张照片${warning}`);
    
    if (onComplete) {
      onComplete(progress);
    }
  };
  
  // 关闭
  const handleClose = () => {
    onClose();
  };
  
  if (!isOpen) return null;
  
  // Theme-aware colors
  const colors = {
    overlay: isDark ? 'rgba(0,0,0,0.8)' : 'rgba(0,0,0,0.5)',
    modalBg: isDark ? '#18181b' : '#ffffff',
    modalBorder: isDark ? '#27272a' : '#e4e4e7',
    text: isDark ? '#ECEDEE' : '#11181C',
    textMuted: isDark ? '#71717a' : '#a1a1aa',
    textSecondary: isDark ? '#d4d4d8' : '#3f3f46',
    inputBg: isDark ? '#27272a' : '#f4f4f5',
    inputBorder: isDark ? '#3f3f46' : '#e4e4e7',
    cardBg: isDark ? '#27272a' : '#f4f4f5',
    buttonSecondary: isDark ? '#27272a' : '#f4f4f5',
    buttonSecondaryText: isDark ? '#ECEDEE' : '#11181C'
  };
  
  return (
    <>
      {/* Remote File Browser Modal */}
      <RemoteFileBrowser
        isOpen={showRemoteBrowser}
        purpose={outputMode === OUTPUT_MODE.NAS && !serverCanCompute ? 'render-export' : null}
        onClose={() => setShowRemoteBrowser(false)}
        onSelect={handleRemotePathSelect}
        mode="directory"
        title="选择输出目录 (服务器端)"
      />
      
      <div style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: colors.overlay,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10000
      }}>
        <div style={{
          background: colors.modalBg,
          border: `1px solid ${colors.modalBorder}`,
          borderRadius: 12,
          padding: 24,
          minWidth: 500,
          maxWidth: 600,
          maxHeight: '80vh',
          overflow: 'auto'
        }}>
          {/* 标题栏 */}
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 20
          }}>
            <h2 style={{ margin: 0, color: colors.text }}>批量渲染</h2>
            <button
            onClick={handleClose}
            style={{
              background: 'none',
              border: 'none',
              color: colors.textMuted,
              fontSize: 24,
              cursor: 'pointer'
            }}
          >
            ×
          </button>
        </div>
        
        {/* 任务进行中显示进度 */}
        {recoveryWarning && <div role="alert" style={{ color: '#f44336', marginBottom: 12 }}>{recoveryWarning}</div>}
        {jobId ? (
          <BatchExportProgress
            jobId={jobId}
            jobType="render"
            getProgress={guardedActions.progress}
            cancelJob={guardedActions.cancel}
            pauseJob={guardedActions.pause}
            resumeJob={guardedActions.resume}
            onRetry={ids => { const identity = guardedActions.identity; if (identity && ownsJob(renderJobs, identity.key, identity.id, rollId)) handleStart(ids, isLocalJob ? getLocalJobSnapshot('batch-render-local', rollId) : null); }}
            onComplete={progress => handleJobComplete(progress, guardedActions.identity)}
          />
        ) : (
          <>
            {recoveredLocalJob && (
              <div role="status" style={{ padding: 14, marginBottom: 16, border: `1px solid ${colors.inputBorder}`, borderRadius: 8, color: colors.text }}>
                <strong>发现上次本地渲染记录</strong>
                <p style={{ margin: '8px 0', color: colors.textMuted }}>
                  已完成 {recoveredLocalJob.items?.filter(item => item.status === 'completed').length || 0} / {recoveredLocalJob.photoIds?.length || 0} 张。
                  {recoveredLocalJob.outputMode === OUTPUT_MODE.DOWNLOAD && ` 本机目标目录：${recoveredLocalJob.outputDir}。`}
                  {' '}继续操作只处理未完成项；失败和不确定项需单独确认重试。
                </p>
                {(() => {
                  const items = recoveredLocalJob.items || [];
                  const done = new Set(items.map(item => String(item.photoId)));
                  const pending = (recoveredLocalJob.photoIds || []).filter(id => !done.has(String(id)));
                  const uncertain = items.filter(item => item.status === 'uncertain').map(item => item.photoId);
                  const failed = items.filter(item => item.status === 'failed').map(item => item.photoId);
                  const run = ids => handleStart(ids, recoveredLocalJob);
                  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {pending.length > 0 && <button onClick={() => run(pending)}>继续 {pending.length} 张未处理照片</button>}
                    {failed.length > 0 && <button onClick={() => run(failed)}>确认重试 {failed.length} 张失败照片</button>}
                    {uncertain.length > 0 && <button onClick={() => run(uncertain)}>确认重试 {uncertain.length} 张结果不确定照片</button>}
                    {pending.length + failed.length + uncertain.length === 0 && <span>所有照片均已处理。</span>}
                    <button onClick={() => { const key = recoveredLocalJob.recipeKey; deleteLocalJobSnapshot('batch-render-local', rollId); deleteLocalJobRecipe(key).catch(() => {}); setRecoveredLocalJob(null); }}>清除恢复记录</button>
                  </div>;
                })()}
              </div>
            )}
            {/* 输出模式 */}
            <Section title="输出模式" colors={colors}>
              <RadioGroup
                value={outputMode}
                onChange={value => { setOutputMode(value); setOutputDir(''); }}
                colors={colors}
                options={[
                  { value: OUTPUT_MODE.LIBRARY, label: '写入库 (更新正片和缩略图)' },
                  ...(window.__electron ? [{ value: OUTPUT_MODE.DOWNLOAD, label: '渲染后下载到本机' }] : []),
                  { value: OUTPUT_MODE.NAS, label: '渲染后导出到 NAS', disabled: !serverCanCompute && !(window.__electron && isRemoteMode) }
                ]}
              />
              {isRemoteMode && !serverCanCompute && <p style={{ color: colors.textMuted, fontSize: 12, marginTop: 8 }}>{window.__electron ? '将由本机 GPU 渲染（失败时使用 CPU），然后直接上传到 NAS 目录。' : '此 NAS 不提供渲染，请使用 FilmGallery 桌面应用进行本地渲染后导出。'}</p>}
              
              {outputMode !== OUTPUT_MODE.LIBRARY && (
                <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                  <input
                    type="text"
                    value={outputDir}
                    readOnly={outputMode === OUTPUT_MODE.DOWNLOAD && !!window.__electron}
                    onChange={e => setOutputDir(e.target.value)}
                    placeholder="输出目录"
                    style={{
                      flex: 1,
                      padding: '8px 12px',
                      background: colors.inputBg,
                      border: `1px solid ${colors.inputBorder}`,
                      borderRadius: 4,
                      color: colors.text
                    }}
                  />
                  <button
                    onClick={handleSelectDir}
                    style={{
                      padding: '8px 16px',
                      background: colors.buttonSecondary,
                      border: `1px solid ${colors.inputBorder}`,
                      borderRadius: 4,
                      color: colors.buttonSecondaryText,
                      cursor: 'pointer'
                    }}
                  >
                    选择...
                  </button>
                </div>
              )}
            </Section>
            
            {/* 照片范围 */}
            <Section title="照片范围" colors={colors}>
              <RadioGroup
                value={scope}
                onChange={setScope}
                colors={colors}
                options={[
                  { 
                    value: SCOPE.SELECTED, 
                    label: `选中的照片 (${counts.selected} 张)`,
                    disabled: counts.selected === 0
                  },
                  { 
                    value: SCOPE.ALL, 
                    label: `所有照片 (${counts.all} 张)` 
                  },
                  { 
                    value: SCOPE.NO_POSITIVE, 
                    label: `仅无正片 (${counts.noPositive} 张)`,
                    disabled: counts.noPositive === 0
                  }
                ]}
              />
            </Section>
            
            {/* 处理参数 */}
            <Section title="处理参数" colors={colors}>
              <RadioGroup
                value={paramsSource}
                onChange={setParamsSource}
                colors={colors}
                options={[
                  { value: PARAMS_SOURCE.PRESET, label: '使用预设' },
                  { value: PARAMS_SOURCE.CUSTOM, label: '使用 FilmLab 调参', disabled: !onOpenFilmLab },
                  { value: PARAMS_SOURCE.LUT, label: '应用 LUT 文件' }
                ]}
              />
              
              {paramsSource === PARAMS_SOURCE.PRESET && (
                <div style={{ marginTop: 12 }}>
                  <select
                    value={selectedPresetId || ''}
                    onChange={e => setSelectedPresetId(Number(e.target.value))}
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      background: colors.inputBg,
                      border: `1px solid ${colors.inputBorder}`,
                      borderRadius: 4,
                      color: colors.text
                    }}
                  >
                    {presets.length === 0 && (
                      <option value="">无可用预设</option>
                    )}
                    {presets.map(p => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </div>
              )}
              
              {paramsSource === PARAMS_SOURCE.CUSTOM && onOpenFilmLab && (
                <div style={{ marginTop: 12 }}>
                  <button
                    onClick={() => onOpenFilmLab((params) => setCustomParams(params))}
                    style={{
                      padding: '8px 16px',
                      background: '#2196F3',
                      border: 'none',
                      borderRadius: 4,
                      color: '#fff',
                      cursor: 'pointer'
                    }}
                  >
                    打开 FilmLab 调参...
                  </button>
                  {customParams && (
                    <div style={{ marginTop: 8, color: '#4CAF50', fontSize: 12 }}>
                      ✓ 已配置自定义参数
                    </div>
                  )}
                </div>
              )}
              
              {paramsSource === PARAMS_SOURCE.LUT && (
                <LutSelector
                  lutFileName={lutFileName}
                  lutIntensity={lutIntensity}
                  onLutSelect={(name) => setLutFileName(name)}
                  onIntensityChange={(v) => setLutIntensity(v)}
                  colors={colors}
                />
              )}
            </Section>
            
            {/* 输出设置 (仅下载模式) */}
            {outputMode !== OUTPUT_MODE.LIBRARY && (
              <Section title="输出设置" colors={colors}>
                <div style={{ display: 'flex', gap: 16 }}>
                  <div style={{ flex: 1 }}>
                    <label style={{ display: 'block', color: colors.textMuted, fontSize: 12, marginBottom: 4 }}>
                      格式
                    </label>
                    <select
                      value={format}
                      onChange={e => setFormat(e.target.value)}
                      style={{
                        width: '100%',
                        padding: '8px 12px',
                        background: colors.inputBg,
                        border: `1px solid ${colors.inputBorder}`,
                        borderRadius: 4,
                        color: colors.text
                      }}
                    >
                      <option value="jpeg">JPEG</option>
                      <option value="tiff16">
                        {outputMode === OUTPUT_MODE.NAS && isRemoteMode && window.__electron
                          ? 'PNG（桌面导出，当前不支持 16 位 TIFF）' : 'TIFF (16-bit)'}
                      </option>
                    </select>
                  </div>
                  
                  {format === 'jpeg' && (
                    <div style={{ flex: 1 }}>
                      <label style={{ display: 'block', color: colors.textMuted, fontSize: 12, marginBottom: 4 }}>
                        质量
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={quality}
                        onChange={e => setQuality(Number(e.target.value))}
                        style={{
                          width: '100%',
                          padding: '8px 12px',
                          background: colors.inputBg,
                          border: `1px solid ${colors.inputBorder}`,
                          borderRadius: 4,
                          color: colors.text
                        }}
                      />
                    </div>
                  )}
                </div>
              </Section>
            )}
            
            {/* 按钮 */}
            <div style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 12,
              marginTop: 24
            }}>
              <button
                onClick={handleClose}
                style={{
                  padding: '10px 24px',
                  background: colors.inputBorder,
                  border: 'none',
                  borderRadius: 6,
                  color: colors.text,
                  cursor: 'pointer'
                }}
              >
                取消
              </button>
              <button
                onClick={() => handleStart()}
                disabled={isSubmitting}
                style={{
                  padding: '10px 24px',
                  background: isSubmitting ? colors.textMuted : '#2196F3',
                  border: 'none',
                  borderRadius: 6,
                  color: '#fff',
                  cursor: isSubmitting ? 'not-allowed' : 'pointer'
                }}
              >
                {isSubmitting ? '启动中...' : '开始渲染'}
              </button>
            </div>
          </>
        )}
        </div>
      </div>
    </>
  );
}

// ============================================================================
// 子组件
// ============================================================================

function Section({ title, children, colors }) {
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{
        color: colors?.textMuted || '#888',
        fontSize: 12,
        fontWeight: 600,
        marginBottom: 10,
        textTransform: 'uppercase'
      }}>
        ▼ {title}
      </div>
      {children}
    </div>
  );
}

function RadioGroup({ value, onChange, options, colors }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {options.map(opt => (
        <label
          key={opt.value}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            cursor: opt.disabled ? 'not-allowed' : 'pointer',
            opacity: opt.disabled ? 0.5 : 1
          }}
        >
          <input
            type="radio"
            checked={value === opt.value}
            onChange={() => !opt.disabled && onChange(opt.value)}
            disabled={opt.disabled}
            style={{ accentColor: '#2196F3' }}
          />
          <span style={{ color: colors?.textSecondary || '#ddd' }}>{opt.label}</span>
        </label>
      ))}
    </div>
  );
}

/**
 * LUT 选择器组件
 */
function LutSelector({ lutFileName, lutIntensity, onLutSelect, onIntensityChange, colors }) {
  const queryClient = useQueryClient();
  const fileInputRef = React.useRef(null);

  // LUT 列表走 React Query（STATIC 策略）：弹窗反复打开不再重复请求
  const { data: lutsData } = useQuery({
    queryKey: ['luts'],
    queryFn: listLuts,
    ...getCacheStrategy('luts'),
  });
  const luts = useMemo(() => lutsData?.luts || [], [lutsData]);

  const loadLuts = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ['luts'] }),
    [queryClient]
  );
  
  // 上传新 LUT 文件
  const handleUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    
    const ext = file.name.toLowerCase().split('.').pop();
    if (!['cube', '3dl', 'csp', 'lut'].includes(ext)) {
      alert('仅支持 .cube, .3dl, .csp, .lut 格式');
      return;
    }
    
    const formData = new FormData();
    formData.append('lut', file);
    
    try {
      const apiBase = getApiBase();
      const res = await authFetch(`${apiBase}/api/luts/upload`, {
        method: 'POST',
        body: formData
      });
      
      // 检查响应内容类型，避免解析 HTML 错误页面
      const contentType = res.headers.get('content-type');
      if (res.ok) {
        const data = await res.json();
        await loadLuts();
        onLutSelect(data.filename);
      } else {
        // 只有当响应是 JSON 时才尝试解析
        if (contentType && contentType.includes('application/json')) {
          const err = await res.json();
          alert('上传失败: ' + (err.error || '未知错误'));
        } else {
          alert('上传失败: 服务器错误 (' + res.status + ')');
        }
      }
    } catch (e) {
      console.error('Failed to upload LUT:', e);
      alert('上传失败: ' + e.message);
    }
    
    e.target.value = '';
  };
  
  return (
    <div style={{ marginTop: 12 }}>
      {/* LUT 选择 */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        <select
          value={lutFileName || ''}
          onChange={e => onLutSelect(e.target.value)}
          style={{
            flex: 1,
            padding: '8px 12px',
            background: colors?.inputBg || '#252525',
            border: `1px solid ${colors?.inputBorder || '#333'}`,
            borderRadius: 4,
            color: colors?.text || '#fff'
          }}
        >
          <option value="">选择 LUT 文件...</option>
          {luts.map(lut => (
            <option key={lut.name} value={lut.name}>{lut.name}</option>
          ))}
        </select>
        
        <input
          ref={fileInputRef}
          type="file"
          accept=".cube,.3dl,.csp,.lut"
          onChange={handleUpload}
          style={{ display: 'none' }}
        />
        
        <button
          onClick={() => fileInputRef.current?.click()}
          style={{
            padding: '8px 12px',
            background: colors?.inputBorder || '#333',
            border: 'none',
            borderRadius: 4,
            color: colors?.text || '#fff',
            cursor: 'pointer',
            whiteSpace: 'nowrap'
          }}
        >
          上传 LUT
        </button>
      </div>
      
      {/* 强度滑块 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <label style={{ color: colors?.textMuted || '#888', fontSize: 12, minWidth: 40 }}>强度</label>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={lutIntensity}
          onChange={e => onIntensityChange(parseFloat(e.target.value))}
          style={{ flex: 1 }}
        />
        <span style={{ color: colors?.text || '#fff', fontSize: 12, minWidth: 40, textAlign: 'right' }}>
          {Math.round(lutIntensity * 100)}%
        </span>
      </div>
      
      {lutFileName && (
        <div style={{ marginTop: 8, color: '#4CAF50', fontSize: 12 }}>
          ✓ 已选择: {lutFileName}
        </div>
      )}
    </div>
  );
}
// Export RemoteFileBrowser for other components to use
export { default as RemoteFileBrowser } from '../common/RemoteFileBrowser';
