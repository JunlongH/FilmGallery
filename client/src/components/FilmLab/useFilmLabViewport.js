import { useLayoutEffect, useRef } from 'react';

export default function useFilmLabViewport(viewRef) {
  const viewportRef = useRef(null);
  const sceneRef = useRef(null);
  const percentRef = useRef(null);
  const dragged = useRef(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const scene = sceneRef.current;
    const percent = percentRef.current;
    let scale = 1, x = 0, y = 0;
    let frame = 0;
    let drag = null;

    function paint() {
      frame = 0;
      scene.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      const label = Math.round(scale * 100) + '%';
      if (percent.textContent !== label) percent.textContent = label;
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function zoomBy(factor, ax = 0, ay = 0) {
      const next = Math.max(0.1, Math.min(10, scale * factor));
      x = ax - (ax - x) * next / scale;
      y = ay - (ay - y) * next / scale;
      scale = next;
      schedule();
    }

    function wheel(event) {
      if (!event.deltaY || event.target.closest('button, input')) return;
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      zoomBy(Math.exp(-event.deltaY * unit * 0.002),
        event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
    }

    function stop() {
      drag = null;
      viewport.style.cursor = 'grab';
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('blur', stop);
    }

    function move(event) {
      if (!(event.buttons & 1)) return stop();
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!dragged.current && Math.max(Math.abs(dx), Math.abs(dy)) <= 5) return;
      dragged.current = true;
      x += dx;
      y += dy;
      drag = { x: event.clientX, y: event.clientY };
      schedule();
    }

    function startPan(event) {
      if (event.button !== 0) return;
      event.preventDefault();
      dragged.current = false;
      drag = { x: event.clientX, y: event.clientY };
      viewport.style.cursor = 'grabbing';
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', stop);
      window.addEventListener('blur', stop);
    }

    function reset() {
      stop();
      x = 0;
      y = 0;
      scale = 1;
      schedule();
    }

    viewRef.current = { reset, zoomBy, startPan };
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => {
      stop();
      cancelAnimationFrame(frame);
      viewport.removeEventListener('wheel', wheel);
      viewRef.current = null;
    };
  }, [viewRef]);

  return { viewportRef, sceneRef, percentRef, dragged };
}
