import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveToastPolicy,
  shouldSuppressScopeShortcut,
} from './uiInteractionHelpers';

test('shouldSuppressScopeShortcut blocks typing inputs and textareas but not checkboxes/ranges/buttons', () => {
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'INPUT', type: 'text' }, 'f'), true);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'INPUT', type: 'number' }, '1'), true);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'TEXTAREA' }, 'Delete'), true);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'DIV', isContentEditable: true }, 'a'), true);

  assert.equal(shouldSuppressScopeShortcut({ tagName: 'INPUT', type: 'checkbox' }, 'f'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'INPUT', type: 'radio' }, 'a'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'INPUT', type: 'range' }, 'f'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'INPUT', type: 'color' }, 'f'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'BUTTON' }, 'f'), false);
  assert.equal(shouldSuppressScopeShortcut(null, 'f'), false);
});

test('shouldSuppressScopeShortcut avoids trapping letter shortcuts on <select> while preserving arrow navigation', () => {
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'SELECT' }, 'f'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'SELECT' }, 'a'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'SELECT' }, '?'), false);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'SELECT' }, 'ArrowDown'), true);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'SELECT' }, 'ArrowUp'), true);
  assert.equal(shouldSuppressScopeShortcut({ tagName: 'SELECT' }, 'Enter'), true);
});

test('resolveToastPolicy enforces sticky errors, 5s warnings, and 2.8s/4.5s info/success', () => {
  const err = resolveToastPolicy('error');
  assert.equal(err.sticky, true);
  assert.equal(err.durationMs, 0);
  assert.equal(err.alertClass, 'wvp-alert-danger');

  const warn = resolveToastPolicy('warn');
  assert.equal(warn.sticky, false);
  assert.equal(warn.durationMs, 5000);
  assert.equal(warn.alertClass, 'wvp-alert-warn');

  const info = resolveToastPolicy('info');
  assert.equal(info.sticky, false);
  assert.equal(info.durationMs, 2800);
  assert.equal(info.alertClass, 'wvp-alert-info');

  const undoInfo = resolveToastPolicy('info', { hasUndoOrAction: true });
  assert.equal(undoInfo.durationMs, 4500);

  const ok = resolveToastPolicy('success');
  assert.equal(ok.alertClass, 'wvp-alert-ok');
  assert.equal(ok.durationMs, 2800);

  const nonStickyErr = resolveToastPolicy('error', { sticky: false });
  assert.equal(nonStickyErr.sticky, false);
});
