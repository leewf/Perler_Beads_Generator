const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const date = new Date().toISOString().slice(0, 10);
const tempRoot = path.join(root, '.agentSpace', 'artifacts', date);
mkdirSync(tempRoot, { recursive: true });
const outDir = mkdtempSync(path.join(tempRoot, 'test-ciede2000-'));

try {
  const tsc = require.resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc,
    '--module', 'commonjs', '--target', 'ES2020', '--strict', '--skipLibCheck',
    '--outDir', outDir, 'src/colorScience.ts',
  ], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(outDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  const { deltaE2000, rgbToLab } = require(path.join(outDir, 'colorScience.js'));
  const referenceBlue = [50, 0, -82.7485];
  const cases = [
    { name: 'Sharma 1', actual: deltaE2000([50, 2.6772, -79.7751], referenceBlue), expected: 2.0425 },
    { name: 'Sharma 2', actual: deltaE2000([50, 3.1571, -77.2803], referenceBlue), expected: 2.8615 },
    { name: 'Sharma 3', actual: deltaE2000([50, 2.8361, -74.02], referenceBlue), expected: 3.4412 },
    { name: 'Sharma 4', actual: deltaE2000([50, -1.3802, -84.2814], referenceBlue), expected: 1 },
    { name: 'Sharma 5', actual: deltaE2000([50, -1.1848, -84.8006], referenceBlue), expected: 1 },
    { name: 'Sharma 10（正对色相）', actual: deltaE2000([50, 2.49, -0.001], [50, -2.49, 0.001]), expected: 7.1792 },
    { name: 'Sharma 11（跨越半圈）', actual: deltaE2000([50, 2.49, -0.001], [50, -2.49, 0.0011]), expected: 7.2195 },
    { name: '同色差值', actual: deltaE2000(referenceBlue, referenceBlue), expected: 0, tolerance: 0 },
    // 规格给出的四位矩阵系数会使白色略偏离中性，允许 0.001 的误差。
    { name: '黑白差值', actual: deltaE2000(rgbToLab(0, 0, 0), rgbToLab(255, 255, 255)), expected: 100, tolerance: 0.001 },
  ];
  let passed = 0;
  for (const { name, actual, expected, tolerance = 0.0001 } of cases) {
    const ok = Math.abs(actual - expected) <= tolerance;
    if (ok) passed += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}  实际 ${actual.toFixed(7)}  预期 ${expected.toFixed(4)}  容差 ${tolerance}`);
  }
  console.log(`色差测试通过 ${passed}/${cases.length} 组。`);
  if (passed !== cases.length) process.exitCode = 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
