#!/usr/bin/env node
// Optional production build. Source index.html stays usable; publish .cache/client-build/index.html last.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build, transform } from 'esbuild';
import { parse } from 'acorn';
import { rollup } from 'rollup';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.cache/client-build');
// A deployment points to its own revision, even after the branch advances.
const revision = process.env.SP_SOURCE_REV;
if (revision && !/^[0-9a-f]{40}$/.test(revision)) throw new Error('SP_SOURCE_REV requires a full commit SHA');
const pinSource = text => revision ? text.replaceAll(
  'https://github.com/ArkStrongholdRL/Stronghold-Protocol/tree/deploy/huawei',
  'https://github.com/ArkStrongholdRL/Stronghold-Protocol/tree/' + revision,
) : text;
const sourceIndex = process.argv[2] || path.join(root, 'public/index.html');
await fs.rm(out, { recursive: true, force: true });
await fs.mkdir(path.join(out, 'assets'), { recursive: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const browserPath = abs => {
  const rel = path.relative(root, abs).split(path.sep).join('/');
  return '/' + rel.replace(/^(?:public\/|server\/(?=sim\/))/, '');
};
let nativeUrl = null;
let rehearsalUrl = '/js/battle/rehearsalWorker.js';
const browserPlugin = () => ({ name: 'browser-module-contracts', setup(b) {
  b.onResolve({ filter: /nativeSim\.js$/ }, args => {
    if (nativeUrl && path.resolve(args.resolveDir, args.path) === path.join(root, 'public/js/battle/nativeSim.js')) return { path: nativeUrl, external: true };
  });
  b.onResolve({ filter: /^\/sim\// }, args => nativeUrl
    ? { path: args.path, external: true }
    : { path: path.join(root, 'server', args.path) });
  b.onResolve({ filter: /^(?:preact(?:\/hooks)?|htm)$/ }, args => ({
    path: { preact: '/vendor/preact.module.js', 'preact/hooks': '/vendor/hooks.module.js', htm: '/vendor/htm.module.js' }[args.path],
    external: true,
  }));
  b.onResolve({ filter: /\/vendor\// }, args => {
    const local = path.resolve(args.resolveDir, args.path);
    if (local.startsWith(path.join(root, 'public/vendor') + path.sep)) {
      return { path: browserPath(local), external: true };
    }
  });
  b.onResolve({ filter: /^\// }, args => ({ path: args.path, external: true }));
  b.onResolve({ filter: /data\.js$/ }, args => {
    if (path.resolve(args.resolveDir, args.path) === path.join(root, 'server/data.js')) {
      return { path: 'browser-data', namespace: 'browser-data' };
    }
  });
  b.onLoad({ filter: /.*/, namespace: 'browser-data' }, () => ({
    contents: `import { getSimData } from './server/sim/simdata.js';
      export function getData() { return getSimData() || {}; } export function resetData() {}`,
    loader: 'js', resolveDir: root,
  }));
  b.onLoad({ filter: /\.js$/ }, async args => {
    if (args.path === path.join(root, 'server/sim/nodeData.js')) throw new Error('Node-only simulation loader entered browser build');
    let original = await fs.readFile(args.path, 'utf8');
    if (args.path === path.join(root, 'public/js/screens/title.js')) original = pinSource(original);
    if (args.path === path.join(root, 'server/sim/simdata.js')) {
      const branch = parse(original, { ecmaVersion: 'latest', sourceType: 'module' }).body.find(n =>
        n.type === 'IfStatement' && n.test.type === 'Identifier' && n.test.name === 'IS_NODE');
      if (!branch || branch.alternate) throw new Error('Cannot identify Node-only simulation initializer');
      original = original.slice(0, branch.start) + original.slice(branch.end);
    }
    const guardedImports = {
      'server/sim/content/index.js': ['./kits/index.js', './tokens.js', './devices.js', './enemies.js', './bosses.js',
        './bonds.js', './garrisons.js', './items.js', './bands.js', './choices.js'],
      'server/sim/content/bonds.js': ['./bonds/core.js', './bonds/addon.js', './support/meta.js'],
      'server/sim/content/bands.js': ['./bands/battle.js', './bands/meta.js'],
    }[path.relative(root, args.path).split(path.sep).join('/')];
    if (guardedImports) {
      const declared = [...original.matchAll(/\b(?:safeImport|load)\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
      const domains = parse(original, { ecmaVersion: 'latest', sourceType: 'module' }).body
        .filter(n => n.type === 'VariableDeclaration').flatMap(n => n.declarations).find(n => n.id.name === 'DOMAIN_NAMES');
      if (domains) declared.push(...domains.init.elements.map(n => `./${n.value}.js`));
      if (JSON.stringify([...new Set(declared)].sort()) !== JSON.stringify([...guardedImports].sort())) {
        throw new Error('Guarded content registry changed; update browser build mapping');
      }
      // Preserve guarded loading while making its finite module registry visible to the bundler.
      if (original.split('import(path)').length !== 2) throw new Error('Guarded content loader changed');
      const dispatch = '{' + guardedImports.map(p => `${JSON.stringify(p)}: () => import(${JSON.stringify(p)})`).join(',') + '}';
      original = original.replace('import(path)', `(${dispatch})[path]()`);
    }
    if (args.path === path.join(root, 'public/js/battle/rehearsal.js')) {
      original = original.replace("'/js/battle/rehearsalWorker.js'", JSON.stringify(rehearsalUrl));
    }
    // Hash-pinned plugin runtimes and sandbox Worker keep their source endpoints and CSP.
    const contents = original.replace(/import\.meta\.url|\(import\.meta\)\.url/g,
      `new URL(${JSON.stringify(browserPath(args.path))}, globalThis.location.href).href`);
    return { contents, loader: 'js', resolveDir: path.dirname(args.path) };
  });
} });
const common = {
  absWorkingDir: root, bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
  minify: true, metafile: true, write: false, legalComments: 'eof', plugins: [browserPlugin()],
};
// Collapse the engine's dynamic operator registry into one lazy asset rather than hundreds of chunks.
const native = await build({ ...common, entryPoints: ['public/js/battle/nativeSim.js'], outfile: path.join(out, 'native.js') });
const nativeExternals = Object.values(native.metafile.outputs).flatMap(o => o.imports.filter(i => i.external).map(i => i.path));
if (nativeExternals.length) throw new Error("Built-in simulation has external modules: " + nativeExternals.join(", "));
const nativeName = `simulation-${hash(native.outputFiles[0].contents)}.js`;
await fs.writeFile(path.join(out, 'assets', nativeName), native.outputFiles[0].contents);
nativeUrl = `/build/assets/${nativeName}?v=${hash(native.outputFiles[0].contents)}`;
// Page and rehearsal Worker share the HTTP asset, with independent state in each realm.
const rehearsal = await build({ ...common, entryPoints: ['public/js/battle/rehearsalWorker.js'],
  outfile: path.join(out, 'rehearsal-worker.js') });
const rehearsalName = `rehearsal-worker-${hash(rehearsal.outputFiles[0].contents)}.js`;
await fs.writeFile(path.join(out, 'assets', rehearsalName), rehearsal.outputFiles[0].contents);
rehearsalUrl = `/build/assets/${rehearsalName}?v=${hash(rehearsal.outputFiles[0].contents)}`;
const result = await build({
  ...common, entryPoints: { main: 'public/js/main.js' },
  outdir: path.join(out, 'assets'), entryNames: '[name]-[hash]', chunkNames: 'chunk-[hash]',
  splitting: true,
});
// The existing static server already gives ?v= URLs immutable caching. Include it
// in every generated chunk reference; do not change cache policy for source JS/JSON.
if (!result.metafile.inputs['public/js/battle/simLoader.js']?.imports.some(i => i.external && i.path === nativeUrl)) {
  throw new Error('The page must use the native engine bundle');
}
const entry = Object.entries(result.metafile.outputs).find(([, v]) => v.entryPoint === 'public/js/main.js');
if (!entry) throw new Error('Missing client entry');

// Coalesce the eager import graph without pulling in lazy screens. Rollup keeps shared exports
// in the same module instance for both the shell and dynamically imported screens.
const emitted = new Map(result.outputFiles.map(file => [file.path, file.text]));
function staticGraph(entry) {
  const modules = new Set();
  function visit(rel) {
    const abs = path.resolve(root, rel);
    if (modules.has(abs)) return;
    modules.add(abs);
    for (const item of result.metafile.outputs[rel].imports) {
      if (!item.external && item.kind === 'import-statement') visit(item.path);
    }
  }
  if (entry) visit(entry[0]);
  return modules;
}
const eager = staticGraph(entry);
const lobby = staticGraph(Object.entries(result.metafile.outputs).find(([, v]) => v.entryPoint === 'public/js/screens/lobby.js'));
const entryPath = path.resolve(root, entry[0]);
const bundle = await rollup({
  input: { main: entryPath },
  plugins: [{
    name: 'esbuild-output',
    resolveId(source, importer) {
      const id = importer && source.startsWith('.') ? path.resolve(path.dirname(importer), source) : source;
      if (emitted.has(id)) return id;
      if (source.startsWith('/')) return { id: source, external: true };
      return null;
    },
    load: id => emitted.get(id),
  }],
});
let output;
try {
  ({ output } = await bundle.generate({
    format: 'es',
    compact: true,
    hashCharacters: 'hex',
    entryFileNames: '[name]-[hash].js',
    chunkFileNames: 'chunk-[hash].js',
    onlyExplicitManualChunks: true,
    manualChunks(id) {
      if (eager.has(id)) return 'shell';
      if (lobby.has(id)) return 'lobby';
      return undefined;
    },
  }));
} finally {
  await bundle.close();
}
const builtEntry = output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
if (!builtEntry) throw new Error('Missing consolidated client entry');
const main = builtEntry.fileName;
const chunkNames = new Set(output.map(file => file.fileName));
const versionedJs = name => name + '?v=' + (name.match(/-([0-9a-f]+)\.js$/)?.[1] || hash(name));
const urlFor = name => '/build/assets/' + versionedJs(name);
for (const file of output) {
  if (file.type !== 'chunk') continue;
  const code = file.code.replace(/(["'])\.\/((?:chunk|main)-[a-f0-9]+\.js)\1/g, (_, q, name) => q + './' + versionedJs(name) + q);
  await fs.writeFile(path.join(out, 'assets', file.fileName), code);
}
let html = pinSource(await fs.readFile(sourceIndex, 'utf8'));
const about = await fs.readFile(path.join(root, 'public/about.html'), 'utf8');
await fs.writeFile(path.join(out, 'about.html'), pinSource(about));
for (const file of ['LICENSE', 'NOTICE.md', 'THIRD-PARTY-NOTICES.md']) {
  await fs.copyFile(path.join(root, file), path.join(out, file.replace(/\.md$/, '') + '.txt'));
}
const cssPaths = [...html.matchAll(/<link rel="stylesheet" href="(\/css\/[^"?]+)"\s*\/>/g)].map(m => m[1]);
if (!cssPaths.length || !html.includes('src="/js/main.js"')) {
  throw new Error('Use the unbundled client index as the build input');
}
const css = (await Promise.all(cssPaths.map(p => fs.readFile(path.join(root, 'public', p), 'utf8')))).join('\n');
const compiledCss = (await transform(css, { loader: 'css', minify: true, target: 'es2022' })).code;
const cssName = `styles-${hash(compiledCss)}.css`;
await fs.writeFile(path.join(out, 'assets', cssName), compiledCss);
html = html.replace(/<link rel="stylesheet" href="\/css\/[^"?]+"\s*\/>/g, '');
html = html.replace(/<link rel="modulepreload" href="\/js\/main\.js"\s*\/>/g, '');
html = html.replace('src="/js/main.js"', `src="${urlFor(main)}"`);
const chunks = builtEntry.imports.filter(name => chunkNames.has(name));
html = html.replace('</head>', `<link rel="stylesheet" href="/build/assets/${cssName}?v=${hash(compiledCss)}" />\n`
  + [main, ...chunks].map(n => `<link rel="modulepreload" href="${urlFor(n)}" />`).join('\n') + '\n</head>');
await fs.writeFile(path.join(out, 'index.html'), html);
await fs.writeFile(path.join(out, 'metafile.json'), JSON.stringify({ ...result.metafile,
  simulation: native.metafile, rehearsal: rehearsal.metafile }, null, 2));
console.log(JSON.stringify({ output: out, main, css: cssName, chunks: output.length, simulation: nativeName, simulationBytes: native.outputFiles[0].contents.length, rehearsal: rehearsalName, rehearsalBytes: rehearsal.outputFiles[0].contents.length,
  inputModules: Object.keys(result.metafile.inputs).length,
  jsBytes: output.reduce((n, f) => n + (f.type === 'chunk' ? Buffer.byteLength(f.code) : 0), 0), cssFilesCombined: cssPaths.length }, null, 2));
