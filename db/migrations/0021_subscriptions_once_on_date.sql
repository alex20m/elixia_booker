-- ---------------------------------------------------------------------------
-- subscriptions: a class booked for one date only
-- ---------------------------------------------------------------------------
--
-- Until now every subscription repeated weekly. A row with this date set is
-- booked for that one class date and never again; null, which is what every
-- existing row reads as, keeps meaning "every week".
--
-- The date rather than a yes/no flag, so there is nothing to mark as done: a
-- missed or paused release cannot roll on to a week nobody asked for. The row
-- stays after it is booked, because booking_history points at it and both the
-- calendar feed and the cancellation check rely on that link.
--
-- Additive and nullable, so the deployment still serving while this runs is
-- unaffected.

alter table public.subscriptions
  add column if not exists once_on_date date;
