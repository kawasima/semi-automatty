import { GestureRecognizer, type WasmFileset } from '@mediapipe/tasks-vision';
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import modelAssetPath from './assets/mediapipe/gesture_recognizer.task?url';
import { ApprovalGate } from './approval-gate.js';

/** Gesture category (MediaPipe canned gestures) that approves a command. */
const APPROVE_GESTURE = 'Thumb_Up';
/** Minimum classifier score for the approve gesture to count as present. */
const MIN_SCORE = 0.6;

/**
 * Watches the camera and calls `onThumbsUp` when the user deliberately shows
 * a thumbs-up for the command currently awaiting confirmation.
 *
 * Classification uses MediaPipe's trained gesture recognizer, which tells a
 * thumbs-up apart from a fist, pointing or victory sign regardless of how the
 * hand is turned. When a recognition becomes an approval is decided by
 * ApprovalGate.
 */
export class HandGestureDetector {
  private recognizer: GestureRecognizer | null = null;
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private running = false;
  private cancelNextFrame: (() => void) | null = null;
  private lastVideoTime = -1;
  private readonly gate = new ApprovalGate();

  onThumbsUp?: () => void;
  /** Called for every processed frame with the top gesture, if any. */
  onRecognized?: (gesture: { category: string; score: number } | null) => void;

  async init(): Promise<void> {
    if (this.recognizer) return;

    // The Wasm runtime and the model are served from this application:
    // the runtime always matches the installed JS API, and no network access
    // beyond the server is needed.
    const vision: WasmFileset = { wasmLoaderPath, wasmBinaryPath };
    this.recognizer = await this.createRecognizer(vision);

    this.video = document.createElement('video');
    this.video.setAttribute('autoplay', '');
    this.video.setAttribute('playsinline', '');
    this.video.muted = true;
    this.video.style.display = 'none';
    document.body.appendChild(this.video);

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 320, height: 240 },
    });
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  private createRecognizer(vision: WasmFileset): Promise<GestureRecognizer> {
    // The CPU delegate (XNNPACK) is used on purpose. Measured in Chromium:
    // with a hardware GPU (Apple M3 Max) both delegates take ~18 ms a frame,
    // but the GPU delegate needs ~5 s to start (shader compilation) against
    // ~0.5 s. Where WebGL is software-rendered (no GPU, VMs, remote desktop,
    // blocklisted drivers) the GPU delegate does not fail: it runs on
    // SwiftShader at 50-130 ms a frame, against ~18 ms on the CPU.
    return GestureRecognizer.createFromOptions(vision, {
      baseOptions: { modelAssetPath, delegate: 'CPU' },
      runningMode: 'VIDEO',
      numHands: 1,
    });
  }

  /**
   * Begins a new confirmation. Must be called for every command shown, even
   * when detection is already running (e.g. after a skip the next command
   * follows without a stop): progress towards approving the previous command
   * must never carry over.
   */
  start(): void {
    this.gate.reset();
    if (this.running || !this.recognizer || !this.video) return;
    this.running = true;
    this.scheduleNextFrame();
  }

  stop(): void {
    this.running = false;
    this.cancelNextFrame?.();
    this.cancelNextFrame = null;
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
    if (this.recognizer) {
      this.recognizer.close();
      this.recognizer = null;
    }
    this.lastVideoTime = -1;
  }

  /**
   * Recognizes each new camera frame once. requestVideoFrameCallback fires
   * per decoded frame; requestAnimationFrame fires per display refresh
   * (60-120 Hz), and for a camera stream video.currentTime advances on every
   * refresh, so it cannot tell a new frame from a repeated one.
   */
  private scheduleNextFrame(): void {
    const video = this.video!;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const id = video.requestVideoFrameCallback(() => this.detectFrame());
      this.cancelNextFrame = () => video.cancelVideoFrameCallback(id);
    } else {
      const id = requestAnimationFrame(() => this.detectFrame());
      this.cancelNextFrame = () => cancelAnimationFrame(id);
    }
  }

  private detectFrame(): void {
    if (!this.running) return;

    const video = this.video!;
    const recognizer = this.recognizer!;

    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const now = performance.now();
      const result = recognizer.recognizeForVideo(video, now);
      const top = result.gestures[0]?.[0];
      this.onRecognized?.(top ? { category: top.categoryName, score: top.score } : null);
      const present = top?.categoryName === APPROVE_GESTURE && top.score >= MIN_SCORE;
      if (this.gate.observe(present, now)) {
        this.onThumbsUp?.();
      }
    }

    this.scheduleNextFrame();
  }
}
