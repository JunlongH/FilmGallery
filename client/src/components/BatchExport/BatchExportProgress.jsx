/**
 * 批量导出进度组件
 * 
 * @component BatchExportProgress
 * @description 显示批量渲染/下载任务的进度
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { classifyProgressError, retryablePhotoIds } from '../../services/jobProgress';

/**
 * 进度条组件
 */
function ProgressBar({ current, total, status }) {
  const percentage = total > 0 ? Math.round((current / total) * 100) : 0;
  
  const getBarColor = () => {
    switch (status) {
      case 'completed': return '#4CAF50';
      case 'failed': return '#f44336';
      case 'cancelled': return '#9e9e9e';
      case 'paused': return '#ff9800';
      default: return '#2196F3';
    }
  };
  
  return (
    <div style={{
      width: '100%',
      height: 20,
      background: '#333',
      borderRadius: 10,
      overflow: 'hidden',
      marginBottom: 12
    }}>
      <div style={{
        width: `${percentage}%`,
        height: '100%',
        background: getBarColor(),
        transition: 'width 0.3s ease',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}>
        {percentage > 10 && (
          <span style={{ fontSize: 11, fontWeight: 600, color: '#fff' }}>
            {percentage}%
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * 批量导出进度组件
 */
export default function BatchExportProgress({
  jobId,
  jobType = 'render', // 'render' | 'download'
  onProgress,
  onComplete,
  onRetry,
  onCancel,
  onPause,
  onResume,
  getProgress, // (jobId) => Promise<progress>
  cancelJob,   // (jobId) => Promise
  pauseJob,    // (jobId) => Promise
  resumeJob,   // (jobId) => Promise
}) {
  const [progress, setProgress] = useState({
    status: 'processing',
    total: 0,
    completed: 0,
    failed: 0,
    current: null,
    failedItems: []
  });
  
  // 轮询 timer 引用：卸载时必须清理，避免组件销毁后继续轮询并对已卸载组件 setState
  const pollTimerRef = useRef(null);
  const pollGeneration = useRef(0);
  const [connection, setConnection] = useState('connected');

  // 轮询进度
  const pollProgress = useCallback(async (generation) => {
    if (!jobId || !getProgress) return;

    try {
      const data = await getProgress(jobId);
      if (generation !== pollGeneration.current) return;
      setProgress(data);
      setConnection('connected');

      if (onProgress) {
        onProgress(data);
      }

      // 任务完成或终止 - 停止轮询，但不自动调用 onComplete
      // 让用户点击"完成"按钮来确认
      if (data.status === 'completed' || data.status === 'partial' || data.status === 'failed' || data.status === 'cancelled') {
        return; // 停止轮询
      }

      // 继续轮询
      pollTimerRef.current = setTimeout(() => pollProgress(generation), 500);
    } catch (e) {
      if (generation !== pollGeneration.current) return;
      const state = classifyProgressError(e);
      setConnection(state);
      if (state === 'missing') return;
      pollTimerRef.current = setTimeout(() => pollProgress(generation), 2000);
    }
  }, [jobId, getProgress, onProgress]);

  useEffect(() => {
    const generation = ++pollGeneration.current;
    if (jobId) {
      pollProgress(generation);
    }
    return () => {
      pollGeneration.current++;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [jobId, pollProgress]);
  
  const handleCancel = async () => {
    if (cancelJob) {
      await cancelJob(jobId);
      if (onCancel) onCancel();
    }
  };
  
  const handlePause = async () => {
    if (pauseJob) {
      await pauseJob(jobId);
      if (onPause) onPause();
    }
  };
  
  const handleResume = async () => {
    if (resumeJob) {
      await resumeJob(jobId);
      if (onResume) onResume();
    }
  };
  
  const isPaused = progress.status === 'paused';
  const isProcessing = progress.status === 'processing';
  const issues = progress.failedItems?.length ? progress.failedItems : (progress.errors || []);
  const retryIds = retryablePhotoIds(progress);
  const isPartial = progress.status === 'partial' || (progress.status === 'completed' && ((progress.failed || 0) + (progress.skipped || 0) > 0));
  const isComplete = progress.status === 'completed' && !isPartial;
  const isFailed = progress.status === 'failed';
  const isCancelled = progress.status === 'cancelled';
  
  return (
    <div style={{
      background: '#1a1a1a',
      borderRadius: 8,
      padding: 20,
      minWidth: 400
    }}>
      {/* 标题 */}
      <div style={{ marginBottom: 16 }}>
        <h3 style={{ margin: 0, color: '#fff' }}>
          {jobType === 'render' ? '批量渲染进度' : '批量下载进度'}
        </h3>
      </div>
      
      {connection !== 'connected' && <div role="alert" style={{ color: '#ff9800', marginBottom: 12 }}>
        {connection === 'missing' ? '任务不存在，服务器可能已重启。可关闭后重新开始。' : '连接中断，正在重试；以下为上次取得的进度。'}
        {connection === 'offline' && <button onClick={() => { clearTimeout(pollTimerRef.current); pollProgress(pollGeneration.current); }}>立即重试</button>}
      </div>}
      {/* 当前处理 */}
      {progress.current && (
        <div style={{
          padding: 10,
          background: '#252525',
          borderRadius: 6,
          marginBottom: 16
        }}>
          <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>
            正在处理:
          </div>
          <div style={{ fontSize: 14, color: '#fff', fontFamily: 'monospace' }}>
            {progress.current.filename || `Photo #${progress.current.photoId}`}
          </div>
        </div>
      )}
      
      {/* 进度条 */}
      <ProgressBar 
        current={progress.completed + progress.failed + (progress.skipped || 0)}
        total={progress.total}
        status={progress.status}
      />
      
      {/* 统计 */}
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        marginBottom: 16,
        fontSize: 13
      }}>
        <span style={{ color: '#4CAF50' }}>
          ✓ 已完成: {progress.completed}
        </span>
        <span style={{ color: progress.failed > 0 ? '#f44336' : '#666' }}>
          ✗ 失败: {progress.failed}
        </span>
        <span style={{ color: '#ff9800' }}>跳过: {progress.skipped || 0}</span>
        <span style={{ color: '#888' }}>
          ○ 待处理: {Math.max(0, progress.total - progress.completed - progress.failed - (progress.skipped || 0))}
        </span>
      </div>
      
      {/* 状态 */}
      {isComplete && (
        <div style={{
          padding: 10,
          background: '#1a3a1a',
          borderRadius: 6,
          marginBottom: 16,
          color: '#4CAF50',
          textAlign: 'center'
        }}>
          ✓ 任务完成！
        </div>
      )}
      
      {isPartial && <div role="status" style={{ color: '#ff9800', marginBottom: 16 }}>部分项目未完成</div>}
      {isFailed && (
        <div style={{
          padding: 10,
          background: '#3a1a1a',
          borderRadius: 6,
          marginBottom: 16,
          color: '#f44336',
          textAlign: 'center'
        }}>
          {progress.error || '任务失败'}
        </div>
      )}
      
      {isCancelled && (
        <div style={{
          padding: 10,
          background: '#2a2a2a',
          borderRadius: 6,
          marginBottom: 16,
          color: '#9e9e9e',
          textAlign: 'center'
        }}>
          任务已取消
        </div>
      )}
      
      {isPaused && (
        <div style={{
          padding: 10,
          background: '#3a2a1a',
          borderRadius: 6,
          marginBottom: 16,
          color: '#ff9800',
          textAlign: 'center'
        }}>
          任务已暂停
        </div>
      )}
      
      {/* 失败项列表 */}
      {issues.length > 0 && (
        <div style={{
          marginBottom: 16,
          maxHeight: 100,
          overflow: 'auto',
          background: '#252525',
          borderRadius: 6,
          padding: 10
        }}>
          <div style={{ fontSize: 12, color: '#f44336', marginBottom: 8 }}>
            未完成项目
          </div>
          {issues.map((item, i) => (
            <div key={i} style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>
              Photo #{item.photoId}: {item.uncertain ? '结果待确认 · ' : item.skipped ? '跳过 · ' : ''}{item.error}
            </div>
          ))}
        </div>
      )}
      
      {/* 控制按钮 */}
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        gap: 10
      }}>
        <div style={{ display: 'flex', gap: 10 }}>
          {isProcessing && pauseJob && (
            <button
              onClick={handlePause}
              style={{
                padding: '8px 16px',
                background: '#ff9800',
                color: '#000',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer'
              }}
            >
              暂停
            </button>
          )}
          
          {isPaused && resumeJob && (
            <button
              onClick={handleResume}
              style={{
                padding: '8px 16px',
                background: '#4CAF50',
                color: '#fff',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer'
              }}
            >
              继续
            </button>
          )}
          
          {(isProcessing || isPaused) && cancelJob && (
            <button
              onClick={handleCancel}
              style={{
                padding: '8px 16px',
                background: '#666',
                color: '#fff',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer'
              }}
            >
              取消
            </button>
          )}
        </div>
        
        {(isPartial || isFailed) && retryIds.length > 0 && onRetry && <button onClick={() => onRetry(retryIds, progress)}>仅重试失败项</button>}
        {(isComplete || isPartial || isFailed || isCancelled || connection === 'missing') && (
          <button
            onClick={() => onComplete && onComplete(connection === 'missing' ? { ...progress, status: 'missing' } : progress)}
            style={{
              padding: '8px 20px',
              background: '#2196F3',
              color: '#fff',
              border: 'none',
              borderRadius: 4,
              cursor: 'pointer'
            }}
          >
            {connection === 'missing' ? '关闭' : '完成'}
          </button>
        )}
      </div>
    </div>
  );
}
