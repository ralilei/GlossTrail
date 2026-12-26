export type UiBindingValue = unknown;
export type UiBindingProvider = () => UiBindingValue;
export type UiBindingKind = 'text' | 'attribute' | 'property';
export type UiBindingPhase = 'provider' | 'setter';

export interface UiBindingErrorContext {
  readonly kind: UiBindingKind;
  readonly phase: UiBindingPhase;
  readonly attribute?: string;
  readonly property?: PropertyKey;
}

export type UiBindingErrorReporter = (
  error: unknown,
  context: UiBindingErrorContext,
) => void;

export interface UiBindingHandle {
  refresh(): Promise<void>;
  dispose(): void;
}

export interface UiBindings {
  bindText(element: Element, provider: UiBindingProvider): UiBindingHandle;
  bindAttribute(
    element: Element,
    attribute: string,
    provider: UiBindingProvider,
  ): UiBindingHandle;
  bindProperty<T extends object>(
    target: T,
    property: PropertyKey,
    provider: UiBindingProvider,
  ): UiBindingHandle;
  refresh(): Promise<void>;
  clear(): void;
}

export interface CreateUiBindingsOptions {
  readonly reportError?: UiBindingErrorReporter;
}

type BindingRecord =
  | {
      readonly kind: 'text';
      readonly target: Element;
      readonly provider: UiBindingProvider;
      active: boolean;
      generation: symbol;
    }
  | {
      readonly kind: 'attribute';
      readonly target: Element;
      readonly attribute: string;
      readonly provider: UiBindingProvider;
      active: boolean;
      generation: symbol;
    }
  | {
      readonly kind: 'property';
      readonly target: object;
      readonly property: PropertyKey;
      readonly provider: UiBindingProvider;
      active: boolean;
      generation: symbol;
    };

function toBindingText(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }

  if (typeof value === 'string') {
    return value;
  }

  switch (typeof value) {
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'symbol':
      return String(value);
    default:
      return Object.prototype.toString.call(value);
  }
}

function isObjectOrFunction(value: unknown): value is object {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function')
  );
}

export function createUiBindings(
  options: CreateUiBindingsOptions = {},
): UiBindings {
  const customReporter = options.reportError;
  const records = new Set<BindingRecord>();
  let cleared = false;

  function logConsoleError(...args: unknown[]): void {
    try {
      console.error(...args);
    } catch {
      // Reporting must not turn a binding failure into a rejected refresh.
    }
  }

  function contextFor(
    record: BindingRecord,
    phase: UiBindingPhase,
  ): UiBindingErrorContext {
    switch (record.kind) {
      case 'text':
        return { kind: 'text', phase };
      case 'attribute':
        return { kind: 'attribute', phase, attribute: record.attribute };
      case 'property':
        return { kind: 'property', phase, property: record.property };
    }
  }

  function reportBindingError(
    error: unknown,
    context: UiBindingErrorContext,
  ): void {
    if (customReporter === undefined) {
      logConsoleError('[GlossTrail:i18n] UI binding failed', context, error);
      return;
    }

    try {
      customReporter(error, context);
    } catch (reporterError) {
      logConsoleError('[GlossTrail:i18n] UI binding failed', context, error);
      logConsoleError(
        '[GlossTrail:i18n] UI binding reporter failed',
        context,
        reporterError,
      );
    }
  }

  function isCurrent(record: BindingRecord, generation: symbol): boolean {
    return (
      !cleared &&
      record.active &&
      record.generation === generation
    );
  }

  function applyValue(record: BindingRecord, value: unknown): void {
    try {
      switch (record.kind) {
        case 'text':
          record.target.textContent = toBindingText(value);
          return;
        case 'attribute':
          if (value === null || value === undefined) {
            record.target.removeAttribute(record.attribute);
          } else {
            record.target.setAttribute(
              record.attribute,
              toBindingText(value),
            );
          }
          return;
        case 'property':
          if (!Reflect.set(record.target, record.property, value)) {
            throw new TypeError(
              'Could not set UI binding property: ' + String(record.property),
            );
          }
          return;
      }
    } catch (error) {
      reportBindingError(error, contextFor(record, 'setter'));
    }
  }

  function refreshRecord(record: BindingRecord): Promise<void> {
    if (cleared || !record.active) {
      return Promise.resolve();
    }

    // Replace the token before calling user code, including when it throws.
    const generation = Symbol();
    record.generation = generation;

    let value: unknown;
    try {
      value = record.provider();
    } catch (error) {
      reportBindingError(error, contextFor(record, 'provider'));
      return Promise.resolve();
    }

    let then: unknown;
    if (isObjectOrFunction(value)) {
      try {
        then = (value as { then?: unknown }).then;
      } catch (error) {
        reportBindingError(error, contextFor(record, 'provider'));
        return Promise.resolve();
      }
    }

    if (typeof then === 'function') {
      let promise: Promise<unknown>;
      try {
        // Use native Promise assimilation for promises and thenables.
        promise = Promise.resolve(value);
      } catch (error) {
        reportBindingError(error, contextFor(record, 'provider'));
        return Promise.resolve();
      }

      try {
        return Promise.prototype.then.call(
          promise,
          (resolvedValue: unknown) => {
            if (isCurrent(record, generation)) {
              applyValue(record, resolvedValue);
            }
          },
          (error: unknown) => {
            // Rejections are reported even when a newer generation won.
            reportBindingError(error, contextFor(record, 'provider'));
          },
        ) as Promise<void>;
      } catch (error) {
        reportBindingError(error, contextFor(record, 'provider'));
        return Promise.resolve();
      }
    }

    if (isCurrent(record, generation)) {
      applyValue(record, value);
    }
    return Promise.resolve();
  }

  function disposeRecord(record: BindingRecord): void {
    if (!record.active) {
      return;
    }

    record.active = false;
    record.generation = Symbol();
    records.delete(record);
  }

  const noOpHandle: UiBindingHandle = Object.freeze({
    refresh: (): Promise<void> => Promise.resolve(),
    dispose: (): void => {},
  });

  function register(record: BindingRecord): UiBindingHandle {
    if (cleared) {
      return noOpHandle;
    }

    records.add(record);
    void refreshRecord(record); // Registration is synchronous; refreshRecord reports provider and setter failures.

    return Object.freeze({
      refresh: (): Promise<void> => refreshRecord(record),
      dispose: (): void => disposeRecord(record),
    });
  }

  function validateProvider(provider: UiBindingProvider): void {
    if (typeof provider !== 'function') {
      throw new TypeError('UI binding provider must be a function');
    }
  }

  const bindings: UiBindings = {
    bindText(element, provider) {
      validateProvider(provider);
      return register({
        kind: 'text',
        target: element,
        provider,
        active: true,
        generation: Symbol(),
      });
    },

    bindAttribute(element, attribute, provider) {
      validateProvider(provider);
      return register({
        kind: 'attribute',
        target: element,
        attribute,
        provider,
        active: true,
        generation: Symbol(),
      });
    },

    bindProperty(target, property, provider) {
      validateProvider(provider);
      return register({
        kind: 'property',
        target,
        property,
        provider,
        active: true,
        generation: Symbol(),
      });
    },

    refresh() {
      const snapshot = Array.from(records);
      const pending: Promise<void>[] = [];

      for (const record of snapshot) {
        pending.push(refreshRecord(record));
      }

      return Promise.all(pending).then(() => undefined);
    },

    clear() {
      if (cleared) {
        return;
      }

      cleared = true;
      for (const record of Array.from(records)) {
        disposeRecord(record);
      }
    },
  };

  return Object.freeze(bindings);
}
