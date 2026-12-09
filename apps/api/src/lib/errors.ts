import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { WireErrorCode, WireValidationIssue } from "@silver/api-contracts";

export class AppError extends Error {
  public readonly statusCode: ContentfulStatusCode;
  public readonly code: WireErrorCode;
  public readonly issues?: readonly WireValidationIssue[];

  constructor(
    statusCode: ContentfulStatusCode,
    code: WireErrorCode,
    message: string,
    issues?: readonly WireValidationIssue[]
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.issues = issues;
  }
}
