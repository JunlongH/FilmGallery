import catalog from '@filmgallery/shared/agentUiCatalog' with { type: 'json' };

const blocker = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-agent-ui-block]';

export function createAgentUi() {
  const registered = new Map();
  const listeners = new Set();
  let snapshot = Object.freeze({ revision: 0, surfaces: Object.freeze([]) });
  let browser;
  let observer;

  function visibleEntries() {
    const entries = Array.from(registered.values());
    const layers = browser ? Array.from(browser.document.querySelectorAll(blocker)) : [];
    if (!layers.length) return entries.filter(entry => !entry.owner);
    const owned = entries.filter(entry => entry.owner && layers.includes(entry.owner));
    if (layers.some(node => !owned.some(entry => entry.owner === node))) return [];
    return owned.filter(entry => layers.every(node => node.contains(entry.owner)));
  }

  function invalidate() {
    snapshot = Object.freeze({
      revision: snapshot.revision + 1,
      surfaces: Object.freeze(visibleEntries().map(entry => entry.surface)),
    });
    for (const listen of listeners) listen();
  }

  function register(id, { active, actions, owner }) {
    if (!Object.hasOwn(catalog, id) || !Object.hasOwn(catalog[id].states, active)) {
      throw new Error('无法注册未知的界面状态');
    }
    const spec = catalog[id];
    if (spec.overlay ? !owner?.matches?.(blocker) : owner != null) {
      throw new Error('界面操作必须绑定到对应的页面或弹层');
    }
    const handlers = new Map(Object.entries(actions));
    for (const [action, run] of handlers) {
      if (!Object.hasOwn(spec.actions, action) || typeof run !== 'function') {
        throw new Error('无法注册未授权的界面操作');
      }
    }
    const surface = Object.freeze({
      id, label: spec.label, active, activeLabel: spec.states[active],
      actions: Object.freeze(Array.from(handlers.keys(), key => Object.freeze({ id: key, label: spec.actions[key] }))),
    });
    const entry = { surface, handlers, owner, url: globalThis.window?.location.href };
    registered.set(id, entry);
    invalidate();
    return () => {
      if (registered.get(id) !== entry) return;
      registered.delete(id);
      invalidate();
    };
  }

  function execute(revision, id, message) {
    if (typeof window !== 'undefined' && !browser) throw new Error('请先打开助手面板');
    const pending = observer?.takeRecords();
    if (pending?.length && changedLayers(pending)) invalidate();
    if (revision !== snapshot.revision) throw new Error('界面已变化，请重新发出指令');
    for (const entry of visibleEntries()) {
      if (!snapshot.surfaces.includes(entry.surface) || !entry.handlers.has(id)) continue;
      if (entry.url !== globalThis.window?.location.href) throw new Error('页面已切换，请重新发出指令');
      invalidate();
      return entry.handlers.get(id)(message);
    }
    throw new Error('当前界面未授权这项操作');
  }

  function changedLayers(records) {
    const containedBlocker = node => node.nodeType === 1 && (node.matches(blocker) || node.querySelector(blocker));
    return records.some(record => {
      if (record.type === 'childList') {
        return Array.from(record.addedNodes).some(containedBlocker) || Array.from(record.removedNodes).some(containedBlocker);
      }
      return record.target.matches(blocker) ||
        (record.attributeName === 'role' && ['dialog', 'alertdialog'].includes(record.oldValue)) ||
        (record.attributeName === 'aria-modal' && record.oldValue === 'true') ||
        (record.attributeName === 'open' && record.target.localName === 'dialog' && record.oldValue !== null) ||
        (record.attributeName === 'data-agent-ui-block' && record.oldValue !== null);
    });
  }

  function bindWindow(win) {
    browser = win;
    invalidate();
    observer = new win.MutationObserver(records => {
      if (changedLayers(records)) invalidate();
    });
    observer.observe(win.document.body, {
      childList: true, subtree: true, attributes: true, attributeOldValue: true,
      attributeFilter: ['role', 'aria-modal', 'open', 'data-agent-ui-block'],
    });
    const events = ['fg-auth-token-changed', 'fg-server-changing', 'hashchange', 'popstate'];
    for (const event of events) win.addEventListener(event, invalidate);
    return () => {
      observer.disconnect();
      observer = undefined;
      for (const event of events) win.removeEventListener(event, invalidate);
      browser = undefined;
      invalidate();
    };
  }

  return Object.freeze({
    register, execute, invalidate, bindWindow, getSnapshot: () => snapshot,
    subscribe(listen) {
      listeners.add(listen);
      return () => listeners.delete(listen);
    },
  });
}

export const agentUi = createAgentUi();
