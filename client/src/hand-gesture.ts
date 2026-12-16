import { GestureRecognizer, type WasmFileset } from '@mediapipe/tasks-vision';
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import modelAssetPath from './assets/mediapipe/gesture_recognizer.task?url';
import { ApprovalGate } from './approval-gate.js';
import { classify, type Recognition } from './gesture-observation.js';

export type { Recognition };

interface Camera {
  recognizer: GestureRecognizer;
  video: HTMLVideoElement;
  stream: MediaStream;
}

/**
 * Watches the camera during a confirmation and reports a deliberate
 * thumbs-up for that confirmation.
 *
 * Classification uses MediaPipe's trained gesture recognizer, which tells a
 * thumbs-up apart from a fist, pointing or victory sign regardless of how the
 * hand is turned. When a recognition becomes an approval is decided by
 * ApprovalGate.
 */
export class HandGestureDetector {
  private camera: Camera | null = null;
  /** The initialization in progress; concurrent callers share it. */
  private initializing: Promise<void> | null = null;
  /** Bumped by dispose(), so an initialization still in progress is discarded. */
  private generation = 0;
  private onApprove: (() => void) | null = null;
  private cancelNextFrame: (() => void) | null = null;
  private lastVideoTime = -1;
  private readonly gate = new ApprovalGate();

  /** Called for every processed frame. */
  onRecognized?: (recognition: Recognition) => void;

  get ready(): boolean {
    return this.camera !== null;
  }

  /**
   * Loads the recognizer and opens the camera, as one step: either both are
   * ready afterwards, or neither is held (a refused camera permission leaves
   * nothing behind, and calling init again retries from the start).
   */
  init(): Promise<void> {
    if (this.camera) return Promise.resolve();
    this.initializing ??= this.acquire().finally(() => {
      this.initializing = null;
    });
    return this.initializing;
  }

  private async acquire(): Promise<void> {
    const generation = this.generation;
    let recognizer: GestureRecognizer | null = null;
    let stream: MediaStream | null = null;
    let video: HTMLVideoElement | null = null;
    try {
      // The Wasm runtime and the model are served from this application:
      // the runtime always matches the installed JS API, and no network
      // access beyond the server is needed.
      const vision: WasmFileset = { wasmLoaderPath, wasmBinaryPath };
      recognizer = await this.createRecognizer(vision);
      this.ensureCurrent(generation);

      stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240 } });
      this.ensureCurrent(generation);

      video = document.createElement('video');
      video.setAttribute('autoplay', '');
      video.setAttribute('playsinline', '');
      video.muted = true;
      video.style.display = 'none';
      document.body.appendChild(video);
      video.srcObject = stream;
      await video.play();
      this.ensureCurrent(generation);

      this.camera = { recognizer, video, stream };
    } catch (err) {
      stream?.getTracks().forEach((t) => t.stop());
      video?.remove();
      recognizer?.close();
      throw err;
    }
  }

  private ensureCurrent(generation: number): void {
    if (generation !== this.generation) throw new Error('Hand gesture detection was turned off');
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
   * Watches for one confirmation. `onApprove` is called at most once per
   * deliberate gesture, and only for this confirmation: a new call starts
   * over (the hand has to be seen lowered first) and replaces it, so
   * progress towards approving one command never carries over to the next.
   */
  start(onApprove: () => void): void {
    this.gate.reset();
    this.onApprove = onApprove;
    if (!this.camera || this.cancelNextFrame) return;
    this.scheduleNextFrame(this.camera);
  }

  stop(): void {
    this.onApprove = null;
    this.cancelNextFrame?.();
    this.cancelNextFrame = null;
  }

  dispose(): void {
    this.stop();
    this.generation++;
    const camera = this.camera;
    this.camera = null;
    if (camera) {
      camera.stream.getTracks().forEach((t) => t.stop());
      camera.video.remove();
      camera.recognizer.close();
    }
    this.lastVideoTime = -1;
  }

  /**
   * Recognizes each new camera frame once. requestVideoFrameCallback fires
   * per decoded frame; requestAnimationFrame fires per display refresh
   * (60-120 Hz), and for a camera stream video.currentTime advances on every
   * refresh, so it cannot tell a new frame from a repeated one.
   */
  private scheduleNextFrame(camera: Camera): void {
    const { video } = camera;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const id = video.requestVideoFrameCallback(() => this.detectFrame(camera));
      this.cancelNextFrame = () => video.cancelVideoFrameCallback(id);
    } else {
      const id = requestAnimationFrame(() => this.detectFrame(camera));
      this.cancelNextFrame = () => cancelAnimationFrame(id);
    }
  }

  private detectFrame(camera: Camera): void {
    if (this.camera !== camera || !this.onApprove) return;
    const { video, recognizer } = camera;

    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const now = performance.now();
      const recognition = classify(recognizer.recognizeForVideo(video, now));
      this.onRecognized?.(recognition);
      if (this.gate.observe(recognition.observation, now)) {
        const approve = this.onApprove;
        // One approval per confirmation; the next one calls start() again.
        this.stop();
        approve();
        return;
      }
    }

    this.scheduleNextFrame(camera);
  }
}
