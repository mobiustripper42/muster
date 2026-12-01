---
schema: 1
id: DEC-207
title: "A booking's link shows only that booking while phones are unverified"
topic: "Reservations & payments"
status: "active"
date: "2026-12-01"
ruling: "A customer's page shows the booking its link opens and no other booking. Checkout still files a booking under the customer who has the typed phone number, and only an admin sees that record."
claims:
  - kind: "spec"
    target: "2.8.12"
  - kind: "file"
    target: "app/b/[code]/load.ts"
  - kind: "file"
    target: "src/customers/resolve.ts"
revisit_if: "The phone is proven at checkout, or customers ask for a page of their trips"
amends_spec:
  - section: "2.8"
    scope: "2.8.12: the page shows the booking its link opens and no other booking"
---

## DEC-207: A booking's link shows only that booking while phones are unverified

Issue #1213. The merge stays: checkout files a booking under whichever customer has the typed phone
(`src/customers/resolve.ts`), so a stranger's booking can sit under someone else's record, where only an
admin sees it. What changed is the page: it no longer lists the customer's other bookings, so nothing
about another booking reaches whoever holds a link (`app/b/[code]/load.ts`).

- *Rejected: proving the phone with a texted code.* Issue #1129 turned it down for the friction it puts
  on every checkout.
- **A saved card belongs to the booking, not the customer record** (`src/reservations/balance-charge.ts:183`),
  so the merge never reaches a card.
- **No number a customer is told goes in the record.**
