import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync(new URL('../web/workspace.css', import.meta.url), 'utf8');

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing CSS rule: ${selector}`);
  return match[1];
}

test('workspace surfaces define a measured status-bar clearance and bottom safe area', () => {
  assert.match(
    css,
    /:root\s*\{[^}]*--workspace-safe-top\s*:\s*max\(env\(safe-area-inset-top,\s*0px\),\s*var\(--native-safe-top,\s*0px\),\s*30px\)\s*;/,
  );
  assert.match(
    css,
    /:root\s*\{[^}]*--workspace-safe-bottom\s*:\s*max\(env\(safe-area-inset-bottom,\s*0px\),\s*var\(--safe-bottom,\s*0px\)\)\s*;/,
  );
});

test('workspace drawer extends top background across status-bar while padding head below safe-top', () => {
  assert.match(ruleBody('.workspace-drawer'), /\btop\s*:\s*0\s*;/);
  assert.match(ruleBody('.workspace-head'), /padding\s*:\s*calc\([^;]*var\(--workspace-safe-top\)/);
  assert.match(ruleBody('.workspace-body'), /padding\s*:[^;]*var\(--workspace-safe-bottom\)/);
});

test('workspace preview extends across status-bar cleanly and pads header below safe-top', () => {
  assert.match(ruleBody('.workspace-preview-modal'), /\binset\s*:\s*0\s*;/);
  assert.match(ruleBody('.workspace-preview-head'), /padding\s*:\s*calc\([^;]*var\(--workspace-safe-top\)/);
});
