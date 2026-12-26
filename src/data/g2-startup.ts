export interface LayoutReadyHost {
  onLayoutReady(callback: () => void): void;
}

/** Register readiness without blocking plugin onload (layout readiness follows onload). */
export function startG2AfterLayoutReady(
  host: LayoutReadyHost,
  initialize: () => Promise<void>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    host.onLayoutReady(() => {
      void initialize().then(resolve, reject);
    });
  });
}
