module.exports = async function exerciseWhiteBalance(cpu) {
  const frame = () => document.querySelector('canvas');
  const wait = () => new Promise(resolve => requestAnimationFrame(resolve));
  const button = name => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === name);
  const group = name => [...document.querySelectorAll('.control-group')].find(el => el.querySelector('label')?.textContent === name);
  const values = () => ['TEMPERATURE', 'TINT'].map(name => Number(group(name).querySelector('span').textContent));
  const until = async (test, label) => {
    for (let i = 0; i < 600; i++) {
      if (test()) return;
      await wait();
    }
    throw Error(label);
  };
  if (cpu) {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (name, ...args) {
      return /webgl/.test(name) ? null : get.call(this, name, ...args);
    };
  }
  let paints = 0;
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    const result = draw.apply(this, args);
    if (this.canvas === frame()) paints++;
    return result;
  };
  await until(() => button('Film Lab'), 'viewer');
  button('Film Lab').click();
  await until(() => paints && frame()?.width === 1200 && button('AUTO WB'), 'initial film lab preview');
  async function set(name, value) {
    const input = group(name).querySelector('input');
    if (Number(group(name).querySelector('span').textContent) === value) return;
    const before = paints;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await until(() => paints > before, name);
  }
  async function apply(manual, pointX = .65) {
    const previous = values().join();
    const before = paints;
    if (manual) {
      const pick = button('AUTO WB').previousElementSibling;
      pick.click();
      await until(() => pick.textContent.trim() === 'PICKING...', 'WB picker armed');
      const rect = frame().getBoundingClientRect();
      frame().dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.x + rect.width * pointX, clientY: rect.y + rect.height * .4 }));
      await until(() => pick.textContent.trim() === 'PICK (MANUAL)', 'WB picker sampled');
    } else button('AUTO WB').click();
    await wait();
    if (values().join() !== previous) await until(() => paints > before, 'updated WB preview');
    return values();
  }
  const result = {};
  for (const manual of [false, true]) {
    await set('CONTRAST', 0);
    await set('SATURATION', 0);
    await set('TEMPERATURE', 0);
    await set('TINT', 0);
    const reference = await apply(manual);
    if (manual) {
      const canvas = frame();
      const rect = canvas.getBoundingClientRect();
      const x = Math.floor((Math.floor(rect.x + rect.width * .65) - rect.x) * canvas.width / rect.width);
      const y = Math.floor((Math.floor(rect.y + rect.height * .4) - rect.y) * canvas.height / rect.height);
      result.pickedRGB = [...canvas.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3);
    }
    await set('TEMPERATURE', 0);
    await set('TINT', 0);
    await set('CONTRAST', 40);
    const contrast = [await apply(manual), await apply(manual)];
    await set('TEMPERATURE', 0);
    await set('TINT', 0);
    await set('SATURATION', -100);
    const monochrome = await apply(manual);
    result[manual ? 'manual' : 'auto'] = { reference, contrast, monochrome };
  }
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true }));
  await until(() => frame()?.width === 600 && document.querySelector('[title="展开照片列表"] span')?.textContent === '2/2', 'clipped color chart');
  await set('TEMPERATURE', 38);
  await set('TINT', -22);
  result.black = await apply(true, .15);
  result.white = await apply(true, .5);
  result.gray = await apply(true, .85);
  return result;
};
