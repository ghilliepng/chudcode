import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveDashboardTokens, hexToRgb, mixRgb } from '../../src/utils/dashboardTheme';
import { THEME_PRESETS } from '../../shared/pricing';

test('hexToRgb parses 3 and 6 digit hex and rejects junk', () => {
  assert.deepEqual(hexToRgb('#0ea5e9'), [14, 165, 233]);
  assert.deepEqual(hexToRgb('fff'), [255, 255, 255]);
  assert.equal(hexToRgb('nope'), null);
});

test('mixRgb interpolates', () => {
  assert.deepEqual(mixRgb([0, 0, 0], [100, 200, 50], 0.5), [50, 100, 25]);
});

test('deriveDashboardTokens follows the theme colours', () => {
  const t = deriveDashboardTokens({
    accent: '#ff0000',
    accentSecondary: '#00ff00',
    bgBase: '#000000',
    sidebarBg: '#101010',
    surfaceBg: '#100000',
    textPrimary: '#ffffff',
  });
  assert.equal(t['--rm-background'], '0 0 0');
  assert.equal(t['--rm-card'], '16 0 0');
  assert.equal(t['--rm-popover'], '16 0 0');
  assert.equal(t['--rm-primary'], '255 0 0');
  assert.equal(t['--rm-ring'], '255 0 0');
  assert.equal(t['--rm-info'], '255 0 0');
  assert.equal(t['--rm-foreground'], '255 255 255');
  assert.equal(t['--rm-border'], '54 41 41');
  assert.equal(t['--rm-muted-foreground'], '153 153 153');
  assert.equal('--rm-destructive' in t, false);
});

test('primary-foreground picks the higher-contrast colour', () => {
  const base = THEME_PRESETS['midnight-cockpit'].colors;
  assert.equal(deriveDashboardTokens({ ...base, accent: '#ffffff' })['--rm-primary-foreground'], (hexToRgb(base.bgBase) as number[]).join(' '));
  assert.equal(deriveDashboardTokens({ ...base, accent: '#000000' })['--rm-primary-foreground'], '255 255 255');
});

test('every preset yields all tokens', () => {
  for (const [id, preset] of Object.entries(THEME_PRESETS)) {
    assert.equal(Object.keys(deriveDashboardTokens(preset.colors)).length, 12, id);
  }
});

test('unparseable colours yield no overrides', () => {
  const base = THEME_PRESETS['midnight-cockpit'].colors;
  assert.deepEqual(deriveDashboardTokens({ ...base, accent: 'red' }), {});
});
