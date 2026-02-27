export class TTS {
  private synth = window.speechSynthesis;
  private _enabled = true;
  private lang: string;
  onSpeakStart?: () => void;
  onSpeakEnd?: () => void;

  constructor(lang = 'ja-JP') {
    this.lang = lang;
  }

  speak(text: string): void {
    if (!this._enabled || !this.synth) return;
    this.synth.cancel();
    // Chrome/Safari bug: speak() right after cancel() is silently ignored.
    // A short delay ensures the utterance is actually queued.
    setTimeout(() => {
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

  toggle(): boolean {
    this._enabled = !this._enabled;
    if (!this._enabled) {
      this.synth?.cancel();
      this.onSpeakEnd?.();
    }
    return this._enabled;
  }

  get enabled(): boolean {
    return this._enabled;
  }
}
