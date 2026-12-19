export function unfiledCameraFilter(message, cameraRows, today = new Date()) {
  const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const query = normalize(String(message ?? ''));
  const membership = /(?:还|尚)?(?:未|没有|没)(?:被)?(?:入册|归入|加入|加进|放入|整理到|整理进|整理入|收录到)(?:(?:任何|任一|任意|一个)?(?:有效)?相册)?|不在(?:任何|任一|任意)(?:一个)?相册|\bunfiled\b|\bnot in (?:any |an )?albums?\b/;
  if (!membership.test(query)) {
    return { notice: '这项筛选只查未加入相册的照片，请在指令中说明。' };
  }
  const cameras = cameraRows.map(row => row.value).filter(name => typeof name === 'string' && name.trim());
  const matches = cameras.filter(name => {
    const key = normalize(name);
    for (let at = query.indexOf(key); at !== -1; at = query.indexOf(key, at + 1)) {
      if (!/[a-z0-9]/.test(query[at - 1] ?? '') && !/[a-z0-9]/.test(query[at + key.length] ?? '')) return true;
    }
    return false;
  });
  if (matches.length !== 1) return { notice: '请指定筛选栏中一台相机的完整名称。' };
  const currentYear = today.getFullYear();
  const years = new Set();
  const dateText = query.replaceAll(normalize(matches[0]), ' ');
  const yearToken = /(?<![\da-z])((?:19|20)\d{2})(?![\da-z])\s*年?/g;
  for (const match of dateText.matchAll(yearToken)) years.add(Number(match[1]));
  if (/去年|last year/.test(dateText)) years.add(currentYear - 1);
  if (/今年|this year/.test(dateText)) years.add(currentYear);
  if (years.size !== 1) return { notice: '请指定一个拍摄年份，例如“去年”或“2025 年”。' };
  const remainder = dateText.replace(membership, '').replace(yearToken, '').replace(/去年|今年|last year|this year/g, '')
    .replace(/请|帮我|给我|找出|查找|搜索|筛选|显示|打开|找|看|用|使用|这台|相机|拍摄|拍的|拍|照片|相片|图片|的|且|并且|所有|全部|哪些|\b(?:please|find|show|open|all|me|the|photos?|pictures?|taken|shot|using|with|camera|from|in|that|are|and)\b/g, '')
    .replace(/[\s,，、。.!！?？:：“”"'「」]/g, '');
  if (remainder) return { notice: '这项操作支持一个拍摄年、一台相机和未入册条件。请用图库筛选栏设置其他条件。' };
  return { year: String([...years][0]), camera: matches[0] };
}
