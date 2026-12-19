const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');

class TestFile { constructor(name) { this.name = name; } }
class TestFormData {
  constructor() { this.entries = []; }
  append(key, value) { this.entries.push([key, value instanceof TestFile ? value : String(value)]); }
  get(key) { return this.entries.find(entry => entry[0] === key)?.[1]; }
  getAll(key) { return this.entries.filter(entry => entry[0] === key).map(entry => entry[1]); }
}

function client() {
  const core = { uploadWithProgress: jest.fn(async () => ({ ok: true })), postJson: jest.fn(async () => ({ ok: true })) };
  const source = fs.readFileSync(path.join(__dirname, '../client/src/api/rolls.js'), 'utf8');
  const { code } = esbuild.transformSync(source, { format: 'cjs' });
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: name => {
    if (name !== './core') throw new Error(`Unexpected import ${name}`);
    return core;
  }, File: TestFile, FormData: TestFormData, JSON });
  return { api: module.exports, core };
}

test('mixed File and preuploads use multipart with structured fields encoded as JSON', async () => {
  const { api, core } = client();
  const file = new TestFile('scan.jpg');
  const preuploads = [{ tmpName: 'a.jpg', originalName: 'first.jpg' }];
  const onProgress = jest.fn();
  await api.createRollUnified({ fields: { title: 'Film', tmpFiles: preuploads, fileMetadata: [{ iso: 200 }], coverIndex: 1 }, files: [file], uploadType: 'negative', onProgress });
  expect(core.postJson).not.toHaveBeenCalled();
  const [url, form, callback] = core.uploadWithProgress.mock.calls[0];
  expect(url).toBe('/api/rolls');
  expect(JSON.parse(form.get('tmpFiles'))).toEqual(preuploads);
  expect(JSON.parse(form.get('fileMetadata'))).toEqual([{ iso: 200 }]);
  expect(form.getAll('files')).toEqual([file]);
  expect(form.get('uploadType')).toBe('negative');
  expect(form.get('isNegative')).toBe('true');
  expect(callback).toBe(onProgress);
});

test('preuploads passed in files are retained alongside File objects', async () => {
  const { api, core } = client();
  const file = new TestFile('new.jpg');
  const staged = [{ tmpName: 'old.jpg', originalName: 'old.jpg' }, 'legacy.tmp'];
  await api.createRollUnified({ files: [staged[0], file, staged[1]] });
  const form = core.uploadWithProgress.mock.calls[0][1];
  expect(JSON.parse(form.get('tmpFiles'))).toEqual(staged);
  expect(form.getAll('files')).toEqual([file]);
});

test('single-mode callers retain tmp JSON and direct multipart behavior', async () => {
  const { api, core } = client();
  const staged = [{ tmpName: 'old.jpg' }];
  await api.createRollUnified({ fields: { tmpFiles: staged, coverIndex: 2 }, isOriginal: true });
  expect(core.postJson).toHaveBeenCalledWith('/api/rolls', expect.objectContaining({ tmpFiles: staged, coverIndex: 2, isOriginal: true }));
  expect(core.uploadWithProgress).not.toHaveBeenCalled();
  const file = new TestFile('only.jpg');
  await api.createRollUnified({ fields: { title: 'Direct' }, files: [file] });
  const form = core.uploadWithProgress.mock.calls[0][1];
  expect(form.get('tmpFiles')).toBeUndefined();
  expect(form.getAll('files')).toEqual([file]);
});
test('empty fields.tmpFiles falls back to temporary references in files', async () => {
  const {api, core} = client();
  const staged = {tmpName:'legacy.jpg'};
  await api.createRollUnified({fields:{tmpFiles:[]}, files:[staged]});
  expect(core.postJson).toHaveBeenCalledWith('/api/rolls', expect.objectContaining({tmpFiles:[staged]}));
  const file = new TestFile('new.jpg');
  await api.createRollUnified({fields:{tmpFiles:[]}, files:[staged,file]});
  expect(JSON.parse(core.uploadWithProgress.mock.calls[0][1].get('tmpFiles'))).toEqual([staged]);
});

test('multipart errors include server message and detail', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../client/src/api/core.js'),'utf8');
  const {code} = esbuild.transformSync(source,{format:'cjs'});
  const module = {exports:{}};
  class XHR {
    constructor() { this.upload = {}; this.status=400; this.statusText='Bad Request'; this.responseText=JSON.stringify({error:'Invalid date',details:{field:'start_date'}}); }
    open() {} setRequestHeader() {} send() { this.onload(); }
  }
  vm.runInNewContext(code,{module,exports:module.exports,XMLHttpRequest:XHR,process:{env:{}},console,URL,URLSearchParams});
  await expect(module.exports.uploadWithProgress('/api/rolls',{})).rejects.toThrow('Invalid date');
  await expect(module.exports.uploadWithProgress('/api/rolls',{})).rejects.toThrow('start_date');
});
