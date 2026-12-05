const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { encodePng } = require('./png-decode.cjs');

const size = 512;
const fixturesDir = path.resolve(__dirname, '../tests/fixtures');

function paint(data, colorAt) {
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const color = colorAt(x, y);
      if (!color) continue;
      const offset = (y * size + x) * 4;
      data[offset] = color[0];
      data[offset + 1] = color[1];
      data[offset + 2] = color[2];
      data[offset + 3] = 255;
    }
  }
}

function solid(color) {
  const data = Buffer.alloc(size * size * 4);
  paint(data, () => color);
  return data;
}

function ellipse(data, cx, cy, rx, ry, color) {
  paint(data, (x, y) => {
    const distance = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
    return distance <= 1 ? color : null;
  });
}

function insidePolygon(x, y, vertices) {
  let inside = false;
  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i, i += 1) {
    const [ax, ay] = vertices[i];
    const [bx, by] = vertices[j];
    if ((ay > y) === (by > y)) continue;
    const edgeX = ax + ((bx - ax) * (y - ay)) / (by - ay);
    if (x < edgeX) inside = !inside;
  }
  return inside;
}

function polygon(data, vertices, color) {
  paint(data, (x, y) => insidePolygon(x, y, vertices) ? color : null);
}

function portrait() {
  const data = solid([132, 177, 174]);
  const hair = [53, 38, 42];
  const eye = [54, 41, 46];
  ellipse(data, 256, 236, 148, 185, hair);
  ellipse(data, 256, 520, 200, 125, [75, 93, 139]);
  ellipse(data, 256, 385, 54, 65, [203, 140, 113]);
  ellipse(data, 148, 264, 28, 38, [216, 152, 126]);
  ellipse(data, 364, 264, 28, 38, [216, 152, 126]);
  ellipse(data, 256, 242, 113, 144, [225, 160, 132]);
  ellipse(data, 246, 232, 96, 123, [241, 181, 149]);
  polygon(data, [[122, 216], [141, 132], [191, 76], [289, 68], [358, 111], [390, 217], [323, 161], [270, 142], [187, 200]], hair);
  ellipse(data, 204, 239, 29, 5, [98, 56, 49]);
  ellipse(data, 304, 239, 29, 5, [98, 56, 49]);
  ellipse(data, 205, 260, 25, 10, [253, 232, 217]);
  ellipse(data, 302, 260, 25, 10, [253, 232, 217]);
  ellipse(data, 207, 259, 11, 10, eye);
  ellipse(data, 300, 259, 11, 10, eye);
  polygon(data, [[260, 259], [249, 304], [272, 304]], [208, 143, 118]);
  ellipse(data, 256, 333, 30, 7, [149, 75, 78]);
  return data;
}

function anime() {
  const data = solid([101, 221, 239]);
  const ink = [15, 17, 26];
  const orange = [253, 111, 34];
  ellipse(data, 256, 419, 161, 52, [46, 159, 214]);
  polygon(data, [[88, 247], [119, 65], [237, 158], [282, 158], [402, 65], [426, 264]], ink);
  polygon(data, [[104, 239], [130, 89], [232, 173], [287, 173], [392, 89], [409, 248]], orange);
  polygon(data, [[133, 188], [142, 116], [200, 170]], [255, 58, 130]);
  polygon(data, [[317, 169], [380, 116], [390, 198]], [255, 58, 130]);
  ellipse(data, 256, 273, 182, 128, ink);
  ellipse(data, 256, 273, 169, 115, orange);
  ellipse(data, 256, 323, 123, 56, [255, 225, 91]);
  ellipse(data, 185, 258, 22, 31, ink);
  ellipse(data, 327, 258, 22, 31, ink);
  ellipse(data, 178, 248, 7, 9, [255, 255, 255]);
  ellipse(data, 320, 248, 7, 9, [255, 255, 255]);
  polygon(data, [[236, 296], [276, 296], [256, 317]], ink);
  polygon(data, [[165, 321], [107, 309], [108, 316], [165, 329]], ink);
  polygon(data, [[349, 321], [406, 309], [405, 316], [349, 329]], ink);
  return data;
}

function logo() {
  const data = solid([255, 255, 255]);
  polygon(data, [[256, 46], [450, 158], [450, 354], [256, 466], [62, 354], [62, 158]], [26, 54, 91]);
  polygon(data, [[98, 313], [199, 160], [275, 266], [325, 210], [414, 313], [414, 331], [256, 422], [98, 331]], [24, 191, 168]);
  ellipse(data, 312, 150, 39, 39, [251, 166, 33]);
  return data;
}

function byte(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function complexBackground() {
  const data = Buffer.alloc(size * size * 4);
  // 渐变叠加方向不同的平滑色带，使边框无法由单一背景色代表。
  paint(data, (x, y) => {
    const u = x / (size - 1);
    const v = y / (size - 1);
    const wave = Math.sin(u * 15 + Math.cos(v * 12) * 2);
    const ripple = Math.cos(v * 21 - u * 11);
    return [
      byte(25 + 135 * v + 46 * wave),
      byte(65 + 138 * u + 40 * ripple),
      byte(183 - 126 * u + 65 * (1 - v) + 32 * wave - 24 * ripple),
    ];
  });
  ellipse(data, 256, 256, 118, 118, [225, 32, 54]);
  return data;
}

const fixtures = {
  'portrait.png': portrait,
  'anime.png': anime,
  'logo.png': logo,
  'complex-bg.png': complexBackground,
};

mkdirSync(fixturesDir, { recursive: true });
for (const [name, draw] of Object.entries(fixtures)) {
  const png = encodePng(size, size, draw());
  writeFileSync(path.join(fixturesDir, name), png);
  console.log(`已生成 ${name}（${size} × ${size}，${png.length} 字节）`);
}
