// A stand-in recognition plugin (docs/voice-plugins.md) for the phone's tests and the demo Hosts:
// whatever it hears, the words given as its first argument come in step with the sound, a character
// for each 0.1 s of it (3200 bytes of 16 kHz 16-bit), or all of them by the seconds given as its
// second; all of them as the final line once the sound ends.
const words = [...(process.argv[2] ?? '')];
const seconds = Number(process.argv[3]);
const perWord = seconds > 0 ? (seconds * 32000) / Math.max(words.length, 1) : 3200;
let heard = 0;
let shown = 0;
process.stdin.on('data', chunk => {
  heard += chunk.length;
  const count = Math.min(words.length, Math.floor(heard / perWord));
  if (count <= shown) return;
  shown = count;
  process.stdout.write(words.slice(0, count).join('') + '\n');
});
process.stdin.on('end', () => process.stdout.write(words.join('') + '\n'));
