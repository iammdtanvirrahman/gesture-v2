// main.js - এর Event Listeners সেকশনে overlay listener সরিয়ে এটি ব্যবহার করুন:

// Global Audio Unlock on First Touch/Click Anywhere
const unlockAudio = () => {
  synth.ensureContext();
  if (synth.ctx && synth.ctx.state === "suspended") {
    synth.ctx.resume();
  }
  window.removeEventListener("click", unlockAudio);
  window.removeEventListener("touchstart", unlockAudio);
};

window.addEventListener("click", unlockAudio);
window.addEventListener("touchstart", unlockAudio);

helpButton.addEventListener("click", () => helpModal.classList.remove("hidden"));
closeHelp.addEventListener("click", () => helpModal.classList.add("hidden"));
