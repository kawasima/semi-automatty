export class TTS {
  private synth = window.speechSynthesis;
  private _enabled = true;
  private lang: string;
  /** The utterance about to start; see speak(). */
  private pending: ReturnType<typeof setTimeout> | null = null;
  onSpeakStart?: () => void;
  onSpeakEnd?: () => void;

  constructor(lang = 'ja-JP') {
    this.lang = lang;
  }

  /** Speaks `text`, replacing whatever was being said or about to be. */
  speak(text: string): void {
    if (!this._enabled || !this.synth) return;
    this.stop();
    // Chrome/Safari bug: speak() right after cancel() is silently ignored.
    // A short delay ensures the utterance is actually queued.
    this.pending = setTimeout(() => {
      this.pending = null;
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = this.lang;
      utterance.pitch = 1.5;
      utterance.rate = 1.1;
      utterance.onstart = () => this.onSpeakStart?.();
      utterance.onend = () => this.onSpeakEnd?.();
      utterance.onerror = () => this.onSpeakEnd?.();
      this.synth.speak(utterance);
    }, 100);
  }

  /** Stops speaking, including an utterance that has not started yet. */
  stop(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.synth?.cancel();
    this.onSpeakEnd?.();
  }

  toggle(): boolean {
    this._enabled = !this._enabled;
    if (!this._enabled) this.stop();
    return this._enabled;
  }

  get enabled(): boolean {
    return this._enabled;
  }
}
