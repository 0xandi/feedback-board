---
status: accepted
date: 2026-11-30
---

# The board shows a changelog but never writes one

The Changelog tab reads from a pluggable changelog source (`fromJson`, `fromRss`, `fromTracker`); the Exponential adapter reads Exponential's approved public workspace updates. The board has no editor for changelog entries, because teams already write that story in their tracker. "You asked, we shipped" is not a separate feature: it is the board's Shipped column, filled by tracker stages, showing recent cards (about 90 days).
