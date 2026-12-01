export type BoardErrorCode =
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit"
  | "rate";

export interface BoardErrorDetail {
  field?: "kind" | "title" | "body" | "context" | "stage" | "into" | "on" | "space" | "user" | "q" | "row" | "limit" | "cardIds" | "shareable";
  max?: number;
  limit?: "cardsPerDay" | "openCardsPerUser" | "cardsPerSpacePerDay" | "votesPerMinute" | "operatorKeyRequestsPerMinute" | "similarPerMinute";
  retryAfter?: number;
  /** A vote on a merged card: the card to vote on instead. */
  mergedInto?: string;
}

/** A rejected request. `code` is stable; `message` is English and safe to show. */
export class BoardError extends Error {
  code: BoardErrorCode;
  detail?: BoardErrorDetail;
  constructor(code: BoardErrorCode, message: string, detail?: BoardErrorDetail) {
    super(message);
    this.name = "BoardError";
    this.code = code;
    if (detail) this.detail = detail;
  }
}

export const STATUS: Record<BoardErrorCode, number> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  limit: 422,
  rate: 429,
};

export const notFound = () => new BoardError("not_found", "Card not found");
