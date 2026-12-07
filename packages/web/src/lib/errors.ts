export class SteermateError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly uncertain: boolean;

  constructor(
    code: string,
    message: string,
    options: { status?: number; uncertain?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SteermateError";
    this.code = code;
    this.status = options.status;
    this.uncertain = options.uncertain ?? false;
  }
}

export function isSteermateError(error: unknown): error is SteermateError {
  return error instanceof SteermateError;
}

export function readableError(error: unknown): string {
  if (isSteermateError(error)) {
    return error.message;
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return "Something went wrong";
}
