---
"feedback-board": patch
---

Exponential adapter: published insight text no longer leaks filing details into the card. The status read strips the user-input notice and the Kind, Visibility, Locale and context trailer from the body (`parseTrackerBody`) and the "[Bug] " prefix from the title, as the GitHub adapter does; a team rewrite without trailer still replaces the card text. `exponential({ baseUrl })` now throws at startup unless the URL is https (plain http only for `localhost` and `127.0.0.1`), and calls to Exponential no longer follow redirects (`redirect: "error"`), so signed refs are never resent to another URL. A status row with a `canonicalRef` (not sent by Exponential today) sets `TrackerStatus.duplicateOf`, so sync links the duplicate to its canonical's card. README: the tracker gets no user id, name or space, but every context line goes into the trailer, so hosts must not put personal data in context.
