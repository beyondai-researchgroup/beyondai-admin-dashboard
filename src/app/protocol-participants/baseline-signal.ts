// The sound the participant hears between the activities of the instrument setup. It has to stay the same as `beep(800, 350)` in the review
// app (code-review-ai, frontend/src/app/features/baseline/baseline.component.ts): 800 Hz sine, 350 ms, gain 0.25.
const FREQUENCY_HZ = 800;
const DURATION_MS = 350;
const GAIN = 0.25;

let audio: AudioContext | null = null;

/** Plays the signal on this computer. Must be called from a click, as browsers require for sound. Returns false when there is no audio. */
export async function playBaselineSignal(): Promise<boolean> {
  try {
    audio ??= new AudioContext();
    await audio.resume();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = FREQUENCY_HZ;
    gain.gain.value = GAIN;
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + DURATION_MS / 1000);
    return true;
  } catch {
    return false;
  }
}
