import assert from 'node:assert/strict';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const source = `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
function App() {
  const [settings, setSettings] = useState(false);
  return <main>
  <button>Reset match</button><button>Reset round</button><button hidden>Reset score</button>
  <button>Duplicate</button><button>Duplicate</button>
  <label><input type="radio" onChange={() => setSettings(true)} />Settings</label>
  {settings && <button>Reset settings round</button>}
</main>;
}
createRoot(document.getElementById('root')).render(<App />);`;
const built = await isolatedJob('build', { files: { 'src/main.tsx': source } }, { image });
assert.equal(built.status, 'built');
const { artifact, artifactDigest } = built;
const seen = [];
for (const [label, matches, navigation = []] of [['Reset round', 1], ['Reset score', 0], ['Reset round history', 0], ['Duplicate', 2],
  ['Reset settings round', 0], ['Reset settings round', 1, ['Settings']]]) {
  const result = await isolatedJob('verify', { artifact, artifactDigest, inspectControl: { name: label, navigation } }, { image });
  assert.deepEqual(result, { status: 'control_inspected', artifactDigest, matches,
    navigation: navigation.map((name) => ({ name, role: 'radio' })),
    control: matches === 1 ? { name: label, role: 'button' } : null });
  seen.push({ label, matches, navigation: result.navigation, control: result.control });
}
console.log(JSON.stringify({ status: 'passed', image, artifactDigest, seen }, null, 2));
