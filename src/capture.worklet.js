// The audio thread never connects microphone samples to the loudspeaker.
// Average over exact input time intervals (also handles a 44.1 kHz device).
class MapMicrophone extends AudioWorkletProcessor {
  constructor({ processorOptions: { rate } }) {
    super();
    this.ratio = sampleRate / rate;
    this.width = this.ratio;
    this.sum = 0;
    this.count = 0;
    this.length = rate / 25;
    this.frame = new Int16Array(this.length);
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      let available = 1;
      while (available > 1e-8) {
        const step = Math.min(available, this.width);
        this.sum += channel[i] * step;
        this.width -= step;
        available -= step;
        if (this.width < 1e-8) {
          this.frame[this.count++] = Math.round(Math.max(-1, Math.min(1, this.sum / this.ratio)) * 32767);
          this.width = this.ratio;
          this.sum = 0;
          if (this.count === this.length) {
            this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
            this.frame = new Int16Array(this.length);
            this.count = 0;
          }
        }
      }
    }
    return true;
  }
}
registerProcessor('map-microphone', MapMicrophone);
