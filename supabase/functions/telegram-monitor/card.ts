import { Buffer } from "node:buffer";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { font } from "./font.ts";

export type Card = {
  label: string;
  source: "HTTPS" | "PUSH";
  stamp: string;
  tehran: boolean;
  stale: boolean;
  threshold: number;
  values: { name: "CPU" | "RAM" | "DISK"; value: number }[];
};

const width = 1000;
const height = 560;
const stride = width + 1; // PNG filter byte, then one palette index per pixel.
const bg = 0x0b1220;
const tile = 0x151f32;
const white = 0xf1f6ff;
const muted = 0x9cadc6;
const orange = 0xffae56;
const mint = 0x48e1b5;
const track = 0x293950;
const tones = { CPU: mint, RAM: 0x9f94ff, DISK: 0x53c1fc };
const labels = { CPU: "پردازنده", RAM: "حافظه", DISK: "دیسک" };

// Each palette ramp has 16 anti-aliasing levels against a fixed background.
const colors: number[] = [];
function ramp(to: number, from = bg) {
  const offset = colors.length / 3;
  for (let i = 0; i < 16; i++) {
    for (const shift of [16, 8, 0]) {
      const a = (from >> shift) & 255;
      const b = (to >> shift) & 255;
      colors.push(Math.round(a + (b - a) * i / 15));
    }
  }
  return offset;
}
const surface = ramp(tile);
const heading = ramp(white);
const detail = ramp(muted);
const accent = ramp(mint);
const warning = ramp(orange);
const numeral = ramp(white, tile);
const caption = ramp(muted, tile);
const base = ramp(track, tile);
const hot = ramp(orange, tile);
const inks = {
  CPU: ramp(tones.CPU, tile),
  RAM: ramp(tones.RAM, tile),
  DISK: ramp(tones.DISK, tile),
};

function chunk(tag: string, data: Uint8Array) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length, 0);
  block.write(tag, 4);
  block.set(data, 8);
  // The hosted Edge runtime may return a signed CRC. PNG requires uint32.
  block.writeUInt32BE(crc32(block.subarray(4, -4)) >>> 0, block.length - 4);
  return block;
}
const dimensions = Buffer.alloc(13);
dimensions.writeUInt32BE(width, 0);
dimensions.writeUInt32BE(height, 4);
dimensions.set([8, 3], 8);
const header = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", dimensions),
  chunk("PLTE", new Uint8Array(colors)),
]);
const end = chunk("IEND", new Uint8Array());

type Glyph = { advance: number; top: number; mask: Uint8Array };
function loadFont() {
  const raw: [string, number, number, string][] = JSON.parse(
    inflateSync(Buffer.from(font, "base64")).toString(),
  );
  const glyphs = new Map<string, Glyph>();
  for (const [key, advance, top, encoded] of raw) {
    glyphs.set(key, { advance, top, mask: Buffer.from(encoded, "base64") });
  }
  return glyphs;
}

// Reuse only geometry and font metrics. Each report has its own pixel buffer.
function buildDial() {
  const offsets: number[] = [];
  const coverage: number[] = [];
  const levels: number[] = [];
  for (let y = -122; y <= 122; y++) {
    for (let x = -122; x <= 122; x++) {
      const radius = Math.sqrt(x * x + y * y);
      if (radius < 103 || radius > 121) continue;
      const angle = (Math.atan2(y, x) * 180 / Math.PI + 225 + 360) % 360;
      if (angle > 270) continue;
      offsets.push(y * stride + x);
      coverage.push(Math.round(15 * Math.min(1, radius - 103, 121 - radius)));
      levels.push(angle / 2.7);
    }
  }
  return {
    offsets: Int32Array.from(offsets),
    coverage: Uint8Array.from(coverage),
    levels: Float32Array.from(levels),
  };
}
let assets: {
  glyphs: ReturnType<typeof loadFont>;
  dial: ReturnType<typeof buildDial>;
} | undefined;

export function renderCard(card: Card) {
  assets ??= { glyphs: loadFont(), dial: buildDial() };
  const { glyphs, dial } = assets;
  const pixels = Buffer.alloc(stride * height);
  const position = (x: number, y: number) => y * stride + x + 1;

  function box(
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    ink: number,
  ) {
    for (let row = 0; row < h; row++) {
      const dy = Math.max(0, r - Math.min(row, h - 1 - row) - 0.5);
      const inset = Math.round(r - Math.sqrt(r * r - dy * dy));
      const start = position(x, y + row);
      pixels.fill(ink + 15, start + inset, start + w - inset);
    }
  }

  function text(
    style: string,
    value: string,
    x: number,
    y: number,
    ink: number,
    align = "left",
    limit = width,
  ) {
    const units = style === "fa" || style === "tag" ? [value] : [...value];
    const run: Glyph[] = [];
    let length = 0;
    for (const ch of units) {
      const glyph = glyphs.get(style + ch) ?? glyphs.get("name_")!;
      if (length + glyph.advance > limit) break;
      run.push(glyph);
      length += glyph.advance;
    }
    if (align === "right") x -= length;
    if (align === "center") x -= Math.round(length / 2);
    for (const { advance, mask, top } of run) {
      let row = position(x - 5, y + top);
      for (let i = 0; i < mask.length; row += stride) {
        for (let col = 0; col < advance + 10; col++, i++) {
          if (mask[i]) pixels[row + col] = ink + mask[i];
        }
      }
      x += advance;
    }
    return length;
  }

  function gauge(cx: number, cy: number, value: number, ink: number) {
    const center = position(cx, cy);
    for (let i = 0; i < dial.offsets.length; i++) {
      const level = dial.levels[i];
      const line = Math.abs(level - card.threshold) < 0.32;
      const color = line ? numeral : level < value ? ink : base;
      pixels[center + dial.offsets[i]] = color + dial.coverage[i];
    }
    const number = value.toFixed(1);
    const size = text("num", number, cx - 12, cy + 10, numeral, "center");
    text("small", "%", cx - 8 + Math.round(size / 2), cy + 9, caption);
  }

  const high = card.values.some((m) => m.value >= card.threshold);
  const state = card.stale || high ? warning : accent;
  for (const [i, h] of [22, 44, 32].entries()) {
    box(38 + 15 * i, 64 - h / 2, 10, h, 5, accent);
  }
  text("name", card.label, 98, 78, heading, "left", 615);
  text(
    "fa",
    card.stale ? "گزارش قدیمی" : high ? "مصرف بالا" : "آخرین گزارش",
    920,
    74,
    state,
    "right",
  );
  box(937, 56, 17, 17, 8, state);

  const n = card.values.length;
  const w = Math.floor((width - 72 - 18 * (n - 1)) / n);
  card.values.forEach(({ name, value }, i) => {
    const x = 36 + i * (w + 18);
    const cx = x + Math.floor(w / 2);
    const ink = value >= card.threshold ? hot : inks[name];
    box(x, 122, w, 342, 26, surface);
    text("tag", name, cx, 170, ink, "center");
    gauge(cx, 322, value, ink);
    text("fa", labels[name], cx, 427, caption, "center");
  });
  const dateWidth = text("small", card.stamp, 38, 525, detail);
  text("tag", card.tehran ? "TEHRAN" : "UTC", 56 + dateWidth, 525, detail);
  text("tag", card.source, 603, 525, detail, "center");
  text("small", card.threshold + "%", 812, 525, heading, "right");
  text("fa", "حد مصرف", 962, 525, detail, "right");
  return Buffer.concat([
    header,
    chunk("IDAT", deflateSync(pixels, { level: 1 })),
    end,
  ]);
}
