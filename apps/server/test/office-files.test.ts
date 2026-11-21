import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOfficeFiles } from '../src/office-files.ts';

test('the office files and a local Three.js load at boot (no CDN)', () => {
  const files = loadOfficeFiles();
  assert.deepEqual([...files.keys()].sort(), ['/', '/api.js', '/office-state.js', '/office.css', '/office.js', '/vendor/OrbitControls.js', '/vendor/three.min.js']);
  const html = String(files.get('/')!.body);
  assert.doesNotMatch(html, /https?:\/\//, 'the page loads nothing from another host');
  assert.doesNotMatch(html, /<script>|<script\s+(?![^>]*\bsrc=)[^>]*>/, 'no inline scripts (the CSP forbids them)');
  assert.match(String(files.get('/vendor/three.min.js')!.body).slice(0, 300), /three\.js|REVISION|THREE/i);
  assert.throws(() => loadOfficeFiles('/nonexistent-office-dir'), /ENOENT/);
});
