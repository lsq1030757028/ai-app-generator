import assert from 'node:assert/strict';
import { freezeRulePlan, verificationJobInput } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const click = { action: 'click', target: { by: 'role', role: 'button', name: 'Record' }, value: '' };
const clock = (region) => ({
  action: 'clock', target: { by: 'testid', role: '', name: `${region}-clock`, region }, value: 'HH:mm:ss',
});
const request = {
  schema: 'rule-plan/v1', goal: 'Record the clock in the header and footer', route: 'source',
  rules: [{ id: 'clock.record', description: 'Update two independently placed outputs', capability: 'missing' }],
  cases: [{ id: 'clock-placement', ruleId: 'clock.record', title: 'Read both clock placements twice',
    steps: [click, clock('header'), clock('footer'), click, clock('header'), clock('footer')] }],
};
const plan = freezeRulePlan(request);

async function checkPlacement(footerTag, acceptance = plan, footerOutput = '{time}', footerCss = 'block') {
  const source = `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import './layout.css';
function App() {
  const [time, setTime] = useState('');
  return <><header><output data-testid="header-clock">{time}</output></header>
    <button onClick={() => setTime(new Date().toTimeString().slice(0, 8))}>Record</button>
    <${footerTag} style={{ display: "${footerCss}" }}>${footerOutput === 'read-only-input' ? '<input aria-label="Footer time" readOnly value={time} />'
      : footerOutput === 'css-pseudo' ? '<span className="footer-clock" data-clock={time} />'
      : footerOutput === 'css-split' ? '<span className="split-clock" data-minute={time.slice(0,5)} data-second={time.slice(5)} />'
      : footerOutput === 'css-clipped' ? '<div className="clipped-clock"><span className="footer-clock" data-clock={time} /></div>'
      : footerOutput === 'css-badge' ? '<div className="badge-clip"><span className="footer-clock out-of-badge" data-clock={time} /></div>'
      : footerOutput === 'inline-overflow' ? '<span className="inline-overflow">{time}</span>'
      : footerOutput === 'zero-host-pseudo' ? '<span className="zero-host" data-clock={time} />'
      : footerOutput === 'clipped-substring' ? '<span className="truncated-clock">{"Footer status summary long enough to occupy all visible pixels " + time}</span>'
      : footerOutput === 'transformed-pseudo' ? '<div className="badge-clip"><span className="transformed-clock" data-clock={time} /></div>'
      : footerOutput === 'truncated-pseudo' ? '<span className="truncated-clock pseudo-prefix" data-clock={time} />'
      : footerOutput === 'inset-clipped' ? '<span className="footer-clock inset-clip" data-clock={time} />'
      : footerOutput === 'spaced-pseudo' ? '<div className="clock-flex"><span className="footer-clock" data-clock={time.slice(0,6)} /><span className="footer-clock" data-clock={time.slice(6)} /></div>'
      : footerOutput === 'reversed-pseudo' ? '<div className="clock-flex clock-reverse"><span className="footer-clock" data-clock={time.slice(0,6)} /><span className="footer-clock" data-clock={time.slice(6)} /></div>'
      : footerOutput === 'circle-clipped' ? '<span className="footer-clock circle-clip" data-clock={time} />'
      : `<output data-testid="footer-clock" style={{ opacity: ${footerOutput === 'transparent' ? 0 : 1} }}>${footerOutput === 'transparent' ? '{time}' : footerOutput}</output>`}</${footerTag}></>;
}
createRoot(document.getElementById('root')!).render(<App />);`;
  const layout = `
.footer-clock::after { content: attr(data-clock); }
.split-clock::before { content: attr(data-minute); }
.split-clock::after { content: attr(data-second); }
.clipped-clock { width: 0; height: 0; overflow: hidden; }
.badge-clip { position: relative; width: 140px; height: 25px; overflow: hidden; }
.out-of-badge { position: absolute; top: 50px; left: 5px; }
.inline-overflow { overflow: hidden; }
.zero-host { position: relative; display: inline-block; width: 0; height: 0; overflow: visible; }
.zero-host::after { position: absolute; left: 0; top: 0; content: attr(data-clock); }
.truncated-clock { display: block; width: 110px; white-space: nowrap; overflow: hidden; }
.transformed-clock::after { position: absolute; top: 40px; left: 0; transform: translateY(-40px); content: attr(data-clock); }
.pseudo-prefix::after { content: "Footer status summary long enough to occupy all visible pixels " attr(data-clock); }
.inset-clip { display: inline-block; clip-path: inset(100%); }
.circle-clip { display: inline-block; clip-path: circle(0%); }
.clock-flex { display: flex; gap: 4px; }
.clock-reverse { flex-direction: row-reverse; }
`;
  const build = await isolatedJob('build', { files: { 'src/main.tsx': source, 'src/layout.css': layout } }, { image });
  assert.equal(build.status, 'built', JSON.stringify(build));
  return isolatedJob('verify', verificationJobInput(build, acceptance), { image });
}

const verified = await checkPlacement('footer');
assert.equal(verified.status, 'verified', JSON.stringify(verified));
assert.equal(verified.results[0].checks.length, 4);
assert.notEqual(verified.results[0].checks[0].actual, verified.results[0].checks[2].actual);
const misplaced = await checkPlacement('header');
assert.equal(misplaced.status, 'check_failed');
assert.match(misplaced.results[0].error, /Expected clock output in footer; found header/);
const exclusive = freezeRulePlan({ ...request, cases: request.cases.map((item) => ({ ...item, steps: item.steps.map((step) =>
  step.target.region === 'footer' ? { ...step, clockAbsent: true } : step) })) });
const footerAbsent = await checkPlacement('footer', exclusive, 'Site information');
assert.equal(footerAbsent.status, 'verified', JSON.stringify(footerAbsent));
const violation = await checkPlacement('footer', exclusive);
assert.equal(violation.status, 'check_failed');
assert.equal(violation.results[0].checks[1].expected, 'absent from footer');
assert.match(violation.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const inputViolation = await checkPlacement('footer', exclusive, 'read-only-input');
assert.equal(inputViolation.status, 'check_failed');
assert.equal(inputViolation.results[0].checks[1].expected, 'absent from footer');
assert.match(inputViolation.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const displayContentsViolation = await checkPlacement('footer', exclusive, 'read-only-input', 'contents');
assert.equal(displayContentsViolation.status, 'check_failed');
assert.match(displayContentsViolation.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const transparentFooter = await checkPlacement('footer', exclusive, 'transparent');
assert.equal(transparentFooter.status, 'verified', JSON.stringify(transparentFooter));
const pseudoFooter = await checkPlacement('footer', exclusive, 'css-pseudo');
assert.equal(pseudoFooter.status, 'check_failed');
assert.match(pseudoFooter.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const splitClock = await checkPlacement('footer', exclusive, 'css-split');
assert.equal(splitClock.status, 'check_failed');
assert.match(splitClock.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const clippedClock = await checkPlacement('footer', exclusive, 'css-clipped');
assert.equal(clippedClock.status, 'verified', JSON.stringify(clippedClock));
const clippedBadge = await checkPlacement('footer', exclusive, 'css-badge');
assert.equal(clippedBadge.status, 'verified', JSON.stringify(clippedBadge));
const visibleInline = await checkPlacement('footer', exclusive, 'inline-overflow');
assert.equal(visibleInline.status, 'check_failed');
assert.match(visibleInline.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const zeroHost = await checkPlacement('footer', exclusive, 'zero-host-pseudo');
assert.equal(zeroHost.status, 'check_failed');
assert.match(zeroHost.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const clippedSubstring = await checkPlacement('footer', exclusive, 'clipped-substring');
assert.equal(clippedSubstring.status, 'verified', JSON.stringify(clippedSubstring));
const transformedPseudo = await checkPlacement('footer', exclusive, 'transformed-pseudo');
assert.equal(transformedPseudo.status, 'check_failed');
assert.match(transformedPseudo.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const clippedPseudoSubstring = await checkPlacement('footer', exclusive, 'truncated-pseudo');
assert.equal(clippedPseudoSubstring.status, 'verified', JSON.stringify(clippedPseudoSubstring));
const insetClipped = await checkPlacement('footer', exclusive, 'inset-clipped');
assert.equal(insetClipped.status, 'verified', JSON.stringify(insetClipped));
const spacedPseudo = await checkPlacement('footer', exclusive, 'spaced-pseudo');
assert.equal(spacedPseudo.status, 'check_failed');
assert.match(spacedPseudo.results[0].checks[1].actual, /^\d\d:\d\d:\d\d$/u);
const reversedPseudo = await checkPlacement('footer', exclusive, 'reversed-pseudo');
assert.equal(reversedPseudo.status, 'verified', JSON.stringify(reversedPseudo));
const circleClipped = await checkPlacement('footer', exclusive, 'circle-clipped');
assert.equal(circleClipped.status, 'verified', JSON.stringify(circleClipped));
console.log(JSON.stringify({ verdict: 'pass', job_image: image, verified: verified.results[0], misplaced: misplaced.results[0],
  footer_absent: footerAbsent.results[0], forbidden_location_failed: violation.results[0],
  forbidden_read_only_field_failed: inputViolation.results[0], display_contents_failed: displayContentsViolation.results[0],
  transparent_footer_passed: transparentFooter.results[0], css_generated_footer_failed: pseudoFooter.results[0],
  split_pseudo_clock_failed: splitClock.results[0], clipped_pseudo_clock_passed: clippedClock.results[0],
  clipped_badge_passed: clippedBadge.results[0], visible_inline_failed: visibleInline.results[0],
  zero_host_pseudo_failed: zeroHost.results[0], clipped_substring_passed: clippedSubstring.results[0],
  transformed_pseudo_failed: transformedPseudo.results[0], clipped_pseudo_substring_passed: clippedPseudoSubstring.results[0],
  inset_clip_passed: insetClipped.results[0], flex_gap_clock_failed: spacedPseudo.results[0],
  reverse_order_passed: reversedPseudo.results[0], circle_clip_passed: circleClipped.results[0] }));
