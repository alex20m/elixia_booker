import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRepo, type MemoryRepo } from '../lib/db/memoryRepo';
import {
  addSubscription,
  buildDashboard,
  completeSetup,
  deleteAccount,
  requireConfigured,
  listCenters,
  listClasses,
  getOrCreateProfile,
  linkElixia,
  mutateSubscription,
  openSecret,
  centerDefaults,
  reindexProfile,
  runDueBookings,
  refreshInstructors,
  reviewBookedOccurrences,
  reviewListedClasses,
  reviewNextOccurrences,
  runInstructorSync,
  runReindex,
  saveCenterDefaults,
  ServiceError,
  unlinkElixia,
  updateElixiaCredentials,
  updateSettings,
} from '../lib/service';
import { releasesInRange } from '../lib/planner';
import { MockElixiaClient } from '../lib/mock';
import { ElixiaCredentialsRejected } from '../lib/types';
import type { BookingBackend } from '../lib/elixia';
import type { AppConfig } from '../lib/appConfig';
import type {
  AttemptOutcome,
  ConfiguredProfile,
  StoredTokens,
  Subscription,
} from '../lib/types';

/**
 * The application's behaviour without HTTP or a database: create a profile, link
 * a gym account, manage classes, let the cron book them.
 *
 * The in-memory repo reproduces the constraints the real schema enforces — the
 * duplicate-class unique index and cascade-on-delete — so these cover the same
 * ground the database would.
 */

const ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

let repo: MemoryRepo;
let config: AppConfig;
let nowMs: number;

function setNow(ms: number): void {
  nowMs = ms;
  vi.setSystemTime(ms);
}

/**
 * Liveness guard for the racer barrier below — deliberately not the mechanism
 * that makes it correct.
 *
 * If a booking never parks at all, the barrier would wait for it forever. That
 * is exactly what a genuine fairness regression looks like — serialise the
 * races and the second booking does not reach its sleep until the first has
 * finished — so this has to expire *before* the runner's own test timeout.
 * Otherwise the suite reports an unexplained 5s timeout instead of the
 * assertion that says what actually went wrong, and the most useful failure
 * this file can produce is the one it would lose.
 *
 * Three seconds: comfortably longer than preparing a booking takes even on a
 * loaded machine (an in-memory read and one AES decrypt), comfortably shorter
 * than the 5s default that would otherwise swallow it. Real nanoseconds, since
 * `Date` is faked in here.
 */
const BARRIER_TIMEOUT_NS = 3_000_000_000n;

/**
 * A clock for the cron that advances instantly instead of really sleeping.
 *
 * Virtual, not additive: `sleep` registers a wake-up instant and the clock
 * jumps to the earliest one still pending. Two bookings sleeping 30s side by
 * side both wake at +30s, where simply adding to the clock would push it to
 * +60s — making concurrent waits indistinguishable from consecutive ones,
 * which is the single distinction the fairness tests below are about.
 *
 * `racers` is how many bookings are expected to reach a sleep before time may
 * move, and it is what stops this clock measuring the event loop instead of the
 * code. Draining event-loop turns cannot establish "everyone is waiting now":
 * preparing a booking decrypts stored credentials, `crypto.subtle` is genuinely
 * asynchronous and off-thread, and no number of `setImmediate` turns bounds it.
 * On a loaded machine one racer could still be inside that decrypt with nothing
 * registered, so the clock would compute the earliest wake-up from a partial
 * set, jump to T-0 for whoever *had* parked, and then jump again past the
 * straggler — which then measured its own offset against a clock already
 * seconds beyond its release and reported a queue that never happened. That is
 * a real failure this suite saw on CI, and it is the shape of the very bug
 * these tests exist to catch, which is the worst possible thing to be flaky
 * about.
 *
 * Waiting for a known number of parked racers replaces that guess with a fact.
 * It is one-shot: once they have all parked and time has moved, later phases
 * (the retry loop, the mock gym's own delay) legitimately have different
 * numbers in flight, and by then every booking's first-attempt offset — the
 * only thing these tests measure — has already been recorded.
 */
const instantClock = ({ racers = 1 }: { racers?: number } = {}) => {
  const waiters: { at: number; wake: () => void }[] = [];
  let pumping = false;
  let barrierCleared = false;

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    while (waiters.length > 0) {
      if (!barrierCleared) {
        const startedAt = process.hrtime.bigint();
        while (
          waiters.length < racers &&
          process.hrtime.bigint() - startedAt < BARRIER_TIMEOUT_NS
        ) {
          await new Promise((r) => setImmediate(r));
        }
        barrierCleared = true;
      }

      // Let everything that can make progress at the current instant do so, so
      // the clock only moves when the run is genuinely waiting on it.
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));

      const earliest = Math.min(...waiters.map((w) => w.at));
      if (earliest > nowMs) setNow(earliest);

      const ready = waiters.filter((w) => w.at <= nowMs);
      for (const w of ready) waiters.splice(waiters.indexOf(w), 1);
      for (const w of ready) w.wake();
    }
    pumping = false;
  }

  return {
    now: () => nowMs,
    sleep: (ms: number) =>
      new Promise<void>((wake) => {
        waiters.push({ at: nowMs + ms, wake });
        void pump();
      }),
  };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  nowMs = Date.parse('2026-08-04T05:00:00Z'); // a Tuesday, 08:00 in Helsinki
  vi.setSystemTime(nowMs);

  repo = createMemoryRepo();
  config = {
    repo,
    encryptionKey: ENCRYPTION_KEY,
    dryRun: false,
    mock: true,
    ephemeralStore: true,
  };
});

afterEach(() => {
  vi.useRealTimers();
});

const BODYPUMP = {
  className: 'Bodypump',
  center: 'Tapiola',
  weekday: 'tuesday',
  startTime: '09:00',
};

/**
 * The answers every fixture below is built on.
 *
 * Spelled out rather than defaulted, because the app has no defaults: a
 * profile is unconfigured until someone chooses, and nothing here — linking a
 * gym account included — is reachable before that.
 */
const SETUP = {
  bookingWindowDays: 7,
  timeZone: 'Europe/Helsinki',
  notifyChannel: 'email',
  notifyEmail: 'me@example.com',
};

/** A profile through setup, with a working Elixia link. */
async function linkedProfile(
  userId = USER_ID,
  email = 'gym@example.com',
): Promise<ConfiguredProfile> {
  const profile = await getOrCreateProfile(config, userId);
  const configured = await completeSetup(config, profile, SETUP, nowMs);
  await linkElixia(config, configured, email, 'correct-horse', nowMs);
  return requireConfigured((await repo.getProfile(userId))!);
}

function firstRelease(sub: Subscription, windowDays = 7): number {
  const release = releasesInRange(
    { ...sub, bookingWindowDays: windowDays },
    nowMs,
    nowMs + 21 * 86_400_000,
    { timeZone: 'Europe/Helsinki', bookingWindowDays: windowDays },
  )[0];
  if (!release) throw new Error('no release found for fixture');
  return release.releaseEpochMs;
}

/** The classDate of a subscription's soonest upcoming occurrence. */
function firstClassDate(sub: Subscription, windowDays = 7): string {
  const release = releasesInRange(
    { ...sub, bookingWindowDays: windowDays },
    nowMs,
    nowMs + 21 * 86_400_000,
    { timeZone: 'Europe/Helsinki', bookingWindowDays: windowDays },
  )[0];
  if (!release) throw new Error('no release found for fixture');
  return release.classDate;
}

describe('profiles', () => {
  it('creates a profile on first use with nothing chosen for the user', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);

    expect(profile.id).toBe(USER_ID);
    expect(profile.bookingWindowDays).toBeUndefined();
    expect(profile.timeZone).toBeUndefined();
    expect(profile.elixiaStatus).toBe('unlinked');
  });

  it('returns the same profile on later calls rather than resetting it', async () => {
    const first = await getOrCreateProfile(config, USER_ID);
    const configured = await completeSetup(config, first, SETUP, nowMs);
    await updateSettings(
      config,
      configured,
      { ...SETUP, bookingWindowDays: 14, timeZone: 'Europe/Stockholm' },
      nowMs,
    );

    const second = await getOrCreateProfile(config, USER_ID);
    expect(second.bookingWindowDays).toBe(14);
    expect(second.timeZone).toBe('Europe/Stockholm');
  });

  it('deleting an account wipes its profile, sealed Elixia secret and subscriptions, leaving other accounts alone', async () => {
    const alice = await linkedProfile(USER_ID);
    await addSubscription(config, alice, BODYPUMP, nowMs);
    const bob = await linkedProfile(OTHER_ID, 'other@example.com');
    await addSubscription(config, bob, BODYPUMP, nowMs);

    await deleteAccount(config, USER_ID);

    expect(await repo.getProfile(USER_ID)).toBeNull();
    expect(await repo.listSubscriptions(USER_ID)).toEqual([]);

    // Bob's account, elsewhere in the same table, is untouched.
    expect(await repo.getProfile(OTHER_ID)).not.toBeNull();
    expect((await repo.listSubscriptions(OTHER_ID)).length).toBe(1);
  });
});

describe('linking a gym account', () => {
  it('verifies the credentials before storing them', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);

    // The mock backend rejects a short password.
    await expect(linkElixia(config, profile, 'gym@example.com', 'x', nowMs)).rejects.toThrow(
      ServiceError,
    );

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaStatus).toBe('unlinked');
    expect(stored!.elixiaSecret).toBeUndefined();
  });

  it('refuses the link when Elixia could not be reached, without blaming the password', async () => {
    // An outage must not be reported as "wrong password" — the user would go
    // hunting for a typo in credentials that are perfectly good — and it must
    // not link the account either, since nothing was verified.
    // A working backend in every other respect — only reaching Elixia fails.
    const offline: BookingBackend = Object.assign(new MockElixiaClient(), {
      login: async (): Promise<StoredTokens> => {
        throw new Error('fetch failed');
      },
    });
    const profile = await getOrCreateProfile({ ...config, backend: offline }, USER_ID);

    const err = await linkElixia(
      { ...config, backend: offline },
      profile,
      'gym@example.com',
      'correct-horse',
      nowMs,
    ).catch((e: unknown) => e as ServiceError);

    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).status).toBe(502);
    expect((err as ServiceError).message).not.toMatch(/rejected/i);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaStatus).toBe('unlinked');
    expect(stored!.elixiaSecret).toBeUndefined();
  });

  it('refuses the link when Elixia signs in but will not accept the session it issued', async () => {
    // What a sign-in flow that has drifted looks like from outside: the
    // password is accepted, a cookie comes back, and the booking endpoint
    // still says "sign in". Saved, that session fails at T-0 with nobody the
    // wiser — so linking is where it has to be caught, and it is not the
    // password's fault.
    const drifted: BookingBackend = Object.assign(new MockElixiaClient(), {
      checkSession: async () => 'dead' as const,
    });
    const linking = { ...config, backend: drifted };
    const profile = await getOrCreateProfile(linking, USER_ID);

    const err = await linkElixia(linking, profile, 'gym@example.com', 'correct-horse', nowMs).catch(
      (e: unknown) => e as ServiceError,
    );

    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).status).toBe(502);
    expect((err as ServiceError).message).not.toMatch(/rejected those credentials/i);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaStatus).toBe('unlinked');
    expect(stored!.elixiaSecret).toBeUndefined();
  });

  it('links when the session cannot be checked, rather than blocking on the check', async () => {
    const unsure: BookingBackend = Object.assign(new MockElixiaClient(), {
      checkSession: async () => 'unknown' as const,
    });
    const linking = { ...config, backend: unsure };
    const profile = await getOrCreateProfile(linking, USER_ID);

    await linkElixia(linking, profile, 'gym@example.com', 'correct-horse', nowMs);

    expect((await repo.getProfile(USER_ID))!.elixiaStatus).toBe('ok');
  });

  it('requires both fields', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    await expect(linkElixia(config, profile, '', 'pw', nowMs)).rejects.toThrow(/required/);
    await expect(
      linkElixia(config, profile, 'gym@example.com', '', nowMs),
    ).rejects.toThrow(/required/);
  });

  it('stores the credentials encrypted, never in plaintext', async () => {
    // A database dump must be inert. This is the whole point of the seal.
    await linkedProfile();

    const dump = repo.dump();
    expect(dump).not.toContain('correct-horse');
    expect(dump).not.toContain('mock-access');
    expect(dump).not.toContain('mock-refresh');
  });

  it('keeps the password recoverable by the app so it can re-authenticate', async () => {
    // Deliberate: without it the bot dies the first time a session lapses.
    const profile = await linkedProfile();
    const secret = await openSecret(config, profile);

    expect(secret.password).toBe('correct-horse');
    expect(secret.tokens?.accessToken).toBeTruthy();
  });

  it('shows the linked address in the dashboard', async () => {
    const profile = await linkedProfile(USER_ID, 'someone@example.com');
    const view = await buildDashboard(config, profile, nowMs);

    expect(view.account.elixiaEmail).toBe('someone@example.com');
    expect(view.account.elixiaStatus).toBe('ok');
  });

  it('tells the dashboard whether this deployment can actually send email', async () => {
    // Nothing gates the email option the way telegramConnect gates Telegram's
    // one-tap flow (see app/Setup.tsx), so a profile can pick it on a
    // deployment with no RESEND_API_KEY or NOTIFY_FROM_EMAIL and never learn
    // why nothing arrives — see the failure this test exists to prevent.
    const profile = await linkedProfile();

    expect((await buildDashboard(config, profile, nowMs)).emailConfigured).toBe(false);

    const live: AppConfig = {
      ...config,
      resendApiKey: 're_test_key',
      notifyFromEmail: 'Booker <bot@example.com>',
    };
    expect((await buildDashboard(live, profile, nowMs)).emailConfigured).toBe(true);
  });

  it('tells the dashboard email is not configured when the sender address is malformed', async () => {
    // The reported bug this guards: NOTIFY_FROM_EMAIL set to
    // "Elixia Booker <noreply@alexmecklin.com" (missing the closing `>`) looks
    // set, so the old check called it configured — and every send then failed
    // Resend's own format validation, forever, with nothing on this page
    // saying why.
    const profile = await linkedProfile();
    const malformed: AppConfig = {
      ...config,
      resendApiKey: 're_test_key',
      notifyFromEmail: 'Elixia Booker <noreply@alexmecklin.com',
    };

    expect((await buildDashboard(malformed, profile, nowMs)).emailConfigured).toBe(false);
  });

  it('tells the dashboard a delivery failed without handing it the provider\'s own reason', async () => {
    // `notifyFailedReason` (e.g. "resend returned HTTP 401") is an operator
    // detail — the dashboard gets only a boolean, so the UI has no way to
    // show a user a raw error they cannot act on, by construction rather than
    // by remembering not to render a field.
    const profile = await linkedProfile();
    await repo.upsertProfile({
      ...profile,
      notifyFailedReason: 'resend returned HTTP 401',
      notifyFailedAtMs: nowMs - 1000,
    });
    const stored = requireConfigured((await repo.getProfile(USER_ID))!);

    const view = await buildDashboard(config, stored, nowMs);
    expect(view.account.notifyFailed).toBe(true);
    expect(view.account.notifyFailedAtMs).toBe(nowMs - 1000);
    expect(JSON.stringify(view)).not.toContain('resend returned HTTP 401');
  });

  it('tells the dashboard nothing has failed once nothing has', async () => {
    const profile = await linkedProfile();

    const view = await buildDashboard(config, profile, nowMs);
    expect(view.account.notifyFailed).toBe(false);
    expect(view.account.notifyFailedAtMs).toBeNull();
  });

  it('erases the stored credentials on unlink', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    await unlinkElixia(config, profile, nowMs);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaSecret).toBeUndefined();
    expect(stored!.elixiaEmail).toBeUndefined();
    expect(stored!.elixiaStatus).toBe('unlinked');
    expect(repo.dump()).not.toContain('correct-horse');
  });

  it('cancels scheduled bookings on unlink', async () => {
    // Otherwise the cron would keep firing against a link that is gone.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).not.toHaveLength(0);

    await unlinkElixia(config, profile, nowMs);
    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).toHaveLength(0);
  });
});

/**
 * Correcting a mistyped address, or catching up with a password changed at the
 * gym, without going through unlink-and-link-again.
 *
 * That detour was never merely tedious: unlinking erases the schedule (see the
 * test above), so a member who used it to fix a typo silently lost every
 * booking the cron had queued and got it back only if the relink happened to
 * reindex in time. Editing keeps the same link, so there is nothing to lose.
 *
 * The two fields are deliberately asymmetric about what a blank means. The
 * form arrives with the current address filled in, so an empty email is
 * someone clearing a field and is refused; a password field is never
 * prefilled — there is nothing to prefill it with that would not put the
 * plaintext back on the wire — so an empty password means "leave it alone".
 */
describe('editing the linked credentials', () => {
  it('changes the stored address without asking for the password again', async () => {
    const profile = await linkedProfile();

    await updateElixiaCredentials(config, profile, { email: 'moved@example.com' }, nowMs);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaEmail).toBe('moved@example.com');
    expect(stored!.elixiaStatus).toBe('ok');
    // The password the app re-authenticates with is the one already held.
    expect((await openSecret(config, stored!)).password).toBe('correct-horse');
  });

  it('changes the stored password while keeping the linked address', async () => {
    const profile = await linkedProfile();

    await updateElixiaCredentials(config, profile, { password: 'new-passphrase' }, nowMs);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaEmail).toBe('gym@example.com');
    expect((await openSecret(config, stored!)).password).toBe('new-passphrase');
    expect(repo.dump()).not.toContain('new-passphrase');
  });

  it('leaves the working link untouched when Elixia refuses the new credentials', async () => {
    // The failure that makes this feature worth having: a typo must not cost
    // someone the link they already had.
    const profile = await linkedProfile();

    await expect(
      updateElixiaCredentials(config, profile, { password: 'x' }, nowMs),
    ).rejects.toThrow(ServiceError);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaEmail).toBe('gym@example.com');
    expect(stored!.elixiaStatus).toBe('ok');
    expect((await openSecret(config, stored!)).password).toBe('correct-horse');
  });

  it('keeps the queued bookings, which unlinking and linking again would drop', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    await updateElixiaCredentials(config, profile, { email: 'moved@example.com' }, nowMs);

    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).not.toHaveLength(0);
  });

  it('keeps the link intact when Elixia cannot be reached to check the edit', async () => {
    // An outage during an edit is a failure to *check*, not a rejection, and
    // the credentials already on file are still perfectly good — so the link
    // has to survive it untouched rather than being downgraded on the strength
    // of a request that never got an answer.
    const profile = await linkedProfile();
    const offline: BookingBackend = Object.assign(new MockElixiaClient(), {
      login: async (): Promise<StoredTokens> => {
        throw new Error('fetch failed');
      },
    });

    const err = await updateElixiaCredentials(
      { ...config, backend: offline },
      profile,
      { email: 'moved@example.com' },
      nowMs,
    ).catch((e: unknown) => e as ServiceError);

    expect((err as ServiceError).status).toBe(502);

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaEmail).toBe('gym@example.com');
    expect(stored!.elixiaStatus).toBe('ok');
    expect((await openSecret(config, stored!)).password).toBe('correct-horse');
  });

  it('refuses an address cleared to blank rather than silently keeping the old one', async () => {
    const profile = await linkedProfile();

    await expect(updateElixiaCredentials(config, profile, { email: '   ' }, nowMs)).rejects.toThrow(
      /required/,
    );
    expect((await repo.getProfile(USER_ID))!.elixiaEmail).toBe('gym@example.com');
  });

  it('refuses to edit an account that was never linked', async () => {
    // There is no password to fall back on, and nothing to correct. Refused
    // even when both fields are supplied — that is a first link, and linking
    // is what POST is for; letting an edit stand in for it would mean a UI
    // that reached for the wrong verb still worked, right up until it did not.
    const profile = await getOrCreateProfile(config, USER_ID);
    const configured = await completeSetup(config, profile, SETUP, nowMs);

    await expect(
      updateElixiaCredentials(config, configured, { email: 'gym@example.com' }, nowMs),
    ).rejects.toThrow(/No Elixia account linked/);
    await expect(
      updateElixiaCredentials(
        config,
        configured,
        { email: 'gym@example.com', password: 'correct-horse' },
        nowMs,
      ),
    ).rejects.toThrow(/No Elixia account linked/);

    expect((await repo.getProfile(USER_ID))!.elixiaStatus).toBe('unlinked');
  });

  it('brings a rejected link back to working without a relink', async () => {
    // What a member does after changing their password at the gym: the stored
    // one stopped working, the status went to expired, and the fix is one
    // field rather than typing the address in again.
    const profile = await linkedProfile();
    await repo.upsertProfile({ ...profile, elixiaStatus: 'expired' });

    await updateElixiaCredentials(
      config,
      requireConfigured((await repo.getProfile(USER_ID))!),
      { password: 'new-passphrase' },
      nowMs,
    );

    const stored = await repo.getProfile(USER_ID);
    expect(stored!.elixiaStatus).toBe('ok');
    expect(stored!.elixiaEmail).toBe('gym@example.com');
  });
});

describe('managing classes', () => {
  it('adds a class and reports when its booking opens', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    const view = await buildDashboard(config, profile, nowMs);
    expect(view.subscriptions).toHaveLength(1);
    // Class Tue 11 Aug 09:00 Helsinki opens 7 days earlier: 4 Aug 06:00Z.
    expect(view.subscriptions[0]!.nextReleaseAt).toBe('2026-08-04T06:00:00.000Z');
  });

  it.each([
    ['a missing class name', { ...BODYPUMP, className: '' }],
    ['a missing centre', { ...BODYPUMP, center: '  ' }],
    ['an invalid weekday', { ...BODYPUMP, weekday: 'funday' }],
    ['a malformed time', { ...BODYPUMP, startTime: '9am' }],
  ])('rejects %s', async (_label, payload) => {
    const profile = await linkedProfile();
    await expect(addSubscription(config, profile, payload, nowMs)).rejects.toThrow(ServiceError);
  });

  it('refuses a class that is not on the centre\'s schedule', async () => {
    // The whole reason the chooser exists: a class nobody teaches can never be
    // resolved at T-0, so it would sit in the list booking nothing, silently.
    const profile = await linkedProfile();

    await expect(
      addSubscription(config, profile, { ...BODYPUMP, startTime: '06:00' }, nowMs),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      addSubscription(config, profile, { ...BODYPUMP, className: 'Underwater Basketry' }, nowMs),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      addSubscription(config, profile, { ...BODYPUMP, weekday: 'sunday' }, nowMs),
    ).rejects.toMatchObject({ status: 400 });

    expect(await repo.listSubscriptions(profile.id)).toHaveLength(0);
  });

  it('refuses a centre Elixia does not have', async () => {
    const profile = await linkedProfile();
    await expect(
      addSubscription(config, profile, { ...BODYPUMP, center: 'Atlantis' }, nowMs),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('stores the schedule\'s own spelling, not the one that was submitted', async () => {
    // Booking matches name and time against the listing exactly, so keeping a
    // user's "bodypump" or "9:00" would resolve to nothing on the day.
    const profile = await linkedProfile();
    const sub = await addSubscription(
      config,
      profile,
      { ...BODYPUMP, className: '  bodypump ', startTime: '9:00' },
      nowMs,
    );

    expect(sub).toMatchObject({ className: 'Bodypump', startTime: '09:00' });
  });

  it('cannot add a class before a gym account is linked', async () => {
    // Nothing can be checked against the schedule without a session, and
    // accepting it unchecked is exactly the hole this closes.
    const profile = await getOrCreateProfile(config, USER_ID);
    await expect(addSubscription(config, profile, BODYPUMP, nowMs)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses the same class twice, case-insensitively', async () => {
    // A duplicate would race itself at T-0: two requests for one slot.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    await expect(addSubscription(config, profile, BODYPUMP, nowMs)).rejects.toThrow(
      /already added/,
    );
    await expect(
      addSubscription(config, profile, { ...BODYPUMP, className: 'bodypump' }, nowMs),
    ).rejects.toThrow(/already added/);

    expect(await repo.listSubscriptions(profile.id)).toHaveLength(1);
  });

  it('allows the same class on a different day or time', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    await addSubscription(config, profile, { ...BODYPUMP, weekday: 'thursday' }, nowMs);
    await addSubscription(config, profile, { ...BODYPUMP, startTime: '18:00' }, nowMs);

    expect(await repo.listSubscriptions(profile.id)).toHaveLength(3);
  });

  it('lists booked classes in the order they will actually happen, not by weekday', async () => {
    // `nowMs` is a Tuesday. A weekday-first sort would put Monday's classes at
    // the top of the list even though the next Monday is six days out, while
    // Wednesday (tomorrow) and Friday happen first — exactly backwards from
    // what a member glancing at the list needs. Added out of both week order
    // and time order within a day, so the result can only come from sorting
    // by the next actual occurrence, not insertion order.
    const profile = await linkedProfile();
    await addSubscription(config, profile, { ...BODYPUMP, weekday: 'friday' }, nowMs);
    await addSubscription(
      config,
      profile,
      { ...BODYPUMP, className: 'Busy Bootcamp', weekday: 'monday', startTime: '07:00' },
      nowMs,
    );
    await addSubscription(config, profile, { ...BODYPUMP, weekday: 'monday' }, nowMs);
    await addSubscription(config, profile, { ...BODYPUMP, weekday: 'wednesday' }, nowMs);

    const view = await buildDashboard(config, profile, nowMs);
    expect(view.subscriptions.map((s) => `${s.weekday} ${s.startTime} ${s.className}`)).toEqual([
      'wednesday 09:00 Bodypump',
      'friday 09:00 Bodypump',
      'monday 07:00 Busy Bootcamp',
      'monday 09:00 Bodypump',
    ]);
    // Each row's own next-occurrence date agrees with that order.
    const dates = view.subscriptions.map((s) => s.nextClassDate);
    expect(dates).toEqual([...dates].sort());
  });

  it('pauses, resumes and removes', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    await mutateSubscription(config, profile, sub.id, 'toggle', nowMs);
    expect((await repo.listSubscriptions(profile.id))[0]!.enabled).toBe(false);

    await mutateSubscription(config, profile, sub.id, 'toggle', nowMs);
    expect((await repo.listSubscriptions(profile.id))[0]!.enabled).toBe(true);

    await mutateSubscription(config, profile, sub.id, 'delete', nowMs);
    expect(await repo.listSubscriptions(profile.id)).toHaveLength(0);
  });

  it('404s on a class that does not exist', async () => {
    const profile = await linkedProfile();
    await expect(
      mutateSubscription(config, profile, 'nope', 'delete', nowMs),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('drops scheduled bookings when a class is removed', async () => {
    // Enforced by ON DELETE CASCADE in the schema, mirrored by the fake repo.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).not.toHaveLength(0);

    await mutateSubscription(config, profile, sub.id, 'delete', nowMs);
    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).toHaveLength(0);
  });

  it('drops scheduled bookings when a class is paused', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    await mutateSubscription(config, profile, sub.id, 'toggle', nowMs);
    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).toHaveLength(0);
  });

  it('checks the soonest occurrence right away, so a one-off cancellation shows up before tonight\'s reindex', async () => {
    const profile = await linkedProfile();
    const mock = new MockElixiaClient();
    config.backend = {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: async (tokens, center, checks) => checks.map(() => 'unavailable'),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
    };

    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    expect(sub.unavailableClassDate).toBe(firstClassDate(sub));

    const stored = (await repo.listSubscriptions(profile.id))[0]!;
    expect(stored.unavailableClassDate).toBe(firstClassDate(sub));
  });

  it('still adds the class when the immediate availability check cannot be read', async () => {
    const profile = await linkedProfile();
    const mock = new MockElixiaClient();
    config.backend = {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: async () => {
        throw new Error('elixia is down');
      },
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
    };

    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    expect(sub).toMatchObject({ className: 'Bodypump' });
    expect(sub.unavailableClassDate).toBeUndefined();
  });
});

describe('a class booked only once', () => {
  // Now is Tue 4 Aug 08:00 in Helsinki; the 11 Aug class opens at 09:00 today.
  const ONCE = { ...BODYPUMP, once: true };
  const WEEK_MS = 7 * 86_400_000;

  const pendingReleases = async (): Promise<string[]> =>
    (await repo.claimDue(nowMs, nowMs + 30 * 86_400_000, nowMs)).map((e) => e.classDate);

  async function bookIt(profile: ConfiguredProfile): Promise<Subscription> {
    const sub = await addSubscription(config, profile, ONCE, nowMs);
    setNow(Date.parse('2026-08-04T05:59:30Z'));
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);
    setNow(Date.parse('2026-08-04T06:05:00Z'));
    return sub;
  }

  it('schedules the next booking and no later one', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, ONCE, nowMs);

    const view = await buildDashboard(config, profile, nowMs);
    expect(view.subscriptions).toHaveLength(1);
    expect(view.subscriptions[0]).toMatchObject({
      onceOnDate: '2026-08-11',
      nextClassDate: '2026-08-11',
      nextReleaseAt: '2026-08-04T06:00:00.000Z',
    });
    expect(await pendingReleases()).toEqual(['2026-08-11']);
  });

  it('still books every week when it is not asked for once', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    expect((await pendingReleases()).slice(0, 2)).toEqual(['2026-08-11', '2026-08-18']);
  });

  it('books it, then leaves the upcoming list and is never scheduled again', async () => {
    const profile = await linkedProfile();
    await bookIt(profile);

    expect((await repo.listHistory(profile.id))[0]).toMatchObject({
      outcome: 'booked',
      classDate: '2026-08-11',
    });
    expect((await buildDashboard(config, profile, nowMs)).subscriptions).toEqual([]);
    await reindexProfile(config, profile, nowMs);
    expect(await pendingReleases()).toEqual([]);
  });

  it('keeps the booking tied to its class, so a later cancellation is still noticed', async () => {
    const profile = await linkedProfile();
    const sub = await bookIt(profile);
    expect((await repo.listHistory(profile.id))[0]!.subscriptionId).toBe(sub.id);
    expect((await repo.listSubscriptions(profile.id)).map((s) => s.id)).toEqual([sub.id]);
  });

  it('does not roll on to the next week when it was paused through its release', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, ONCE, nowMs);
    await mutateSubscription(config, profile, sub.id, 'toggle', nowMs);
    setNow(nowMs + 2 * 3_600_000);
    await repo.setSubscriptionEnabled(profile.id, sub.id, true);
    await reindexProfile(config, profile, nowMs);
    expect(await pendingReleases()).toEqual([]);
  });

  it('can be added again once it is done, for the following date', async () => {
    const profile = await linkedProfile();
    await bookIt(profile);

    const again = await addSubscription(config, profile, ONCE, nowMs);
    expect(again.onceOnDate).toBe('2026-08-18');
    expect((await buildDashboard(config, profile, nowMs)).subscriptions).toHaveLength(1);
    expect(await pendingReleases()).toEqual(['2026-08-18']);
  });

  it('can be added as a weekly class once it is done', async () => {
    const profile = await linkedProfile();
    await bookIt(profile);

    const weekly = await addSubscription(config, profile, BODYPUMP, nowMs);
    expect(weekly.onceOnDate).toBeUndefined();
    expect(await pendingReleases()).toEqual(['2026-08-18']);
    setNow(nowMs + WEEK_MS);
    await reindexProfile(config, profile, nowMs);
    expect(await pendingReleases()).toEqual(['2026-08-25']);
  });

  it('is refused as a duplicate while it is still waiting to be booked', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, ONCE, nowMs);
    await expect(addSubscription(config, profile, ONCE, nowMs)).rejects.toThrow(/already added/);
    await expect(addSubscription(config, profile, BODYPUMP, nowMs)).rejects.toThrow(/already added/);
  });

  it('keeps its date when the membership window changes', async () => {
    // 14 days to 7 pushes the release a week later, not on to another class.
    const premium = await updateSettings(
      config, await linkedProfile(), { bookingWindowDays: 14 }, nowMs,
    );
    const sub = await addSubscription(config, premium, ONCE, nowMs);
    expect(sub.onceOnDate).toBe('2026-08-18');

    const basic = await updateSettings(config, premium, { bookingWindowDays: 7 }, nowMs);
    const [row] = (await buildDashboard(config, requireConfigured(basic), nowMs)).subscriptions;
    expect(row).toMatchObject({
      nextClassDate: '2026-08-18',
      nextReleaseAt: '2026-08-11T06:00:00.000Z',
    });
  });

  it('is not reported as withdrawn after it is done', async () => {
    const profile = await linkedProfile();
    await bookIt(profile);
    setNow(nowMs + WEEK_MS);
    const listClassesSpy = vi
      .spyOn(MockElixiaClient.prototype, 'listClasses')
      .mockResolvedValue([]);
    try {
      await reviewListedClasses(config, profile, nowMs);
    } finally {
      listClassesSpy.mockRestore();
    }
    expect((await repo.listSubscriptions(profile.id))[0]!.unlistedSinceMs).toBeUndefined();
  });
});

describe('isolation between users', () => {
  it('does not show one user the other’s classes', async () => {
    const alice = await linkedProfile(USER_ID, 'alice@example.com');
    const bob = await linkedProfile(OTHER_ID, 'bob@example.com');
    await addSubscription(config, alice, BODYPUMP, nowMs);

    expect((await buildDashboard(config, bob, nowMs)).subscriptions).toHaveLength(0);
  });

  it('does not let one user touch the other’s class', async () => {
    const alice = await linkedProfile(USER_ID, 'alice@example.com');
    const bob = await linkedProfile(OTHER_ID, 'bob@example.com');
    const sub = await addSubscription(config, alice, BODYPUMP, nowMs);

    await expect(
      mutateSubscription(config, bob, sub.id, 'delete', nowMs),
    ).rejects.toMatchObject({ status: 404 });

    expect(await repo.listSubscriptions(alice.id)).toHaveLength(1);
  });

  it('lets two users book the same class independently', async () => {
    const alice = await linkedProfile(USER_ID, 'alice@example.com');
    const bob = await linkedProfile(OTHER_ID, 'bob@example.com');
    const sub = await addSubscription(config, alice, BODYPUMP, nowMs);
    await addSubscription(config, bob, BODYPUMP, nowMs);

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(2);
  });
});

describe('settings', () => {
  it('rejects a timezone that was never on the list', async () => {
    const profile = await linkedProfile();
    await expect(
      updateSettings(config, profile, { ...SETUP, timeZone: 'Europe/Helsinky' }, nowMs),
    ).rejects.toThrow(/timezone/i);
  });

  it('rejects a booking window that is not one of the two memberships', async () => {
    const profile = await linkedProfile();
    await expect(
      updateSettings(config, profile, { ...SETUP, bookingWindowDays: 7.5 }, nowMs),
    ).rejects.toThrow(/membership/i);
  });

  it('reschedules when the tier changes, so the cron fires at the new times', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    const before = await repo.claimDue(0, nowMs + 30 * 86_400_000);
    await updateSettings(config, profile, { ...SETUP, bookingWindowDays: 14 }, nowMs);
    const after = await repo.claimDue(0, nowMs + 30 * 86_400_000);

    // Same release instants, but each now books a class a week further out.
    expect(after[0]!.classDate).not.toBe(before[0]!.classDate);
  });
});

describe('the booking tick', () => {
  it('books a class the user added', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

    const history = await repo.listHistory(profile.id);
    expect(history[0]).toMatchObject({ outcome: 'booked', className: 'Bodypump' });
  });

  it("records the class's real duration, not the calendar feed's 60-minute default", async () => {
    // The mock backend reports Bodypump as 45 minutes (lib/mock.ts) — a value
    // that would only ever show up here if the duration Elixia's own schedule
    // reported actually made it into the history row, rather than the row
    // simply carrying nothing and the calendar feed's fallback masking that.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

    const history = await repo.listHistory(profile.id);
    expect(history[0]).toMatchObject({ outcome: 'booked', durationMin: 45 });
  });

  it('skips a booking attempt for an occurrence already confirmed unavailable', async () => {
    // Set by `reviewNextOccurrences` the night before — the class should
    // never be attempted, and never cost a lookup, once it is confirmed
    // missing from a published day.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await repo.setSubscriptionUnavailableDate(profile.id, sub.id, firstClassDate(sub));

    let resolveCalled = false;
    const mock = new MockElixiaClient();
    config.backend = {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, s, date) => {
        resolveCalled = true;
        return mock.resolveClassId(tokens, s, date);
      },
      checkAvailability: (tokens, center, checks) => mock.checkAvailability(tokens, center, checks),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
    };

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(0);
    expect(resolveCalled).toBe(false);
    expect(await repo.listHistory(profile.id)).toHaveLength(0);
  });

  it('still attempts a release whose flag names a different date', async () => {
    // The flag only ever names one exact occurrence — a stale or unrelated
    // date must never suppress a booking that was never confirmed missing.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await repo.setSubscriptionUnavailableDate(profile.id, sub.id, '2099-01-01');

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

    const history = await repo.listHistory(profile.id);
    expect(history[0]).toMatchObject({ outcome: 'booked', className: 'Bodypump' });
  });

  it('does nothing on a tick with nothing due', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    expect(await runDueBookings(config, nowMs + 3 * 3_600_000, instantClock())).toBe(0);
  });

  it('still fires when the tick arrives a minute late', async () => {
    // A QStash delivery can land slightly after its scheduled instant, or be
    // retried after one. Skipping the slot would be strictly worse than trying
    // immediately.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    const release = firstRelease(sub);

    setNow(release + 55_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);
  });

  it('does not double-book when two ticks race for the same release', async () => {
    // QStash delivers at least once, so one release instant can plausibly
    // trigger this twice — a retried delivery, or a duplicate message — with
    // both landing inside the same claim window. The second call must find
    // nothing left to claim.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    setNow(firstRelease(sub) - 30_000);
    const [first, second] = await Promise.all([
      runDueBookings(config, nowMs, instantClock()),
      runDueBookings(config, nowMs, instantClock()),
    ]);

    expect(first + second).toBe(1);
    expect(await repo.listHistory(profile.id)).toHaveLength(1);
  });

  it('skips a user whose gym link has expired', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await repo.upsertProfile({ ...profile, elixiaStatus: 'expired' });

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(0);
  });

  describe('when signing in fails', () => {
    // Booking never stops over a sign-in problem, whatever its cause: the
    // account owner's decision after 2026-11-12, when a change on Elixia's
    // side broke every sign-in and paused accounts whose passwords were fine.
    // Each booking is attempted and reports its own failure instead.
    const signInFirst = {
      kind: 'unauthorized' as const,
      detail: 'Sinun on kirjauduttava sisään, jotta voit tehdä varauksen.',
      status: 401,
    };

    it('keeps booking with the session it has when signing in breaks', async () => {
      const profile = await linkedProfile();
      const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
      config.backend = Object.assign(new MockElixiaClient(), {
        // Like the real client: no refresh, so renewing means signing in.
        refresh: async (): Promise<StoredTokens> => {
          throw new Error('Elixia has no refresh endpoint');
        },
        login: async (): Promise<StoredTokens> => {
          throw new Error('Elixia login: too many redirects while chasing the auth flow');
        },
      });

      // Far enough on that the stored session is due a renewal, which fails.
      setNow(firstRelease(sub) - 30_000);
      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      expect((await repo.getProfile(profile.id))!.elixiaStatus).toBe('ok');
      expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('booked');
    });

    it('pauses booking once Elixia has verifiably rejected the saved password', async () => {
      // The one sign-in failure that does pause: Elixia itself said the
      // password is wrong. Every booking after it would fail the same way,
      // and each attempt is another failed sign-in against a real account.
      const profile = await linkedProfile();
      const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
      let logins = 0;
      config.backend = Object.assign(new MockElixiaClient(), {
        refresh: async (): Promise<StoredTokens> => {
          throw new Error('Elixia has no refresh endpoint');
        },
        login: async (): Promise<StoredTokens> => {
          logins += 1;
          throw new ElixiaCredentialsRejected('Elixia rejected the email or password');
        },
      });

      setNow(firstRelease(sub) - 30_000);
      expect(await runDueBookings(config, nowMs, instantClock())).toBe(0);
      expect((await repo.getProfile(profile.id))!.elixiaStatus).toBe('expired');

      // Paused means paused: next week's class is not attempted, and nobody
      // signs in against the account again until the password is updated.
      setNow(firstRelease(sub) + 7 * 86_400_000 - 30_000);
      expect(await runDueBookings(config, nowMs, instantClock())).toBe(0);
      expect(logins).toBe(1);
    });

    it('pauses after a booking whose sign-in at T-0 Elixia rejected', async () => {
      const profile = await linkedProfile();
      const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
      setNow(firstRelease(sub) - 30_000);
      // A session saved moments ago, so nothing is renewed before the race.
      await linkElixia(config, profile, 'gym@example.com', 'correct-horse', nowMs);
      config.backend = Object.assign(new MockElixiaClient(), {
        login: async (): Promise<StoredTokens> => {
          throw new ElixiaCredentialsRejected('Elixia rejected the email or password');
        },
        checkSession: async () => 'unknown' as const,
        book: async () => signInFirst,
      });

      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('unauthorized');
      expect((await repo.getProfile(profile.id))!.elixiaStatus).toBe('expired');
    });

    it('resumes booking as soon as the password is updated', async () => {
      const profile = await linkedProfile();
      const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
      let passwordRight = false;
      const mock = new MockElixiaClient();
      config.backend = Object.assign(new MockElixiaClient(), {
        refresh: async (): Promise<StoredTokens> => {
          throw new Error('Elixia has no refresh endpoint');
        },
        login: async (email: string, password: string, at: number): Promise<StoredTokens> => {
          if (!passwordRight) {
            throw new ElixiaCredentialsRejected('Elixia rejected the email or password');
          }
          return mock.login(email, password, at);
        },
      });
      setNow(firstRelease(sub) - 30_000);
      await runDueBookings(config, nowMs, instantClock());
      expect((await repo.getProfile(profile.id))!.elixiaStatus).toBe('expired');

      passwordRight = true;
      await updateElixiaCredentials(
        config,
        (await repo.getProfile(profile.id))!,
        { password: 'new-horse' },
        nowMs,
      );

      setNow(firstRelease(sub) + 7 * 86_400_000 - 30_000);
      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);
      expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('booked');
    });

    it('keeps attempting bookings even when the saved login cannot be read', async () => {
      const profile = await linkedProfile();
      const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
      // Corrupt the sealed record so opening it fails, as a wrong key would.
      await repo.upsertProfile({ ...profile, elixiaSecret: 'not-a-valid-sealed-blob' });
      config.backend = Object.assign(new MockElixiaClient(), {
        book: async () => signInFirst,
      });

      setNow(firstRelease(sub) - 30_000);
      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      expect((await repo.getProfile(profile.id))!.elixiaStatus).toBe('ok');
      expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('unauthorized');
    });
  });

  it('re-authenticates with the stored password when the token has expired', async () => {
    // The reason the password is kept at all.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    // Far enough ahead that the mock's short-lived token has lapsed.
    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);
    expect((await repo.getProfile(profile.id))!.elixiaStatus).toBe('ok');
  });

  it('signs in again and books when Elixia has dropped a session the app thought was live', async () => {
    // 2026-11-11: every linked account's booking came back 401 "Sinun on
    // kirjauduttava sisään…" at once, on sessions with days left before their
    // expiry, and each user was told to re-link an account that still worked.
    const mock = new MockElixiaClient();
    const live = new Set<string>();
    let issued = 0;
    config.backend = {
      login: async (email, password, at) => {
        const session = { ...(await mock.login(email, password, at)), refreshToken: undefined };
        session.accessToken = `session-${++issued}`;
        live.add(session.accessToken);
        return session;
      },
      refresh: async () => {
        throw new Error('Elixia has no refresh endpoint');
      },
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: (tokens, center, checks) => mock.checkAvailability(tokens, center, checks),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: async (tokens, id) =>
        live.has(tokens.accessToken)
          ? mock.book(tokens, id)
          : {
              kind: 'unauthorized',
              detail: 'Sinun on kirjauduttava sisään, jotta voit tehdä varauksen.',
              status: 401,
            },
    };

    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    setNow(firstRelease(sub) - 30_000);
    // Linked moments before the run, so the stored session is nowhere near
    // its expiry and nothing about it looks stale from the app's side.
    await linkElixia(config, profile, 'gym@example.com', 'correct-horse', nowMs);
    live.clear();

    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

    expect((await repo.listHistory(profile.id))[0]).toMatchObject({
      outcome: 'booked',
      firstAttemptOutcome: 'error 401',
    });
    const stored = await repo.getProfile(profile.id);
    expect(stored!.elixiaStatus).toBe('ok');
    // Kept, so the next booking starts from a session Elixia accepts rather
    // than paying for the same sign-in again inside its own race.
    const { tokens } = await openSecret(config, stored!);
    expect(live.has(tokens!.accessToken)).toBe(true);
  });

  describe('checking the saved session before the release', () => {
    // A backend whose sessions Elixia can end at will, recording the order
    // things happen in so "before T-0" is a fact the test reads, not assumes.
    function revocableBackend(check: (live: boolean) => Promise<'live' | 'dead' | 'unknown'>) {
      const mock = new MockElixiaClient();
      const live = new Set<string>();
      const events: string[] = [];
      let issued = 0;
      config.backend = {
        login: async (email, password, at) => {
          const session = { ...(await mock.login(email, password, at)), refreshToken: undefined };
          session.accessToken = `session-${++issued}`;
          live.add(session.accessToken);
          events.push('login');
          return session;
        },
        refresh: async () => {
          throw new Error('Elixia has no refresh endpoint');
        },
        listCenters: (tokens) => mock.listCenters(tokens),
        listClasses: (tokens, center) => mock.listClasses(tokens, center),
        resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
        checkAvailability: (tokens, center, checks) =>
          mock.checkAvailability(tokens, center, checks),
        checkBookedStatus: (tokens, center, checks) =>
          mock.checkBookedStatus(tokens, center, checks),
        checkSession: async (tokens) => {
          events.push('check');
          return check(live.has(tokens.accessToken));
        },
        book: async (tokens, id) => {
          events.push('book');
          return live.has(tokens.accessToken)
            ? mock.book(tokens, id)
            : {
                kind: 'unauthorized',
                detail: 'Sinun on kirjauduttava sisään, jotta voit tehdä varauksen.',
                status: 401,
              };
        },
      };
      return { live, events };
    }

    /** A class, its release due, and a session linked moments before it. */
    async function dueWithFreshLink(): Promise<ConfiguredProfile> {
      const profile = await linkedProfile();
      const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
      setNow(firstRelease(sub) - 30_000);
      await linkElixia(config, profile, 'gym@example.com', 'correct-horse', nowMs);
      return profile;
    }

    it('signs in again before T-0 when Elixia has already dropped the session', async () => {
      const { live, events } = revocableBackend(async (ok) => (ok ? 'live' : 'dead'));
      const profile = await dueWithFreshLink();
      live.clear();
      events.length = 0;

      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      // The booking request itself went out on a session Elixia accepted, so
      // the race paid for nothing: no 401 at T-0 and no sign-in inside it.
      expect(events).toEqual(['check', 'login', 'book']);
      expect((await repo.listHistory(profile.id))[0]).toMatchObject({
        outcome: 'booked',
        attempts: 1,
        firstAttemptOutcome: null,
      });
    });

    it('keeps the saved session when it checks out live', async () => {
      const { events } = revocableBackend(async (ok) => (ok ? 'live' : 'dead'));
      await dueWithFreshLink();
      events.length = 0;

      await runDueBookings(config, nowMs, instantClock());

      expect(events).toEqual(['check', 'book']);
    });

    it('goes ahead with the saved session when the check cannot tell', async () => {
      // A slow or broken account page must not cost a sign-in, let alone the
      // booking: the 401 handling at T-0 is still there behind it.
      const { events } = revocableBackend(async () => 'unknown');
      const profile = await dueWithFreshLink();
      events.length = 0;

      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      expect(events).toEqual(['check', 'book']);
      expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('booked');
    });

    it('still books when signing in again ahead of T-0 fails', async () => {
      // A sign-in that fails early is not the last word: the run still races
      // with what it has, and the 401 at T-0 is what reports the account.
      // Wrong from the run onwards only: linking now checks the session too,
      // and refuses one that reads dead.
      let checkSaysDead = false;
      const { events } = revocableBackend(async (ok) =>
        checkSaysDead || !ok ? 'dead' : 'live',
      );
      await dueWithFreshLink();
      checkSaysDead = true;
      const backend = config.backend!;
      config.backend = {
        ...backend,
        login: async () => {
          events.push('login');
          throw new Error('Elixia login: connection reset');
        },
      };
      events.length = 0;

      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      expect(events).toEqual(['check', 'login', 'book']);
    });

    it('lets T-0 try the sign-in again after the early one failed', async () => {
      // The early failure was a dropped connection, not a wrong password: the
      // race must not inherit it as the final word on the session.
      const { live, events } = revocableBackend(async (ok) => (ok ? 'live' : 'dead'));
      const profile = await dueWithFreshLink();
      const backend = config.backend!;
      let failNext = true;
      config.backend = {
        ...backend,
        login: async (email, password, at) => {
          if (failNext) {
            failNext = false;
            events.push('login');
            throw new Error('Elixia login: connection reset');
          }
          return backend.login(email, password, at);
        },
      };
      live.clear();
      events.length = 0;

      expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);

      expect(events).toEqual(['check', 'login', 'book', 'login', 'book']);
      expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('booked');
    });
  });

  it('records a dry run as a dry run rather than a real booking', async () => {
    config.dryRun = true;
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    setNow(firstRelease(sub) - 30_000);
    await runDueBookings(config, nowMs, instantClock());

    expect((await repo.listHistory(profile.id))[0]!.dryRun).toBe(true);
  });

  it('takes a waitlist place when the class is full', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(
      config,
      profile,
      { ...BODYPUMP, className: 'Full House Spin' },
      nowMs,
    );

    setNow(firstRelease(sub) - 30_000);
    await runDueBookings(config, nowMs, instantClock());

    expect((await repo.listHistory(profile.id))[0]!.outcome).toBe('waitlisted');
  });

  it('clamps the retry budget to a host deadline instead of being cut off', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    const release = firstRelease(sub);

    setNow(release - 30_000);
    const handled = await runDueBookings(config, nowMs, {
      ...instantClock(),
      deadlineMs: release + 2_000,
    });

    expect(handled).toBe(1);
    expect(await repo.listHistory(profile.id)).toHaveLength(1);
  });
});

/**
 * A release is a race, and it has to be the same race for everyone in it.
 *
 * These are the tests for the tick handling users concurrently rather than one
 * after another. The measurement they all turn on is `firstAttemptOffsetMs`:
 * how far from T-0 a booking's first request actually went out. A booking that
 * has to queue behind someone else's retries does not fail — it just fires
 * seconds late, wins nothing, and reports a perfectly ordinary miss.
 */
describe('a release with several users in it', () => {
  /** Ten seconds of booking, the length of a full-ish retry sequence. */
  const SLOW_BOOKING_MS = 10_000;

  /** The mock gym, but every booking request takes real time to come back. */
  class SlowBookingBackend extends MockElixiaClient {
    constructor(
      private readonly pause: (ms: number) => Promise<void>,
      private readonly delayMs: number,
    ) {
      super();
    }

    override async book(tokens: StoredTokens, classId: string): Promise<AttemptOutcome> {
      await this.pause(this.delayMs);
      return super.book(tokens, classId);
    }
  }

  /** Both of these run on Tuesday at 09:00, so they share a release instant. */
  const SPIN = { ...BODYPUMP, className: 'Full House Spin' };

  async function offsetsByClass(userId: string): Promise<Record<string, number | null>> {
    const history = await repo.listHistory(userId);
    return Object.fromEntries(history.map((h) => [h.className, h.firstAttemptOffsetMs]));
  }

  it('fires every user’s booking at T-0, however slow another user’s is', async () => {
    const alice = await linkedProfile(USER_ID, 'alice@example.com');
    const bob = await linkedProfile(OTHER_ID, 'bob@example.com');
    const aliceSub = await addSubscription(config, alice, BODYPUMP, nowMs);
    const bobSub = await addSubscription(config, bob, SPIN, nowMs);

    // The premise: without one shared release instant there is no race to be
    // fair about, and the assertions below would prove nothing.
    const release = firstRelease(aliceSub);
    expect(firstRelease(bobSub)).toBe(release);

    setNow(release - 30_000);
    // Two bookings race this instant, so time must not move until both are
    // parked at it — see instantClock.
    const clock = instantClock({ racers: 2 });
    config.backend = new SlowBookingBackend(clock.sleep, SLOW_BOOKING_MS);

    expect(await runDueBookings(config, nowMs, clock)).toBe(2);

    // Serially, whoever went second could not even start sleeping to T-0 until
    // the first user's ten-second booking had come back.
    expect((await offsetsByClass(alice.id))['Bodypump']).toBe(0);
    expect((await offsetsByClass(bob.id))['Full House Spin']).toBe(0);
  });

  it('fires a user’s second class at T-0 rather than after their first', async () => {
    // The same queue, one level down: two classes opening at the same instant
    // for one person are still two independent races.
    const profile = await linkedProfile();
    const first = await addSubscription(config, profile, BODYPUMP, nowMs);
    const second = await addSubscription(config, profile, SPIN, nowMs);
    expect(firstRelease(second)).toBe(firstRelease(first));

    setNow(firstRelease(first) - 30_000);
    const clock = instantClock({ racers: 2 });
    config.backend = new SlowBookingBackend(clock.sleep, SLOW_BOOKING_MS);

    expect(await runDueBookings(config, nowMs, clock)).toBe(2);

    const offsets = await offsetsByClass(profile.id);
    expect(offsets['Bodypump']).toBe(0);
    expect(offsets['Full House Spin']).toBe(0);
  });

  it('books everyone else when one user’s profile cannot be read', async () => {
    // Concurrency turns a single failed read into a shared failure unless each
    // user's run is contained: one rejection would abandon every booking still
    // sleeping towards T-0.
    const alice = await linkedProfile(USER_ID, 'alice@example.com');
    const bob = await linkedProfile(OTHER_ID, 'bob@example.com');
    const sub = await addSubscription(config, alice, BODYPUMP, nowMs);
    await addSubscription(config, bob, SPIN, nowMs);

    const getProfile = repo.getProfile.bind(repo);
    config.repo = {
      ...repo,
      getProfile: async (userId: string) => {
        if (userId === alice.id) throw new Error('connection reset');
        return getProfile(userId);
      },
    };

    setNow(firstRelease(sub) - 30_000);
    expect(await runDueBookings(config, nowMs, instantClock())).toBe(1);
    expect(await repo.listHistory(bob.id)).toHaveLength(1);
  });

  it('measures each booking’s log against its own release, not another’s', async () => {
    // Every log line carries its distance from T-0, and that is the number
    // anyone diagnosing a missed class reads first. Two bookings running side
    // by side have two different T-0s, so they cannot share the logger that
    // stamps them.
    const alice = await linkedProfile(USER_ID, 'alice@example.com');
    const bob = await linkedProfile(OTHER_ID, 'bob@example.com');
    const aliceSub = await addSubscription(config, alice, BODYPUMP, nowMs);
    const bobSub = await addSubscription(config, bob, BODYPUMP, nowMs);

    // Releases the mock timetable cannot express — 30s apart, both inside the
    // tick's claim window — written straight into the schedule.
    const tickAt = nowMs;
    const scheduled = await repo.claimDue(0, tickAt + 30 * 86_400_000);
    const rewrite = async (userId: string, subscriptionId: string, releaseEpochMs: number) => {
      const entry = scheduled.find((e) => e.subscriptionId === subscriptionId);
      // replaceDueEntries writes fresh, unclaimed rows, so the tick below can
      // still claim them despite the read above having taken the originals.
      await repo.replaceDueEntries(userId, [{ ...entry!, releaseEpochMs }]);
    };
    await rewrite(alice.id, aliceSub.id, tickAt + 10_000);
    await rewrite(bob.id, bobSub.id, tickAt + 40_000);

    const lines: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    });

    try {
      expect(await runDueBookings(config, tickAt, instantClock({ racers: 2 }))).toBe(2);
    } finally {
      spy.mockRestore();
    }

    const attempts = lines.filter((l) => l['event'] === 'attempt.result');
    expect(attempts).toHaveLength(2);
    // Each request went out at its own release instant, so each line's own
    // offset is zero. A shared target would report one of them 30s out.
    expect(attempts.map((l) => l['offsetMs'])).toEqual([0, 0]);
  });
});

describe('the schedule', () => {
  it('is populated as soon as a class is added, without waiting for the nightly job', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    const due = await repo.claimDue(0, nowMs + 30 * 86_400_000);
    expect(due.some((d) => d.subscriptionId === sub.id)).toBe(true);
  });

  it('reindexes every linked profile nightly', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    expect(await runReindex(config, nowMs)).toBeGreaterThan(0);
  });

  it('leaves nothing scheduled for a profile with no gym link', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    expect(await reindexProfile(config, profile, nowMs)).toBe(0);
  });

  it('prunes releases that are long past', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    setNow(nowMs + 30 * 86_400_000);
    await runReindex(config, nowMs);

    const stale = await repo.claimDue(0, nowMs - 2 * 86_400_000);
    expect(stale).toHaveLength(0);
  });
});

describe('the class catalogue', () => {
  it('offers the centres the gym actually has', async () => {
    const profile = await linkedProfile();
    const centers = await listCenters(config, profile, nowMs);

    expect(centers.map((c) => c.name)).toContain('Tapiola');
    expect(centers.every((c) => c.id && c.name)).toBe(true);
  });

  it('offers a centre\'s published weekly slots, which is what may be subscribed to', async () => {
    const profile = await linkedProfile();
    const classes = await listClasses(config, profile, 'Tapiola', nowMs);

    expect(classes).toContainEqual({
      className: 'Bodypump',
      weekday: 'tuesday',
      startTime: '09:00',
    });
    // Every offered slot must be addable, or the chooser is offering fiction.
    for (const option of classes.slice(0, 3)) {
      await expect(
        addSubscription(config, profile, { ...option, center: 'Tapiola' }, nowMs),
      ).resolves.toMatchObject({ className: option.className });
    }
  });

  it('says an unknown centre is unknown rather than showing an empty timetable', async () => {
    const profile = await linkedProfile();
    await expect(listClasses(config, profile, 'Atlantis', nowMs)).rejects.toMatchObject({
      status: 400,
    });
  });

  it('needs a linked gym account, since the schedule is behind the login', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    await expect(listCenters(config, profile, nowMs)).rejects.toMatchObject({ status: 409 });
  });

});

describe('the remembered centre', () => {
  it('is nothing at all until a first choice is made', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    expect(centerDefaults(profile)).toEqual({ center: '' });
  });

  it('keeps the centre a user last chose, so the next visit starts there', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    await saveCenterDefaults(config, profile, { center: '740' });

    const stored = await repo.getProfile(profile.id);
    expect(centerDefaults(stored!)).toEqual({ center: '740' });
  });

  it('forgets it when a blank arrives, rather than keeping the old one', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    const saved = await saveCenterDefaults(config, profile, { center: '740' });
    await saveCenterDefaults(config, saved, { center: '' });

    expect(centerDefaults((await repo.getProfile(profile.id))!)).toEqual({ center: '' });
  });

  it('does not touch the booking schedule, which the centre has no bearing on', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    await saveCenterDefaults(config, profile, { center: '740' });

    // The releases the subscription scheduled are still there, untouched.
    const due = await repo.claimDue(0, Number.MAX_SAFE_INTEGER);
    expect(due.map((e) => e.releaseEpochMs)).toContain(firstRelease(sub));
  });

  it('refuses a value too long to be a centre, rather than storing it', async () => {
    const profile = await getOrCreateProfile(config, USER_ID);
    await expect(
      saveCenterDefaults(config, profile, { center: 'x'.repeat(300) }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('classes that Elixia withdraws', () => {
  /**
   * A class dropped from the timetable is the mirror of the bug the chooser
   * fixed: the subscription stays in the list, resolves to nothing at T-0, and
   * reports "too early" — indistinguishable from a booking window that has not
   * opened. Nothing tells the owner, so this is the check that does.
   */

  /**
   * The mock gym, with one method swapped.
   *
   * Spelt out rather than spread from the instance: the mock's methods live on
   * its prototype, so `{...new MockElixiaClient()}` is an object with none of
   * them and every call would fail somewhere far from here.
   */
  function gym(overrides: Partial<BookingBackend> = {}): BookingBackend {
    const mock = new MockElixiaClient();
    return {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: (tokens, center, checks) => mock.checkAvailability(tokens, center, checks),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
      ...overrides,
    };
  }

  /** The mock gym, minus the classes named. */
  function gymWithout(...withdrawn: string[]): void {
    const mock = new MockElixiaClient();
    config.backend = gym({
      listClasses: async (tokens, center) =>
        (await mock.listClasses(tokens, center)).filter((c) => !withdrawn.includes(c.className)),
    });
  }

  const only = async (userId = USER_ID): Promise<Subscription> =>
    (await repo.listSubscriptions(userId))[0]!;

  it('flags a class that is no longer on the schedule', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    expect((await only()).unlistedSinceMs).toBeUndefined();

    gymWithout('Bodypump');
    setNow(nowMs + 86_400_000);
    await reviewListedClasses(config, profile, nowMs);

    expect((await only()).unlistedSinceMs).toBe(nowMs);
  });

  it('leaves a class that is still on the schedule alone', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    await reviewListedClasses(config, profile, nowMs);
    expect((await only()).unlistedSinceMs).toBeUndefined();
  });

  it('keeps the date it was first missed, rather than resetting it nightly', async () => {
    // "Gone since Tuesday" is the useful fact; refreshing the timestamp every
    // night would say "gone since today" forever.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymWithout('Bodypump');
    const firstSeen = nowMs;
    await reviewListedClasses(config, profile, nowMs);

    setNow(nowMs + 3 * 86_400_000);
    await reviewListedClasses(config, profile, nowMs);
    expect((await only()).unlistedSinceMs).toBe(firstSeen);
  });

  it('clears the flag when the class comes back', async () => {
    // A class off for a holiday week is missing and then is not. Leaving it
    // flagged would train the owner to ignore the warning.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymWithout('Bodypump');
    await reviewListedClasses(config, profile, nowMs);
    expect((await only()).unlistedSinceMs).toBe(nowMs);

    delete config.backend;
    await reviewListedClasses(config, profile, nowMs);
    expect((await only()).unlistedSinceMs).toBeUndefined();
  });

  it('flags nothing when Elixia cannot be read', async () => {
    // The dangerous failure: one unreachable night marking every class of
    // every user as withdrawn.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    config.backend = gym({
      listClasses: async () => {
        throw new Error('elixia is down');
      },
    });

    await expect(reviewListedClasses(config, profile, nowMs)).resolves.toBeUndefined();
    expect((await only()).unlistedSinceMs).toBeUndefined();
  });

  it('tells the owner once, not every night', async () => {
    const linked = await linkedProfile();
    // The channel is explicit now: holding a chat id no longer implies alerts
    // go to Telegram, since every profile also has an email address.
    await repo.upsertProfile({ ...linked, telegramChatId: '4242', notifyChannel: 'telegram' });
    const withChat = (await repo.getProfile(USER_ID))!;
    await addSubscription(config, withChat, BODYPUMP, nowMs);

    const sent: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      sent.push(String(JSON.parse(String(init?.body)).text));
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    config.telegramBotToken = 'bot-token';

    try {
      gymWithout('Bodypump');
      await reviewListedClasses(config, withChat, nowMs);
      setNow(nowMs + 86_400_000);
      await reviewListedClasses(config, withChat, nowMs);

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/Bodypump/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('records a delivery that actually reached the channel and was refused', async () => {
    // The gap this covers: a channel that looks fully configured — a chat is
    // connected, a bot token is set — but Telegram itself rejects the send
    // (a revoked token, a user who blocked the bot). Nothing on the settings
    // page says so today; the reason lives only in a log line nobody reads.
    const linked = await linkedProfile();
    await repo.upsertProfile({ ...linked, telegramChatId: '4242', notifyChannel: 'telegram' });
    const withChat = (await repo.getProfile(USER_ID))!;
    await addSubscription(config, withChat, BODYPUMP, nowMs);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unauthorized', { status: 401 })),
    );
    config.telegramBotToken = 'bot-token';

    try {
      gymWithout('Bodypump');
      await reviewListedClasses(config, withChat, nowMs);

      const stored = await repo.getProfile(USER_ID);
      expect(stored?.notifyFailedReason).toBe('telegram returned HTTP 401');
      expect(stored?.notifyFailedAtMs).toBe(nowMs);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('clears a recorded failure the next time an alert gets through', async () => {
    const linked = await linkedProfile();
    await repo.upsertProfile({
      ...linked,
      telegramChatId: '4242',
      notifyChannel: 'telegram',
      notifyFailedReason: 'telegram returned HTTP 401',
      notifyFailedAtMs: nowMs - 1000,
    });
    const withChat = (await repo.getProfile(USER_ID))!;
    await addSubscription(config, withChat, BODYPUMP, nowMs);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    config.telegramBotToken = 'bot-token';

    try {
      gymWithout('Bodypump');
      await reviewListedClasses(config, withChat, nowMs);

      const stored = await repo.getProfile(USER_ID);
      expect(stored?.notifyFailedReason).toBeUndefined();
      expect(stored?.notifyFailedAtMs).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never records a failure for a channel that was never dialled — that already has its own banner', async () => {
    // Telegram chosen but never connected: `notifyChat` refuses before it ever
    // makes a request. That state is exactly what the settings page's own
    // "not being delivered" banner already explains, so it must not also
    // populate this one — two banners disagreeing about the same gap would be
    // worse than either alone.
    const profile = await linkedProfile();
    await repo.upsertProfile({ ...profile, notifyChannel: 'telegram' });
    const notConnected = (await repo.getProfile(USER_ID))!;
    await addSubscription(config, notConnected, BODYPUMP, nowMs);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    try {
      gymWithout('Bodypump');
      await reviewListedClasses(config, notConnected, nowMs);

      expect(fetchMock).not.toHaveBeenCalled();
      expect((await repo.getProfile(USER_ID))?.notifyFailedReason).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is run for every linked profile by the nightly job', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymWithout('Bodypump');
    await runReindex(config, nowMs);

    expect((await only()).unlistedSinceMs).toBe(nowMs);
  });

  it('indexes everyone before reviewing anyone, and gives up reviewing when out of time', async () => {
    // The review reads a ~1.5MB page per centre per user, inside a function
    // capped at 60s. If that work were interleaved with the indexing, a slow
    // night would kill the job partway and leave the *later* users with no
    // computed releases at all — booking nothing, which is far worse than an
    // unreviewed listing. So indexing is finished for everyone first, and the
    // review is what gets dropped when the clock runs out.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    await repo.replaceDueEntries(profile.id, []);

    gymWithout('Bodypump');
    const indexed = await runReindex(config, nowMs, { deadlineMs: nowMs - 1 });

    expect(indexed).toBeGreaterThan(0);
    expect(await repo.claimDue(0, nowMs + 30 * 86_400_000)).not.toHaveLength(0);
    expect((await only()).unlistedSinceMs).toBeUndefined();
  });

  it('reads each centre once however many classes are booked there', async () => {
    // One read of a ~1.5MB page per centre, not per class.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    await addSubscription(config, profile, { ...BODYPUMP, weekday: 'thursday' }, nowMs);
    await addSubscription(config, profile, { ...BODYPUMP, className: 'Yoga', weekday: 'monday', startTime: '17:00' }, nowMs);

    const mock = new MockElixiaClient();
    const centers: string[] = [];
    config.backend = gym({
      listClasses: async (tokens, center) => {
        centers.push(center);
        return mock.listClasses(tokens, center);
      },
    });

    await reviewListedClasses(config, profile, nowMs);
    expect(centers).toEqual(['Tapiola']);
  });
});

describe('one-off occurrences', () => {
  /**
   * `reviewListedClasses` catches a class withdrawn altogether — gone from
   * every date in the published window. This is the narrower, date-specific
   * check: a class that still runs most weeks but is confirmed missing for
   * one specific date, which sails straight past the general check since the
   * weekly slot still shows up on some other date.
   */

  function gym(overrides: Partial<BookingBackend> = {}): BookingBackend {
    const mock = new MockElixiaClient();
    return {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: (tokens, center, checks) => mock.checkAvailability(tokens, center, checks),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
      ...overrides,
    };
  }

  /** Confirms every check as unavailable, whatever it is asked about. */
  function gymUnavailable(): void {
    config.backend = gym({
      checkAvailability: async (tokens, center, checks) => checks.map(() => 'unavailable'),
    });
  }

  const only = async (userId = USER_ID): Promise<Subscription> =>
    (await repo.listSubscriptions(userId))[0]!;

  it('flags the soonest occurrence when it is confirmed missing from a published day', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    expect(sub.unavailableClassDate).toBeUndefined();

    gymUnavailable();
    await reviewNextOccurrences(config, profile, nowMs);

    expect((await only()).unavailableClassDate).toBe(firstClassDate(sub));
  });

  it('leaves a class alone whose soonest occurrence is available', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    await reviewNextOccurrences(config, profile, nowMs);
    expect((await only()).unavailableClassDate).toBeUndefined();
  });

  it('does not treat "not yet published" as unavailable', async () => {
    // The ordinary state long before T-0: nothing can be concluded, so this
    // must never read as a one-off cancellation.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    config.backend = gym({
      checkAvailability: async (tokens, center, checks) => checks.map(() => 'not-published'),
    });
    await reviewNextOccurrences(config, profile, nowMs);

    expect((await only()).unavailableClassDate).toBeUndefined();
  });

  it('clears the flag once the class is available again', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymUnavailable();
    await reviewNextOccurrences(config, profile, nowMs);
    expect((await only()).unavailableClassDate).toBeDefined();

    delete config.backend;
    await reviewNextOccurrences(config, profile, nowMs);
    expect((await only()).unavailableClassDate).toBeUndefined();
  });

  it('flags nothing when Elixia cannot be read', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    config.backend = gym({
      checkAvailability: async () => {
        throw new Error('elixia is down');
      },
    });

    await expect(reviewNextOccurrences(config, profile, nowMs)).resolves.toBeUndefined();
    expect((await only()).unavailableClassDate).toBeUndefined();
  });

  it('tells the owner once, not every night', async () => {
    const linked = await linkedProfile();
    await repo.upsertProfile({ ...linked, telegramChatId: '4242', notifyChannel: 'telegram' });
    const withChat = (await repo.getProfile(USER_ID))!;
    await addSubscription(config, withChat, BODYPUMP, nowMs);

    const sent: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      sent.push(String(JSON.parse(String(init?.body)).text));
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    config.telegramBotToken = 'bot-token';

    try {
      gymUnavailable();
      await reviewNextOccurrences(config, withChat, nowMs);
      // Well short of this week's own release instant (09:00 local, an hour
      // ahead of `nowMs`), so the soonest upcoming occurrence is still the
      // same date and this is a genuine re-check, not a new occurrence.
      setNow(nowMs + 30 * 60 * 1000);
      await reviewNextOccurrences(config, withChat, nowMs);

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/Bodypump/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('dates the class the way booking messages do, not as an ISO date', async () => {
    // Booking notifications read "Tue 11 Aug"; this one used to read
    // "2026-08-11", so two messages about the same class looked unrelated.
    const linked = await linkedProfile();
    await repo.upsertProfile({ ...linked, telegramChatId: '4242', notifyChannel: 'telegram' });
    const withChat = (await repo.getProfile(USER_ID))!;
    const sub = await addSubscription(config, withChat, BODYPUMP, nowMs);
    expect(firstClassDate(sub)).toBe('2026-08-11');

    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        sent.push(String(JSON.parse(String(init?.body)).text));
        return new Response('{}', { status: 200 });
      }),
    );
    config.telegramBotToken = 'bot-token';

    try {
      gymUnavailable();
      await reviewNextOccurrences(config, withChat, nowMs);

      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('Bodypump at Tapiola on Tue 11 Aug');
      expect(sent[0]).not.toContain('2026-08-11');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads each centre once however many classes are checked there', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    await addSubscription(config, profile, { ...BODYPUMP, weekday: 'thursday' }, nowMs);
    await addSubscription(
      config,
      profile,
      { ...BODYPUMP, className: 'Yoga', weekday: 'monday', startTime: '17:00' },
      nowMs,
    );

    const mock = new MockElixiaClient();
    const centers: string[] = [];
    config.backend = gym({
      checkAvailability: async (tokens, center, checks) => {
        centers.push(center);
        return mock.checkAvailability(tokens, center, checks);
      },
    });

    await reviewNextOccurrences(config, profile, nowMs);
    expect(centers).toEqual(['Tapiola']);
  });

  it('is run for every linked profile by the nightly job', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);

    gymUnavailable();
    await runReindex(config, nowMs);

    expect((await only()).unavailableClassDate).toBe(firstClassDate(sub));
  });
});

describe('cancelled bookings', () => {
  /**
   * This app never cancels a booking itself, so the only way a class it
   * booked can stop being held is the user cancelling through Elixia's own
   * app or site. Nothing else in this codebase ever revisits a
   * `booked`/`waitlisted` history row once it is written — this is the one
   * check that does, so a cancelled class does not sit on the calendar feed
   * forever.
   */

  function gym(overrides: Partial<BookingBackend> = {}): BookingBackend {
    const mock = new MockElixiaClient();
    return {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: (tokens, center, checks) => mock.checkAvailability(tokens, center, checks),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
      ...overrides,
    };
  }

  /** A "booked" history row for a class that has not happened yet. */
  async function bookUpcoming(
    profile: { id: string },
    sub: Subscription,
    overrides: Partial<Parameters<MemoryRepo['appendHistory']>[1]> = {},
  ): Promise<void> {
    await repo.appendHistory(profile.id, {
      atMs: nowMs,
      subscriptionId: sub.id,
      className: sub.className,
      classDate: firstClassDate(sub),
      startTime: sub.startTime,
      outcome: 'booked',
      attempts: 1,
      firstAttemptOffsetMs: 0,
      dryRun: false,
      center: sub.center,
      ...overrides,
    });
  }

  const onlyHistory = async (userId = USER_ID) => (await repo.listHistory(userId))[0]!;

  it('marks a booking cancelled once Elixia no longer shows it as booked', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'not-booked'),
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect((await onlyHistory()).cancelledAtMs).toBe(nowMs);
  });

  it('leaves a booking alone that Elixia still shows as booked', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'booked'),
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('does not read a class Elixia no longer publishes as cancelled', async () => {
    // "unknown" covers a withdrawn or renamed class too — that says nothing
    // about whether the booking made while it still existed was cancelled.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'unknown'),
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('leaves every booking untouched when Elixia cannot be read', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    config.backend = gym({
      checkBookedStatus: async () => {
        throw new Error('elixia is down');
      },
    });

    await expect(reviewBookedOccurrences(config, profile, nowMs)).resolves.toBeUndefined();
    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('never checks a class that has already happened', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    // A class dated well before "now". Elixia's schedule page only publishes
    // what is still to come, so asking about a finished class reads back as
    // "not booked" — and the calendar feed deliberately keeps attended
    // classes, so acting on that answer would erase them.
    await bookUpcoming(profile, sub, { classDate: '2026-01-01' });

    let called = false;
    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => {
        called = true;
        return checks.map(() => 'not-booked');
      },
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect(called).toBe(false);
    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('never checks a dry run', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub, { dryRun: true });

    let called = false;
    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => {
        called = true;
        return checks.map(() => 'not-booked');
      },
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect(called).toBe(false);
  });

  it('skips a row written before this check existed, for lack of a centre to ask', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub, { center: undefined });

    let called = false;
    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => {
        called = true;
        return checks.map(() => 'not-booked');
      },
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect(called).toBe(false);
    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('records a cancellation without notifying the owner', async () => {
    // This used to send an "it has been taken off your synced calendar"
    // message on every cancellation found here. The calendar feed itself
    // (lib/calendarFeed.ts) already reflects a cancelled booking the moment
    // it is marked below, so the message was telling the owner something
    // their calendar app was already going to show them — deliberately
    // dropped rather than left to fire on every future cancellation.
    const linked = await linkedProfile();
    await repo.upsertProfile({ ...linked, telegramChatId: '4242', notifyChannel: 'telegram' });
    const withChat = (await repo.getProfile(USER_ID))!;
    const sub = await addSubscription(config, withChat, BODYPUMP, nowMs);
    await bookUpcoming(withChat, sub);

    const sent: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      sent.push(String(JSON.parse(String(init?.body)).text));
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    config.telegramBotToken = 'bot-token';

    try {
      config.backend = gym({
        checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'not-booked'),
      });
      await reviewBookedOccurrences(config, withChat, nowMs);

      expect(sent).toHaveLength(0);
      expect((await onlyHistory(withChat.id)).cancelledAtMs).toBe(nowMs);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads each centre once however many bookings are pending there', async () => {
    const profile = await linkedProfile();
    const sub1 = await addSubscription(config, profile, BODYPUMP, nowMs);
    const sub2 = await addSubscription(
      config,
      profile,
      { ...BODYPUMP, className: 'Yoga', weekday: 'monday', startTime: '17:00' },
      nowMs,
    );
    await bookUpcoming(profile, sub1);
    await bookUpcoming(profile, sub2);

    const mock = new MockElixiaClient();
    const centers: string[] = [];
    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => {
        centers.push(center);
        return mock.checkBookedStatus(tokens, center, checks);
      },
    });

    await reviewBookedOccurrences(config, profile, nowMs);
    expect(centers).toEqual(['Tapiola']);
  });

  it('signs in again before reading, when Elixia has ended the saved session', async () => {
    // Elixia's schedule page is public: a dead session still gets a 200, with
    // every class reading isBooked false (verified live, 2026-11-18). Read
    // with that session, every upcoming booking looked cancelled and fell off
    // the calendar feed.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    const fresh: StoredTokens = {
      accessToken: 'renewed',
      expiresAtMs: nowMs + 86_400_000,
      updatedAtMs: nowMs,
    };
    const readWith: string[] = [];
    config.backend = gym({
      checkSession: async (tokens) => (tokens.accessToken === 'renewed' ? 'unknown' : 'dead'),
      login: async () => fresh,
      checkBookedStatus: async (tokens, center, checks) => {
        readWith.push(tokens.accessToken);
        return checks.map(() => (tokens.accessToken === 'renewed' ? 'booked' : 'not-booked'));
      },
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect(readWith).toEqual(['renewed']);
    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('marks nothing cancelled when the session is dead and signing in again fails', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    config.backend = gym({
      checkSession: async () => 'dead',
      login: async () => {
        throw new Error('elixia sign-in is down');
      },
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'not-booked'),
    });
    await expect(reviewBookedOccurrences(config, profile, nowMs)).resolves.toBeUndefined();

    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('puts back an upcoming booking once Elixia shows it booked again', async () => {
    // Heals the bookings a signed-out reading wrongly marked cancelled: a
    // `booked` answer is positive proof — a signed-out page never says it.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub, { cancelledAtMs: nowMs - 86_400_000 });

    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'booked'),
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });

  it('keeps a cancelled booking cancelled while Elixia still shows it not booked', async () => {
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub, { cancelledAtMs: nowMs - 86_400_000 });

    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'not-booked'),
    });
    await reviewBookedOccurrences(config, profile, nowMs);

    expect((await onlyHistory()).cancelledAtMs).toBe(nowMs - 86_400_000);
  });

  it('is run by the nightly job too, so noticing a cancellation does not wait on a calendar app to poll', async () => {
    // The bug this pins: detection used to happen only on a feed fetch, which
    // made it hostage to one device's refresh setting. A calendar that polls
    // rarely — iOS subscriptions can be set to refresh weekly — left the
    // cancellation unseen until after the class had run, by which point
    // Elixia no longer publishes it and nothing can ever establish what
    // happened. A nightly check runs while the answer is still available.
    const profile = await linkedProfile();
    await repo.upsertProfile({ ...profile, calendarSyncEnabled: true });
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => checks.map(() => 'not-booked'),
    });
    await runReindex(config, nowMs);

    expect((await onlyHistory()).cancelledAtMs).toBe(nowMs);
  });

  it('is skipped by the nightly job for an account with calendar sync switched off', async () => {
    // The check exists to keep a feed honest, so an account without one has
    // nothing to gain from it — and it costs a ~1.5MB schedule read per
    // centre, every night, which is not worth spending on a calendar nobody
    // subscribed to.
    const profile = await linkedProfile();
    const sub = await addSubscription(config, profile, BODYPUMP, nowMs);
    await bookUpcoming(profile, sub);

    let called = false;
    config.backend = gym({
      checkBookedStatus: async (tokens, center, checks) => {
        called = true;
        return checks.map(() => 'not-booked');
      },
    });
    await runReindex(config, nowMs);

    expect(called).toBe(false);
    expect((await onlyHistory()).cancelledAtMs).toBeUndefined();
  });
});

describe('instructor names', () => {
  /**
   * Who is running a class changes week to week, so it is refreshed by its own
   * nightly job (`runInstructorSync`) rather than folded into the reindex or
   * `reviewListedClasses` — see `refreshInstructors` in lib/service.ts for why
   * that isolation matters. These tests pin the isolation itself, not just the
   * refresh: `runReindex` must never touch an instructor name, and a night
   * Elixia cannot be read must never blank one out.
   */

  function gym(overrides: Partial<BookingBackend> = {}): BookingBackend {
    const mock = new MockElixiaClient();
    return {
      login: (email, password, at) => mock.login(email, password, at),
      refresh: (tokens, at) => mock.refresh(tokens, at),
      listCenters: (tokens) => mock.listCenters(tokens),
      listClasses: (tokens, center) => mock.listClasses(tokens, center),
      resolveClassId: (tokens, sub, date) => mock.resolveClassId(tokens, sub, date),
      checkAvailability: (tokens, center, checks) => mock.checkAvailability(tokens, center, checks),
      checkBookedStatus: (tokens, center, checks) => mock.checkBookedStatus(tokens, center, checks),
      book: (tokens, id) => mock.book(tokens, id),
      ...overrides,
    };
  }

  /** The mock gym, with one class's instructor swapped — or removed, for undefined. */
  function gymWithInstructor(className: string, instructorName: string | undefined): void {
    const mock = new MockElixiaClient();
    config.backend = gym({
      listClasses: async (tokens, center) =>
        (await mock.listClasses(tokens, center)).map((c) =>
          c.className === className
            ? { className: c.className, weekday: c.weekday, startTime: c.startTime, ...(instructorName ? { instructorName } : {}) }
            : c,
        ),
    });
  }

  const only = async (userId = USER_ID): Promise<Subscription> =>
    (await repo.listSubscriptions(userId))[0]!;

  it('records the instructor immediately when adding a class the schedule already names', async () => {
    // Waiting for tonight's `refreshInstructors` run would show "no instructor
    // yet" in the UI for up to a day after a class the schedule already names
    // someone for was added — the listing that validated the class already had
    // the answer, so this should not depend on the nightly job at all.
    const profile = await linkedProfile();
    const sub = await addSubscription(
      config,
      profile,
      { ...BODYPUMP, className: 'Yoga', weekday: 'monday', startTime: '17:00' },
      nowMs,
    );

    expect(sub.instructorName).toBe('Maija Meikäläinen');
    expect((await only()).instructorName).toBe('Maija Meikäläinen');
  });

  it('records who the schedule says is running the class', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    expect((await only()).instructorName).toBeUndefined();

    gymWithInstructor('Bodypump', 'Maija Meikäläinen');
    await refreshInstructors(config, profile, nowMs);

    expect((await only()).instructorName).toBe('Maija Meikäläinen');
  });

  it('updates the name when the schedule shows a different instructor', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymWithInstructor('Bodypump', 'First Instructor');
    await refreshInstructors(config, profile, nowMs);
    expect((await only()).instructorName).toBe('First Instructor');

    gymWithInstructor('Bodypump', 'Second Instructor');
    await refreshInstructors(config, profile, nowMs);
    expect((await only()).instructorName).toBe('Second Instructor');
  });

  it('clears a stored name once the schedule no longer names anyone for it', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymWithInstructor('Bodypump', 'Maija Meikäläinen');
    await refreshInstructors(config, profile, nowMs);
    expect((await only()).instructorName).toBe('Maija Meikäläinen');

    gymWithInstructor('Bodypump', undefined);
    await refreshInstructors(config, profile, nowMs);
    expect((await only()).instructorName).toBeUndefined();
  });

  it('leaves the last known name alone when the class is off the schedule entirely', async () => {
    // A withdrawn class is `reviewListedClasses`'s warning to raise, not a
    // reason for this job to erase a name that was true yesterday.
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);

    gymWithInstructor('Bodypump', 'Maija Meikäläinen');
    await refreshInstructors(config, profile, nowMs);

    const mock = new MockElixiaClient();
    config.backend = gym({
      listClasses: async (tokens, center) =>
        (await mock.listClasses(tokens, center)).filter((c) => c.className !== 'Bodypump'),
    });
    await refreshInstructors(config, profile, nowMs);

    expect((await only()).instructorName).toBe('Maija Meikäläinen');
  });

  it('leaves every name alone when Elixia cannot be read', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    gymWithInstructor('Bodypump', 'Maija Meikäläinen');
    await refreshInstructors(config, profile, nowMs);

    config.backend = gym({
      listClasses: async () => {
        throw new Error('elixia is down');
      },
    });

    await expect(refreshInstructors(config, profile, nowMs)).resolves.toBeUndefined();
    expect((await only()).instructorName).toBe('Maija Meikäläinen');
  });

  it('is refreshed by its own nightly job, not by the reindex', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    gymWithInstructor('Bodypump', 'Maija Meikäläinen');

    await runReindex(config, nowMs);
    expect((await only()).instructorName).toBeUndefined();

    await runInstructorSync(config, nowMs);
    expect((await only()).instructorName).toBe('Maija Meikäläinen');
  });

  it('gives up when out of time, leaving later profiles for tomorrow night', async () => {
    const profile = await linkedProfile();
    await addSubscription(config, profile, BODYPUMP, nowMs);
    gymWithInstructor('Bodypump', 'Maija Meikäläinen');

    const refreshed = await runInstructorSync(config, nowMs, { deadlineMs: nowMs - 1 });

    expect(refreshed).toBe(0);
    expect((await only()).instructorName).toBeUndefined();
  });
});
