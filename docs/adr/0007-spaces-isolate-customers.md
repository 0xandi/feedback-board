---
status: accepted
date: 2026-11-30
---

# Spaces isolate customers; their requests add up in the tracker

A space is a separate board inside one host; users see only the cards of their own space. Single-board hosts never set it (default space). When many spaces ask for the same thing, the team marks the tracker records as duplicates of one, and weight adds up through ADR-0003's sum at read time. The board never shows or suggests cards across spaces.

## Considered options

- **One shared board for all customers:** leaks one customer's requests to another.
- **Automatic cross-space duplicate suggestions to the tracker:** possible later; not needed while duplicate merge already aggregates.
- **The name "scope":** clashes with Exponential's version scopes. **"Tenant":** in nuro, tenants are renters.
