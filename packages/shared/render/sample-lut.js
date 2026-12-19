// Trilinear sampling on the normalized RGB lattice (red varies fastest).
function sampleLUT3DFloat(r, g, b, lut, intensity = 1) {
  if (!lut || !lut.data || !lut.size) return [r, g, b];

  const { size, data } = lut;
  const maxIndex = size - 1;

  const rNorm = Math.max(0, Math.min(1, r));
  const gNorm = Math.max(0, Math.min(1, g));
  const bNorm = Math.max(0, Math.min(1, b));

  const rPos = rNorm * maxIndex;
  const gPos = gNorm * maxIndex;
  const bPos = bNorm * maxIndex;

  const r0 = Math.floor(rPos);
  const r1 = Math.min(maxIndex, r0 + 1);
  const g0 = Math.floor(gPos);
  const g1 = Math.min(maxIndex, g0 + 1);
  const b0 = Math.floor(bPos);
  const b1 = Math.min(maxIndex, b0 + 1);

  const fr = rPos - r0;
  const fg = gPos - g0;
  const fb = bPos - b0;

  const getIdx = (ri, gi, bi) => (ri + gi * size + bi * size * size) * 3;

  const interp = (offset) => {
    const v000 = data[getIdx(r0, g0, b0) + offset];
    const v100 = data[getIdx(r1, g0, b0) + offset];
    const v010 = data[getIdx(r0, g1, b0) + offset];
    const v110 = data[getIdx(r1, g1, b0) + offset];
    const v001 = data[getIdx(r0, g0, b1) + offset];
    const v101 = data[getIdx(r1, g0, b1) + offset];
    const v011 = data[getIdx(r0, g1, b1) + offset];
    const v111 = data[getIdx(r1, g1, b1) + offset];

    const c00 = v000 * (1 - fr) + v100 * fr;
    const c10 = v010 * (1 - fr) + v110 * fr;
    const c01 = v001 * (1 - fr) + v101 * fr;
    const c11 = v011 * (1 - fr) + v111 * fr;

    const c0 = c00 * (1 - fg) + c10 * fg;
    const c1 = c01 * (1 - fg) + c11 * fg;

    return c0 * (1 - fb) + c1 * fb;
  };

  // LUT data is already normalized 0–1 (cube file format)
  const rOut = interp(0);
  const gOut = interp(1);
  const bOut = interp(2);

  if (intensity >= 1) return [rOut, gOut, bOut];

  return [
    r + (rOut - r) * intensity,
    g + (gOut - g) * intensity,
    b + (bOut - b) * intensity,
  ];
}

module.exports = { sampleLUT3DFloat };
