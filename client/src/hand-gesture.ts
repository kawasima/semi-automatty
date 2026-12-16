import { HandLandmarker, type WasmFileset } from '@mediapipe/tasks-vision';
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';

const DEBOUNCE_FRAMES = 5;
const COOLDOWN_MS = 2000;

export class HandGestureDetector {
  private handLandmarker: HandLandmarker | null = null;
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private running = false;
  private rafId = 0;
  private lastVideoTime = -1;
  private consecutiveThumbsUp = 0;
  private cooldownUntil = 0;

  onThumbsUp?: () => void;

  async init(): Promise<void> {
    if (this.handLandmarker) return;

    // Serve the Wasm bundled with the installed package so that the JS API
    // and the Wasm runtime are always the same version.
    const vision: WasmFileset = { wasmLoaderPath, wasmBinaryPath };

    this.handLandmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath:
          'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
      numHands: 1,
    });

    this.video = document.createElement('video');
    this.video.setAttribute('autoplay', '');
    this.video.setAttribute('playsinline', '');
    this.video.style.display = 'none';
    document.body.appendChild(this.video);

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 320, height: 240 },
    });
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  start(): void {
    if (this.running || !this.handLandmarker || !this.video) return;
    this.running = true;
    this.consecutiveThumbsUp = 0;
    this.detectLoop();
  }

  stop(): void {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.consecutiveThumbsUp = 0;
  }

  dispose(): void {
    this.stop();
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.video) {
      this.video.remove();
      this.video = null;
    }
    if (this.handLandmarker) {
      this.handLandmarker.close();
      this.handLandmarker = null;
    }
    this.lastVideoTime = -1;
  }

  private detectLoop(): void {
    if (!this.running) return;

    const video = this.video!;
    const landmarker = this.handLandmarker!;

    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const result = landmarker.detectForVideo(video, performance.now());

      if (result.landmarks.length > 0) {
        const landmarks = result.landmarks[0];
        if (this.isThumbsUp(landmarks)) {
          this.consecutiveThumbsUp++;
          if (this.consecutiveThumbsUp >= DEBOUNCE_FRAMES && performance.now() > this.cooldownUntil) {
            this.consecutiveThumbsUp = 0;
            this.cooldownUntil = performance.now() + COOLDOWN_MS;
            this.onThumbsUp?.();
          }
        } else {
          this.consecutiveThumbsUp = 0;
        }
      } else {
        this.consecutiveThumbsUp = 0;
      }
    }

    this.rafId = requestAnimationFrame(() => this.detectLoop());
  }

  private isThumbsUp(landmarks: { x: number; y: number; z: number }[]): boolean {
    // Thumb extended upward: TIP(4) is above MCP(2) in y
    const thumbUp = landmarks[4].y < landmarks[2].y;

    // Other fingers curled: TIP below PIP
    const indexCurled = landmarks[8].y > landmarks[6].y;
    const middleCurled = landmarks[12].y > landmarks[10].y;
    const ringCurled = landmarks[16].y > landmarks[14].y;
    const pinkyCurled = landmarks[20].y > landmarks[18].y;

    return thumbUp && indexCurled && middleCurled && ringCurled && pinkyCurled;
  }
}
