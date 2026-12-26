import {
  isStableId,
  operationContextError,
  type BookId,
  type OperationContext,
} from './contracts';

type Scope = {
  readonly bookId: BookId;
  readonly kind: 'knowledge' | 'explicit' | 'standalone';
  readonly owner: object;
  readonly input: OperationContext;
  readonly captured: OperationContext;
  readonly context: OperationContext;
};

type Active = {
  readonly scope: Scope;
  busy: boolean;
  closed: boolean;
};

// Keep the issued association after release; a derivation may never become a standalone write.
const issued = new WeakMap<OperationContext, Scope | null>();

export function bookArtifactFollowThrough(
  context: OperationContext,
): OperationContext {
  const derived = Object.freeze({
    ...context,
    signal: new AbortController().signal,
  });
  issued.set(derived, issued.get(context) ?? null);
  return derived;
}

function makeScope(
  bookId: BookId,
  input: OperationContext,
  kind: Scope['kind'],
  owner = Object.freeze({}),
): Scope {
  const captured = { ...input };
  const context = kind === 'knowledge'
    ? Object.freeze({ ...captured, bookId })
    : input;

  return {
    bookId,
    kind,
    owner,
    input,
    captured,
    context,
  };
}

function matchesInput(scope: Scope, context: OperationContext): boolean {
  return context === scope.input
    && context.operationId === scope.captured.operationId
    && context.bookId === scope.captured.bookId
    && context.generation === scope.captured.generation
    && context.signal === scope.captured.signal;
}

export class BookArtifactScopes {
  private readonly active = new Map<BookId, Active>();
  private readonly owners = new WeakMap<object, Scope>();
  private readonly beginInputs = new WeakSet<OperationContext>();
  private readonly standalone = new WeakMap<OperationContext, Map<BookId, Scope>>();

  begin(
    bookId: BookId,
    context: OperationContext,
    kind: 'knowledge' | 'explicit',
    owner?: object,
  ) {
    if (operationContextError(context) !== null) return undefined;
    if (context.signal.aborted) return undefined;
    if (!isStableId(bookId)) return undefined;
    if (issued.has(context)) return undefined;

    const inputBookId = context.bookId;
    if (inputBookId !== undefined && inputBookId !== bookId) return undefined;
    if (this.active.has(bookId)) return undefined;

    if (owner !== undefined) {
      if (kind !== 'knowledge') return undefined;
      const previous = this.owners.get(owner);
      if (previous?.kind !== 'knowledge' || previous.bookId !== bookId) {
        return undefined;
      }
    }

    const scope = makeScope(bookId, context, kind, owner);
    const active: Active = { scope, busy: false, closed: false };
    this.active.set(bookId, active);
    this.owners.set(scope.owner, scope);
    this.beginInputs.add(context);
    if (kind === 'knowledge') issued.set(scope.context, scope);

    return {
      owner: scope.owner,
      context: scope.context,
      end: () => {
        if (kind === 'explicit') this.owners.delete(scope.owner);
        this.close(active);
      },
    };
  }

  write(bookId: BookId, context: OperationContext, explicitOwner?: object) {
    const active = this.active.get(bookId);
    if (active !== undefined) {
      const { scope } = active;
      const matches = scope.kind === 'knowledge'
        ? issued.get(context) === scope
        : matchesInput(scope, context);
      if (!matches) return undefined;

      const expectedOwner = scope.kind === 'explicit' ? scope.owner : undefined;
      if (explicitOwner !== expectedOwner) return undefined;
      return this.enter(scope, active);
    }

    if (explicitOwner !== undefined || issued.has(context) || this.beginInputs.has(context)) {
      return undefined;
    }

    const existing = this.standalone.get(context);
    const previous = existing?.get(bookId);
    const scope = previous === undefined || context.generation > previous.captured.generation
      ? makeScope(bookId, context, 'standalone')
      : previous;
    if (!matchesInput(scope, context)) return undefined;

    const byBook = existing ?? new Map<BookId, Scope>();
    byBook.set(bookId, scope);
    this.standalone.set(context, byBook);
    return this.enter(scope, undefined);
  }

  retire(bookId: BookId, context: OperationContext, owner?: object) {
    const scope = owner === undefined
      ? this.standalone.get(context)?.get(bookId)
      : this.owners.get(owner);
    if (scope === undefined || scope.bookId !== bookId) return undefined;

    const active = this.active.get(bookId);
    if (scope.kind === 'knowledge') {
      const matches = (owner !== undefined && matchesInput(scope, context))
        || (active !== undefined
          ? issued.get(context) === scope
          : context === scope.context);
      if (!matches) return undefined;
    } else {
      if (!matchesInput(scope, context)) return undefined;
      if (scope.kind === 'explicit' && active?.scope !== scope) return undefined;
    }

    return this.enter(scope, active);
  }

  ordinary(bookId: BookId, context: OperationContext) {
    const active = this.active.get(bookId);
    if (active === undefined || active.scope.kind !== 'knowledge') return undefined;
    if (issued.get(context) !== active.scope) return undefined;
    return this.enter(active.scope, active);
  }

  private enter(scope: Scope, existing: Active | undefined) {
    const temporary = existing === undefined;
    const active: Active = existing ?? { scope, busy: false, closed: false };
    if (active.scope !== scope || active.busy || active.closed) return undefined;

    if (temporary) this.active.set(scope.bookId, active);
    active.busy = true;
    let released = false;

    return {
      owner: scope.owner,
      current: (bookId: BookId): OperationContext | undefined => {
        if (released || active.closed || this.active.get(bookId) !== active) {
          return undefined;
        }
        return scope.captured;
      },
      end: () => {
        if (released) return;
        released = true;
        active.busy = false;
        if (temporary || active.closed) this.close(active);
      },
    };
  }

  private close(active: Active): void {
    active.closed = true;
    const { bookId } = active.scope;
    // A late end cannot discard a borrowed turn or a later scope for this Book.
    if (!active.busy && this.active.get(bookId) === active) {
      this.active.delete(bookId);
    }
  }
}
