function normalizeApiBase(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function mayAttachSession(requestUrl, sessionBase, configuredBase) {
  const session = normalizeApiBase(sessionBase);
  if (!session || session !== normalizeApiBase(configuredBase)) return false;
  try {
    const base = new URL(session);
    const target = new URL(requestUrl);
    const prefix = base.pathname.replace(/\/+$/, '');
    return target.origin === base.origin &&
      (target.pathname.startsWith(`${prefix}/api/`) || target.pathname.startsWith(`${prefix}/uploads/`));
  } catch {
    return false;
  }
}

module.exports = { normalizeApiBase, mayAttachSession };
