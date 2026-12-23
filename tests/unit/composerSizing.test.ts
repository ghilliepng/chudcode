import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPOSER_TEXTAREA_MAX_HEIGHT,
  computeComposerTextareaSizing,
} from '../../src/utils/composerSizing';

describe('computeComposerTextareaSizing', () => {
  test('keeps empty and single-line states identical with no scrollbar', () => {
    const empty = computeComposerTextareaSizing(30, 30);
    const single = computeComposerTextareaSizing(30, 30);
    assert.deepEqual(empty, {
      heightCss: 'auto',
      heightPx: 30,
      overflowY: 'hidden',
      overflowing: false,
    });
    assert.deepEqual(single, empty);
  });

  test('absorbs 1-2px subpixel rounding noise without jumping or showing a scrollbar', () => {
    const rounded1 = computeComposerTextareaSizing(31, 30);
    const rounded2 = computeComposerTextareaSizing(32, 30);
    assert.equal(rounded1.heightCss, 'auto');
    assert.equal(rounded1.overflowY, 'hidden');
    assert.equal(rounded1.overflowing, false);
    assert.equal(rounded2.heightCss, 'auto');
    assert.equal(rounded2.overflowY, 'hidden');
    assert.equal(rounded2.overflowing, false);
  });

  test('expands multiline content smoothly without a scrollbar up to max height', () => {
    const twoLines = computeComposerTextareaSizing(54, 30);
    assert.deepEqual(twoLines, {
      heightCss: '54px',
      heightPx: 54,
      overflowY: 'hidden',
      overflowing: false,
    });

    const atExactMax = computeComposerTextareaSizing(COMPOSER_TEXTAREA_MAX_HEIGHT, 30);
    assert.deepEqual(atExactMax, {
      heightCss: `${COMPOSER_TEXTAREA_MAX_HEIGHT}px`,
      heightPx: COMPOSER_TEXTAREA_MAX_HEIGHT,
      overflowY: 'hidden',
      overflowing: false,
    });
  });

  test('clamps height and enables vertical scrolling once content exceeds max height', () => {
    const justOver = computeComposerTextareaSizing(COMPOSER_TEXTAREA_MAX_HEIGHT + 1, 30);
    assert.deepEqual(justOver, {
      heightCss: `${COMPOSER_TEXTAREA_MAX_HEIGHT}px`,
      heightPx: COMPOSER_TEXTAREA_MAX_HEIGHT,
      overflowY: 'auto',
      overflowing: true,
    });

    const veryTall = computeComposerTextareaSizing(480, 30);
    assert.deepEqual(veryTall, {
      heightCss: `${COMPOSER_TEXTAREA_MAX_HEIGHT}px`,
      heightPx: COMPOSER_TEXTAREA_MAX_HEIGHT,
      overflowY: 'auto',
      overflowing: true,
    });
  });

  test('handles non-finite scrollHeight safely', () => {
    const nanCase = computeComposerTextareaSizing(Number.NaN, 30);
    assert.equal(nanCase.heightCss, 'auto');
    assert.equal(nanCase.overflowY, 'hidden');
    assert.equal(nanCase.overflowing, false);
  });
});
