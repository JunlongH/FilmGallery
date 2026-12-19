import React, { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import ViewerImage from './ViewerImage';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const ViewerViewport = forwardRef(function ViewerViewport({ src, previewSrc, eager, alt, disabled }, ref) {
  const canvasRef = useRef(null);
  const imageRef = useRef(null);
  const gestures = useRef(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useImperativeHandle(ref, () => ({
    zoomBy: delta => gestures.current?.zoomBy(delta),
    reset: () => gestures.current?.reset(),
  }), []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    let width = 0, height = 0, fitWidth = 0, fitHeight = 0;
    let scale = 1, x = 0, y = 0;
    let pointer = null;
    let frame = 0;
    let wheelAnchor = null;

    function draw() {
      frame = 0;
      const image = imageRef.current;
      if (!image) return;
      image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      canvas.style.cursor = pointer ? 'grabbing' : scale > 1 ? 'grab' : 'auto';
    }

    function update() {
      const limitX = Math.max(0, (fitWidth * scale - width) / 2);
      const limitY = Math.max(0, (fitHeight * scale - height) / 2);
      x = clamp(x, -limitX, limitX);
      y = clamp(y, -limitY, limitY);
      if (!frame) frame = requestAnimationFrame(draw);
    }

    function layout() {
      const image = imageRef.current;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      if (!image?.naturalWidth || !image.naturalHeight || !width || !height) return;
      const fit = Math.min(width / image.naturalWidth, height / image.naturalHeight);
      const nextWidth = image.naturalWidth * fit;
      const nextHeight = image.naturalHeight * fit;
      wheelAnchor = null;
      if (fitWidth && fitHeight) {
        x *= nextWidth / fitWidth;
        y *= nextHeight / fitHeight;
      }
      fitWidth = nextWidth;
      fitHeight = nextHeight;
      image.style.width = fitWidth + 'px';
      image.style.height = fitHeight + 'px';
      update();
    }

    function zoom(next, anchorX, anchorY, imageX, imageY) {
      scale = clamp(next, 0.25, 4);
      x = anchorX - imageX * scale;
      y = anchorY - imageY * scale;
      update();
    }

    function wheel(event) {
      if (disabledRef.current || !event.deltaY) return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
      const ax = event.clientX - rect.left - rect.width / 2;
      const ay = event.clientY - rect.top - rect.height / 2;
      const now = performance.now();
      if (!wheelAnchor || now - wheelAnchor.time > 300 || wheelAnchor.ax !== ax || wheelAnchor.ay !== ay) {
        wheelAnchor = { ax, ay, imageX: (ax - x) / scale, imageY: (ay - y) / scale };
      }
      wheelAnchor.time = now;
      zoom(scale * Math.exp(-event.deltaY * unit * 0.002), ax, ay, wheelAnchor.imageX, wheelAnchor.imageY);
    }

    function stop(event) {
      if (!pointer || (event?.pointerId != null && event.pointerId !== pointer.id)) return;
      const { id } = pointer;
      pointer = null;
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      update();
    }

    function down(event) {
      if (disabledRef.current || pointer || event.button !== 0 || scale <= 1) return;
      canvas.setPointerCapture(event.pointerId);
      wheelAnchor = null;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
      update();
    }

    function move(event) {
      if (event.pointerId !== pointer?.id) return;
      if (!event.buttons || disabledRef.current) return stop(event);
      x += event.clientX - pointer.x;
      y += event.clientY - pointer.y;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      update();
    }

    gestures.current = {
      layout,
      zoomBy(delta) {
        wheelAnchor = null;
        zoom(scale + delta, 0, 0, -x / scale, -y / scale);
      },
      reset() { stop(); wheelAnchor = null; zoom(1, 0, 0, 0, 0); },
    };
    const observer = new ResizeObserver(layout);
    observer.observe(canvas);
    layout();
    canvas.addEventListener('wheel', wheel, { passive: false });
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
    canvas.addEventListener('lostpointercapture', stop);
    window.addEventListener('blur', stop);
    return () => {
      stop();
      gestures.current = null;
      observer.disconnect();
      cancelAnimationFrame(frame);
      canvas.removeEventListener('wheel', wheel);
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', stop);
      canvas.removeEventListener('pointercancel', stop);
      canvas.removeEventListener('lostpointercapture', stop);
      window.removeEventListener('blur', stop);
    };
  }, []);

  return (
    <div className="iv-canvas" ref={canvasRef}>
      <ViewerImage ref={imageRef} src={src} previewSrc={previewSrc} eager={eager} alt={alt}
        className="iv-image" draggable={false} onLoad={() => gestures.current?.layout()} />
    </div>
  );
});

export default ViewerViewport;
