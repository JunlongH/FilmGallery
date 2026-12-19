const assert = require('node:assert/strict');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

module.exports = async function verifyViewport(web) {
  const run = expression => web.executeJavaScript(expression);
  const wait = async expression => {
    const start = Date.now();
    while (!await run(expression)) {
      if (Date.now() - start > 5000) throw new Error('Waiting for ' + expression);
      await delay(20);
    }
  };
  await run(`window.uiButton = s => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === s);
    window.preview = () => document.querySelector('canvas[width="640"][height="400"]');
    window.previewPoint = (fx, fy) => {
      const r = preview().getBoundingClientRect();
      return {x: r.left + r.width * fx, y: r.top + r.height * fy, width: r.width};
    };
    uiButton('Film Lab').click()`);
  await wait('!!preview() && !!uiButton("Fit")');
  web.debugger.attach('1.3');
  const mouse = (type, x, y, extra = {}) => web.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, ...extra });
  const fit = async () => { await run("uiButton('Fit').click()"); await delay(180); };
  try {
    const zoom = async deltas => {
      await fit();
      const start = await run('previewPoint(0.75, 0.35)');
      assert.ok(await run(`document.elementFromPoint(${start.x}, ${start.y}) === preview()`), JSON.stringify(start));
      await mouse('mouseMoved', start.x, start.y);
      await delay(60);
      for (const delta of deltas) {
        await mouse('mouseWheel', start.x, start.y, { deltaX: 0, deltaY: delta });
        await delay(22);
      }
      await delay(160);
      const end = await run('previewPoint(0.75, 0.35)');
      return { scale: end.width / start.width, drift: Math.hypot(end.x - start.x, end.y - start.y) };
    };
    const wheel = await zoom([-120]);
    const trackpad = await zoom(new Array(12).fill(-10));
    console.log('FilmLab viewport', JSON.stringify({ wheel, trackpad }));
    assert.ok(wheel.drift < 1 && trackpad.drift < 1, 'detail moved under cursor');
    assert.ok(wheel.scale > 1.2 && Math.abs(wheel.scale - trackpad.scale) < 0.001, 'wheel depends on event count');

    await run(`window.samples = [];
      const getPixels = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function(x,y,w,h,...rest) {
        const result = getPixels.call(this,x,y,w,h,...rest);
        if (w === 3 && h === 3) samples.push([x,y,...result.data.slice(0,3)]);
        return result;
      };
      uiButton('PICK (MANUAL)').click()`);
    await wait('!!uiButton("PICKING...")');
    const start = await run('previewPoint(0.6, 0.45)');
    const drag = async (from, to) => {
      await mouse('mouseMoved', from.x, from.y);
      await mouse('mousePressed', from.x, from.y, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseMoved', to.x, to.y, { button: 'left', buttons: 1 });
      await delay(70);
      await mouse('mouseReleased', to.x, to.y, { button: 'left', clickCount: 1 });
    };
    await drag(start, { x: start.x + 38, y: start.y - 14 });
    await wait('!!uiButton("PICKING...") && samples.length === 0');
    const moved = await run('previewPoint(0.6, 0.45)');
    assert.ok(Math.hypot(moved.x - start.x - 38, moved.y - start.y + 14) < 1, 'pan did not follow pointer');
    await mouse('mouseMoved', moved.x + 25, moved.y + 5);
    assert.deepEqual(await run('previewPoint(0.6, 0.45)'), moved, 'pan continued after mouseup');
    await drag(moved, moved);
    await wait('samples.length > 0 && !uiButton("PICKING...")');
    const sample = await run('samples[0]');
    assert.ok(Math.abs(sample[0] - 382) <= 1 && Math.abs(sample[1] - 178) <= 1, JSON.stringify(sample));
    assert.ok(Math.abs(sample[2] - 153) < 4 && Math.abs(sample[3] - 115) < 4, 'wrong source pixel');

    await fit();
    await run("uiButton('-').click(); uiButton('SPLIT').click()");
    await wait(`uiButton('Fit').parentElement.innerText.includes('83%') && !!preview().parentElement.querySelector('[style*="cursor: ew-resize"]')`);
    const bar = await run(`(() => {
      const r = preview().parentElement.querySelector('[style*="cursor: ew-resize"]').getBoundingClientRect();
      return {x:r.x+r.width/2, y:r.y+r.height/2};
    })()`);
    await drag(bar, await run('previewPoint(0.005, 0.5)'));
    const split = await run(`(() => {
      const canvas = preview(), original = canvas.parentElement.querySelectorAll('canvas')[1];
      const a = canvas.getBoundingClientRect(), b = original.getBoundingClientRect();
      return { widthError: Math.abs(a.width - b.width), offset: Math.abs(a.x - b.x),
        ratio: parseFloat(canvas.parentElement.querySelector('[style*="cursor: ew-resize"]').style.left) };
    })()`);
    assert.ok(split.widthError < 1 && split.offset < 1 && split.ratio > 0 && split.ratio < 1, JSON.stringify(split));
    await run("uiButton('SPLIT').click(); uiButton('CROP').click()");
    await wait(`!!document.querySelector('.crop-overlay [style*="cursor: nw-resize"]')`);
    const handle = await run(`(() => {
      const r = document.querySelector('.crop-overlay [style*="cursor: nw-resize"]').getBoundingClientRect();
      return { x:r.x+r.width/2, y:r.y+r.height/2 };
    })()`);
    await drag(handle, await run('previewPoint(0.15, 0.15)'));
    const crop = await run(`(() => {
      const box = document.querySelector('.crop-overlay [style*="cursor: move"]');
      return { left: parseFloat(box.style.left), top: parseFloat(box.style.top) };
    })()`);
    assert.ok(Math.abs(crop.left - 15) < 1 && Math.abs(crop.top - 15) < 1, JSON.stringify(crop));
    console.log('FilmLab pan/picker/split/crop', JSON.stringify({ sample, split, crop }));
  } finally { web.debugger.detach(); }
};
