import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import ImageViewer from '../../client/src/components/ImageViewer';
import AIPanel from '../../client/src/components/AIPanel/AIPanel';
import { AIPanelProvider, useAIPanel } from '../../client/src/components/AIPanel/AIPanelContext';

let refreshes = 0;
const alerts = [];
const readPhotos = () => fetch('/api/rolls/1/photos').then(response => response.json());
const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text);
const testId = name => document.querySelector('[data-testid="pi-recipe-' + name + '"]');
const commandInput = () => document.getElementById('agent-ui-command');
const save = () => document.querySelector('button[title*="始终写入JPEG"]');
const frame = () => document.querySelector('[title="展开照片列表"] span')?.textContent;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const smoke = new URLSearchParams(location.search).has('smoke');

function AssistantFixture() {
  const { openPanel } = useAIPanel();
  return <aside id="fixture-assistant"><button id="open-assistant" onClick={openPanel}>打开助手</button><AIPanel /></aside>;
}

function SampleGallery() {
  const [photos, setPhotos] = useState([]);
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(true);
  useEffect(() => { readPhotos().then(setPhotos); }, []);
  function updated() {
    refreshes++;
    readPhotos().then(setPhotos);
  }
  if (open && photos.length) {
    return <ImageViewer images={photos} index={index} viewMode="negative" onPhotoUpdate={updated} onClose={() => setOpen(false)} />;
  }
  return <main><h1>FilmLab 合成负片</h1>{photos.map((photo, i) =>
    <button key={photo.id} onClick={() => { setIndex(i); setOpen(true); }}>{photo.caption}</button>)}</main>;
}

createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient()}>
  <MemoryRouter><AIPanelProvider><SampleGallery />{smoke && <AssistantFixture />}</AIPanelProvider></MemoryRouter>
</QueryClientProvider>);

async function until(condition, description) {
  const end = Date.now() + 15000;
  while (!condition()) {
    if (Date.now() > end) throw new Error('Waiting for ' + description + '. ' + document.body.innerText.slice(-1200) + ' ' + alerts.join(' '));
    await delay(25);
  }
}

async function openEditor() {
  await until(() => button('Film Lab'), 'Film Lab button');
  button('Film Lab').click();
  await until(() => testId('start') || buttonContainingNegative(), 'negative source');
  buttonContainingNegative()?.click();
  await until(() => document.getElementById('chk-invert'), 'negative inversion control');
  const inversion = document.getElementById('chk-invert');
  if (!inversion.checked) inversion.click();
  await until(() => testId('start') && !testId('start').disabled && frame() === '1/2', 'ready editor for A');
  await painted();
}
function buttonContainingNegative() {
  return [...document.querySelectorAll('button')].find(el => el.textContent.includes('负片 (Negative)'));
}

async function openUiMode() {
  document.getElementById('open-assistant').click();
  await until(() => button('界面操作'), 'assistant mode selector');
  button('界面操作').click();
  await until(commandInput, 'action planner input');
}

async function command(text) {
  const input = commandInput();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const submit = input.form.querySelector('button[type="submit"]');
  await until(() => !submit.disabled, 'enabled command ' + text);
  submit.click();
}

async function verifyViewer() {
  await openUiMode();
  const title = () => document.querySelector('.iv-title')?.textContent;
  await command('下一张照片');
  await until(() => title() === '合成负片 B', 'next photo B');
  await command('上一张照片');
  await until(() => title() === '合成负片 A', 'previous photo A');
  await command('查看照片信息');
  await until(() => document.querySelector('[role="dialog"][aria-label="照片信息"]'), 'read-only photo information');
  await until(() => commandInput().form.querySelector('button[type="submit"]').disabled, 'actions suspended during photo information');
  document.querySelector('button[aria-label="关闭照片信息"]').click();
}

async function switchTo(letter) {
  document.body.dispatchEvent(new KeyboardEvent('keydown', {
    key: letter === 'A' ? 'ArrowUp' : 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true,
  }));
  const width = letter === 'A' ? 320 : 288;
  await until(() => frame() === (letter === 'A' ? '1/2' : '2/2') &&
    document.querySelector('canvas[width="' + width + '"]') && testId('start') && !testId('start').disabled, 'decoded photo ' + letter);
  await painted();
}

async function painted() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}
const control = name => [...document.querySelectorAll('.control-group')].find(group => group.querySelector('label')?.textContent === name);
const settings = () => ['EXPOSURE', 'TEMPERATURE', 'TINT'].map(name => control(name).querySelector('input').value).join('/');
function editorPixels() {
  const canvas = document.querySelector('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  return crypto.subtle.digest('SHA-256', data).then(hash => [...new Uint8Array(hash)].join('.'));
}

async function compareDrafts() {
  await until(() => testId('preview-1')?.naturalWidth > 0 && !testId('apply-0').disabled, 'three render previews');
  const images = ['baseline', 'preview-0', 'preview-1'].map(testId);
  await Promise.all(images.map(img => img.decode()));
  const { naturalWidth: width, naturalHeight: height } = images[0];
  if (!(width > 0 && width <= 480 && height > 0 && height <= 480) ||
      images.some(img => img.naturalWidth !== width || img.naturalHeight !== height)) throw new Error('Preview dimensions differ');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const rgb = images.map(img => {
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, width, height).data;
  });
  const meanDifferences = [[0, 1], [0, 2], [1, 2]].map(([a, b]) => {
    let sum = 0;
    for (let i = 0; i < rgb[a].length; i += 4) {
      for (let c = 0; c < 3; c++) sum += Math.abs(rgb[a][i + c] - rgb[b][i + c]);
    }
    return sum / (width * height * 3);
  });
  if (meanDifferences.some(mean => mean <= 0.2)) throw new Error('Visually identical previews: ' + meanDifferences);
  return { width, height, meanDifferences };
}

window.openPiFilmLabEditor = openEditor;
if (smoke) {
  window.alert = text => alerts.push(text);
  window.piFixture = {
    switchTo, editorPixels, compareDrafts, frame, settings, command, verifyViewer,
    async leaveUiMode() {
      button('对话').click();
      await until(() => !testId('panel') && testId('start'), 'comparison closed when leaving the planner');
      await openUiMode();
    },
    async edit() {
      control('EXPOSURE').querySelector('button:last-child').click();
      await until(() => !testId('apply-0') && testId('start') && !testId('start').disabled, 'invalidated comparison');
    },
    async undo() {
      button('Undo').click();
      await painted();
    },
    start: () => testId('start').click(),
    hasResult: () => !!testId('preview-0'),
    apply: () => testId('apply-0').click(),
    async confirmDialog() {
      save().click();
      await until(() => button('Cancel') && button('OK'), 'production save confirmation');
    },
    cancelSave: async () => {
      button('Cancel').click();
      await until(() => save() && !save().disabled && !button('Cancel'), 'ready to save again');
    },
    async confirmSave() {
      button('OK').click();
      await until(() => !save() && refreshes === 1, 'ImageViewer save and refresh');
    },
    async verifyLibraryChange() {
      await openEditor();
      document.getElementById('open-assistant').click();
      await until(() => document.getElementById('fixture-assistant').contains(testId('start')), 'Pi action in assistant');
      testId('start').click();
      await compareDrafts();
      window.dispatchEvent(new Event('fg-server-changing'));
      await until(() => !testId('panel') && testId('start')?.disabled, 'expired library context');
    },
    refreshes: () => refreshes,
  };
}
