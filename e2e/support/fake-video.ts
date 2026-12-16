import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { chromium } from '@playwright/test';

// Chromium can replace the camera with a Y4M file
// (--use-file-for-fake-video-capture), which it plays in a loop. These videos
// are built from MediaPipe's gesture test images so the full pipeline —
// camera, gesture recognizer, approval gate, confirm — runs on real hands.

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, '..', 'fixtures', 'gestures');
export const VIDEO_DIR = path.join(here, '..', '.generated');

const WIDTH = 320;
const HEIGHT = 240;
const FPS = 10;
/** Wall colour of the test images; a frame of it contains no hand. */
const BACKGROUND = '#c8c6c3';

type Shape = 'none' | 'thumb_up' | 'fist' | 'victory' | 'pointing_up';
type Segment = [Shape, seconds: number];

export const GESTURE_VIDEOS = {
  /** Hand lowered, then a thumbs-up: one deliberate approval per loop. */
  thumbCycle: [['none', 1.5], ['thumb_up', 2.5]],
  /** A thumbs-up that never goes away. */
  thumbHeld: [['thumb_up', 0.1]],
  /** Every non-approving shape, each after a lowered hand. */
  otherShapes: [['none', 1], ['fist', 2], ['none', 1], ['victory', 2], ['none', 1], ['pointing_up', 2]],
  /**
   * One approval, then the thumb stays up. The thumb segment is long enough
   * that, after the approval, many frames are recognized before the loop.
   * The video is already playing when the hand is enabled, so the first
   * approval may wait for most of one loop: keep the loop short.
   */
  thumbLong: [['none', 1.5], ['thumb_up', 8]],
} satisfies Record<string, Segment[]>;

export type GestureVideo = keyof typeof GESTURE_VIDEOS;

export function videoPath(name: GestureVideo): string {
  return path.join(VIDEO_DIR, `${name}.y4m`);
}

/** Renders each shape into one I420 frame, using the browser's decoder. */
async function renderFrames(shapes: Shape[]): Promise<Map<Shape, Buffer>> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const frames = new Map<Shape, Buffer>();
    for (const shape of shapes) {
      const dataUrl =
        shape === 'none'
          ? null
          : `data:image/jpeg;base64,${fs.readFileSync(path.join(FIXTURES, `${shape}.jpg`)).toString('base64')}`;
      const base64 = await page.evaluate(
        async ({ dataUrl, width, height, background }) => {
          const canvas = new OffscreenCanvas(width, height);
          const ctx = canvas.getContext('2d')!;
          ctx.fillStyle = background;
          ctx.fillRect(0, 0, width, height);
          if (dataUrl) {
            const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
            const scale = Math.min(width / bitmap.width, height / bitmap.height);
            const w = bitmap.width * scale;
            const h = bitmap.height * scale;
            ctx.drawImage(bitmap, (width - w) / 2, (height - h) / 2, w, h);
          }
          const rgba = ctx.getImageData(0, 0, width, height).data;
          // RGB -> I420 (BT.601, limited range)
          const ySize = width * height;
          const out = new Uint8Array(ySize * 1.5);
          for (let i = 0; i < ySize; i++) {
            const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
            out[i] = Math.round(16 + 0.257 * r + 0.504 * g + 0.098 * b);
          }
          const cw = width / 2;
          for (let y = 0; y < height / 2; y++) {
            for (let x = 0; x < cw; x++) {
              let r = 0, g = 0, b = 0;
              for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
                const p = ((y * 2 + dy) * width + (x * 2 + dx)) * 4;
                r += rgba[p]; g += rgba[p + 1]; b += rgba[p + 2];
              }
              r /= 4; g /= 4; b /= 4;
              out[ySize + y * cw + x] = Math.round(128 - 0.148 * r - 0.291 * g + 0.439 * b);
              out[ySize + ySize / 4 + y * cw + x] = Math.round(128 + 0.439 * r - 0.368 * g - 0.071 * b);
            }
          }
          let binary = '';
          for (let i = 0; i < out.length; i += 0x8000) {
            binary += String.fromCharCode(...out.subarray(i, i + 0x8000));
          }
          return btoa(binary);
        },
        { dataUrl, width: WIDTH, height: HEIGHT, background: BACKGROUND },
      );
      frames.set(shape, Buffer.from(base64, 'base64'));
    }
    return frames;
  } finally {
    await browser.close();
  }
}

export async function generateGestureVideos(): Promise<void> {
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  const shapes = [...new Set(Object.values(GESTURE_VIDEOS).flat().map(([shape]) => shape))];
  const frames = await renderFrames(shapes);
  for (const [name, segments] of Object.entries(GESTURE_VIDEOS) as [GestureVideo, Segment[]][]) {
    const parts: Buffer[] = [Buffer.from(`YUV4MPEG2 W${WIDTH} H${HEIGHT} F${FPS}:1 Ip A1:1 C420jpeg\n`)];
    for (const [shape, seconds] of segments) {
      const count = Math.max(1, Math.round(seconds * FPS));
      for (let i = 0; i < count; i++) parts.push(Buffer.from('FRAME\n'), frames.get(shape)!);
    }
    fs.writeFileSync(videoPath(name), Buffer.concat(parts));
  }
}
