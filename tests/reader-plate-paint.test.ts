import { afterEach, describe, expect, it, vi } from "vitest";
import { hitPagedPlate, observeVisibleEpubPlates } from "../src/reader-plate-paint";

const ready = "obe-epub-visible-raster";
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren(); });

function fixture() {
  const clip = document.createElement("div"), flow = document.createElement("div"); clip.append(flow); document.body.append(clip);
  const make = (role: string) => {
    const img = document.createElement("img"); img.dataset.obeEpubImage = role; flow.append(img);
    Object.defineProperties(img, { complete:{configurable:true,value:true}, naturalWidth:{configurable:true,value:640}, naturalHeight:{configurable:true,value:960} });
    return img;
  };
  const images = Array.from({length:47}, () => make("illustration"));
  make("inline"); make("marker"); make("decorative");
  let current = true, notify!: IntersectionObserverCallback;
  const observe = vi.fn(), disconnect = vi.fn();
  class IO { observe = observe; disconnect = disconnect; constructor(cb: IntersectionObserverCallback, options: IntersectionObserverInit) {
    notify = cb; expect(options.root).toBe(clip);
  } }
  vi.stubGlobal("IntersectionObserver", IO);
  const pending = new Map<HTMLImageElement, {pass:() => void; fail:(error:Error) => void}>();
  const decode = vi.fn(function(this: HTMLImageElement) { return new Promise<void>((pass,fail) => pending.set(this,{pass,fail})); });
  const original = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"decode");
  Object.defineProperty(HTMLImageElement.prototype,"decode",{configurable:true,value:decode});
  const dispose = observeVisibleEpubPlates(clip, flow, () => current)!;
  const see = (...changes: [number, boolean][]) => notify(changes.map(([index, yes]) => ({target:images[index], isIntersecting:yes,
    intersectionRatio:Number(yes), time:0, rootBounds:null, boundingClientRect:new DOMRect(0,0,100,80),
    intersectionRect:new DOMRect(0,0,yes ? 100 : 0,yes ? 80 : 0)})), {} as IntersectionObserver);
  return { images, observe, decode, dispose, disconnect, see, pending, retire:() => { current = false; },
    cleanup:() => { dispose(); if (original) Object.defineProperty(HTMLImageElement.prototype,"decode",original); else Reflect.deleteProperty(HTMLImageElement.prototype,"decode"); } };
}

describe("mobile EPUB plate painting", () => {
  it("decodes only intersecting original plates, limits concurrency, and drops skipped pages", async () => {
    const f = fixture();
    try {
      expect(f.observe.mock.calls.map(([image]) => image)).toEqual(f.images); expect(f.decode).not.toHaveBeenCalled();
      f.see([0,true],[1,true],[2,true]); await tick();
      expect(f.decode.mock.contexts).toEqual(f.images.slice(0,2));
      f.see([0,false],[1,false],[2,false],[44,true]); // a jump across the album before decode completes
      f.pending.get(f.images[0])!.pass(); f.pending.get(f.images[1])!.pass(); await tick();
      expect(f.decode.mock.contexts).toEqual([f.images[0],f.images[1],f.images[44]]);
      expect(f.images[0].classList.contains(ready)).toBe(false);
      f.pending.get(f.images[44])!.pass(); await tick(); expect(f.images[44].classList.contains(ready)).toBe(true);
      f.see([44,true]); await tick(); expect(f.decode).toHaveBeenCalledTimes(3);
      f.see([44,false]); expect(f.images[44].classList.contains(ready)).toBe(false);
      f.see([44,true]); await tick(); expect(f.decode).toHaveBeenCalledTimes(4); // evicted rasters can be reacquired
      f.retire(); f.pending.get(f.images[44])!.pass(); await tick(); expect(f.images[44].classList.contains(ready)).toBe(false);
    } finally { f.cleanup(); }
  });
  it("waits for native intrinsic size and never forces full decode of oversized images", async () => {
    const f = fixture();
    try {
      Object.defineProperty(f.images[0],"naturalWidth",{value:32768});
      Object.defineProperties(f.images[1],{naturalWidth:{value:0,configurable:true},complete:{value:false}});
      f.see([0,true],[1,true]); await tick(); expect(f.decode).not.toHaveBeenCalled();
      Object.defineProperty(f.images[1],"naturalWidth",{value:700}); f.images[1].dispatchEvent(new Event('load'));
      await tick(); expect(f.decode.mock.contexts).toEqual([f.images[1]]); f.pending.get(f.images[1])!.pass();
    } finally { f.cleanup(); }
  });
  it("does not ask a page of thumbnails to keep a layer per image", async () => {
    const f = fixture();
    try {
      f.see(...Array.from({length:8}, (_, i):[number,boolean] => [i,true]));
      for (let i=0; i<8; i+=2) {
        await tick(); f.pending.get(f.images[i])!.pass(); f.pending.get(f.images[i+1])!.pass();
      }
      await tick(); expect(f.decode).toHaveBeenCalledTimes(8);
      expect(f.images.filter(image => image.classList.contains(ready))).toHaveLength(4);
    } finally { f.cleanup(); }
  });
  it("opens only a unique original plate under the actual clipped hit", async () => {
    const f = fixture(), [left, right] = f.images;
    const flow = left.parentElement!, clip = flow.parentElement!;
    const rects = (image: HTMLImageElement, bounds: DOMRect) => {
      vi.spyOn(image,"getClientRects").mockReturnValue([bounds] as unknown as DOMRectList);
    };
    vi.spyOn(clip,"getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 45, 60));
    rects(left, new DOMRect(10, 5, 30, 30)); rects(right, new DOMRect(30, 5, 20, 30));
    try {
      expect(hitPagedPlate(flow, flow, 20, 15)).toBeUndefined();
      f.see([0,true],[1,true]); await tick();
      f.pending.get(left)!.pass(); f.pending.get(right)!.pass(); await tick();
      expect(hitPagedPlate(flow, flow, 10, 5)).toBe(left);
      expect(hitPagedPlate(flow, flow, 32, 15)).toBeUndefined(); // Overlapping geometry.
      expect(hitPagedPlate(flow, flow, 40, 15)).toBe(right);
      expect(hitPagedPlate(flow, flow, 45, 15)).toBeUndefined(); // Outside the clip.
      const link = document.createElement("a"); flow.append(link); link.append(right);
      expect(hitPagedPlate(flow, right, 41, 15)).toBeUndefined(); // A link keeps its original activation.
      expect(hitPagedPlate(flow, flow, 32, 15)).toBe(left);
      f.dispose();
      expect(hitPagedPlate(flow, flow, 20, 15)).toBeUndefined();
      expect(hitPagedPlate(flow, left, 20, 15)).toBe(left); // A direct image hit needs no layer.
    } finally { f.cleanup(); }
  });

  it("releases clip ownership and permits native rendering on a rejected decode", async () => {
    const f = fixture();
    try {
      f.see([0,true],[1,true],[2,true]); await tick();
      f.pending.get(f.images[0])!.fail(new Error('decode failed')); f.pending.get(f.images[1])!.pass(); await tick();
      expect(f.images[0].classList.contains(ready)).toBe(false); expect(f.images[1].classList.contains(ready)).toBe(true);
      expect(f.decode).toHaveBeenCalledTimes(3); f.dispose(); expect(f.disconnect).toHaveBeenCalled();
      f.pending.get(f.images[2])!.pass(); f.see([3,true]); await tick();
      expect(f.decode).toHaveBeenCalledTimes(3); expect(f.images.every(img => !img.classList.contains(ready))).toBe(true);
    } finally { f.cleanup(); }
  });
});
