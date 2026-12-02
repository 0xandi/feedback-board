# Feedback Board

An in-app board where the signed-in users of a host app request features, report bugs, vote, and see what shipped. It runs inside the host app and hands the requests to the team's tracker.

## Language

### Where the board runs

**Host**:
The app that embeds the board, with its own users, login and Postgres database.
_Avoid_: Client, consumer, tenant

**Space**:
One separate board inside a host. Users see only the cards of their own space. Single-board hosts use one default space; multi-customer hosts use one space per customer company.
_Avoid_: Scope, tenant, workspace, organisation

**Operator**:
A host user the host marks as part of the team running the board. Operators can hide, publish and unpublish cards, write cards as the team and merge cards; without a tracker they also move their stage. With a tracker, their publish decision overrides the tracker's.
_Avoid_: Admin, moderator, owner

**Operator key**:
A secret that lets the CLI (and an agent using it) act as an operator over the board's HTTP routes. Full rights by default, optionally read-only; the host stores only its hash.
_Avoid_: API key, token, access token

### Cards

**Card**:
One feature request or bug report on the board.
_Avoid_: Ticket, issue, item, post, insight (the tracker-side record)

**Kind**:
Whether a card is a **Feature request** or a **Bug report**.
_Avoid_: Type, category

**Feature request**:
A card asking for something new or different.
_Avoid_: Idea, suggestion, feature (the tracker-side unit of work)

**Bug report**:
A card saying something does not work.
_Avoid_: Issue, defect

**Author**:
The user who created a card, or the team for a card an operator wrote. Team cards are published when created and their text stays editable by operators.
_Avoid_: Topic, header card (a card written by the team is just a card)

**Context**:
Facts about where a card was created (page, app version, browser, recent errors), captured automatically or added by the host's hook, visible to the team only. The bug form lists it as "Technical details" and the user can remove any line.
_Avoid_: Metadata, environment

**Stage**:
Where a card is in its life: received, reviewing, planned, in progress, done, closed. Shown as columns; the done column is labelled Shipped (features) or Fixed (bugs).
_Avoid_: Status (the tracker's own word), state, column

**Shareable**:
A card whose author allowed it to be shown to other users once the team has reviewed it. Chosen by the author when writing the card ("Share on the public board"), off by default. A card that is not shareable is never shown to other users, whatever the tracker says.
_Avoid_: Public, opt-in, consent flag

**Published**:
A shareable card the team has reviewed and released for other users to see. Unpublished cards are visible only to their author and operators. Set by the tracker or by an operator; once an operator publishes or unpublishes a card (the **operator decision**), that decision holds and sync never changes it.
_Avoid_: Approved, public, visible

**Visibility mode**:
Per kind, which published cards other users see: all published (public), only published ones that are done (resolved), or none (private).

**Hidden**:
A card an operator removed from the board (spam, abuse). Overrides everything else.
_Avoid_: Deleted, banned

**Merged**:
A card the team placed under another card that asks for the same thing (also a duplicate link that comes from the tracker). It shows "merged into" the other card and its stage; its author and voters follow that card, and they count toward its votes once each.
_Avoid_: Duplicate, topic, grouped, child

### Votes and weight

**Vote**:
One user saying "I want this" on a feature request, or "Affects me too" on a bug report. One per user per card, revocable, never on your own card.
_Avoid_: Upvote, like, reaction, +1

**Voter**:
A user who voted on a card.

**Segment**:
A label the host gives a voter (for example free or pro), stamped on the vote when it is cast.
_Avoid_: Tier, plan, group

**Vote factor**:
How much one vote counts, set by its segment. 1 unless the host says otherwise.
_Avoid_: Weight (that is the total), multiplier

**Weight**:
The total of a card's vote factors: the number a tracker sorts by. Always shown next to the raw voter count so it can be explained.
_Avoid_: Score, demand, signal, priority

**Weight snapshot**:
The absolute totals for one card from one source (voters, voters per segment, weight), sent to the tracker in place of individual votes.
_Avoid_: Delta, vote event

**Source**:
The board instance a weight snapshot comes from, so one tracker record can show weight per product.

### Tracker

**Tracker**:
The team's product tool that receives cards and decides their stage (Exponential first, GitHub Issues next).
_Avoid_: Backend, integration, provider

**Tracker adapter**:
The piece that speaks one tracker's API: files cards, reads stages back, pushes weight snapshots.
_Avoid_: Plugin, connector, driver

**Ref**:
The tracker's reference for a filed card, used for every later read or write about it.
_Avoid_: External id, tracker id

**Sync**:
One run that files new cards with the tracker, reads their stages back and pushes changed weight snapshots.
_Avoid_: Poll, refresh, import

### Following and updates

**Follower**:
A user who hears about a card's changes: its author and its voters.
_Avoid_: Subscriber, watcher

**Update**:
A stage change on a followed card (or on the card it was merged into), or the card being merged or unmerged, that the follower has not seen yet. The board exposes updates; the host decides how to show them.
_Avoid_: Notification (the host's delivery), alert, message

### Changelog

**Changelog**:
The team's curated account of what shipped, shown in its own tab and read from a changelog source. Not the Shipped column.
_Avoid_: Release notes, what's new, updates

**Changelog source**:
Where the changelog is read from: a JSON file, an RSS feed, or the tracker.
