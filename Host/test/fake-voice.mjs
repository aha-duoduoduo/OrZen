// A stand-in recognition plugin (docs/voice-plugins.md) for the phone's tests: whatever it hears,
// the words given as its argument come a character for each 0.1 s of sound (3200 bytes of 16 kHz
// 16-bit), and all of them as the final line once the sound ends.
const words = [...(process.argv[2] ?? '')];
let heard = 0;
let shown = 0;
process.stdin.on('data', chunk => {
  heard += chunk.length;
  const count = Math.min(words.length, Math.floor(heard / 3200));
  if (count <= shown) return;
  shown = count;
  process.stdout.write(words.slice(0, count).join('') + '\n');
});
process.stdin.on('end', () => process.stdout.write(words.join('') + '\n'));
