import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Spinner } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { getApiBase, getAuthSessionId, jsonFetch } from '../../../api/core';
import { refreshAlbumMembership } from '../../../lib/albumMembership';
import { agentUi } from '../../AIPanel/agentUi.mjs';

const route = '/api/albums/operations';
const labels = { pending: '待确认', committed: '已提交', added: '本次新增', already_present: '此前已在相册',
  unavailable: '照片已不可用', album_unavailable: '相册已不可用', cancelled: '已取消' };

function operationId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
const post = (url, data, signal) => jsonFetch(url, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const currentScope = () => JSON.stringify([getApiBase(), getAuthSessionId()]);

export default function SelectedAlbumReview({ selection, libraryId, eligible, clearSelection }) {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lookup, setLookup] = useState('');
  const [expectedLibrary, setExpectedLibrary] = useState(null);
  const work = useRef(null);
  const invalid = useRef(false);

  function close() {
    work.current?.abort();
    work.current = null;
    setBusy(false); setError(''); setDialog(null);
  }

  useLayoutEffect(() => {
    const expire = event => {
      invalid.current = event.type === 'fg-server-changing';
      close(); setScope(null); setExpectedLibrary(null); setLookup(''); clearSelection();
    };
    window.addEventListener('fg-server-changing', expire);
    window.addEventListener('fg-auth-token-changed', expire);
    return () => {
      work.current?.abort();
      window.removeEventListener('fg-server-changing', expire);
      window.removeEventListener('fg-auth-token-changed', expire);
    };
  }, [clearSelection]);

  useLayoutEffect(() => {
    if (libraryId && libraryId === expectedLibrary) setExpectedLibrary(null);
  }, [libraryId, expectedLibrary]);

  async function perform(task, apply, onError) {
    if (invalid.current || work.current || (scope && scope.session !== currentScope())) return;
    const session = currentScope();
    const controller = new AbortController();
    work.current = controller;
    setBusy(true); setError('');
    try {
      const result = await task(controller.signal);
      if (!controller.signal.aborted && session === currentScope()) apply(result);
    } catch (err) {
      if (!controller.signal.aborted && session === currentScope()) {
        setError(err.message || '连接失败，请重试或查询操作回执。');
        onError?.();
      }
    } finally {
      if (work.current === controller) { work.current = null; setBusy(false); }
    }
  }

  useLayoutEffect(() => {
    if (!eligible || !selection.size || dialog || !libraryId || expectedLibrary || invalid.current) return;
    return agentUi.register('selection', { active: 'selection_ready', actions: {
      review_selected_album(message) {
        const quantities = String(message ?? '').normalize('NFKC').matchAll(/(\d+)\s*(?:张|幅|(?:selected\s+)?photos?\b)/gi);
        for (const [, count] of quantities) {
          if (Number(count) !== selection.size) {
            return { notice: `指令中是 ${count} 张，当前选中了 ${selection.size} 张。请先核对选区。` };
          }
        }
        const frozen = { stage: 'pick', selection, ids: [...selection] };
        setScope({ session: currentScope(), id: libraryId });
        setDialog(frozen);
        void perform(signal => jsonFetch('/api/albums', { signal }), albums => setDialog({ ...frozen, albums }));
      },
    } });
  }, [eligible, selection, dialog, scope, libraryId, expectedLibrary]);
  useLayoutEffect(() => {
    if (dialog?.selection && (dialog.selection !== selection || !eligible)) close();
  }, [dialog, selection, eligible]);

  function prepare(album, id = operationId()) {
    const draft = { ...dialog, stage: 'prepare', album, id };
    setDialog(draft);
    void perform(signal => post(route, { operationId: id, libraryId: scope.id, albumId: album.id, photoIds: draft.ids }, signal),
      receipt => setDialog({ stage: 'review', selection: draft.selection, receipt }));
  }
  function showReceipt(receipt) {
    setDialog({ stage: 'review', selection: receipt.status === 'pending' ? dialog?.selection : undefined, receipt });
    if (receipt.status === 'committed') {
      refreshAlbumMembership(queryClient, receipt.albumId, receipt.photoIds);
      queryClient.invalidateQueries({ queryKey: ['library-photos'] });
    }
  }
  function read(id) {
    if (!id.trim() || !scope) return;
    void perform(signal => jsonFetch(`${route}/${scope.id}/${encodeURIComponent(id.trim())}`, { signal }), showReceipt);
  }
  function decide(choice) {
    const receipt = dialog.receipt;
    if (receipt.status !== 'pending') return;
    void perform(signal => post(`${route}/${scope.id}/${receipt.operationId}/${choice}`, {}, signal),
      showReceipt, () => setDialog({ stage: 'unknown', selection: dialog.selection, receipt }));
  }
  function history() {
    setDialog({ stage: 'history' }); setLookup('');
    void perform(signal => jsonFetch(route, { signal }), result => {
      if (typeof result?.libraryId !== 'string' || !Array.isArray(result.operations)) throw new Error('当前图库不支持相册操作回执。');
      if (libraryId && libraryId !== result.libraryId) {
        setExpectedLibrary(result.libraryId);
        clearSelection();
        queryClient.invalidateQueries({ queryKey: ['library-photos'] });
      }
      setScope({ session: currentScope(), id: result.libraryId });
      setDialog({ stage: 'history', recent: result.operations });
    });
  }
  const receipt = dialog?.receipt;
  return <>
    <Button size="sm" variant="light" onPress={history} isDisabled={invalid.current}>相册操作记录</Button>
    {dialog && <Modal isOpen onClose={close} size="lg" scrollBehavior="inside"><ModalContent>
      <ModalHeader>{dialog.stage === 'history' ? '相册操作记录' : '核对加入相册的照片'}</ModalHeader>
      <ModalBody>
        {busy && <Spinner size="sm" label="正在联系图库…" />}
        {error && <div role="alert" className="text-sm text-danger">{error}
          {dialog.stage === 'history' && <Button size="sm" onPress={history}>刷新记录</Button>}
          {dialog.stage === 'pick' && <Button size="sm" onPress={() => perform(signal => jsonFetch('/api/albums', { signal }), albums => setDialog({ ...dialog, albums }))}>重试加载相册</Button>}
          {dialog.stage === 'prepare' && <Button size="sm" onPress={() => prepare(dialog.album, dialog.id)}>重试准备</Button>}
        </div>}
        {dialog.stage === 'history' && <>
          {dialog.recent?.length === 0 && <p>此登录会话还没有相册操作。</p>}
          {dialog.recent?.map(entry => <Button key={entry.operationId} variant="flat" isDisabled={busy} onPress={() => read(entry.operationId)}>
            {entry.albumTitle} · {labels[entry.status]} · {entry.createdAt} UTC
          </Button>)}
          <form onSubmit={e => { e.preventDefault(); read(lookup); }} className="flex gap-2">
            <input aria-label="操作编号" placeholder="按操作编号查询" value={lookup} onChange={e => setLookup(e.target.value)} />
            <Button type="submit" size="sm" isDisabled={busy || !lookup.trim() || !scope}>查询</Button>
          </form>
        </>}
        {dialog.stage === 'pick' && <>
          <p>已固定 {dialog.ids.length} 张照片。请选择目标相册。</p>
          <p className="text-sm break-words">{dialog.ids.map(id => '#' + id).join('、')}</p>
          {dialog.albums?.length === 0 && <p>请先在相册页面创建相册。</p>}
          {dialog.albums?.map(album => <Button key={album.id} variant="flat" isDisabled={busy} onPress={() => prepare(album)}>
            {album.title} · #{album.id}
          </Button>)}
        </>}
        {dialog.stage === 'prepare' && <p>准备固定 {dialog.ids.length} 张照片 · 操作编号 <span className="select-all">{dialog.id}</span></p>}
        {receipt && <>
          <p><strong>{receipt.albumTitle}</strong> · 相册 #{receipt.albumId} · {receipt.photoIds.length} 张 · {dialog.stage === 'unknown' ? '结果未知，请重新查询回执。' : labels[receipt.status]}</p>
          <p className="text-xs select-all break-all">操作编号 {receipt.operationId}</p>
          {receipt.status === 'pending'
            ? <p className="break-words">{receipt.photoIds.map(id => '#' + id).join('、')}</p>
            : <ul>{receipt.items.map(item => <li key={item.photoId}>#{item.photoId} · {labels[item.status]}</li>)}</ul>}
          <Button size="sm" variant="light" isDisabled={busy} onPress={() => read(receipt.operationId)}>重新查询回执</Button>
        </>}
      </ModalBody>
      <ModalFooter>
        <Button variant="light" onPress={close}>关闭</Button>
        {receipt?.status === 'pending' && dialog.stage !== 'unknown' && <>
          <Button variant="flat" isDisabled={busy} onPress={() => decide('cancel')}>取消操作</Button>
          <Button color="primary" isDisabled={busy} onPress={() => decide('confirm')}>确认将 {receipt.photoIds.length} 张加入相册</Button>
        </>}
      </ModalFooter>
    </ModalContent></Modal>}
  </>;
}
