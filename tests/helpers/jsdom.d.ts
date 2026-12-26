declare module "jsdom" {
  // jsdom already supplies the test environment, but this project has no @types/jsdom.
  export class JSDOM {
    constructor(html?: string, options?: { url?: string; pretendToBeVisual?: boolean });
    window: Window & typeof globalThis;
  }
}
