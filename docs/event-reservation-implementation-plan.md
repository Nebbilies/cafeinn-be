# BL-052 special-event reservations, lookup, and cancellation

This plan covers free online and staff-assisted reservations for published special events, verified guest lookup and self-cancellation, staff cancellation, hold expiry, no-show status, and confirmation email with resend. Capacity is measured in people. Staff can assign a table at admission. Any announced surcharge is assessed for actual arrivals and collected at the cafe. The reservation workflow has no tickets, prepayment, or payment records.

BL-052 builds on BL-049 schedule publication and BL-051 public program lookup from `main`. Reservations can be verified with check-in fixtures and released before live admission. The admission workflow owns check-in writes and surcharge assessment. Both workflows use the same lock and capacity rules below. Business sources are BM17/QD33–QD36, the KH03/KH06 flows in Progress Report 2, and the supplied staged-arrival and direct-admission scenarios.

## Backend implementation

The API is implemented in [event reservations](../src/modules/event-reservations/event-reservations.routes.ts). See [OpenAPI](../src/config/event-reservations-openapi.ts) for the exact request and response schemas. A client reads booking terms first, then sends the returned `termsToken` with its booking intent. A changed offer returns `409 EVENT_BOOKING_TERMS_CHANGED` and the new `currentTerms`. The customer must confirm the new terms. Guest management uses the Bearer credential from verification. Staff endpoints use the existing cookie session and `events.manage`.

Configure `EVENT_BOOKING_SECRET` with a stable random value of at least 32 characters and set up the shared SMTP service. OTPs expire after ten minutes with five attempts and a one-minute send cooldown per address. Management tokens expire after 15 minutes. When the customer web origin differs from the staff origin, set `EVENT_BOOKING_ORIGIN` to the customer frontend origin. The receipt reports `SENT`, `FAILED`, `UNCERTAIN`, or `NO_EMAIL` separately from the committed booking. The expiry worker starts with the database-enabled server and reconciles in bounded batches.

Run `npm run test:event-bookings:db` with `EVENT_BOOKING_TEST_DATABASE_URL` set to an empty, migrated loopback MySQL schema prefixed with `cafeinn_bl052_`. The suite covers actual MySQL capacity, customer deduplication, staff scope, the no-show boundary, verification attempts, rollback, and serialized races. The test represents admission using fixture check-ins pending the live admission workflow.

The implementation passed 166 offline tests, eight isolated MySQL 9.6.0 scenarios, Prisma validation and generation, typecheck, lint, and build. Bypassing the capacity, duplicate, and exact expiry guards made their targeted tests fail. The restored implementation passed again. A compiled-server smoke verified startup hold reconciliation, liveness, OpenAPI, and Swagger. The MySQL fixture was removed after verification. The HTTP suite uses a test mail transport.

The follow-up review verified that the lock regression fails with the old Prisma metadata path and passes with the adapter's nested MySQL error code. The isolated MySQL suite also confirmed the intended audit trigger caused the rollback, with zero new reservations and audit records until the HTTP retry succeeded.

## Booking rules

- Accept new online and staff-assisted reservations only for a published `SPECIAL` with an effective schedule, an eligible venue, and registration still open. Reuse `bookingAllowedFor` for the disruption gate and registration deadline. Recheck under lock that the requested headcount fits and that the published booking terms acknowledged by the customer still apply. Return the current terms for reconfirmation if they changed. `registrationDeadline`, `cancellationDeadline`, and `holdUntil` have separate purposes. See the [booking policy](../src/modules/programs/program-booking-policy.ts) and [BL-049 decisions](decision_log.md#bl-049-versioned-event-schedules).
- Require representative name, phone, and positive guest count in both flows. Online booking requires verified email. Staff-assisted booking accepts optional email and records the authorized employee, that the guest confirmed the request, and that the staff member disclosed the published surcharge. Reuse `events.manage` for staff operations. Use the existing `ONLINE` and `STAFF_ASSISTED` channels.
- Compare normalized phone numbers across live reservations for the same event, including both booking channels. Perform the check in the creation transaction. Normalize each new phone before storage and recognize alternate formats on existing records. A historical row with no usable phone cannot participate in this check. Email continues to authorize online booking and guest management and remains available for confirmation delivery.
- A live candidate is an unexpired hold with remaining places or an `ARRIVED` booking while the event can still take reservations. Proposed policy preserves the original booking as live once its group has fully arrived. `CANCELLED`, `HOLD_EXPIRED`, and `NO_SHOW` do not block a new booking under the normal eligibility checks. A customer cancellation releases the hold only before `cancellationDeadline` and only if no batch has recorded an arrival. A repeat cancellation of an already cancelled booking returns its current state through the same authorized lookup.
- Staff may cancel an active hold at a guest's request after the self-cancellation deadline when the group has zero recorded arrivals. For a partially arrived group, only the event change or event cancellation workflow may release the hold early. Ordinary expiry still releases the remaining unadmitted places. Prior check-ins and charges remain intact.
- Compute and store `holdUntil` from the event start plus configured hold minutes, capped at event end, using the existing time helper. Effective held seats reach zero at `holdUntil <= now`, including the remainder of a partially arrived group. Persist `HOLD_EXPIRED` for such bookings, then mark a never-arrived, uncancelled booking `NO_SHOW` at event end for a concluded event. A partially arrived group keeps its attendance and does not become a no-show. Return the effective state even when the status reconciliation worker has yet to run.
- Use the confirmed display code `SK-` plus the existing numeric booking ID with a minimum width of six digits. Parse only canonical codes and allow IDs longer than six digits. Treat the code as a reference. Guest access requires proof of the registered email, and staff access requires the event permission. Staff lookup is scoped to a selected event. A code miss lets staff search by contact and verify a match before admission. A booking without email remains manageable through staff.

## Customer and staff flows

| Flow | Behavior |
| --- | --- |
| KH03 online booking | Present event, headcount, surcharge per person, and payment-at-cafe terms. Request a code to the email given with the booking. Submit the code and the same booking details. On success create one `HELD` booking with its audit record and return the code and hold deadline. The OTP step reserves no places. |
| KH06 guest lookup and cancellation | Start with the email used to book and verify an OTP before returning any booking data. A short-lived management credential grants access to event reservations for that verified address. Apply that email scope again on cancel or resend. Return the guest's bookings, effective state, dates, remaining hold, and whether self-cancellation is allowed, with a reason when unavailable. Contact search for other customers is a staff operation. |
| Staff-assisted booking | Authorize, show the current surcharge, record the guest's confirmation, and follow the same eligibility, duplicate, and capacity checks as online booking. Give the code to the guest. When email is available, send the confirmation after commit. |
| Staff lookup and cancellation | Authorize and scope to one event. Search exact code or supported normalized contact, then select the intended booking. Recheck the event, active hold, and zero-arrival requirement under lock on cancellation. Record the actor, reason, and released count. |
| Confirmation and resend | Send via `sendMail` after the transaction commits. Include the booking code, event and time, headcount, disclosed surcharge and hold deadline. An SMTP failure leaves the booking valid and offers a verified resend. A resend reads the current booking and current eligibility, and reports delivery failure separately. A cancelled or superseded booking cannot be presented as an active reservation. A staff-assisted booking without email gets the booking code without email delivery. |

Reuse the existing `VerificationCode` storage with `EMAIL_VERIFICATION`. Bind each challenge to its normalized email and action. A creation challenge also binds the event and submitted intent, including the acknowledged terms. Use the existing hash/expiry/attempt fields and verify the scope as part of the digest so a code issued for one action or booking intent cannot authorize a different one. Consume a valid creation challenge in the booking transaction and issue a management credential only after a lookup challenge is consumed. Persist failed verification attempts even when the HTTP response is an error. Scope any management credential to event bookings, use a server-configured signing key, and keep short expiry. Define send cooldown and attempt limits, combine them with endpoint rate limits, and keep challenge responses independent of whether bookings exist for the email. Keep contact data and credentials out of URLs and logs. Apply `Cache-Control: private, no-store` and configure allowed guest and staff origins.

If a booking succeeds but the response is lost, the same consumed challenge cannot create a second booking. An authenticated guest can recover its code through KH06 and staff can use their scoped lookup. The reservation scope does not promise replay of the original HTTP response.

## Shared transaction and check-in contract

Use one `ReadCommitted` transaction for each state change. Staff authorization takes the employee lock first. Reuse `lockProgramContext` for area → program locking. Guest creation takes the program context before consuming its OTP row. Recheck all mutable data and use one server timestamp after the needed locks. Reject a stale program or exhausted retry with a documented conflict. Treat an out-of-scope ID or code as absent. Keep business updates and audits atomic. Send email only after commit.

Expose [the existing seat-usage query](../src/modules/programs/event-seat-availability.repository.ts) through the programs public interface for reservation and admission writers. Reuse the same calculation for BL-051 public reads and all capacity decisions.

```text
arrived   = sum of accepted check-in guest counts for the event
held      = sum of max(0, booked guests - arrivals linked to that booking)
            for HELD or PARTIALLY_ARRIVED bookings with holdUntil > now
available = max(0, capacityLimit - arrived - held)
```

Creation reserves the entire requested headcount only if it fits. Expiry and cancellation release only the unadmitted remainder. BL-049 already uses the program lock when cancelling active unadmitted places on event cancellation or a replacement that changes booking terms. Retain those effects, including notices to affected contacts and preservation of prior attendance and charges.

| Admission scenario | Contract with the reservation workflow |
| --- | --- |
| Several arrivals for one booking | Staff first verify the scoped lookup result. Admission takes the same program lock and rechecks eligibility, then reuses the booking's single attendance. A batch transfers the covered quantity from held to arrived. Guests beyond the hold within that batch use general availability. After an earlier batch has already brought the booking to `ARRIVED`, any additional guests are admitted through a separate direct attendance using general availability. The admission receipt records the employee, count, timestamp, optional eligible table, and any unpaid surcharge for that batch. A stale surcharge requires reconfirmation before recording the batch. |
| Expired or cancelled hold | Report the reason and keep earlier arrivals and charges. A later arrival can be submitted explicitly as direct admission using general availability. The old booking supplies zero held places. |
| Duplicate check-in submission | The admission owner returns the previous committed batch for a repeated operation key and payload. Neither headcount nor surcharge increases. This rule covers a repeated staff action. The check-in plan documents the data needed to identify an individual across separately submitted actions. |
| Walk-in or guests already seated | Authorize staff and admit only actual consenting guests during an eligible special event. The shared check-in constant opens admission 15 minutes before the event by default. Admission closes at `endsAt`. Use general availability, record representative and contact, and assess surcharge for that batch. A decline, insufficient capacity, an ineligible program, or a recurring activity causes no admission or surcharge writes. Staff may offer the regular area if a table is available. |

Reconcile expiry and no-show in a bounded background operation over due events. Each event transaction takes the same program lock, rereads candidates, and changes only rows that still qualify. Make retries and repeated worker runs safe, including when check-in or event cancellation committed first. Use the existing audit actions `BOOKING_CREATED`, `BOOKING_CANCELLED`, and `BOOKING_HOLD_RELEASED` for genuine decisions and seat release. Record `NO_SHOW` as a status transition without counting the same released seats again. Keep previous check-ins, payment records, and audit history intact.

## HTTP contract

The routes below are available for KH03/KH06 and the staff screens. Pass contact data, codes, and credentials in request bodies or the appropriate authorization header. Staff routes use the cookie session and `events.manage`.

| Operation | Endpoint | Main result |
| --- | --- | --- |
| Read the current offer | `GET /api/v1/public/programs/:programId/booking-terms` | `200` with the current event terms, deadlines, and `termsToken`. |
| Request booking or management OTP | `POST /api/v1/public/event-bookings/verification/request` | `202` with a challenge reference and generic send response. |
| Verify and create online reservation | `POST /api/v1/public/programs/:programId/bookings` | `201` with the booking receipt and a confirmation delivery result. |
| Verify management OTP | `POST /api/v1/public/event-bookings/verification/confirm` | `200` with short-lived management access. |
| Find own reservations | `POST /api/v1/public/event-bookings/lookup` | `200` with verified bookings and action eligibility. |
| Self-cancel or resend | `POST /api/v1/public/event-bookings/cancel` and `POST /api/v1/public/event-bookings/resend` | Current booking after cancellation or a confirmation delivery result. |
| Staff-assisted create | `POST /api/v1/programs/:programId/bookings` | `201` with the booking receipt and a confirmation delivery result. |
| Staff lookup | `POST /api/v1/programs/:programId/bookings/lookup` | `200` with scoped matches. The admission screen can use this same route. |
| Staff cancel or resend | `POST /api/v1/programs/:programId/bookings/cancel` and `POST /api/v1/programs/:programId/bookings/resend` | Current booking after cancellation or a confirmation delivery result. |

For lists use the existing pagination contract, apply identical filters to rows and count in `RepeatableRead`, and order by a relevant timestamp plus booking ID. DTOs should expose the code, event summary, channel, counts, deadlines, state, and allowed actions appropriate to the caller. Proposed conflict codes include `EVENT_REGISTRATION_CLOSED`, `EVENT_CAPACITY_EXCEEDED`, `EVENT_BOOKING_DUPLICATE`, `EVENT_BOOKING_TERMS_CHANGED`, `BOOKING_CANCELLATION_CLOSED`, `BOOKING_ALREADY_CHECKED_IN`, and `EVENT_BOOKING_CONFLICT`. Use a common unavailable response for a booking outside the caller's scope and generic errors for invalid or expired verification. Document rate-limit and email failure responses. Keep authorization errors distinct from schema validation and business conflicts.

## Implementation and verification

1. Confirm the remaining policy decisions and align routes, DTOs, and lookup ownership with the client and check-in plan. Keep `src/modules/event-reservations/` separate from the current room-booking helpers. Reuse the public program, audit, notification, transaction, and pagination interfaces.
2. Add guest verification, own-booking management, and staff authorization. Implement the shared locked creation and cancellation path, including terms revalidation, duplicate detection, and state reasons. Wire receipt email and resend after commit.
3. Add bounded expiry and no-show reconciliation with restart and repeated-run coverage. Verify seat counts at the exact boundary before and after reconciliation. Keep BL-049 event cancellation and replacement behavior compatible with online and staff-created bookings.
4. Mount routes and compose OpenAPI. Verify `/api-docs.json` and `/api-docs/`, use `tests/support/http-contract.ts` for shared staff HTTP checks, and run `db:validate`, `db:generate`, `typecheck`, `lint`, `test`, and `build`. Exercise concurrency and rollback on an authorized disposable MySQL target.
5. Verify the integration with live admission when available. Until then, use fixture attendance and check-in rows to prove the reservation-side calculation and cancellation guards. Keep the live two-writer race as an integration acceptance case.

| Acceptance case | Expected result |
| --- | --- |
| Two requests compete for the last places | At most the available places commit. Test both online versus staff creation and creation versus publication or cancellation. |
| Duplicate and rebooking | The same normalized phone conflicts across booking channels even with different emails. The same email can be used with distinct phones. Concurrent requests commit at most one live booking for a phone within the event. A completed cancellation permits a later eligible reservation. |
| OTP expiry, resend, and scope | Wrong, expired, replayed, or wrong-flow codes cannot authorize access. An email holder sees only their own guest bookings. Guessed codes and cross-event IDs reveal no booking details. |
| SMTP fails after a booking commits | Booking and hold remain valid. Verified resend sends a confirmation for the same booking and consumes no capacity. |
| Deadlines and partial arrival | Self-cancel fails exactly at the cutoff or after any recorded arrival. Staff can cancel a still-active hold after the guest cutoff with zero arrivals. Staff cancellation rejects partially arrived groups. A five-person booking with two arrivals releases three places at the hold boundary and retains two arrivals. A never-arrived booking becomes a no-show only at event end. |
| Booking terms change during OTP verification | Confirmation validates the current published schedule and terms. Reject the stale offer without creating a booking and show the terms that now require acknowledgement. |
| Batch admission and direct admission | Batches on one booking use one attendance, reduce the hold by covered arrivals, and use general capacity for excess guests within the batch. Guests joining after the booking reached `ARRIVED` start a separate direct attendance. Replayed operations return the prior receipt. Expired or cancelled bookings confer no hold. Direct admission requires consent and sufficient general capacity. Verify admission at exactly the configured opening time, one millisecond before it, and exactly at event end. |
| Rollback and races | Failure between a business write and its audit rolls back both. Race cancellation or reconciliation against check-in on the real lock and keep prior committed check-ins intact. Use bounded gate waits and settle every worker. Bypass each targeted regression guard once to confirm its test fails, then restore and rerun. |

## Decisions and database approval

- The owner selected normalized phone for duplicate detection across both channels and a display code derived from the existing ID. Staff can cancel after the guest deadline while a hold remains and no one has checked in. After partial arrival, early release requires a change or cancellation of the event.
- The owner confirmed a code constant with a default of 15 minutes for early admission and separate direct attendance for guests joining a booking that already reached `ARRIVED`. The early window uses the same locked capacity checks and leaves the registration, self-cancellation, and hold deadlines independent.
- The proposed reservation baseline uses existing `Program`, `SpecialEvent`, `EventBooking`, `VerificationCode`, attendance, and audit storage. If an additional table, column, index, constraint, data backfill, or schema migration becomes necessary, first ask the owner with the exact change, why existing storage is insufficient, and the impact on existing rows and rollback. Obtain approval before editing the schema or migration artifacts. Coordinate any migration execution or access to a shared database separately. Any persistence proposal for check-in metadata or durable operation keys goes through the same review.
