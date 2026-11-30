// A request Deneb refuses on purpose (bad input, a conflict, no access): answered with its own 4xx status, so a game
// server takes it as "not applied" and keeps using Deneb. Any other error is a bug and answered with 500
export class ClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string = code, details?: Record<string, unknown>) {
    super(message);
    this.name = "ClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
