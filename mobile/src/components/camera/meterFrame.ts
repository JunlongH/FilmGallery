export interface MeterPoint {
  x: number;
  y: number;
  viewWidth: number;
  viewHeight: number;
}

export function sensorPoint(point: MeterPoint, width: number, height: number, orientation: string, mirrored: boolean, ios: boolean) {
  'worklet';
  const sideways = orientation === 'landscape-left' || orientation === 'landscape-right';
  const imageWidth = sideways ? height : width;
  const imageHeight = sideways ? width : height;
  const scale = Math.max(point.viewWidth / imageWidth, point.viewHeight / imageHeight);
  const x = 0.5 + ((mirrored ? 1 - point.x : point.x) - 0.5) * point.viewWidth / (scale * imageWidth);
  const y = 0.5 + (point.y - 0.5) * point.viewHeight / (scale * imageHeight);
  if (sideways) {
    const clockwise = ios ? orientation === 'landscape-left' : orientation === 'landscape-right';
    return clockwise ? { x: y, y: 1 - x } : { x: 1 - y, y: x };
  }
  return orientation === 'portrait-upside-down' ? { x: 1 - x, y: 1 - y } : { x, y };
}

export function meanLuma(data: Uint8Array, width: number, height: number, stride: number, bgra: boolean, spot?: { x: number; y: number }) {
  'worklet';
  const pixelBytes = bgra ? 4 : 1;
  if (!width || !height || stride < width * pixelBytes || (height - 1) * stride + width * pixelBytes > data.length) return null;
  const radius = Math.max(1, Math.round(Math.min(width, height) * 0.08));
  const cx = Math.min(width - 1, Math.max(0, Math.round((spot?.x ?? 0.5) * (width - 1))));
  const cy = Math.min(height - 1, Math.max(0, Math.round((spot?.y ?? 0.5) * (height - 1))));
  const step = Math.max(1, Math.floor(spot ? radius / 8 : Math.min(width, height) / 36));
  const xStart = spot ? Math.max(0, cx - radius) : 0;
  const yStart = spot ? Math.max(0, cy - radius) : 0;
  const xEnd = spot ? Math.min(width, cx + radius + 1) : width;
  const yEnd = spot ? Math.min(height, cy + radius + 1) : height;
  let total = 0;
  let count = 0;
  for (let y = yStart; y < yEnd; y += step) {
    for (let x = xStart; x < xEnd; x += step) {
      if (spot && (x - cx) ** 2 + (y - cy) ** 2 > radius ** 2) continue;
      const i = y * stride + x * pixelBytes;
      total += bgra ? 0.0722 * data[i] + 0.7152 * data[i + 1] + 0.2126 * data[i + 2] : data[i];
      count++;
    }
  }
  return count > 0 ? total / count : null;
}
