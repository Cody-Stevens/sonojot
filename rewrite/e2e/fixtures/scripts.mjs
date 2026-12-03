// Spoken scripts behind the synthetic WAV fixtures. Word timings are the
// ground truth the Layer 1 recognizer uses: a word is "heard" only once its
// stretch of audio has been played and was louder than the energy gate.
// Made-up content only.
function words(list, start, gap = 0.08, f0 = 140) {
  let at = start;
  return list.map(([text, length, extra = {}]) => {
    const word = { text, start: +at.toFixed(3), end: +(at + length).toFixed(3), f0, ...extra };
    at += length + gap;
    return word;
  });
}

/** A short dictation with one vocabulary term and one doubtful word. */
export const dictation = {
  id: "dictation",
  file: "dictation-speechlike.wav",
  seed: 7,
  duration: 3.6,
  words: words(
    [
      ["please", 0.3],
      ["ask", 0.24],
      ["grock", 0.34],
      ["about", 0.3],
      ["the", 0.16],
      ["castrel", 0.42, { doubtful: { alternatives: ["Kestrel"] } }],
      ["launch", 0.36],
    ],
    0.45,
  ),
};

/** Nothing but the noise floor: the meter must stay calm, no words appear. */
export const silence = {
  id: "silence",
  file: "silence.wav",
  seed: 11,
  duration: 2.0,
  words: [],
};

/** Microphone side of a meeting: "You". */
export const meetingMicrophone = {
  id: "meeting-mic",
  file: "meeting-microphone.wav",
  seed: 21,
  duration: 7.2,
  words: [
    ...words([["can", 0.2], ["we", 0.18], ["ship", 0.3], ["friday", 0.42]], 0.3, 0.08, 130),
    ...words([["agreed", 0.4], ["thanks", 0.36]], 4.5, 0.08, 130),
  ],
};

/** System-audio side: two other voices, told apart by pitch. */
export const meetingSystem = {
  id: "meeting-system",
  file: "meeting-system.wav",
  seed: 31,
  duration: 7.2,
  words: [
    ...words([["the", 0.16], ["build", 0.3], ["is", 0.16], ["green", 0.34]], 1.9, 0.08, 205),
    ...words([["i", 0.14], ["will", 0.2], ["send", 0.28], ["notes", 0.36]], 3.2, 0.08, 290),
    ...words([["see", 0.26], ["you", 0.22], ["then", 0.3]], 5.9, 0.08, 205),
  ],
};

export const scripts = { dictation, silence, meetingMicrophone, meetingSystem };
