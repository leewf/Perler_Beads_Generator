// 先运行 npm run build，再运行 node scripts/smoke-export.cjs。
const assert = require('node:assert/strict');

const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z',
  'base64',
);
const options = { exportBounds: 'canvas', showColorCodes: true, showGuideLines: true };
const project = { width: 3, height: 2, name: '导出测试', activeBrand: 'MARD', cells: ['mard-a1', null, '未知色号', null, null, null] };

async function checkPdf(blob, pageCount, a4 = true) {
  assert.equal(blob.type, 'application/pdf');
  const pdf = Buffer.from(await blob.arrayBuffer()).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4\n'));
  const tail = /startxref\n(\d+)\n%%EOF$/.exec(pdf);
  assert.ok(tail, '缺少 startxref');
  const xref = pdf.slice(Number(tail[1])).split('\n');
  const objectCount = 3 + pageCount * 3;
  assert.deepEqual(xref.slice(0, 3), ['xref', `0 ${objectCount}`, '0000000000 65535 f ']);
  assert.equal(xref[objectCount + 2], 'trailer');
  assert.equal(xref[objectCount + 3], `<< /Size ${objectCount} /Root 1 0 R >>`);

  const objects = [null];
  for (let id = 1; id < objectCount; id += 1) {
    const entry = /^(\d{10}) 00000 n $/.exec(xref[id + 2]);
    assert.ok(entry, `对象 ${id} 缺少有效 xref 项`);
    const object = pdf.slice(Number(entry[1]));
    assert.ok(object.startsWith(`${id} 0 obj\n`), `对象 ${id} 的字节偏移有误`);
    objects.push(object.slice(0, object.indexOf('\nendobj\n')));
  }
  assert.match(objects[1], /\/Type \/Catalog \/Pages 2 0 R/);
  const kids = Array.from({ length: pageCount }, (_, index) => `${3 + 3 * index} 0 R`);
  assert.ok(objects[2].includes(`/Kids [${kids.join(' ')}] /Count ${pageCount} `));
  for (let index = 0; index < pageCount; index += 1) {
    const id = 3 + 3 * index;
    assert.match(objects[id], /\/Type \/Page \/Parent 2 0 R/);
    if (a4) assert.ok(objects[id].includes('/MediaBox [0 0 595.28 841.89]'));
    assert.ok(objects[id].includes(`/Im0 ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R`));
    assert.match(objects[id + 1], /\/DCTDecode/);
    assert.ok(objects[id + 1].includes(`\nstream\n${jpeg.toString('latin1')}\nendstream`));
    assert.match(objects[id + 2], /\/Im0 Do/);
  }
}

function checkSvg(renderPrintSVG) {
  const title = '项目 <甲> & "乙" \'丙\'';
  const author = '作者 <丁> & "戊"';
  const svgOptions = { ...options, projectName: title, authorName: author };
  const svg = renderPrintSVG(project, { ...svgOptions, transparentBackground: true });
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="188" height="286" viewBox="0 0 188 286"/);
  assert.ok(svg.endsWith('</svg>'));
  assert.ok(svg.includes('font-family="Arial, \'Microsoft YaHei\', sans-serif"'));
  assert.ok(svg.includes('项目 &lt;甲&gt; &amp; &quot;乙&quot; &apos;丙&apos;'));
  assert.ok(svg.includes('作者 &lt;丁&gt; &amp; &quot;戊&quot;'));
  assert.doesNotMatch(svg, /[&](?!amp;|lt;|gt;|quot;|apos;)|<甲>|<丁>/);
  assert.match(svg, /<rect x="58" y="112" width="24" height="24" fill="#[\da-fA-F]{6}"/);
  assert.doesNotMatch(svg, /<rect x="(?:82|106)" y="112"/);
  assert.ok(svg.includes('fill-opacity="0.85"'));
  assert.ok(svg.includes('stroke-dasharray="3 4"'));
  assert.match(svg, /text-anchor="middle"[^>]*>A1<\/text>/);

  const opaque = renderPrintSVG(project, svgOptions);
  assert.ok(opaque.includes('<rect x="0" y="0" width="188" height="286" fill="#ffffff"/>'));
  assert.ok(opaque.includes('<rect x="82" y="112" width="24" height="24" fill="#ffffff"/>'));
  const checker = renderPrintSVG(project, { ...svgOptions, transparentBackground: true, emptyCellStyle: 'checker' });
  assert.match(checker, /<pattern id="empty-cell"[^>]*>.*<path d="[^"]+" fill="url\(#empty-cell\)"\/>/);
  assert.doesNotMatch(checker, /<rect x="82" y="112"/);
  const withoutCodes = renderPrintSVG(project, { ...svgOptions, showColorCodes: false });
  assert.doesNotMatch(withoutCodes, /<text x="70" y="124\.4"[^>]*>A1<\/text>/);

  const warnings = [];
  const warn = console.warn;
  try {
    console.warn = (message) => warnings.push(message);
    const wide = renderPrintSVG({ ...project, width: 151 }, svgOptions);
    assert.ok(wide.endsWith('</svg>'));
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = warn;
  }
}

// 记录绘制和下载调用，像素透明度与 JPEG 解码另在真实浏览器和 PDF 阅读器验收。
function useFakeDom() {
  const downloads = [];
  const canvases = [];
  global.document = {
    createElement(tag) {
      if (tag === 'a') return { click() { downloads.push(this.download); } };
      assert.equal(tag, 'canvas');
      const operations = [];
      const pages = [];
      const context = {
        fillRect(...rect) { operations.push({ fill: this.fillStyle, rect }); },
        fillText(text) { operations.push({ text }); },
        scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, setLineDash() {},
        quadraticCurveTo() {}, stroke() {}, strokeRect() {}, fill() {},
      };
      const canvas = {
        getContext: () => context,
        toDataURL(type) {
          assert.equal(type, 'image/jpeg');
          pages.push(operations.splice(0));
          return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
        },
        pages,
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  const blobs = [];
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return 'blob:smoke-test';
  };
  URL.revokeObjectURL = () => {};
  return { downloads, canvases, blobs };
}

async function checkDownloads(api) {
  const { downloads, canvases, blobs } = useFakeDom();
  const svgOptions = { ...options, projectName: '导出测试' };
  api.downloadPrintSvg(project, svgOptions);
  assert.equal(downloads.at(-1), '导出测试.svg');
  assert.match(blobs.at(-1).type, /^image\/svg\+xml/);

  api.downloadPrintPdf(project, { ...svgOptions, transparentBackground: true, emptyCellStyle: 'checker' });
  assert.equal(downloads.at(-1), '导出测试.pdf');
  assert.equal(canvases.at(-1).pages[0][0].fill, '#ffffff');
  await checkPdf(blobs.at(-1), 1, false);

  const size = 104;
  const grid = { ...project, width: size, height: size, cells: Array(size * size).fill(null), boardSettings: null };
  grid.cells[28 * size + 30] = 'mard-a1';
  api.downloadBoardPdf(grid, { ...options, exportBounds: 'pattern' });
  await checkPdf(blobs.at(-1), 16);
  assert.equal(downloads.at(-1), '导出测试-A4.pdf');
  const canvas = canvases.at(-1);
  assert.equal(canvas.width, 2480);
  assert.equal(canvas.height, 3508);
  const overlap = (page) => page.filter((operation) => operation.fill === 'rgba(107,114,128,0.35)');
  assert.ok(canvas.pages[0].some(({ text }) => text === '1行1列/共16板　全局列 1–29，行 1–29'));
  assert.ok(canvas.pages[0].some(({ text }) => text === 'A1'));
  assert.ok(canvas.pages[15].some(({ text }) => text === '4行4列/共16板　全局列 88–104，行 88–104'));
  assert.equal(overlap(canvas.pages[0]).length, 2);
  assert.equal(overlap(canvas.pages[3]).length, 1);
  assert.equal(overlap(canvas.pages[12]).length, 1);
  assert.equal(overlap(canvas.pages[15]).length, 0);

  api.downloadBoardPdf({ ...project, boardSettings: { boardWidth: 2, boardHeight: 1 } }, { ...options, showColorCodes: false });
  await checkPdf(blobs.at(-1), 4);
  assert.ok(canvases.at(-1).pages.flat().every(({ text }) => text !== 'A1'));
}

async function main() {
  const api = await import('../generated/dist/src/exporters.js');
  checkSvg(api.renderPrintSVG);
  const image = { jpegBytes: jpeg, width: 1, height: 1 };
  await checkPdf(api.createMultiPagePdf([image, image]), 2);
  await checkDownloads(api);
  console.log('导出冒烟通过：SVG 转义与布局、PDF 页树与 xref、A4 分板坐标与重叠区。');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
