import { getApiBase, getAuthToken } from '../../api/core';
import { localDownloadKey, saveLocalDownload, loadLocalDownload, removeLocalDownload, prepareLocalResume } from '../../services/localDownloadRecovery';
import { createJobRegistry, jobKey, ownsJob, bindJobAction } from '../../services/backgroundJobs';
/**
 * 批量下载模态框
 * 
 * @component BatchDownloadModal
 * @description 批量下载配置界面（下载现有正片/底片/原始）
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import BatchExportProgress from './BatchExportProgress';
import {
  createBatchDownload,
  getBatchDownloadProgress,
  cancelBatchDownload,
  checkDownloadAvailability
} from '../../api';
import useIsDarkMode from '../../hooks/useIsDarkMode';
import RemoteFileBrowser from '../common/RemoteFileBrowser';

const downloadJobs = createJobRegistry('batch-download');

// ============================================================================
// 常量
// ============================================================================

const DOWNLOAD_TYPE = {
  POSITIVE: 'positive',
  NEGATIVE: 'negative',
  ORIGINAL: 'original'
};

const SCOPE = {
  SELECTED: 'selected',
  ALL: 'all'
};

const NAMING_PATTERNS = [
  { value: '{filename}', label: '原始文件名 (DSC_0001.jpg)' },
  { value: '{frame}_{filename}', label: '帧号_原始文件名 (01_DSC_0001.jpg)' },
  { value: '{date}_{frame}', label: '日期_帧号 (2025-01-14_01.jpg)' },
  { value: '{roll}_{frame}', label: '卷名_帧号 (Portra400_01.jpg)' }
];

// ============================================================================
// 组件
// ============================================================================

export default function BatchDownloadModal({
  isOpen,
  onClose,
  rollId,
  rollName = '',
  selectedPhotos = [],
  allPhotos = [],
  onComplete
}) {
  const isDark = useIsDarkMode();
  // 状态
  const [downloadType, setDownloadType] = useState(DOWNLOAD_TYPE.POSITIVE);
  const [outputDir, setOutputDir] = useState('');
  const [destination, setDestination] = useState(window.__electron ? 'local' : 'nas');
  const [showRemoteBrowser, setShowRemoteBrowser] = useState(false);
  const [localJob, setLocalJob] = useState(null);
  const [recoveryJob, setRecoveryJob] = useState(null);
  const [scope, setScope] = useState(SCOPE.SELECTED);
  const [includeExif, setIncludeExif] = useState(true);
  const [namingPattern, setNamingPattern] = useState('{filename}');
  
  const getLocalProgress = useCallback(() => Promise.resolve({ ...localJob }), [localJob]);
  const cancelLocalDownload = useCallback(async () => {
    if (!localJob) return;
    localJob.cancelled = true;
    localJob.status = 'cancelling';
    if (localJob.storageKey) saveLocalDownload(localJob.storageKey, localJob);
    const downloadId = localJob.current?.downloadId;
    if (downloadId) await window.__electron?.filmlabCancelDownload?.(downloadId);
  }, [localJob]);

  // 可用性检查
  const [availability, setAvailability] = useState(null);
  const [loadingAvailability, setLoadingAvailability] = useState(false);
  
  // 任务状态
  const [jobId, setJobId] = useState(null);
  const jobIdentity = useRef(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  
  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    const saved = downloadJobs.get(jobKey(rollId));
    jobIdentity.current = saved ? { key: jobKey(rollId), id: saved.id } : null;
    setJobId(saved?.id || null);
    setLocalJob(saved?.local || null);
    setRecoveryJob(null);
    if (!saved) {
      setScope(selectedPhotos.length ? SCOPE.SELECTED : SCOPE.ALL);
      const context = jobKey(rollId);
      localDownloadKey(getApiBase(), getAuthToken(), rollId).then(key => {
        if (disposed || context !== jobKey(rollId)) return;
        const record = loadLocalDownload(key);
        if (!record?.id) return;
        const local = { ...record, storageKey: key };
        if (record.cancelled || ['completed', 'cancelled', 'partial', 'failed'].includes(record.status)) {
          local.needsDirectoryGrant = true;
          if (local.cancelled) local.status = 'cancelled';
          downloadJobs.set(context, { id: local.id, local });
          jobIdentity.current = { key: context, id: local.id };
          setJobId(local.id);
          setLocalJob(local);
        } else {
          setRecoveryJob(local);
        }
      }).catch(() => {});
    }
    setAvailability(null);
    return () => { disposed = true; };
  }, [isOpen, rollId]);

  useEffect(() => {
    const clearVisibleJob = () => { jobIdentity.current = null; setJobId(null); setLocalJob(null); setRecoveryJob(null); };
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
    const bind = action => bindJobAction(downloadJobs, identity.key, identity.id, rollId, action);
    return { identity, progress: bind(localJob ? getLocalProgress : getBatchDownloadProgress), cancel: bind(localJob ? cancelLocalDownload : cancelBatchDownload) };
  }, [jobId, rollId, localJob, getLocalProgress, cancelLocalDownload]);

  // 计算范围照片
  const scopedPhotos = useMemo(() => {
    return scope === SCOPE.SELECTED ? selectedPhotos : allPhotos;
  }, [scope, selectedPhotos, allPhotos]);
  
  // 检查可用性
  useEffect(() => {
    if (isOpen && scopedPhotos.length > 0 && rollId) {
      setLoadingAvailability(true);
      const photoIds = scopedPhotos.map(p => p.id);
      
      checkDownloadAvailability(rollId, downloadType, scope, photoIds)
        .then(data => setAvailability(data))
        .catch(e => {
          console.error('Failed to check availability:', e);
          setAvailability(null);
        })
        .finally(() => setLoadingAvailability(false));
    }
  }, [isOpen, scopedPhotos, downloadType, rollId, scope]);
  
  // 重置范围
  useEffect(() => {
    if (selectedPhotos.length === 0 && scope === SCOPE.SELECTED) {
      setScope(SCOPE.ALL);
    }
  }, [selectedPhotos.length, scope]);
  
  // 选择输出目录
  const handleSelectDir = async () => {
    if (destination === 'nas') {
      setShowRemoteBrowser(true);
    } else if (window.__electron?.selectDirectory) {
      const dir = await window.__electron.selectDirectory();
      if (dir) setOutputDir(dir);
    }
  };
  
  const runLocalJob = (local, contextKey) => {
    const id = local.id;
    downloadJobs.set(contextKey, { id, local });
    jobIdentity.current = { key: contextKey, id };
    setLocalJob(local); setJobId(id); setRecoveryJob(null);
    (async () => {
      for (const photo of local.photos) {
        if (local.cancelled || contextKey !== jobKey(rollId)) break;
        if (local.results.some(item => item.photoId === photo.id) || local.errors.some(item => item.photoId === photo.id)) continue;
        const downloadId = `${id}-${photo.id}`;
        local.current = { photoId: photo.id, filename: photo.filename, downloadId };
        saveLocalDownload(local.storageKey, local);
        try {
          const result = await window.__electron.filmlabDownloadPhoto({
            downloadId, outputDir: local.outputDir, photoId: photo.id, type: local.type, exif: local.exif,
            namingPattern: local.namingPattern, photo
          });
          if (!result?.ok) {
            if (result?.cancelled || local.cancelled) break;
            throw new Error(result?.error || '保存失败');
          }
          if (contextKey !== jobKey(rollId)) break;
          local.results.push({ photoId: photo.id, filePath: result.filePath });
          local.completed = local.results.length;
        } catch (error) {
          if (local.cancelled || contextKey !== jobKey(rollId) || error?.name === 'AbortError') break;
          local.errors.push({ photoId: photo.id, error: error.message });
          local.failed = local.errors.length;
        }
        local.current = null;
        saveLocalDownload(local.storageKey, local);
      }
      if (contextKey !== jobKey(rollId)) return;
      local.current = null;
      local.status = local.cancelled ? 'cancelled' : (local.failed ? 'partial' : 'completed');
      saveLocalDownload(local.storageKey, local);
    })().catch(error => {
      local.status = 'failed';
      local.error = '无法保存下载进度：' + error.message;
    });
  };

  const selectOriginalDirectory = async directory => {
    const selected = await window.__electron.selectDirectory();
    if (!selected) return false;
    if (selected === directory) return true;
    alert('请选择原任务的目标目录：' + directory);
    return false;
  };

  const resumeLocalJob = async retryCurrent => {
    const local = recoveryJob;
    const contextKey = jobKey(rollId);
    if (!local || isSubmitting) return;
    setIsSubmitting(true);
    try {
      if (!(await selectOriginalDirectory(local.outputDir))) return;
      if (contextKey !== jobKey(rollId)) return;
      prepareLocalResume(local, retryCurrent);
      saveLocalDownload(local.storageKey, local);
      runLocalJob(local, contextKey);
    } catch (error) { alert('恢复下载失败：' + error.message); }
    finally { setIsSubmitting(false); }
  };

  // 开始下载
  const handleStart = async (retryIds = null, previous = null) => {
    const settings = retryIds && previous ? (localJob || previous.settings) : null;
    const retryDir = settings?.outputDir || outputDir;
    const retryType = settings?.type || downloadType;
    const retryExif = settings ? (typeof settings.exif === 'object' ? !!settings.exif.enabled : !!settings.exif) : includeExif;
    const retryNaming = settings?.namingPattern || namingPattern;
    const retryDestination = retryIds && previous ? (localJob ? 'local' : 'nas') : destination;
    const contextKey = jobKey(rollId);
    if (isSubmitting) return;
    
    if (!retryDir) {
      alert('请选择输出目录');
      return;
    }
    
    if (!retryIds && availability && availability.available === 0) {
      alert('没有可供下载的照片');
      return;
    }
    
    setIsSubmitting(true);
    
    try {
      const photoIds = retryIds || scopedPhotos.map(p => p.id);
      const jobPhotos = retryIds ? (localJob?.photos || allPhotos).filter(p => retryIds.includes(p.id)) : scopedPhotos;
      
      if (retryDestination === 'local') {
        if (localJob?.needsDirectoryGrant && !(await selectOriginalDirectory(retryDir))) return;
        if (!window.__electron?.filmlabDownloadPhoto) throw new Error('本机保存功能不可用');
        const id = `local-download-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const storageKey = await localDownloadKey(getApiBase(), getAuthToken(), rollId);
        if (contextKey !== jobKey(rollId)) throw new Error('任务上下文已改变');
        const local = { id, storageKey, status: 'processing', total: photoIds.length, completed: 0, failed: 0,
          errors: [], results: [], current: null, cancelled: false, photos: jobPhotos.map(photo => ({
            id: photo.id, filename: photo.filename || photo.original_filename, frame_number: photo.frame_number,
            date_taken: photo.date_taken || photo.date, roll_name: rollName
          })), outputDir: retryDir, type: retryType, exif: retryExif, namingPattern: retryNaming };
        saveLocalDownload(storageKey, local);
        runLocalJob(local, contextKey);
        return;
      }

      const result = await createBatchDownload({
        rollId,
        scope: retryIds ? SCOPE.SELECTED : scope,
        photoIds,
        exclusive: !!retryIds,
        type: retryType,
        outputDir: retryDir,
        exif: { enabled: retryExif },
        namingPattern: retryNaming
      });
      
      if (result.jobId && contextKey === jobKey(rollId)) {
        setJobId(result.jobId);
        downloadJobs.set(jobKey(rollId), { id: result.jobId });
        jobIdentity.current = { key: contextKey, id: result.jobId };
      } else {
        throw new Error(result.error || 'Failed to create download job');
      }
    } catch (e) {
      console.error('Failed to start batch download:', e);
      alert('启动批量下载失败: ' + e.message);
    } finally {
      setIsSubmitting(false);
    }
  };
  
  // 任务完成
  const handleJobComplete = (progress, identity) => {
    if (!identity || jobIdentity.current?.key !== identity.key || jobIdentity.current?.id !== identity.id || !ownsJob(downloadJobs, identity.key, identity.id, rollId)) return;
    // 清除 jobId，返回配置界面
    setJobId(null);
    downloadJobs.delete(identity.key);
    if (localJob?.storageKey) removeLocalDownload(localJob.storageKey);
    jobIdentity.current = null;
    
    // 弹窗提示
    const status = progress.status === 'missing' ? '任务已不存在' : progress.status === 'cancelled' ? '已取消' : progress.status === 'failed' ? '任务失败' : (progress.failed || progress.skipped) ? '部分完成' : '完成';
    alert(`${status}\n成功处理 ${progress.completed} / ${progress.total} 张照片`);
    
    if (onComplete) {
      onComplete(progress);
    }
  };
  
  // 关闭
  const handleClose = () => onClose();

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
    buttonSecondary: isDark ? '#27272a' : '#f4f4f5',
    buttonSecondaryText: isDark ? '#ECEDEE' : '#11181C'
  };
  
  return (
    <>
    <RemoteFileBrowser isOpen={showRemoteBrowser} onClose={() => setShowRemoteBrowser(false)} onSelect={setOutputDir} mode="directory" title="选择 NAS 导出目录" />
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
          <h2 style={{ margin: 0, color: colors.text }}>批量下载</h2>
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
        {recoveryJob && !jobId ? (
          <div style={{ color: colors.text }}>
            <p>发现上次中断的本机下载，已完成 {recoveryJob.completed} / {recoveryJob.total} 张。请重新选择原目标目录：{recoveryJob.outputDir}</p>
            {recoveryJob.current ? <p>中断时正在处理 {recoveryJob.current.filename || recoveryJob.current.photoId}，该文件可能已经保存。请选择如何处理此照片：</p> : <p>已保留原下载设置和未处理照片。</p>}
            {recoveryJob.current && <button disabled={isSubmitting} onClick={() => resumeLocalJob(false)}>跳过此照片并继续</button>}
            <button disabled={isSubmitting} onClick={() => resumeLocalJob(true)}>{recoveryJob.current ? '确认重新下载此照片并继续' : '选择原目录并继续'}</button>
          </div>
        ) : jobId ? (
          <BatchExportProgress
            jobId={jobId}
            jobType="download"
            getProgress={guardedActions.progress}
            cancelJob={guardedActions.cancel}
            onRetry={(ids, progress) => { const identity = guardedActions.identity; if (identity && ownsJob(downloadJobs, identity.key, identity.id, rollId)) handleStart(ids, progress); }}
            onComplete={progress => handleJobComplete(progress, guardedActions.identity)}
          />
        ) : (
          <>
            {/* 下载类型 */}
            <Section title="下载类型" colors={colors}>
              <RadioGroup
                value={downloadType}
                onChange={setDownloadType}
                colors={colors}
                options={[
                  { value: DOWNLOAD_TYPE.POSITIVE, label: '正片 (渲染后的图像)' },
                  { value: DOWNLOAD_TYPE.NEGATIVE, label: '底片 (原始扫描)' },
                  { value: DOWNLOAD_TYPE.ORIGINAL, label: '原始文件 (保持原格式)' }
                ]}
              />
              
              {/* 可用性信息 */}
              {loadingAvailability ? (
                <div style={{ marginTop: 8, color: colors.textMuted, fontSize: 12 }}>
                  检查可用数量...
                </div>
              ) : availability && (
                <div style={{ 
                  marginTop: 8, 
                  fontSize: 12,
                  color: availability.available > 0 ? '#4CAF50' : '#f44336'
                }}>
                  可下载: {availability.available} / {availability.total} 张
                  {availability.available < availability.total && (
                    <span style={{ color: colors.textMuted, marginLeft: 8 }}>
                      ({availability.total - availability.available} 张文件不存在)
                    </span>
                  )}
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
                    label: `选中的照片 (${selectedPhotos.length} 张)`,
                    disabled: selectedPhotos.length === 0
                  },
                  { 
                    value: SCOPE.ALL, 
                    label: `所有照片 (${allPhotos.length} 张)` 
                  }
                ]}
              />
            </Section>
            
            <Section title="保存位置" colors={colors}>
              <RadioGroup value={destination} onChange={value => { setDestination(value); setOutputDir(''); }} colors={colors} options={[...(window.__electron ? [{ value: 'local', label: '下载到本机' }] : []), { value: 'nas', label: '导出到 NAS' }]} />
            </Section>
            {/* 输出目录 */}
            <Section title="输出目录" colors={colors}>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  value={outputDir}
                  readOnly
                  onChange={e => setOutputDir(e.target.value)}
                  placeholder="选择保存位置"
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
            </Section>
            
            {/* 命名规则 */}
            <Section title="命名规则" colors={colors}>
              <select
                value={namingPattern}
                onChange={e => setNamingPattern(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 12px',
                  background: colors.inputBg,
                  border: `1px solid ${colors.inputBorder}`,
                  borderRadius: 4,
                  color: colors.text
                }}
              >
                {NAMING_PATTERNS.map(p => (
                  <option key={p.value} value={p.value}>{p.label}</option>
                ))}
              </select>
              
              {/* 命名预览 */}
              <div style={{ marginTop: 8, color: colors.textMuted, fontSize: 12 }}>
                预览: {generateNamingPreview(namingPattern, rollName)}
              </div>
            </Section>
            
            {/* EXIF 选项 (仅正片) */}
            {downloadType === DOWNLOAD_TYPE.POSITIVE && (
              <Section title="EXIF 元数据" colors={colors}>
                <label style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  cursor: 'pointer'
                }}>
                  <input
                    type="checkbox"
                    checked={includeExif}
                    onChange={e => setIncludeExif(e.target.checked)}
                    style={{ accentColor: '#2196F3' }}
                  />
                  <span style={{ color: colors.textSecondary }}>
                    写入 EXIF 元数据（相机、镜头、光圈、快门、ISO等）
                  </span>
                </label>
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
                disabled={isSubmitting || (availability && availability.available === 0)}
                style={{
                  padding: '10px 24px',
                  background: (isSubmitting || (availability && availability.available === 0)) 
                    ? colors.textMuted : '#4CAF50',
                  border: 'none',
                  borderRadius: 6,
                  color: '#fff',
                  cursor: (isSubmitting || (availability && availability.available === 0)) 
                    ? 'not-allowed' : 'pointer'
                }}
              >
                {isSubmitting ? '启动中...' : '开始下载'}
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
// 辅助函数
// ============================================================================

function generateNamingPreview(pattern, rollName) {
  const example = {
    filename: 'DSC_0001',
    frame: '01',
    date: '2025-01-14',
    roll: rollName || 'Portra400'
  };
  
  return pattern
    .replace('{filename}', example.filename)
    .replace('{frame}', example.frame)
    .replace('{date}', example.date)
    .replace('{roll}', example.roll)
    + '.jpg';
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
