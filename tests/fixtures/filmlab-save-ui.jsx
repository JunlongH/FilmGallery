/* global window, document, KeyboardEvent, fetch */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ImageViewer from '../../client/src/components/ImageViewer';
import { AIPanelProvider } from '../../client/src/components/AIPanel/AIPanelContext';

const images = [11, 12, 13].map(id => ({
  id, roll_id: 5, filename: '/uploads/' + id + '.jpg', original_rel_path: id + '.jpg', caption: 'Photo ' + id,
}));
const alerts = [];
let refreshes = 0;
window.alert = message => alerts.push(message);
createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={new QueryClient()}><AIPanelProvider>
    <ImageViewer images={images} index={1} onClose={() => {}} onPhotoUpdate={() => refreshes++} />
  </AIPanelProvider></QueryClientProvider>
);

const button = label => [...document.querySelectorAll('button')].find(element => element.textContent.trim() === label);
const save = () => document.querySelector('button[title*="始终写入JPEG"]');
const exposure = () => [...document.querySelectorAll('.control-group')].find(group => group.querySelector('label')?.textContent === 'EXPOSURE');
const saturation = () => [...document.querySelectorAll('.control-group')].find(group => group.querySelector('label')?.textContent === 'SATURATION');
const dimensions = () => { const canvas = document.querySelector('canvas'); return [canvas?.width, canvas?.height]; };
const stats = () => fetch('/stats').then(response => response.json());
function equal(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(message + ': ' + JSON.stringify(actual));
}
async function until(condition, description) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 6000) throw new Error('Waiting for ' + description + '; ' + document.body.innerText.slice(0, 350));
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const arrow = key => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const counter = () => document.querySelector('[title="展开照片列表"] span')?.textContent;
async function checkEditorKeys(scope) {
  for (const key of ['ArrowRight', 'ArrowLeft']) {
    arrow(key);
    // Yield after each key so a navigation in one direction cannot mask the other.
    await new Promise(resolve => setTimeout(resolve, 30));
    equal(counter(), '2/3', scope + ' ' + key + ' changed photos');
  }
}
const title = () => document.querySelector('.iv-title')?.textContent;
async function confirmSave() {
  save().click();
  save().click();
  await until(() => button('Cancel') && button('OK'), 'confirmation dialog');
}

window.verifyFilmLabSave = async () => {
  await until(() => title() === 'Photo 12', 'middle photo');
  button('Film Lab').click();
  await until(() => document.querySelector('canvas[width="32"][height="24"]') && exposure(), 'decoded FilmLab image');
  button('↻ Rotate Right').click();
  await until(() => dimensions().join() === '24,32', 'rotated image');
  button('Undo').click();
  await until(() => dimensions().join() === '32,24', 'undo rotation');
  button('Redo').click();
  await until(() => dimensions().join() === '24,32', 'redo rotation');
  button('Undo').click();
  await until(() => dimensions().join() === '32,24', 'restore orientation');
  button('CROP').click();
  await until(() => button('DONE'), 'crop controls');
  const aspect = [...document.querySelectorAll('select')].find(el => [...el.options].some(option => option.value === '1:1'));
  aspect.value = '1:1';
  aspect.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 100));
  button('DONE').click();
  await until(() => dimensions().join() === '24,24', 'confirmed crop');
  button('Undo').click();
  await until(() => dimensions().join() === '32,24', 'undo crop');
  button('Redo').click();
  await until(() => dimensions().join() === '24,24', 'redo crop');
  saturation().querySelector('button:last-child').click();
  await until(() => saturation().querySelector('input').value === '1', 'saturation adjustment');
  button('Reset').click();
  await until(() => dimensions().join() === '32,24' && saturation().querySelector('input').value === '0', 'reset crop and saturation');
  button('Undo').click();
  await until(() => dimensions().join() === '24,24' && saturation().querySelector('input').value === '1', 'undo reset');
  button('Reset').click();
  await until(() => dimensions().join() === '32,24' && saturation().querySelector('input').value === '0', 'final reset');
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true }));
  await until(() => counter() === '3/3' && button('Undo').disabled && button('Redo').disabled, 'history cleared on photo change');
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', ctrlKey: true, bubbles: true, cancelable: true }));
  await until(() => counter() === '2/3' && button('Undo').disabled && button('Redo').disabled && dimensions().join() === '32,24', 'return to original photo');
  exposure().querySelector('button:last-child').click();
  await until(() => exposure().querySelector('input').value === '1', 'exposure +1');
  await until(() => counter() === '2/3', 'loaded photo strip');
  await checkEditorKeys('editor');
  await confirmSave();
  await checkEditorKeys('confirm dialog');
  button('Cancel').click();
  await until(() => !button('Cancel') && !save().disabled, 'editor after cancel');
  equal(exposure().querySelector('input').value, '1', 'cancel lost adjustment');
  const cancel = await stats();
  equal([cancel.uploads, cancel.writes, refreshes], [[], 0, 0], 'cancel wrote or refreshed');

  await confirmSave();
  button('OK').click();
  await until(() => alerts.length && save() && !save().disabled, 'upload error and retry button');
  equal(alerts.length, 1, 'error count');
  if (!alerts[0].includes('fixture upload failed')) throw new Error(alerts[0]);
  equal(exposure().querySelector('input').value, '1', 'failure lost adjustment');
  const failure = await stats();
  equal([failure.uploads, failure.writes, refreshes], [[12], 0, 0], 'failed upload');

  await confirmSave();
  button('OK').click();
  await until(() => title() === 'Photo 12' && !save(), 'current photo after publication');
  const success = await stats();
  equal([success.uploads, success.writes, refreshes], [[12, 12], 1, 1], 'retry published or refreshed more than once');
  equal(success.renders, Array.from({ length: 3 }, () => ({ id: 12, exposure: 1 })), 'save recipe or selected image changed');
  arrow('ArrowRight');
  await until(() => title() === 'Photo 13', 'viewer arrow after editor closes');
  return { cancelUploads: cancel.uploads.length, failedUploads: failure.uploads.length,
    published: success.writes, refreshes, renders: success.renders, viewerNext: title() };
};
