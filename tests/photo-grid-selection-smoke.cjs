const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { bundle } = require('./fixtures/bundle-source-renderer.cjs');

const entry = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import PhotoGrid from './src/components/PhotoGrid';

function Fixture() {
  const [count, setCount] = useState(100);
  const [selection, setSelection] = useState(new Set());
  const [horizontal, setHorizontal] = useState(false);
  const [selecting, setSelecting] = useState(true);
  const photos = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    caption: 'Photo ' + (i + 1),
  }));

  return (
    <>
      <button onClick={() => setCount(500)}>Load page</button>
      <button onClick={() => setSelection(new Set())}>Clear selection</button>
      <button onClick={() => { setSelection(new Set()); setCount(20); }}>Filter</button>
      <button onClick={() => setHorizontal(v => !v)}>Horizontal</button>
      <button onClick={() => setSelecting(v => !v)}>Toggle selection</button>
      <output>{[...selection].sort((a, b) => a - b).join(',')}</output>
      <PhotoGrid
        photos={photos}
        selection={selecting ? selection : null}
        onSelectionChange={setSelection}
        horizontal={horizontal}
      />
    </>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
`;

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const html = `
    <style>
      .grid { display: grid; grid-template-columns: repeat(4, 100px); gap: 4px; }
      .grid > div { height: 100px; }
    </style>
    <div id="root"></div>
  `;
  const server = http.createServer((_req, res) => res.end(html));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let win;

  try {
    const script = await bundle(origin, entry);
    win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 800,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    const run = code => win.webContents.executeJavaScript(code);
    const key = async (keyName, shift = false) => {
      await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: ${JSON.stringify(keyName)}, shiftKey: ${shift}, bubbles: true
      }))`);
      await pause(80);
    };
    const click = async (index, shift = false) => {
      await run(`document.querySelector('[data-selection-index="${index}"] .photo-item')
        .dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: ${shift} }))`);
      await pause(60);
    };
    const focus = index => run(`document.querySelector('[data-selection-index="${index}"]').focus()`);
    const value = () => run("document.querySelector('output').textContent");
    const active = () => run("document.activeElement?.getAttribute('data-selection-index')");
    const button = index => run(`document.querySelectorAll('button')[${index}].click()`);
    const mountedEdge = edge => run(`Math.${edge}(...Array.from(
      document.querySelectorAll('[data-selection-index]'), x => +x.dataset.selectionIndex
    ))`);
    const scrollGrid = offset => run(`document.querySelector('[data-selection-index]')
      .parentElement.parentElement.parentElement.parentElement.scrollTo(0, ${offset})`);

    await win.loadURL(origin);
    await run(script);
    await pause(500);

    // A normal four-column grid follows visual rows and supports shrinking ranges.
    await focus(0);
    await key('ArrowDown');
    assert.equal(await active(), '4');
    await key('ArrowUp');
    assert.equal(await active(), '0');
    await run("document.querySelector('[data-selection-index=\"0\"]').click()");
    assert.equal(await value(), '1');
    await focus(4);
    await key(' ');
    await key('ArrowRight', true);
    await key('ArrowRight', true);
    assert.equal(await value(), '1,5,6,7');
    await key('ArrowLeft', true);
    assert.equal(await value(), '1,5,6');

    // Keep the anchor when loading another page, including after virtualization.
    await button(1);
    await click(94);
    await click(99, true);
    assert.equal((await value()).split(',').length, 6);
    await button(0);
    await pause(700);
    let target;
    for (let attempt = 0; attempt < 10 && !target; attempt++) {
      await scrollGrid(5000);
      await pause(200);
      target = await run(`Array.from(document.querySelectorAll('[data-selection-index]'))
        .map(x => +x.dataset.selectionIndex).find(x => x > 100)`);
    }
    assert.ok(target > 100);
    await click(target, true);
    assert.equal((await value()).split(',').length, target - 94 + 1);
    await focus(target);
    await key('ArrowRight', true);
    assert.equal((await value()).split(',').length, target - 94 + 2);
    await focus(target);
    await key(' ');
    assert.ok(!(await value()).split(',').includes(String(target + 1)));
    await key('Enter');
    assert.ok((await value()).split(',').includes(String(target + 1)));

    // Arrow navigation mounts and focuses rows beyond either rendered edge.
    const last = await mountedEdge('max');
    assert.ok(last < 499);
    await focus(last);
    await key('ArrowDown');
    assert.ok(+(await active()) > last, `focus after down from ${last}: ${await active()}`);
    await scrollGrid(999999);
    await pause(400);
    let first = await mountedEdge('min');
    assert.ok(first > 0);
    await focus(first);
    await key('ArrowUp');
    assert.ok(+(await active()) < first, `focus after up from ${first}: ${await active()}`);

    // Clearing or replacing the selection invalidates the old range anchor.
    await button(1);
    await pause(80);
    first = await mountedEdge('min');
    await click(first, true);
    assert.equal((await value()).split(',').length, 1);
    await button(2);
    await pause(100);
    await click(2, true);
    assert.equal(await value(), '3');
    await button(3);
    await pause(100);
    await focus(3);
    await key(' ');
    assert.ok((await value()).split(',').includes('4'));
    await button(4);
    await pause(100);
    assert.equal(await run("document.querySelectorAll('[role=checkbox]').length"), 0);
    console.log('PASS photo grid browser smoke');
  } finally {
    win?.destroy();
    server.close();
  }
}

app.whenReady().then(main).then(
  () => app.exit(0),
  error => { console.error(error); app.exit(1); }
);
