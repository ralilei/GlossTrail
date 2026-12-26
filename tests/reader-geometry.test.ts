import { describe, expect, it, vi } from 'vitest';
import { countUnmeasuredPages, lineGutter, placeTools, ShortPageCache } from '../src/reader-layout/geometry';

function rect(left: number, top = 0, width = 0, height = 0): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height } as DOMRect;
}

function element(box: DOMRect): Element {
  return { getBoundingClientRect: () => box } as Element;
}

function toolbarFixture() {
  const box = rect(100, 50, 240.75, 250);
  const measureRoot = vi.fn(() => box);
  const root = { clientWidth: 240, getBoundingClientRect: measureRoot } as unknown as HTMLElement;
  const classes = new Set(['obe-hl-popup-docked']);
  const style = {
    left: '',
    top: '',
    right: '5px',
    bottom: '7px',
    removeProperty: vi.fn((property: 'right' | 'bottom'): string => {
      const previous = style[property];
      style[property] = '';
      return previous;
    }),
  };
  const popup = {
    offsetWidth: 0,
    offsetHeight: 0,
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
    style,
  } as unknown as HTMLElement;
  return { root, popup, style, classes, box, measureRoot };
}

describe('placeTools', () => {
  it('keeps desktop subpixels and moves a selection near the top below the selection', () => {
    const { root, popup, style, classes } = toolbarFixture();
    placeTools(root, popup, rect(140.25, 110.5, 60.5, 10), 'desktop', 60, 20);
    expect(style.left).toBe('40.5px');
    expect(style.top).toBe('30.5px');
    expect(classes.has('obe-hl-popup-docked')).toBe(false);

    placeTools(root, popup, rect(90, 53, 10, 10), 'desktop', 60, 20);
    expect(style.left).toBe('6px');
    expect(style.top).toBe('23px');
    placeTools(root, popup, null, 'desktop', 300, 300);
    expect(style.left).toBe('6px');
    expect(style.top).toBe('6px');
  });

  it('docks and clears inline edges before measuring, and accepts the exact exclusion boundary', () => {
    const { root, popup, style, classes, box, measureRoot } = toolbarFixture();
    classes.clear();
    measureRoot.mockImplementationOnce(() => {
      expect(classes.has('obe-hl-popup-docked')).toBe(true);
      expect(style.removeProperty.mock.calls).toEqual([['right'], ['bottom']]);
      return box;
    });
    placeTools(root, popup, rect(140.25, 148, 60.5, 10), 'mobile-new', 60, 20);
    expect(style).toMatchObject({ left: '41px', top: '156px', right: '', bottom: '' });
    expect(classes.has('obe-hl-popup-docked')).toBe(true);
    placeTools(root, popup, rect(140.25, 148, 60.5, 10), 'mobile-edit', 60, 20);
    expect(style.top).toBe('122px');
  });

  it('tries the closer mobile placement only if it clears the top inset', () => {
    const { root, popup, style } = toolbarFixture();
    placeTools(root, popup, rect(140, 90, 0, 130), 'mobile-new', 60, 20);
    expect(style.top).toBe('156px');
    placeTools(root, popup, rect(140, 91, 0, 129), 'mobile-new', 60, 20);
    expect(style.top).toBe('9px');
    placeTools(root, popup, rect(140, 100), 'mobile-new', 60, 20);
    expect(style.left).toBe('90px');
    expect(style.top).toBe('156px');
  });
});

describe('lineGutter', () => {
  it('rounds symmetric padding and preserves the minimum when constrained', () => {
    expect(lineGutter(801, 20, 60, 20)).toBe(101);
    expect(lineGutter(620, 20, 60, 20)).toBe(20);
    expect(lineGutter(801, 20, 0, 20)).toBe(20);
    expect(lineGutter(801, 20, 60, 0)).toBe(20);
  });
});

describe('countUnmeasuredPages', () => {
  it('uses an authoritative tail and counts an exact boundary only once', () => {
    const querySelectorAll = vi.fn(() => [
      element(rect(30, 0, 450)),
      element(rect(30, 0, Infinity)),
      element(rect(NaN)),
    ]);
    const surface = { getBoundingClientRect: () => rect(30), querySelectorAll } as unknown as HTMLElement;
    expect(countUnmeasuredPages(surface, element(rect(230)), 100)).toBe(2);
    expect(querySelectorAll).not.toHaveBeenCalled();
    expect(countUnmeasuredPages(surface, element(rect(Infinity)), 100)).toBe(5);
    for (const pitch of [0, -1, Infinity, -Infinity, NaN]) {
      expect(countUnmeasuredPages(surface, element(rect(230)), pitch)).toBe(1);
    }
  });
});

describe('ShortPageCache', () => {
  it('measures once per generation and caches a zero result', () => {
    const surface = { getBoundingClientRect: vi.fn(() => rect(40, 20)) } as unknown as HTMLElement;
    const blocks = vi.fn(() => [element(rect(62, 30, 5, 60))]);
    const zero = vi.fn(() => 0);
    const evaluate = vi.fn(() => 7);
    const cache = new ShortPageCache();

    expect(cache.read(0, surface, blocks, zero)).toBe(0);
    expect(cache.read(1, surface, blocks, evaluate)).toBe(7);
    expect(evaluate).toHaveBeenCalledWith([{ x: 22, bottom: 70 }]);
    expect(cache.read(0, surface, blocks, evaluate)).toBe(0);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(blocks).toHaveBeenCalledTimes(1);
    expect(surface.getBoundingClientRect).toHaveBeenCalledTimes(1);

    cache.clear();
    expect(cache.read(0, surface, blocks, evaluate)).toBe(7);
    expect(blocks).toHaveBeenCalledTimes(2);
  });

  it('caches evaluation failures per page', () => {
    const surface = element(rect(0)) as HTMLElement;
    const blocks = vi.fn(() => []);
    const failedEvaluation = vi.fn(() => { throw new Error('evaluation failed'); });
    const evaluate = vi.fn(() => 10);
    const cache = new ShortPageCache();

    expect(cache.read(0, surface, blocks, failedEvaluation)).toBe(0);
    expect(cache.read(0, surface, blocks, evaluate)).toBe(0);
    expect(cache.read(1, surface, blocks, evaluate)).toBe(10);
    expect(failedEvaluation).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('retries measurement on another page after a failed read', () => {
    const surface = element(rect(40, 20)) as HTMLElement;
    const blocks = vi.fn(() => [element(rect(62, 30, 5, 60))]);
    blocks.mockImplementationOnce(() => { throw new Error('measurement failed'); });
    const evaluate = vi.fn(() => 10);
    const cache = new ShortPageCache();

    expect(cache.read(0, surface, blocks, evaluate)).toBe(0);
    expect(cache.read(0, surface, blocks, evaluate)).toBe(0);
    expect(blocks).toHaveBeenCalledTimes(1);
    expect(cache.read(1, surface, blocks, evaluate)).toBe(10);
    expect(evaluate).toHaveBeenCalledWith([{ x: 22, bottom: 70 }]);
    expect(cache.read(2, surface, blocks, evaluate)).toBe(10);
    expect(cache.read(0, surface, blocks, evaluate)).toBe(0);
    expect(blocks).toHaveBeenCalledTimes(2);
  });
});
