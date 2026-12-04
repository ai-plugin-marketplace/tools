class RepositoryInternalError extends Error {}

export function rethrowRepositoryInternalError(error: unknown): void {
  if (error instanceof RepositoryInternalError) throw error;
}

export function invalidRepositoryInput(kind: string): Error {
  return new RepositoryInternalError(`Internal error: expected a genuine repository ${kind}.`);
}

export function isRepositoryObject(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null;
}
