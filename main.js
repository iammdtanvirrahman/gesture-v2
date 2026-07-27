import { HandLandmarker, FilesetResolver } from "@mediapipe/tasks-vision";
import { inject } from "@vercel/analytics";

inject();

// DOM References
const videoEl = document.getElementById("webcam");
const canvasEl = document.getElementById("overlay");
const ctx = canvasEl.getContext("2d");

const chordDisplayEl = document.getElementById("chordDisplay");
const volumeBarEls = Array.from(document.querySelectorAll(".vol-bar"));
const qualityDisplayEl = document.getElementById("qualityDisplay");
const statusBadgeEl = document.getElementById("statusBadge");
const distortionDisplayEl = document.getElementById("distortionDisplay");

const helpButton = document.getElementById("helpButton");
const helpModal = document.getElementById("helpModal");
const closeHelp = document.getElementById("closeHelp");

const keySelectEl = document.getElementById("keySelect");
const toneSelectEl = document.getElementById("toneSelect");

// Finger Index Mapping
const FINGERS = {
  index:  { pip: 6, tip: 8 },
  middle: { pip: 10, tip: 12 },
  ring:   { pip: 14, tip: 16 },
  pinky:  { pip: 18, tip: 20 },
};

function isFingerExtended(landmarks, name) {
  const { pip, tip } = FINGERS[name];
  return landmarks[tip].y < landmarks[pip].y;
}

function isThumbExtended(landmarks, handedness) {
  const thumbTip = landmarks[4];
  const thumbIp = landmarks[3];
  return handedness === "Right" ? thumbTip.x > thumbIp.x : thumbTip.x < thumbIp.x;
}

function getChordQuality(landmarks) {
  const wrist = landmarks[0];
  const middleMcp = landmarks[9];
  return middleMcp.x > wrist.x ? "minor" : "major";
}

function classifyChord(landmarks, handedness) {
  const thumb = isThumbExtended(landmarks, handedness);
  const index = isFingerExtended(landmarks, "index");
  const middle = isFingerExtended(landmarks, "middle");
  const ring = isFingerExtended(landmarks, "ring");
  const pinky = isFingerExtended(landmarks, "pinky");

  const quality = getChordQuality(landmarks);

  if (index && pinky && !middle && !ring && !thumb) return quality === "major" ? "VI" : "vi";
  if (index && pinky && !middle && !ring && thumb) return quality === "major" ? "VII" : "vii";

  const count = [thumb, index, middle, ring, pinky].filter(Boolean).length;
  const ROMAN = { 1: "I", 2: "II", 3: "III", 4: "IV", 5: "V" };
  const base = ROMAN[count];
  if (!base) return null;

  return quality === "major" ? base : base.toLowerCase();
}

function getHandHorizontalTilt(landmarks, handedness) {
  if (!landmarks || landmarks.length < 18) return 0;
  try {
    const wrist = landmarks[0];
    const middleMcp = landmarks[9];
    const ringMcp = landmarks[13];

    const minX = Math.min(middleMcp.x, ringMcp.x);
    const maxX = Math.max(middleMcp.x, ringMcp.x);

    let tiltFactor = 0;
    const MAX_TRAVEL = 0.12;

    if (wrist.x < minX) tiltFactor = (wrist.x - minX) / MAX_TRAVEL;
    else if (wrist.x > maxX) tiltFactor = (wrist.x - maxX) / MAX_TRAVEL;

    tiltFactor = Math.max(-1, Math.min(1, tiltFactor));
    return handedness === "Right" ? -tiltFactor : tiltFactor;
  } catch {
    return 0;
  }
}

// Audio Engine with ADSR Envelope (Click Removal)
class SynthEngine {
  constructor() {
    this.ctx = null;
    this.filter = null;
    this.masterGain = null;
    this.oscillators = [];
    this.currentKey = null;
  }

  ensureContext() {
    if (this.ctx) return;
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();

    this.filter = this.ctx.createBiquadFilter();
    this.filter.type = "lowpass";
    this.filter.frequency.value = 1200;
    this.filter.Q.value = 0.7;

    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.setValueAtTime(0, this.ctx.currentTime);

    this.filter.connect(this.masterGain);
    this.masterGain.connect(this.ctx.destination);
  }

  setVolume(volume01) {
    if (!this.ctx) return;
    const clamped = Math.max(0, Math.min(1, volume01));
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(clamped, now, 0.03);
  }

  updateFilterSweep(tiltFactor) {
    if (!this.filter || !this.ctx) return;
    let targetFrequency = 1200;
    let targetQ = 0.7;

    if (tiltFactor < 0) {
      const intensity = Math.abs(tiltFactor);
      targetFrequency = 1200 - (intensity * 950);
      targetQ = 0.7 + (intensity * 1.5);
    } else if (tiltFactor > 0) {
      targetFrequency = 1200 + (tiltFactor * 3800);
      targetQ = 0.7 + (tiltFactor * 4.5);
    }

    const now = this.ctx.currentTime;
    this.filter.frequency.setTargetAtTime(targetFrequency, now, 0.04);
    this.filter.Q.setTargetAtTime(targetQ, now, 0.04);
  }

  playNotes(freqs) {
    if (!this.ctx || freqs.length === 0) return;
    const key = freqs.map((f) => f.toFixed(1)).join(",");
    if (key === this.currentKey) return;

    const now = this.ctx.currentTime;
    
    // Smooth Fade Out
    this.oscillators.forEach(({ osc, gain }) => {
      try {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setTargetAtTime(0, now, 0.015);
        setTimeout(() => osc.stop(), 50);
      } catch {}
    });

    this.oscillators = freqs.map((freq) => {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();

      osc.type = toneSelectEl.value;
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0, now);
      gain.gain.setTargetAtTime(0.25, now, 0.02);

      osc.connect(gain);
      gain.connect(this.filter);
      osc.start(now);

      return { osc, gain };
    });

    this.currentKey = key;
  }

  stop() {
    this.setVolume(0);
    this.currentKey = null;
  }
}

const synth = new SynthEngine();

// UI State Management
let currentTonicFreq = Number(keySelectEl.value);
let currentKeyName = keySelectEl.selectedOptions[0].dataset.note;

keySelectEl.addEventListener("change", () => {
  currentTonicFreq = Number(keySelectEl.value);
  currentKeyName = keySelectEl.selectedOptions[0].dataset.note;
});

toneSelectEl.addEventListener("change", () => {
  synth.currentKey = null;
});

// Setup MediaPipe
async function setupHandLandmarker() {
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
  );
  return HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      delegate: "GPU",
    },
    runningMode: "VIDEO",
    numHands: 2,
  });
}

// Setup Camera (Mobile Front Camera Support)
async function setupCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: "user", // Mobile support
      width: { ideal: 1280 },
      height: { ideal: 720 }
    },
    audio: false,
  });
  videoEl.srcObject = stream;
  return new Promise((resolve) => {
    videoEl.onloadedmetadata = () => {
      videoEl.play();
      resolve();
    };
  });
}

// Canvas & Display Helpers
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvasEl.width = window.innerWidth * dpr;
  canvasEl.height = window.innerHeight * dpr;
  ctx.scale(dpr, dpr);
}

function updateVolumeMeter(volume01) {
  const litCount = Math.round(volume01 * volumeBarEls.length);
  volumeBarEls.forEach((bar) => {
    const index = Number(bar.dataset.index);
    bar.classList.toggle("lit", index >= volumeBarEls.length - litCount);
  });
}

function drawFrame(results) {
  const displayW = window.innerWidth;
  const displayH = window.innerHeight;

  ctx.save();
  ctx.clearRect(0, 0, displayW, displayH);
  ctx.translate(displayW, 0);
  ctx.scale(-1, 1);

  ctx.drawImage(videoEl, 0, 0, displayW, displayH);

  ctx.fillStyle = "#e8a13d80";
  for (const landmarks of results.landmarks) {
    for (const point of landmarks) {
      ctx.beginPath();
      ctx.arc(point.x * displayW, point.y * displayH, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

// Chord Math Helpers
const DEGREE_SEMITONES = { 1: 0, 2: 2, 3: 4, 4: 5, 5: 7, 6: 9, 7: -1 };
const NUMERAL_TO_DEGREE = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7 };
const MAJOR_SCALE = {
  A:  ["A","B","C#","D","E","F#","G#"], Bb: ["Bb","C","D","Eb","F","G","A"],
  B:  ["B","C#","D#","E","F#","G#","A#"], C:  ["C","D","E","F","G","A","B"],
  Db: ["Db","Eb","F","Gb","Ab","Bb","C"], D:  ["D","E","F#","G","A","B","C#"],
  Eb: ["Eb","F","G","Ab","Bb","C","D"], E:  ["E","F#","G#","A","B","C#","D#"],
  F:  ["F","G","A","Bb","C","D","E"], Gb: ["Gb","Ab","Bb","Cb","Db","Eb","F"],
  G:  ["G","A","B","C","D","E","F#"], Ab: ["Ab","Bb","C","Db","Eb","F","G"]
};

function getChordName(roman, isMajor) {
  if (!roman) return "";
  const degree = NUMERAL_TO_DEGREE[roman.toUpperCase()];
  if (!degree) return "";
  const root = MAJOR_SCALE[currentKeyName][degree - 1];
  return isMajor ? root : root + "m";
}

function getDegreeFreq(degree) {
  const semitones = DEGREE_SEMITONES[degree];
  let tonic = currentTonicFreq;
  if (tonic >= 369.99) tonic /= 2;
  return tonic * Math.pow(2, semitones / 12);
}

function getChordTones(numeralStr, isMajorMode) {
  const degree = NUMERAL_TO_DEGREE[numeralStr.toUpperCase()];
  if (!degree) return null;

  const root = getDegreeFreq(degree);
  const third = root * Math.pow(2, (isMajorMode ? 4 : 3) / 12);
  const fifth = root * Math.pow(2, 7 / 12);

  return {
    root,
    third,
    fifth,
    octaveRoot: root * 2,
    octaveThird: third * 2,
    maj7: root * Math.pow(2, 11 / 12),
    dom7: root * Math.pow(2, 10 / 12)
  };
}

function getSolidNotes(tones, rightCount, isMajorMode) {
  if (!tones) return [];
  const { root, third, fifth, octaveRoot, octaveThird, maj7, dom7 } = tones;

  switch (rightCount) {
    case 1: return [root, fifth, octaveRoot, octaveThird];
    case 2: return [third, fifth, octaveRoot, octaveThird];
    case 3: return [root, third, fifth, isMajorMode ? maj7 : dom7];
    case 4: return [root, third, fifth, dom7];
    default: return [root, fifth, octaveRoot, octaveThird];
  }
}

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

// Main Loop
async function main() {
  await setupCamera();
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  const handLandmarker = await setupHandLandmarker();
  let lastVideoTime = -1;

  function loop() {
    const timestamp = performance.now();

    if (videoEl.currentTime !== lastVideoTime) {
      lastVideoTime = videoEl.currentTime;
      const results = handLandmarker.detectForVideo(videoEl, timestamp);

      drawFrame(results);

      let leftHand = null;
      let rightHand = null;

      results.landmarks.forEach((landmarks, i) => {
        const hand = results.handedness[i][0].categoryName;
        if (hand === "Left") leftHand = landmarks;
        if (hand === "Right") rightHand = landmarks;
      });

      // Update Status Badge
      if (leftHand || rightHand) {
        statusBadgeEl.textContent = "HAND TRACKED";
        statusBadgeEl.classList.add("active");
      } else {
        statusBadgeEl.textContent = "SEARCHING HANDS";
        statusBadgeEl.classList.remove("active");
      }

      let chordStr = null;
      let isMajor = true;
      let qualityCount = 0;
      let thumbDown = false;

      if (leftHand) {
        chordStr = classifyChord(leftHand, "Left");
        isMajor = getHandHorizontalTilt(leftHand, "Left") >= 0;
      }

      if (rightHand) {
        const index = isFingerExtended(rightHand, "index");
        const middle = isFingerExtended(rightHand, "middle");
        const ring = isFingerExtended(rightHand, "ring");
        const pinky = isFingerExtended(rightHand, "pinky");

        qualityCount = [index, middle, ring, pinky].filter(Boolean).length;
        thumbDown = isThumbExtended(rightHand, "Right");

        const heightVol = 1 - Math.max(0.05, Math.min(0.95, rightHand[0].y));
        updateVolumeMeter(heightVol);

        const filterTilt = getHandHorizontalTilt(rightHand, "Right");
        if (distortionDisplayEl) {
          distortionDisplayEl.textContent = `Filter: ${Math.round(filterTilt * 100)}%`;
        }
        synth.updateFilterSweep(filterTilt);

        if (chordStr && qualityCount > 0) {
          const tones = getChordTones(chordStr, isMajor);
          let notes = getSolidNotes(tones, qualityCount, isMajor);
          if (thumbDown) notes = notes.map((n) => n / 2);

          synth.playNotes(notes);
          synth.setVolume(heightVol);
          chordDisplayEl.textContent = `${getChordName(chordStr, isMajor)} (${chordStr})`;
        } else {
          synth.setVolume(0);
          chordDisplayEl.textContent = "--";
        }
      } else {
        synth.setVolume(0);
        chordDisplayEl.textContent = "--";
      }
    }

    requestAnimationFrame(loop);
  }

  loop();
}

main().catch(console.error);
