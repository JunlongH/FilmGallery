// Two controlled experiments from a rendered RGB mean. The scene also influences that mean.
function whiteBalancePair({ meanRgb: [r, g, b], temp, tint }) {
  const warmth = 8 + Math.round(Math.max(0, b - r) / 255 * 18);
  const magenta = 8 + Math.round(Math.max(0, g - (r + b) / 2) / 255 * 18);
  const warm = temp <= 95;
  const pink = tint <= 95;
  return [
    { label: warm ? '偏暖对照' : '降低色温对照',
      reason: warm ? '只提高色温滑块，比较暖色是否更自然。' : '当前色温已接近上限，向冷色调整以比较差异。',
      deltaTemp: warm ? warmth : -warmth, deltaTint: 0 },
    { label: pink ? '品红对照' : '减少品红对照',
      reason: pink ? '只提高色调滑块，比较绿色减弱后的观感。' : '当前色调已接近上限，向绿色调整以比较差异。',
      deltaTemp: 0, deltaTint: pink ? magenta : -magenta },
  ];
}

module.exports = { whiteBalancePair };
