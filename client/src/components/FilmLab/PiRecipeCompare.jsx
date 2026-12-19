import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getApiBase, getAuthSessionId } from '../../api/core';
import { processCanvasWithRenderCoreAsync } from '../../services';
import { useAIPanel } from '../AIPanel/AIPanelContext';
import { agentUi } from '../AIPanel/agentUi.mjs';
import { whiteBalancePair } from '@filmgallery/shared/filmLabWhiteBalancePair';
import './PiRecipeCompare.css';

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function renderPreview(scan, params, signal, measure = false) {
  const canvas = makeCanvas(scan.width, scan.height);
  try {
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
    ctx.drawImage(scan, 0, 0);
    await processCanvasWithRenderCoreAsync(canvas, params, { signal });
    signal.throwIfAborted();
    let meanRgb;
    if (measure) {
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const sum = [0, 0, 0];
      let weight = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const alpha = pixels[i + 3];
        for (let channel = 0; channel < 3; channel++) sum[channel] += pixels[i + channel] * alpha;
        weight += alpha;
      }
      if (!weight) throw new Error('选区没有可测量的像素。');
      meanRgb = sum.map(value => Math.round(value / weight));
    }
    return { src: canvas.toDataURL('image/png'), meanRgb };
  } finally {
    canvas.width = canvas.height = 1;
  }
}

function candidateSettings(recipes, temp, tint) {
  if (!Array.isArray(recipes) || recipes.length !== 2) throw new Error('需要两份可比较的配方。');
  const seen = new Set([JSON.stringify([temp,tint])]);
  return recipes.map(recipe => {
    const validDelta = n => Number.isInteger(n) && Math.abs(n) <= 30;
    if (!recipe || typeof recipe.label !== 'string' || typeof recipe.reason !== 'string' ||
        !validDelta(recipe.deltaTemp) || !validDelta(recipe.deltaTint)) throw new Error('配方格式或调整幅度无效。');
    const bounded = n => Math.max(-100, Math.min(100, n));
    const nextTemp = bounded(temp + recipe.deltaTemp);
    const nextTint = bounded(tint + recipe.deltaTint);
    const key = JSON.stringify([nextTemp,nextTint]);
    if (seen.has(key)) throw new Error('两份配方在当前滑块范围内未形成两个不同的改动。');
    seen.add(key);
    return { label: recipe.label, reason: recipe.reason, temp: nextTemp, tint: nextTint };
  });
}

export default function PiRecipeCompare({ owner, image, sourceIdentity, loaded, geometry, crop, buildParams, drawScanRegion, unknownPolarity, unavailable, onApply }) {
  const [panel, setPanel] = useState(null);
  const [expiredSource, setExpiredSource] = useState(null);
  const jobRef = useRef(null);
  const { filmLabActionHost, isOpen } = useAIPanel();
  const bridge = window.__electron;
  const hasPi = typeof bridge?.piFilmLabRecipes === 'function';
  const live = hasPi && bridge.piFilmLabMode === 'live';
  const recipeSource = hasPi ? (live ? 'Pi 模型' : 'Pi 离线脚本') : '本地白平衡规则';
  const sameLibrary = useCallback(() => loaded && loaded.apiBase === getApiBase() && loaded.sessionId === getAuthSessionId(), [loaded]);
  const ready = image && sourceIdentity !== expiredSource && geometry && loaded?.source === sourceIdentity && sameLibrary() && !unavailable;

  const release = useCallback(() => {
    const job = jobRef.current;
    if (!job) return;
    jobRef.current = null;
    job.controller.abort();
    if (job.waitingForPi) Promise.resolve(window.__electron?.cancelPiFilmLabRecipes?.(job.id)).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    setPanel(null);
    const expireLibrary = () => { release(); setExpiredSource(sourceIdentity); setPanel(null); };
    window.addEventListener('fg-server-changing', expireLibrary);
    window.addEventListener('fg-auth-token-changed', expireLibrary);
    return () => {
      window.removeEventListener('fg-server-changing', expireLibrary);
      window.removeEventListener('fg-auth-token-changed', expireLibrary);
      release();
    };
  }, [sourceIdentity, image, loaded, geometry, crop, buildParams, unavailable, release]);

  function close() { release(); setPanel(null); }

  const uiMode = isOpen && filmLabActionHost?.hasAttribute('data-filmlab-ui-mode');
  useLayoutEffect(() => {
    if (!uiMode && jobRef.current?.fromAgent) {
      release();
      setPanel(null);
    }
  }, [uiMode, release]);

  const start = useCallback(async (fromAgent = false) => {
    if (!ready || !sameLibrary() || jobRef.current) return;
    const controller = new AbortController();
    const job = { id: hasPi ? crypto.randomUUID() : null, controller, waitingForPi: false, fromAgent };
    const { signal } = controller;
    jobRef.current = job;
    const check = () => {
      signal.throwIfAborted();
      if (jobRef.current !== job || !sameLibrary()) throw new Error('图库或登录状态已变化，请重新打开照片。');
    };
    setPanel({ busy: true });
    let scan;
    try {
      const params = buildParams();
      const { temp, tint } = params;
      if (![temp,tint].every(n => Number.isFinite(n) && Math.abs(n) <= 100)) throw new Error('当前白平衡参数超出滑块范围。');
      const width = geometry.rotatedW * crop.w;
      const height = geometry.rotatedH * crop.h;
      if (!(width > 0 && height > 0)) throw new Error('当前裁切范围为空。');
      const scale = Math.min(1, 480 / Math.max(width,height));
      scan = makeCanvas(Math.max(1,Math.round(width * scale)), Math.max(1,Math.round(height * scale)));
      drawScanRegion(scan, image, geometry, crop);
      const baseline = await renderPreview(scan, params, signal, true);
      check();
      const summary = { meanRgb: baseline.meanRgb, temp, tint };
      let recipes;
      if (hasPi) {
        job.waitingForPi = true;
        const response = await bridge.piFilmLabRecipes({ requestId: job.id, summary });
        job.waitingForPi = false;
        check();
        if (response?.requestId !== job.id) throw new Error('收到的配方不属于本次请求。');
        recipes = response.recipes;
      } else {
        recipes = whiteBalancePair(summary);
      }
      const choices = candidateSettings(recipes, temp, tint);
      for (const choice of choices) {
        const preview = await renderPreview(scan, { ...params, temp: choice.temp, tint: choice.tint }, signal);
        check();
        choice.src = preview.src;
      }
      setPanel({ baseline, temp, tint, choices, job });
    } catch (error) {
      if (!signal.aborted && jobRef.current === job) {
        release();
        setPanel({ error: error.message || '未取得配方，请重试。' });
      }
    } finally {
      if (scan) scan.width = scan.height = 1;
    }
  }, [ready, sameLibrary, hasPi, bridge, buildParams, geometry, crop, image, drawScanRegion, release]);

  const comparing = Boolean(panel?.busy || panel?.choices);
  useLayoutEffect(() => {
    if (!owner || !ready) return;
    return agentUi.register('filmlab', {
      owner, active: comparing ? 'filmlab_comparing' : 'filmlab_ready',
      actions: comparing ? {} : { filmlab_compare: () => { void start(true); } },
    });
  }, [owner, ready, comparing, sourceIdentity, start]);

  function apply(choice) {
    if (!ready || jobRef.current !== panel?.job || !sameLibrary()) { close(); return; }
    close();
    onApply(choice.temp, choice.tint);
  }

  if (!panel) {
    const entry = (
      <div className={filmLabActionHost ? 'pi-recipe-tool in-assistant' : 'pi-recipe-tool'}>
        <button className="iv-btn" type="button" data-testid="pi-recipe-start" disabled={!ready} onClick={() => start()}>{hasPi ? 'Pi 双配方预览' : '白平衡双配方预览'}</button>
        <small>{expiredSource === sourceIdentity ? '图库已切换，请重新打开照片。' : unavailable || (live ? '真实模型仅接收当前预览的平均 RGB、色温和色调。' : recipeSource)}</small>
        {unknownPolarity && <small>原始源未反转，请先确认当前预览是否为正像。</small>}
      </div>
    );
    return filmLabActionHost ? createPortal(entry,filmLabActionHost) : entry;
  }

  return (
    <div className="pi-recipe-tool is-open">
      <section aria-label="白平衡双配方预览" data-testid="pi-recipe-panel">
        <div className="pi-recipe-heading"><strong>白平衡配方对比</strong>
          <button type="button" className="iv-btn" data-testid="pi-recipe-cancel" onClick={close}>{panel.busy ? '取消' : '关闭'}</button>
        </div>
        {panel.busy && <p role="status">正在计算当前预览和两份配方…</p>}
        {panel.error && <><p role="alert">{panel.error}</p><button className="iv-btn" type="button" onClick={() => start()} disabled={!ready}>重新比较</button></>}
        {panel.choices && <>
          <p>照片 #{sourceIdentity.photoId} · {recipeSource} · 按当前裁切和旋转后的整张预览取样。平均 RGB 为 {panel.baseline.meanRgb.join(' / ')}，场景本身也会影响均值。</p>
          <div className="pi-recipe-grid">
            <figure>
              <img src={panel.baseline.src} alt="当前草稿预览" data-testid="pi-recipe-baseline" />
              <figcaption><strong>当前草稿</strong><span>色温 {panel.temp} · 色调 {panel.tint}</span></figcaption>
            </figure>
            {panel.choices.map((choice,index) => <figure key={index}>
              <img src={choice.src} alt={choice.label} data-testid={'pi-recipe-preview-' + index} />
              <figcaption><strong>{choice.label}</strong>
                <span>色温 {panel.temp} → {choice.temp} · 色调 {panel.tint} → {choice.tint}</span>
                <span>{choice.reason}</span>
                <button type="button" className="iv-btn" data-testid={'pi-recipe-apply-' + index} onClick={() => apply(choice)}>应用到草稿</button>
              </figcaption>
            </figure>)}
          </div>
        </>}
      </section>
    </div>
  );
}
