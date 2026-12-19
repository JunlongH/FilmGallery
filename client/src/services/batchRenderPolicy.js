export function resolveBatchRenderDestination({ outputMode, isRemoteMode, hasElectron, isHybridMode = false }) {
  const localCompute = hasElectron && (isRemoteMode || isHybridMode);
  if (outputMode === 'library') {
    return { picker: null, compute: localCompute ? 'local' : 'server', output: 'library' };
  }
  if (outputMode === 'nas') {
    return {
      picker: 'remote',
      compute: localCompute ? 'local' : 'server',
      output: 'nas'
    };
  }
  return { picker: hasElectron ? 'local' : 'prompt', compute: hasElectron ? 'local' : 'server', output: 'local' };
}

export function recoverRenderItems(snapshot) {
  const items = new Map((snapshot?.items || []).map(item => [String(item.photoId), item]));
  for (const photoId of snapshot?.inFlightPhotoIds || []) {
    const key = String(photoId);
    if (items.get(key)?.status !== 'completed') {
      items.set(key, { photoId, status: 'uncertain', error: '处理中断，结果需确认' });
    }
  }
  return [...items.values()];
}

export async function resolveBatchRecipe({ resumeSnapshot, paramsSource, presets, customParams, lutFileName, lutIntensity, getRecipe, loadLut }) {
  let params;
  if (resumeSnapshot?.recipeKey) {
    const saved = await getRecipe(resumeSnapshot.recipeKey);
    if (!saved || !saved.params || typeof saved.params !== 'object' || Array.isArray(saved.params)) {
      throw new Error('恢复配方缺失或损坏，无法继续批量渲染');
    }
    params = saved.params;
  } else if (resumeSnapshot) {
    params = resumeSnapshot.params || resumeSnapshot.customParams;
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('旧任务配方缺失，无法继续批量渲染');
    if (paramsSource.type === 'lut' && !params.lut1) {
      const name = paramsSource.lutPath || resumeSnapshot.lutFileName;
      if (!name) throw new Error('旧任务 LUT 配方缺失，无法继续批量渲染');
      const intensity = paramsSource.lutIntensity ?? resumeSnapshot.lutIntensity ?? lutIntensity;
      params = { ...params, lut1: { ...(await loadLut(name)), name, intensity }, lut1Intensity: intensity };
    }
  } else if (paramsSource.type === 'preset') {
    const preset = presets.find(p => String(p.id) === String(paramsSource.presetId));
    if (!preset) throw new Error('Preset not found');
    try { params = typeof preset.params_json === 'string' ? JSON.parse(preset.params_json) : preset.params; }
    catch (_) { throw new Error('预设参数无效，无法启动批量渲染'); }
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('预设参数无效，无法启动批量渲染');
  } else if (paramsSource.type === 'custom') {
    if (!customParams || typeof customParams !== 'object' || Array.isArray(customParams)) throw new Error('请先在 FilmLab 中配置参数');
    params = customParams;
  } else {
    params = {};
    const name = paramsSource.lutPath || lutFileName;
    if (!name) throw new Error('请选择 LUT');
    const intensity = paramsSource.lutIntensity ?? lutIntensity;
    params.lut1 = { ...(await loadLut(name)), name, intensity };
    params.lut1Intensity = intensity;
  }
  params = { ...params };
  for (const slot of ['lut1', 'lut2']) {
    const lut = params[slot];
    if (!lut) continue;
    let data = lut.data;
    if (data && !(data instanceof Float32Array)) {
      const values = Array.isArray(data) || ArrayBuffer.isView(data) ? Array.from(data)
        : typeof data === 'object' ? Object.keys(data).sort((a, b) => Number(a) - Number(b)).map(key => data[key]) : null;
      if (values) data = new Float32Array(values);
    }
    if (data == null) {
      if (!lut.name) throw new Error(`${slot} 数据缺失，无法恢复配方`);
      const loaded = await loadLut(lut.name);
      params[slot] = { ...lut, ...loaded };
    } else params[slot] = { ...lut, data };
    const resolved = params[slot];
    if (!Number.isInteger(resolved.size) || resolved.size < 2 || resolved.size > 256 ||
        resolved.data?.length !== 3 * resolved.size ** 3 || !resolved.data.every(Number.isFinite)) {
      throw new Error(`${slot} 数据无效，无法启动批量渲染`);
    }
  }
  return params;
}
