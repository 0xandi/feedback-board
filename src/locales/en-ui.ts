import type { MessageIntl, UiMessages } from "../messages.js";

/** A count message: the singular and plural form, `#` is the number. */
const count =
  (one: string, other: string) =>
  ({ n }: { n: number }, intl: MessageIntl) =>
    intl.plural(n, { one, other });

/** English texts of `<feedback-board>`, built into `feedback-board/element`. */
const ui: UiMessages = {
  title: "Feedback",
  intro: "",
  tabs: {
    feature: "Feature requests",
    bug: "Bug reports",
    changelog: "Changelog",
    updated: count("# updated", "# updated"),
  },
  loading: "Loading",
  retry: "Try again",
  column: { empty: "Nothing here yet", count: count("# card", "# cards") },
  closed: ({ n }, intl) => `Closed (${intl.number(n)})`,
  new: { feature: "Request a feature", bug: "Report a bug" },
  form: {
    title: "Title",
    titlePlaceholder: { feature: "What should the app do?", bug: "What went wrong?" },
    body: "Details (optional)",
    bodyPlaceholder: {
      feature: "What would it help you do?",
      bug: "What did you do, what did you expect, and what happened?",
    },
    context: "The team also gets technical details, such as the page you are on. Only the team sees them.",
    share: "Share on the public board",
    submit: "Send",
    save: "Save",
    cancel: "Cancel",
  },
  hints: {
    heading: "Already on the board? Vote instead of adding it again.",
    found: count("# similar card", "# similar cards"),
  },
  vote: {
    feature: "I want this",
    bug: "Affects me too",
    count: count("# vote", "# votes"),
  },
  card: {
    mine: "Yours",
    private: "Only you and the team can see this",
    unpublished: "Not published",
    hidden: "Hidden",
    byTeam: "by the team",
    updated: ({ stage }) => `Moved to ${stage}`,
    by: ({ name }) => `by ${name}`,
    details: "Details",
    edit: "Edit",
    delete: "Delete",
    deleteConfirm: "Delete this card? This cannot be undone.",
    deleteKeep: "Keep",
  },
  updates: {
    banner: count("# card you follow has changed", "# cards you follow have changed"),
    markAll: "Mark all as seen",
    merged: ({ title }) => (title ? `Now merged into ${title}` : "Merged into another card"),
    unmerged: ({ title }) => (title ? `No longer merged into ${title}` : "No longer merged"),
  },
  merged: { into: ({ title, stage }) => `Merged into ${title} (${stage})` },
  operator: {
    heading: "Team actions",
    hide: "Hide",
    unhide: "Show again",
    publish: "Publish",
    unpublish: "Unpublish",
    stage: "Stage",
    merge: "Merge into",
    mergeFilter: "Find a card",
    mergeNone: "Not merged",
    context: "Context (team only)",
  },
  context: {
    title: "Technical details",
    remove: ({ label }) => `Remove ${label}`,
    empty: "No technical details attached.",
    labels: {
      page: "Page",
      appVersion: "App version",
      browser: "Browser",
      viewport: "Screen size",
      language: "Language",
      error: ({ n }) => `Recent error ${n}`,
    },
  },
  changelog: {
    empty: "Nothing here yet",
    readMore: "Read more",
    sections: { features: "New", improvements: "Improved", fixes: "Fixed" },
  },
  status: { created: "Card added", saved: "Changes saved", deleted: "Card deleted" },
};

export default ui;
