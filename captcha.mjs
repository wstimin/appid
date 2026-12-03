import { randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const digits = [
  '01110/10001/10011/10101/11001/10001/01110',
  '00100/01100/00100/00100/00100/00100/01110',
  '01110/10001/00001/00010/00100/01000/11111',
  '11110/00001/00001/01110/00001/00001/11110',
  '00010/00110/01010/10010/11111/00010/00010',
  '11111/10000/10000/11110/00001/00001/11110',
  '01110/10000/10000/11110/10001/10001/01110',
  '11111/00001/00010/00100/01000/01000/01000',
  '01110/10001/10001/01110/10001/10001/01110',
  '01110/10001/10001/01111/00001/00001/01110'
].map(glyph => glyph.split('/'));
const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function chunk(type, bytes) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length); data.copy(result, 4); result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

export function createCaptcha(answer = String(randomInt(10000)).padStart(4, '0'), palette = 'couple') {
  if (!/^\d{4}$/.test(answer)) throw new Error('Captcha requires four digits');
  const width = 220, height = 76, pixels = Buffer.alloc(width * height * 3);
  const blue = palette === 'premium';
  const background = blue ? [237, 242, 255] : [249, 230, 229];
  const noise = blue ? [174, 192, 225] : [217, 176, 181];
  for (let i = 0; i < pixels.length; i += 3) { pixels[i] = background[0]; pixels[i + 1] = background[1]; pixels[i + 2] = background[2]; }
  const pixel = (x, y, color) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const offset = (y * width + x) * 3;
    pixels[offset] = color[0]; pixels[offset + 1] = color[1]; pixels[offset + 2] = color[2];
  };
  for (let line = 0; line < 5; line++) {
    const start = randomInt(height), end = randomInt(height);
    for (let x = 0; x < width; x++) pixel(x, start + (end - start) * x / width, noise);
  }
  [...answer].forEach((digit, index) => {
    const angle = (randomInt(21) - 10) / 80, cos = Math.cos(angle), sin = Math.sin(angle);
    const startX = 26 + index * 45, startY = 18 + randomInt(7) - 3;
    const color = blue ? [randomInt(35, 60), randomInt(65, 90), randomInt(130, 160)] : [randomInt(125, 150), randomInt(57, 77), randomInt(79, 100)];
    digits[Number(digit)].forEach((row, y) => [...row].forEach((bit, x) => {
      if (bit === '0') return;
      for (let dy = 0; dy < 5; dy++) for (let dx = 0; dx < 5; dx++) {
        const px = x * 5 + dx - 12, py = y * 5 + dy - 17;
        pixel(startX + px * cos - py * sin + 12, startY + px * sin + py * cos + 17, color);
      }
    }));
  });
  for (let dot = 0; dot < 100; dot++) pixel(randomInt(width), randomInt(height), noise);
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) pixels.copy(rows, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  return { answer, image: `data:image/png;base64,${png.toString('base64')}` };
}
