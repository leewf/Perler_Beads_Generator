const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { decodePng } = require('./png-decode.cjs');

const runFile = promisify(execFile);
const root = path.resolve(__dirname, '..');
const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const output = path.join(root, '.agentSpace', 'artifacts', date, `agent-flow-${randomUUID()}`);
const serverToken = randomUUID();
const includeBoards = process.argv.includes('--boards');
const profile = {
  formats: includeBoards ? ['png', 'json', 'report', 'board-pdf'] : ['png', 'json', 'report'],
  transparentBackground: true,
  showColorCodes: true,
  showGuideLines: true,
};

async function writeRequest(name, body) {
  const file = path.join(output, `${name}.json`);
  await fs.writeFile(file, JSON.stringify(body));
  return file;
}

async function startService() {
  const child = spawn(process.execPath, ['scripts/agent-pattern-server.cjs'], {
    cwd: root,
    env: { ...process.env, BEADS_HOST: '127.0.0.1', BEADS_PORT: '0', BEADS_DATA_DIR: path.join(output, 'data'), BEADS_API_TOKEN: serverToken, BEADS_REVIEW_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { diagnostics += text; });
  try {
    const base = await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error('服务未报告监听地址')), 15000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`服务退出 (${code})：${diagnostics}`)); });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const address = stdout.match(/http:\/\/127\.0\.0\.1:[1-9]\d*/);
        if (address) { clearTimeout(timer); resolve(address[0]); }
      });
    });
    return { child, base };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const { child, base } = await startService();
  const cli = async (...args) => {
    const result = await runFile(process.execPath, ['scripts/beads-cli.cjs', ...args], {
      cwd: root,
      env: { ...process.env, BEADS_API_URL: base, BEADS_API_TOKEN: serverToken },
      timeout: 90000,
    });
    return JSON.parse(result.stdout);
  };
  try {
    const optionsFile = await writeRequest('options', {
      width: 52, maxColors: 24, pixelate: 'pixeloe',
      backgroundRemoval: process.argv.includes('--ai') ? 'ai' : 'edge-fill',
      boardSettings: { boardWidth: 29, boardHeight: 29 },
    });
    const profileFile = await writeRequest('profile', profile);
    const generateArgs = ['generate', 'docs/realistic-source.jpg', '--options', optionsFile, '--profile', profileFile, '--idempotency-key', 'portrait-v1'];
    const { id } = await cli(...generateArgs);
    assert.ok(id);
    assert.equal((await cli(...generateArgs)).id, id, '相同幂等键应返回同一任务');
    let state;
    for (let poll = 0; poll < 90; poll += 1) {
      state = await cli('status', id);
      if (state.status === 'ready') break;
      assert.notEqual(state.status, 'failed', JSON.stringify(state.error));
      await delay(500);
    }
    assert.equal(state.status, 'ready');
    assert.ok(state.previews.length >= 3);
    if (includeBoards) assert.ok(state.previews.some(({ filename }) => filename === 'board-preview-01.png'));
    await cli('download', await writeRequest('initial-previews', state.previews), '--out', path.join(output, 'initial'));
    const initialRequest = await writeRequest('initial-export', { revisionId: state.revisionId, exportProfile: profile });
    await assert.rejects(cli('export', id, initialRequest), (error) => JSON.parse(error.stderr).error.code === 'REVIEW_REQUIRED');
    const initialReview = await writeRequest('initial-review', {
      revisionId: state.revisionId, exportProfile: profile, verdict: 'pass',
      findings: ['集成测试模拟原版审查，验证该记录不会放行编辑后的新版本。'],
    });
    await cli('review', id, initialReview);

    const edit = await writeRequest('edit', {
      baseRevision: state.revisionId,
      layerId: state.activeLayerId,
      operations: [{ type: 'set_cells', cells: [{ x: 25, y: 18, colorId: 'mard-g14' }] }],
      constraints: { maxChangedCells: 1 },
    });
    const preview = await cli('preview-edit', id, edit);
    assert.deepEqual(preview.changes.map(({ x, y, after }) => ({ x, y, after })), [{ x: 25, y: 18, after: 'mard-g14' }]);
    await cli('download', await writeRequest('edit-previews', preview.previews), '--out', path.join(output, 'edited'));
    const { revisionId } = await cli('apply-edit', id, preview.previewId);
    assert.notEqual(revisionId, state.revisionId);
    const editedRequest = await writeRequest('edited-export', { revisionId, exportProfile: profile });
    await assert.rejects(cli('export', id, editedRequest), (error) => JSON.parse(error.stderr).error.code === 'REVIEW_REQUIRED');
    const review = await writeRequest('review', {
      revisionId, exportProfile: profile, verdict: 'pass', findings: ['集成测试模拟人工提交的审查信号，仅验证放行规则。'],
    });
    await cli('review', id, review);
    const wrongProfile = await writeRequest('wrong-profile', { revisionId, exportProfile: { ...profile, transparentBackground: false } });
    await assert.rejects(cli('export', id, wrongProfile), (error) => JSON.parse(error.stderr).error.code === 'EXPORT_PROFILE_MISMATCH');
    const exported = await cli('export', id, editedRequest);
    const saved = await cli('download', await writeRequest('exports', exported), '--out', path.join(output, 'final'));
    assert.equal(saved.files.length, includeBoards ? 4 : 3);
    const find = (name) => saved.files.find((file) => file.filename === name).path;
    const png = decodePng(find('pattern.png'));
    assert.ok(png.width > 1000 && png.height > 1000, '图纸应以独立高清尺寸导出');
    assert.equal(png.data[3], 0, '透明导出保留空白边缘');
    assert.ok(png.data.some((value, index) => index % 4 === 3 && value === 255), '有效图纸内容仍为不透明');
    const project = JSON.parse(await fs.readFile(find('project.json'), 'utf8'));
    assert.equal(project.width, 52);
    assert.equal(project.cells[18 * project.width + 25], 'mard-g14');
    const report = JSON.parse(await fs.readFile(find('quality-report.json'), 'utf8'));
    assert.equal(report.revisionId, revisionId);
    assert.equal(report.quality.passed, true);
    const exportedMetrics = report.quality.metrics;
    for (const [value, cells] of [['fringe_count', 'fringe_cells'], ['jaggy_rate', 'jaggy_cells'], ['double_rate', 'double_cells']]) {
      assert.equal(typeof state.quality.metrics[value], 'number');
      assert.ok(Array.isArray(state.quality.metrics[cells]));
      assert.equal(typeof exportedMetrics[value], 'number');
      assert.ok(Array.isArray(exportedMetrics[cells]));
      assert.ok(exportedMetrics[cells].length <= 50);
    }
    assert.deepEqual(report.quality.metrics, preview.quality.after.metrics);
    if (includeBoards) {
      const pdf = await fs.readFile(find('pattern-boards.pdf'));
      assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
      const boards = report.artifactChecks['pattern-boards.pdf'];
      assert.equal(boards.coveredCells, project.width * project.height);
      assert.equal(boards.tiles.length, 4);
    }
    console.log(`Agent 真实图片全流程通过，验证文件保存在 ${output}`);
  } finally {
    child.kill();
  }
}

main().catch((error) => {
  console.error(error.stderr || error.stack);
  process.exitCode = 1;
});