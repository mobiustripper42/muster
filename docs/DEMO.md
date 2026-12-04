**The demo, stop by stop**

**Before you start**
- Load it the morning of the demo with `npm run db:reset:dev -- --seeds demo`. That empties the dev database and builds this week.
- Best Sunday to Wednesday, between 8 am and 8 pm. Closer to Saturday, or at night, the button may send nothing.
- Two windows: a wide one for the office, a narrow one for the texts page and the crew app.
- Stop 7 needs `TIME_CLOCK=1` in `.env.local`.

**Crew**
1. Shifts. Saturday has Brew 2, Brew 3 and Brew 4 with four trips each, and one X Shore tour: four shifts. Three are crewed, one has a seat open.
2. Open the shift with the open seat. Four trips, two seats, one filled.
3. The texts page. Press the button. The asks go out.
4. Narrow window, the crew app. Sign in as the captain who was asked; the code is on the texts page. Say Yes.
5. Back to Shifts. The seat is filled.
6. Narrow window, today's X Shore tour, check-in. Six guests, all signed. Tick them aboard.
7. Payroll. Last period's hours and tips, and the file that goes to payroll.

**Bookings**

8. The Brew boat's booking page, from the link the command prints. Saturday is $549, a weekday is $499. Stop at the card form.
9. Calendar, on Saturday.
10. One booking with a deposit paid and a balance due. Then the cancelled one, and its refund.
11. Purchases. Who owes what.

Afterwards, `npm run db:reset:dev` puts the usual dev world back.
