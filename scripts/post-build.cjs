const fs = require('fs');
const path = require('path');

const root = process.cwd();
const dist = path.join(root, 'generated', 'dist');
const outSrc = path.join(dist, 'src');
const vendor = path.join(dist, 'vendor');

fs.mkdirSync(vendor, { recursive: true });
fs.copyFileSync(path.join(root, 'src', 'styles.css'), path.join(dist, 'styles.css'));
fs.copyFileSync(path.join(root, 'node_modules', 'react', 'umd', 'react.production.min.js'), path.join(vendor, 'react.production.min.js'));
fs.copyFileSync(path.join(root, 'node_modules', 'react-dom', 'umd', 'react-dom.production.min.js'), path.join(vendor, 'react-dom.production.min.js'));
fs.copyFileSync(path.join(root, 'node_modules', 'three', 'build', 'three.module.js'), path.join(vendor, 'three.module.js'));
fs.copyFileSync(path.join(root, 'node_modules', 'three', 'build', 'three.core.js'), path.join(vendor, 'three.core.js'));

const ortSource = path.join(root, 'node_modules', 'onnxruntime-web', 'dist');
const ortVendor = path.join(vendor, 'ort');
fs.mkdirSync(ortVendor, { recursive: true });
for (const name of fs.readdirSync(ortSource)) {
  if (name.endsWith('.wasm') || /^ort-wasm-.*\.mjs$/.test(name)) {
    fs.copyFileSync(path.join(ortSource, name), path.join(ortVendor, name));
  }
}
// 入口内嵌与 JSEP WASM 配套的加载代码。用 .js 别名兼容 preview 的 JavaScript MIME。
const ortEntry = path.join(ortSource, 'ort.all.bundle.min.mjs');
fs.copyFileSync(ortEntry, path.join(ortVendor, 'ort.all.bundle.min.mjs'));
fs.copyFileSync(ortEntry, path.join(ortVendor, 'ort.all.bundle.min.js'));

const modelSource = path.join(root, 'public', 'models', 'isnet.onnx');
if (fs.existsSync(modelSource)) {
  const modelDir = path.join(dist, 'models');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.copyFileSync(modelSource, path.join(modelDir, 'isnet.onnx'));
}
const manualDir = path.join(dist, 'tests', 'manual');
fs.mkdirSync(manualDir, { recursive: true });
fs.copyFileSync(path.join(root, 'tests', 'manual', 'bg-ai-test.html'), path.join(manualDir, 'bg-ai-test.html'));

for (const filePath of walk(outSrc)) {
  if (!filePath.endsWith('.js')) continue;
  let source = fs.readFileSync(filePath, 'utf8');
  source = source.replace(/from "(\.\/[^"]+)"|from '(\.\/[^']+)'/g, (match, doublePath, singlePath) => {
    const importPath = doublePath || singlePath;
    if (/\.(js|json|css)$/.test(importPath)) return match;
    const quote = doublePath ? '"' : "'";
    return `from ${quote}${importPath}.js${quote}`;
  });
  fs.writeFileSync(filePath, source);
}

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(filePath));
    else files.push(filePath);
  }
  return files;
}
