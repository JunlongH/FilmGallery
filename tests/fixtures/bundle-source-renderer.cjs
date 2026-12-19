const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');
const client = path.resolve(__dirname, '../../client');

async function bundle(origin, entry, external = []) {
  // Mirror Vite's ?worker&inline and ?url&inline handling for the real decoder.
  const assets = { name: 'worker-assets', setup(build) {
    build.onResolve({ filter: /\?url&inline$/ }, args => {
      const name = args.path.split('?')[0];
      return { path: require.resolve(name, { paths: [args.resolveDir] }), namespace: 'binary' };
    });
    build.onLoad({ filter: /.*/, namespace: 'binary' }, args => ({ contents: fs.readFileSync(args.path), loader: 'dataurl' }));
  } };
  const shared = { write: false, bundle: true, format: 'iife', minify: true, logLevel: 'error', external: ['module', ...external],
    nodePaths: [path.join(client, 'node_modules')], loader: { '.js': 'jsx', '.css': 'empty' } };
  return (await esbuild.build({ ...shared,
    stdin: { contents: entry, loader: 'jsx', resolveDir: client },
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.REACT_APP_API_BASE': JSON.stringify(origin) },
    plugins: [{ name: 'inline-worker', setup(build) {
      build.onResolve({ filter: /\?worker&inline$/ }, args => ({
        path: require.resolve(args.path.split('?')[0], { paths: [args.resolveDir] }), namespace: 'inline'
      }));
      build.onLoad({ filter: /.*/, namespace: 'inline' }, async args => {
        const worker = await esbuild.build({ ...shared, entryPoints: [args.path], plugins: [assets] });
        return { contents: `const url = URL.createObjectURL(new Blob([${JSON.stringify(worker.outputFiles[0].text)}], {type:'text/javascript'})); export default function InlineWorker(){return new Worker(url)}` };
      });
    } }],
  })).outputFiles[0].text;
}

module.exports = { bundle };
