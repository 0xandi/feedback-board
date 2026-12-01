import type { Messages } from "../messages.js";

const stages = {
  received: "Received",
  reviewing: "Reviewing",
  planned: "Planned",
  in_progress: "In progress",
  done: "Shipped",
  closed: "Closed",
};

/** English without the `ui` texts: what `feedback-board/client` builds in. */
const en = {
  kinds: { feature: "Feature request", bug: "Bug report" },
  stages: { feature: stages, bug: { ...stages, done: "Fixed" } },
  errors: {
    invalid: ({ field, max }, intl) => {
      const what = field === "title" ? "title" : field === "body" ? "description" : "text";
      if (max !== undefined) {
        return intl.plural(max, { one: `The ${what} can have at most # character.`, other: `The ${what} can have at most # characters.` });
      }
      return field === "title" ? "Please enter a title of at least 3 characters." : "Please check your input.";
    },
    limit: ({ limit }) =>
      limit === "openCardsPerUser"
        ? "You have many open cards. Please wait until some are resolved."
        : limit === "cardsPerSpacePerDay"
          ? "This board received many cards today. Please try again tomorrow."
          : "You have added a lot of cards today. Please try again tomorrow.",
    rate: ({ retryAfter }, intl) =>
      retryAfter
        ? intl.plural(retryAfter, {
            one: "You are voting very fast. Please wait # second.",
            other: "You are voting very fast. Please wait # seconds.",
          })
        : "You are voting very fast. Please wait a moment.",
    conflict: "This card can no longer be changed.",
    not_found: "This card no longer exists.",
    forbidden: "You cannot do this.",
    unauthorized: "Please sign in to use the board.",
    network: "Could not reach the server. Check your connection and try again.",
    server: "Something went wrong. Please try again.",
  },
} satisfies Messages;

export default en as Messages;
