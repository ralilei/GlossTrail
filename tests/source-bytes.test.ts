import { expect, it } from "vitest";
import { equalBytes } from "../src/data/source-bytes";

it("never compares only a prefix when a view shadows its length", () => {
  for (const size of [0, 2]) {
    const ordinary = new Uint8Array(size);
    const extra = new Uint8Array(size + 1);
    Object.defineProperty(extra, "length", { value: size });
    expect(equalBytes(extra, ordinary)).toBe(false);
    expect(equalBytes(ordinary, extra)).toBe(false);
  }
});

it("checks each byte of the requested view without comparing the surrounding buffer", () => {
  const data = new Uint8Array(256 * 1024 + 5);
  data.fill(9);
  const left = data.subarray(3, data.length - 1);
  const right = new Uint8Array(left.length + 4).subarray(1, left.length + 1);
  right.set(left);
  expect(equalBytes(left, right)).toBe(true);
  expect(equalBytes(left, right.subarray(0, right.length - 1))).toBe(false);
  for (const i of [0, 3, 100_000, left.length - 1]) {
    right[i] = 10;
    expect(equalBytes(left, right)).toBe(false);
    right[i] = 9;
  }
  expect(equalBytes(left.subarray(1, 1), right.subarray(2, 2))).toBe(true);
});
