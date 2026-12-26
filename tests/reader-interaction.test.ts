// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindBookDrop, bindFallbackSwipe, fallbackKey, footnotePage } from '../src/reader-interaction';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('routes fallback keys only when the reading surface can handle them', () => {
  const area = document.createElement('div');
  const container = document.createElement('div');
  const button = document.createElement('button');
  const input = document.createElement('input');
  document.body.append(area, input);
  area.append(container);
  container.append(button);

  const active = vi.fn(() => false);
  const move = vi.fn();
  function key(value: string): boolean {
    const event = new KeyboardEvent('keydown', { key: value, cancelable: true });
    fallbackKey(event, area, container, active, move);
    return event.defaultPrevented;
  }

  expect(key('ArrowRight')).toBe(false);
  button.focus();
  expect(key('ArrowDown')).toBe(true);
  expect(key('ArrowLeft')).toBe(true);
  expect(key('Enter')).toBe(false);
  active.mockReturnValue(true);
  input.focus();
  expect(key(' ')).toBe(false);
  input.blur();
  expect(key(' ')).toBe(true);
  expect(move.mock.calls).toEqual([['next'], ['prev'], ['next']]);
});

function point(clientX: number, clientY = 0, identifier = 1) {
  return { clientX, clientY, identifier };
}

function touch(
  target: HTMLElement,
  type: string,
  touches: ReturnType<typeof point>[],
  changedTouches: ReturnType<typeof point>[] = [],
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: changedTouches } });
  target.dispatchEvent(event);
  return event;
}

function swipe() {
  const area = document.createElement('div');
  const io = {
    enabled: vi.fn(() => true),
    begin: vi.fn(),
    abort: vi.fn(),
    finish: vi.fn(),
    selected: vi.fn(() => false),
    inside: vi.fn(() => false),
    dismiss: vi.fn(),
    claim: vi.fn(),
    move: vi.fn(),
  };
  bindFallbackSwipe(area, io);
  return { area, io };
}

describe('fallback swipe', () => {
  it('locks at eight pixels and requires more than forty-four to turn', () => {
    const { area, io } = swipe();
    touch(area, 'touchstart', [point(0)]);
    expect(touch(area, 'touchmove', [point(-7)]).defaultPrevented).toBe(false);
    expect(touch(area, 'touchmove', [point(-8)]).defaultPrevented).toBe(true);
    expect(touch(area, 'touchmove', [point(-44, 80)]).defaultPrevented).toBe(true);
    expect(io.claim).toHaveBeenCalledTimes(1);
    touch(area, 'touchend', [], [point(-44, 80)]);
    expect(io.move).not.toHaveBeenCalled();

    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchmove', [point(-8)]);
    touch(area, 'touchend', [], [point(-45)]);
    expect(io.move).toHaveBeenCalledWith('next');
    expect(io.finish).toHaveBeenCalledTimes(2);

    touch(area, 'touchstart', [point(0)]);
    expect(touch(area, 'touchmove', [point(8, 8)]).defaultPrevented).toBe(false);
    expect(touch(area, 'touchmove', [point(80, 0)]).defaultPrevented).toBe(false);
    touch(area, 'touchend', [], [point(80)]);
    expect(io.move).toHaveBeenCalledTimes(1);
  });

  it('permits a swipe after dismissal and preserves selection inside or after a hold', () => {
    vi.spyOn(window.Date, 'now').mockReturnValue(0);
    const { area, io } = swipe();
    io.selected.mockReturnValue(true);
    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchmove', [point(50)]);
    touch(area, 'touchend', [], [point(50)]);
    expect(io.dismiss).toHaveBeenCalledTimes(1);
    expect(io.move).toHaveBeenCalledWith('prev');

    io.inside.mockReturnValue(true);
    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchmove', [point(50)]);
    touch(area, 'touchend', [], [point(50)]);
    expect(io.dismiss).toHaveBeenCalledTimes(1);

    io.selected.mockReturnValue(false);
    touch(area, 'touchstart', [point(0)]);
    vi.mocked(window.Date.now).mockReturnValue(350);
    expect(touch(area, 'touchmove', [point(50)]).defaultPrevented).toBe(false);
    touch(area, 'touchend', [], [point(50)]);
    expect(io.move).toHaveBeenCalledTimes(1);
    expect(io.finish).toHaveBeenCalledTimes(3);
  });

  it('yields to a selection before lock, highlights, disabled mode, and extra fingers', () => {
    const { area, io } = swipe();
    const popup = document.createElement('div');
    const child = document.createElement('button');
    popup.className = 'obe-hl-popup';
    area.append(popup);
    popup.append(child);
    io.selected.mockReturnValue(true);
    touch(child, 'touchstart', [point(0)]);
    expect(touch(child, 'touchmove', [point(50)]).defaultPrevented).toBe(false);
    touch(child, 'touchend', [], [point(50)]);
    expect(io.begin).toHaveBeenCalledTimes(1);
    expect(io.finish).toHaveBeenCalledTimes(1);
    expect(io.dismiss).not.toHaveBeenCalled();
    io.enabled.mockReturnValue(false);
    touch(area, 'touchstart', [point(0)]);
    expect(io.begin).toHaveBeenCalledTimes(1);

    io.enabled.mockReturnValue(true);
    io.selected.mockReturnValue(false);
    touch(area, 'touchstart', [point(0)]);
    io.selected.mockReturnValue(true);
    expect(touch(area, 'touchmove', [point(50)]).defaultPrevented).toBe(false);
    touch(area, 'touchend', [], [point(50)]);

    io.selected.mockReturnValue(false);
    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchstart', [point(0), point(0, 0, 2)]);
    touch(area, 'touchend', [], [point(50)]);
    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchcancel', []);
    expect(io.abort).toHaveBeenCalledTimes(2);
    expect(io.finish).toHaveBeenCalledTimes(2);
    expect(io.move).not.toHaveBeenCalled();
  });

  it('requires a move lock and the original touch at the end', () => {
    const { area, io } = swipe();
    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchend', [], [point(50)]);
    expect(io.claim).not.toHaveBeenCalled();

    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchmove', [point(50)]);
    touch(area, 'touchend', []);

    touch(area, 'touchstart', [point(0)]);
    touch(area, 'touchmove', [point(50)]);
    touch(area, 'touchend', [], [point(50, 0, 2)]);
    expect(io.claim).toHaveBeenCalledTimes(2);
    expect(io.finish).toHaveBeenCalledTimes(3);
    expect(io.move).not.toHaveBeenCalled();
  });
});

it('rounds footnote offsets to columns and clamps the spread', () => {
  const container = document.createElement('div');
  const node = document.createElement('span');
  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0));
  const target = vi.spyOn(node, 'getBoundingClientRect');
  target.mockReturnValue(new DOMRect(169, 0));
  expect(footnotePage(container, node, 200, 2, 4)).toBe(0);
  target.mockReturnValue(new DOMRect(170, 0));
  expect(footnotePage(container, node, 200, 2, 4)).toBe(1);
  target.mockReturnValue(new DOMRect(-200, 0));
  expect(footnotePage(container, node, 200, 2, 4)).toBe(0);
  target.mockReturnValue(new DOMRect(2000, 0));
  expect(footnotePage(container, node, 200, 2, 4)).toBe(3);
});

it('keeps nested drag visuals and delivers ordered files after filtering entries', () => {
  const box = document.createElement('div');
  const child = document.createElement('div');
  box.append(child);
  const deliver = vi.fn(() => {
    expect(box.classList.contains('obe-lib-dragging')).toBe(false);
  });
  const dispose = bindBookDrop(box, deliver);
  const files = ['a', 'folder', 'b', 'c'].map((name) => new File([], name));
  const entries = [
    { kind: 'string' },
    { kind: 'file', webkitGetAsEntry: () => ({ isFile: true }) },
    { kind: 'file', webkitGetAsEntry: () => ({ isFile: false, isDirectory: true }) },
    { kind: 'file', webkitGetAsEntry: () => null },
    { kind: 'file' },
  ];
  const transfer: { types?: string[]; files?: File[]; items: typeof entries; dropEffect: string } = {
    types: ['Files'], files, items: entries, dropEffect: 'none',
  };
  function drag(target: HTMLElement, type: string): boolean {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }

  expect(drag(box, 'dragenter')).toBe(true);
  expect(drag(child, 'dragenter')).toBe(true);
  drag(child, 'dragleave');
  expect(box.classList.contains('obe-lib-dragging')).toBe(true);
  expect(drag(child, 'dragover')).toBe(true);
  expect(transfer.dropEffect).toBe('copy');
  expect(drag(child, 'drop')).toBe(true);
  expect(deliver).toHaveBeenLastCalledWith([files[0], files[2], files[3]], 1);

  transfer.items = [entries[2] ?? { kind: 'file' }];
  expect(drag(box, 'drop')).toBe(true);
  expect(deliver).toHaveBeenLastCalledWith(files, 0);
  transfer.types = ['text/plain'];
  expect(drag(box, 'drop')).toBe(false);
  delete transfer.types;
  expect(drag(box, 'drop')).toBe(false);
  expect(deliver).toHaveBeenCalledTimes(2);

  transfer.types = ['Files'];
  delete transfer.files;
  expect(drag(box, 'drop')).toBe(true);
  expect(deliver).toHaveBeenLastCalledWith([], 0);
  drag(box, 'dragenter');
  dispose();
  expect(box.classList.contains('obe-lib-dragging')).toBe(false);
  expect(drag(box, 'dragenter')).toBe(false);
});
