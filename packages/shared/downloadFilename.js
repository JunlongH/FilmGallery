const EXTENSIONS = {
  'image/jpeg': ['jpg', 'jpeg'], 'image/tiff': ['tif', 'tiff'],
  'image/png': ['png'], 'image/webp': ['webp'], 'image/gif': ['gif'],
  'image/heic': ['heic'], 'image/heif': ['heif']
};

function getDownloadFilename(disposition, fallback, contentType = '') {
  const header = String(disposition || '');
  const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(header);
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i.exec(header);
  const encoded = extended?.[1]?.trim() ?? plain?.[1]?.replace(/\\(["\\])/g, '$1') ?? plain?.[2]?.trim();
  let name = encoded || fallback || 'photo';
  if (encoded) {
    try { name = decodeURIComponent(encoded); } catch { name = encoded; }
  }
  const leaf = name.split(/[/\\]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim() || 'photo';
  const allowed = EXTENSIONS[String(contentType || '').split(';')[0].trim().toLowerCase()];
  const suffix = /\.([^.]+)$/.exec(leaf);
  if (allowed && !allowed.includes(suffix?.[1].toLowerCase())) {
    return (suffix ? leaf.slice(0, -suffix[0].length) : leaf) + '.' + allowed[0];
  }
  return leaf;
}

module.exports = { getDownloadFilename };
