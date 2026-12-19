import React, { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@heroui/react';
import { getApiBase, getAuthSessionId } from '../../api/core';
import { planUiAction } from '../../api/ai';
import { useAIPanel } from './AIPanelContext';
import { agentUi } from './agentUi.mjs';

function plannerError(status, code) {
  if (status === 503 && code === 'PI_UNAVAILABLE') return '图库服务无法加载 Pi。请检查服务端的 Pi、MCP 依赖和 Node.js 版本（需要 22.19 或更高版本）。';
  if (status === 503 && code === 'PI_PROVIDER_UNCONFIGURED') return '请在 AI 设置中检查默认文本模型的 API 端点和密钥。';
  if (status === 401 || status === 403) return '请检查当前图库的登录状态和 AI 访问权限。';
  if (status === 429) return '模型请求已达限额，请稍后重试。';
  if (status === 503) return '界面操作服务当前不可用，请检查 AI 设置后重试。';
  return '未能取得操作，请检查网络和模型设置后重试。';
}

export default function AgentUiPanel() {
  const { isOpen } = useAIPanel();
  const snapshot = useSyncExternalStore(agentUi.subscribe, agentUi.getSnapshot);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const pending = useRef(null);

  const cancel = useCallback(reason => {
    const job = pending.current;
    if (!job) return;
    pending.current = null;
    job.controller.abort();
    setBusy(false);
    setFeedback(reason);
  }, []);

  useLayoutEffect(() => {
    const unsubscribe = agentUi.subscribe(() => {
      if (pending.current && pending.current.revision !== agentUi.getSnapshot().revision) {
        cancel('界面已变化，本次指令已取消。');
      }
    });
    function libraryChanged() {
      if (pending.current) cancel('图库或登录状态已变化，本次指令已取消。');
      else setFeedback('');
      setText('');
    }
    window.addEventListener('fg-server-changing', libraryChanged);
    window.addEventListener('fg-auth-token-changed', libraryChanged);
    return () => {
      unsubscribe();
      window.removeEventListener('fg-server-changing', libraryChanged);
      window.removeEventListener('fg-auth-token-changed', libraryChanged);
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [cancel]);

  // AnimatePresence keeps the panel mounted during its exit animation.
  useLayoutEffect(() => {
    if (!isOpen) cancel('已关闭助手，本次指令已取消。');
  }, [isOpen, cancel]);

  async function submit(event) {
    event.preventDefault();
    const message = text.trim();
    if (!message || !isOpen || pending.current) return;
    const { revision, surfaces } = agentUi.getSnapshot();
    const choices = new Map(surfaces.flatMap(surface => surface.actions.map(action => [action.id, action.label])));
    if (!choices.size) return;
    const job = { revision, apiBase: getApiBase(), session: getAuthSessionId(), controller: new AbortController() };
    pending.current = job;
    setBusy(true);
    setFeedback('正在匹配界面操作…');
    try {
      const active = surfaces.map(surface => surface.active).filter(Boolean);
      const reply = await planUiAction({ message, actions: [...choices.keys()], active }, job.controller.signal);
      if (pending.current !== job || job.controller.signal.aborted) return;
      if (revision !== agentUi.getSnapshot().revision || job.apiBase !== getApiBase() || job.session !== getAuthSessionId()) {
        setFeedback('界面或图库已变化，请重新发送指令。');
        return;
      }
      if (!choices.has(reply?.action)) {
        setFeedback(reply?.action === null ? '没有需要执行的界面操作。' : '界面未授权此操作，已拒绝执行。');
        return;
      }
      // The action itself may synchronously publish a new UI revision.
      pending.current = null;
      setBusy(false);
      try {
        const result = agentUi.execute(revision, reply.action, message);
        setFeedback(result?.notice ?? `已发出「${choices.get(reply.action)}」操作。`);
      } catch {
        setFeedback('该操作当前不可执行，请核对界面状态。');
      }
    } catch (error) {
      if (pending.current === job) setFeedback(plannerError(error?.status, error?.body?.code));
    } finally {
      if (pending.current === job) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const hasActions = snapshot.surfaces.some(surface => surface.actions.length);
  return (
    <section aria-label="界面操作" className="flex flex-1 min-h-0 flex-col gap-3 overflow-y-auto px-4 py-3 text-sm">
      <h2 className="font-semibold">当前界面</h2>
      {snapshot.surfaces.length === 0 && <p className="text-zinc-500">此页面暂无可用操作。</p>}
      {snapshot.surfaces.map(surface => (
        <div key={surface.id} className="border-b border-zinc-200 dark:border-zinc-800 pb-3">
          <p><strong>{surface.label}</strong>{surface.activeLabel && <span> · {surface.activeLabel}</span>}</p>
          {surface.actions.length > 0 && <p className="mt-1 text-zinc-500">可用操作：{surface.actions.map(action => action.label).join('、')}</p>}
        </div>
      ))}
      <form onSubmit={submit} className="flex flex-col gap-2">
        <label htmlFor="agent-ui-command" className="font-medium">操作指令</label>
        <input id="agent-ui-command" className="rounded-lg border border-zinc-300 bg-transparent px-3 py-2 dark:border-zinc-700"
          type="text" autoComplete="off" maxLength={2000} value={text}
          onChange={event => setText(event.target.value)} placeholder="例如：打开日历" readOnly={busy} />
        <small className="text-zinc-500">模型将收到本条指令、可用操作编号和当前状态编号。</small>
        <div className="flex gap-2">
          <Button type="submit" size="sm" color="primary" isDisabled={!isOpen || !text.trim() || !hasActions || busy}>执行指令</Button>
          {busy && <Button type="button" size="sm" variant="flat" onPress={() => cancel('已取消指令。')}>取消</Button>}
        </div>
      </form>
      <p role="status" aria-live="polite">{feedback}</p>
    </section>
  );
}
