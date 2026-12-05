const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { decodePng } = require('./png-decode.cjs');

const root = path.resolve(__dirname, '..');
const fixturesDir = path.join(root, 'tests', 'fixtures');
const artifactsDir = path.join(root, '.agentSpace', 'artifacts');
const baselinePath = path.join(artifactsDir, 'eval-baseline.json');
const reportPath = path.join(artifactsDir, 'eval-ciede2000.json');
const matchConfigurations = [
  { colorMatch: 'weighted-rgb', dithering: false },
  { colorMatch: 'weighted-rgb', dithering: true },
  { colorMatch: 'ciede2000', dithering: false },
  { colorMatch: 'ciede2000', dithering: true },
];
const fixedOptions = {
  maxColors: 24,
  backgroundMode: 'keep',
  backgroundColor: [255, 255, 255],
  tolerance: 32,
};

function compilePipeline(outDir) {
  const tsc = require.resolve('typescript/bin/tsc');
  // 只编译转换与质检所需模块，沿用项目已安装的 TypeScript。
  execFileSync(process.execPath, [tsc,
    '--module', 'commonjs', '--moduleResolution', 'node', '--target', 'ES2020',
    '--strict', '--skipLibCheck', '--lib', 'DOM,ES2020', '--rootDir', 'src',
    '--outDir', outDir, 'src/imageToBeads.ts', 'src/quality/patternQA.ts',
  ], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(outDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
}

function getParameterSets() {
  const sets = [];
  for (const width of [52, 104]) {
    for (const generationStyle of ['cartoon', 'realistic']) {
      for (const speckleReduction of [0, 2]) {
        sets.push({ width, generationStyle, speckleReduction });
      }
    }
  }
  return sets;
}

function evaluateFixture(fixture, parameterSets, imageDataToBeads, analyzePattern) {
  const decoded = decodePng(path.join(fixturesDir, fixture));
  const image = { width: decoded.width, height: decoded.height, data: new Uint8ClampedArray(decoded.data) };
  return parameterSets.map((parameters) => {
    const start = performance.now();
    const result = imageDataToBeads(image, { ...fixedOptions, ...parameters });
    const durationMs = performance.now() - start;
    const quality = analyzePattern(result.cells, result.width, result.height, fixedOptions.maxColors);
    return {
      fixture,
      ...parameters,
      height: result.height,
      colorsUsed: quality.colorCount.value,
      totalBeads: quality.totalBeads,
      isolatedBeads: quality.isolatedBeadRatio.cells.length,
      isolatedBeadRatio: quality.isolatedBeadRatio.value,
      floatingBeads: quality.floatingBeads.value,
      speckleRatio: quality.speckleRatio.value,
      emptyRatio: quality.emptyRatio.value,
      durationMs,
    };
  });
}

function baselineKey({ fixture, width, generationStyle, speckleReduction }) {
  return JSON.stringify([fixture, width, generationStyle, speckleReduction]);
}

function compareBaseline(result, baseline) {
  if (!baseline) return null;
  const baselineIsolatedBeads = Math.round(baseline.isolatedBeadRatio * baseline.totalBeads);
  return {
    colorsUsed: result.colorsUsed - baseline.colorsUsed,
    isolatedBeads: result.isolatedBeads - baselineIsolatedBeads,
    isolatedBeadRatio: result.isolatedBeadRatio - baseline.isolatedBeadRatio,
    floatingBeads: result.floatingBeads - baseline.floatingBeads,
  };
}

function summarizeFixture(fixture, results) {
  const summary = {
    样图: fixture,
    对照组数: 0,
    '色数合计变化': 0,
    '孤立豆数变化': 0,
    '悬浮豆数变化': 0,
  };
  for (const { baselineDelta } of results) {
    if (!baselineDelta) continue;
    summary.对照组数 += 1;
    summary.色数合计变化 += baselineDelta.colorsUsed;
    summary.孤立豆数变化 += baselineDelta.isolatedBeads;
    summary.悬浮豆数变化 += baselineDelta.floatingBeads;
  }
  return summary;
}

function printResults(groups) {
  for (const { colorMatch, dithering, results } of groups) {
    console.log(`\n${colorMatch}，抖动${dithering ? '开启' : '关闭'}，相对 P0 基线（按样图累加）`);
    const fixtures = new Map();
    for (const result of results) {
      const rows = fixtures.get(result.fixture) ?? [];
      rows.push(result);
      fixtures.set(result.fixture, rows);
    }
    console.table([...fixtures].map(([fixture, rows]) => summarizeFixture(fixture, rows)));
  }
}

function main() {
  const fixtures = readdirSync(fixturesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.png'))
    .map((entry) => entry.name)
    .sort();
  if (fixtures.length === 0) throw new Error('没有找到 PNG 样图，请先运行 node scripts/gen-fixtures.cjs。');

  const date = new Date().toISOString().slice(0, 10);
  const tempRoot = path.join(artifactsDir, date);
  mkdirSync(tempRoot, { recursive: true });
  const outDir = mkdtempSync(path.join(tempRoot, 'eval-'));
  try {
    compilePipeline(outDir);
    const { imageDataToBeads } = require(path.join(outDir, 'imageToBeads.js'));
    const { analyzePattern } = require(path.join(outDir, 'quality', 'patternQA.js'));
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    const baselineRows = new Map(baseline.results.map((result) => [baselineKey(result), result]));
    const parameterSets = getParameterSets();
    const groups = matchConfigurations.map((configuration) => {
      const parameters = parameterSets.map((set) => ({ ...set, ...configuration }));
      const results = fixtures.flatMap((fixture) => evaluateFixture(fixture, parameters, imageDataToBeads, analyzePattern));
      for (const result of results) {
        result.baselineDelta = compareBaseline(result, baselineRows.get(baselineKey(result)));
      }
      return { ...configuration, results };
    });
    const report = { schemaVersion: 1, fixedOptions, baseline: path.basename(baselinePath), groups };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    printResults(groups);
    const resultCount = groups.reduce((sum, group) => sum + group.results.length, 0);
    console.log(`已记录 ${resultCount} 组评估结果至 ${path.relative(root, reportPath)}。`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error('评估失败。', error);
  process.exitCode = 1;
}
