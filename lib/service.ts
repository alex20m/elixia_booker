/**
 * The application's behaviour, independent of HTTP and of the database.
 *
 * Route handlers stay thin: authenticate, call one of these, serialise.
 *
 * Note the separation this version is built around: **who you are in this app**
 * (a Neon Auth user) is decoupled from **your gym account** (Elixia
 * credentials you link afterwards). That is why `linkElixia` exists as its own
 * operation rather than being folded into sign-in — the app has to stay usable
 * even if Elixia's login turns out to be unreachable from a server, which is
 * still an open question in docs/api.md §1.
 */

import {
  API_DISCOVERED,
  ElixiaClient,
  normalizeTime,
  WEEK_ORDER,
  type BookingBackend,
} from './elixia';
import { MockElixiaClient } from './mock';
import {
  buildCalendarFeed,
  newCalendarFeedToken,
  parseClassStart,
  CALENDAR_TOKEN_PATTERN,
} from './calendarFeed';
import { zonedWallClockToInstant } from './schedule';
import { importEncryptionKey, decryptJson, encryptJson, DecryptionError } from './auth/crypto';
import { DuplicateSubscriptionError } from './db/repo';
import { releasesFor, releasesInRange } from './planner';
import { executeBooking, describeReport, friendlyDate } from './booking';
import { Logger } from './logger';
import { isValidFromAddress } from './email';
import { notifyUser } from './notify';
import { qstashTargetFor, scheduleBookingTicks, createTickPublisher } from './qstash';
import { isMembershipWindow } from './membership';
import { isOfferedTimeZone } from './timezones';
import {
  LINK_TOKEN_TTL_MS,
  TOKEN_PATTERN,
  hashLinkToken,
  isValidChatId,
  newLinkToken,
  telegramDeepLink,
} from './telegramLink';
import { DEFAULT_TIMINGS } from './config';
import { createLimiter, type Limiter } from './concurrency';
import { needsRefresh } from './tokens';
import { isConfigured, ElixiaCredentialsRejected, UnknownCenterError, WEEKDAYS } from './types';
import type { AppConfig } from './appConfig';
import type {
  BookingConfig,
  BookingHistoryEntry,
  CenterOption,
  ClassAvailabilityStatus,
  ClassBookedStatus,
  ClassOption,
  ConfiguredProfile,
  DueEntry,
  NotifyChannel,
  PlannedBooking,
  Profile,
  SealedElixiaSecret,
  StoredTokens,
  Subscription,
  Weekday,
} from './types';

/** How far ahead the reindex projects. Weekly classes recur well inside this. */
export const REINDEX_HORIZON_DAYS = 10;

export function backendFor(config: AppConfig): BookingBackend {
  return config.backend ?? (config.mock ? new MockElixiaClient() : new ElixiaClient());
}

export function timingConfig(profile: ConfiguredProfile): BookingConfig {
  return {
    timeZone: profile.timeZone,
    bookingWindowDays: profile.bookingWindowDays,
    classes: [],
    ...DEFAULT_TIMINGS,
  };
}

/**
 * A subscription's soonest upcoming occurrence, or undefined if none falls
 * within the scan window.
 *
 * The one release the dashboard's "Opens …" line is built from, and the one
 * date `addSubscription` and `reviewNextOccurrences` check for availability
 * — kept in one place so all three agree on what "next" means.
 */
function nextRelease(
  subscription: Subscription,
  profile: ConfiguredProfile,
  nowMs: number,
  timings: Pick<BookingConfig, 'timeZone' | 'bookingWindowDays'>,
): PlannedBooking | undefined {
  return releasesFor(
    { ...subscription, bookingWindowDays: subscription.bookingWindowDays ?? profile.bookingWindowDays },
    nowMs,
    timings,
  ).find((r) => r.releaseEpochMs > nowMs);
}

/**
 * Whether a class wanted only once has had its one chance to be booked.
 *
 * Read off the clock rather than stored, whatever the attempt came to: the
 * user asked for one date, and booking another after a miss is not that.
 */
function isFinished(subscription: Subscription, profile: Profile, nowMs: number): boolean {
  return (
    subscription.onceOnDate !== undefined &&
    isConfigured(profile) &&
    nextRelease(subscription, profile, nowMs, timingConfig(profile)) === undefined
  );
}

/** A problem to report back to the browser, with the status it deserves. */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}

// --- profiles --------------------------------------------------------------

/**
 * Load a profile, creating it if the database trigger has not yet.
 *
 * The trigger normally handles this, but a user created before the schema was
 * applied would otherwise be authenticated and profile-less — able to sign in
 * and then fail on every subsequent query.
 */
export async function getOrCreateProfile(config: AppConfig, userId: string): Promise<Profile> {
  const existing = await config.repo.getProfile(userId);
  if (existing) return existing;

  // Empty on purpose. Nothing here is guessed — not the booking window, not
  // the timezone, and not even the notification address the session is holding
  // right now, because storing that would settle the channel question by
  // implication. `completeSetup` is the only writer of any of them.
  const profile: Profile = { id: userId, elixiaStatus: 'unlinked' };
  await config.repo.upsertProfile(profile);
  return profile;
}

/**
 * Wipe everything the app itself stored for this user — profile, sealed
 * Elixia secret, subscriptions, scheduled releases, history.
 *
 * Called from the Neon Auth proxy once the identity itself has actually been
 * deleted (see app/api/auth/[...path]/route.ts). Neon Auth is managed
 * remotely and offers no hook of its own to run this from, and the schema
 * has no foreign key back to it either — see db/migrations/0001_initial_schema.sql
 * — so this is the one place that keeps a deleted account from leaving its
 * gym credentials and subscriptions behind indefinitely.
 */
export async function deleteAccount(config: AppConfig, userId: string): Promise<void> {
  await config.repo.deleteProfile(userId);
}

// --- setup -----------------------------------------------------------------

/**
 * What the browser is told when the account is not ready to be used.
 *
 * 428 Precondition Required, not 400 or 403: nothing is wrong with the request
 * or the session — a precondition of the account has not been met. The client
 * routes on the status alone, so every guarded endpoint sends a visitor to the
 * setup pages without each one having to say so in its own words.
 */
export const SETUP_REQUIRED_STATUS = 428;
const SETUP_REQUIRED_MESSAGE = 'Finish setting up your account first';

/**
 * Narrow a profile to one that has been through setup, or refuse.
 *
 * Every caller that computes a release instant or sends a message needs all
 * three settings, and this is where "the user has not chosen yet" stops being
 * something each of them has to remember to handle.
 */
export function requireConfigured(profile: Profile): ConfiguredProfile {
  if (!isConfigured(profile)) throw new ServiceError(SETUP_REQUIRED_MESSAGE, SETUP_REQUIRED_STATUS);
  return profile;
}

/** What the setup pages need to know before they can ask anything. */
export interface SetupState {
  /** Whether the pages have to be shown at all. */
  needed: boolean;
  /**
   * The address this account signed in with, offered on the notifications
   * page. A suggestion is not a default: it is prefilled into a field the user
   * still has to see and submit, and nothing is stored until they do.
   */
  suggestedEmail: string;
  /** Whether this deployment can offer the one-tap Telegram connect flow. */
  telegramConnect: boolean;
  /**
   * Whether this deployment can actually deliver an email alert.
   *
   * Unlike Telegram, the email option is offered unconditionally — there is
   * no fallback to gate it behind — so a profile that picks it on a
   * deployment with no Resend key or verified sender needs its own way to
   * find out, rather than discovering it the way #118 did: silently, after
   * the first alert that never arrived.
   */
  emailConfigured: boolean;
  /** The chat already connected, so the page can show that step as done. */
  telegramChatId: string;
  /** Whether calendar sync is already on, so the step can show that as done. */
  calendarSyncEnabled: boolean;
  /** The feed token, so the step can show the subscribe URL without asking again. */
  calendarFeedToken: string;
}

export function setupState(config: AppConfig, profile: Profile, sessionEmail?: string): SetupState {
  return {
    needed: !isConfigured(profile),
    suggestedEmail: profile.notifyEmail ?? sessionEmail ?? '',
    telegramConnect: telegramConnectConfigured(config),
    emailConfigured: emailNotifyConfigured(config),
    telegramChatId: profile.telegramChatId ?? '',
    calendarSyncEnabled: profile.calendarSyncEnabled ?? false,
    calendarFeedToken: profile.calendarFeedToken ?? '',
  };
}

/**
 * Finish setup: store the answers, and let the app start.
 *
 * Validated as one submission rather than page by page, because the pages are
 * one decision in three parts and a half-applied setup is the state this whole
 * design exists to prevent. Nothing is written unless all of it passes.
 */
export async function completeSetup(
  config: AppConfig,
  profile: Profile,
  input: SettingsInput,
  nowMs: number,
): Promise<ConfiguredProfile> {
  const checked = readSettings(profile, input, true);

  const updated: ConfiguredProfile = {
    ...profile,
    bookingWindowDays: checked.bookingWindowDays,
    timeZone: checked.timeZone,
    notifyChannel: checked.notifyChannel,
    ...(checked.notifyEmail ? { notifyEmail: checked.notifyEmail } : { notifyEmail: undefined }),
    ...(checked.telegramChatId
      ? { telegramChatId: checked.telegramChatId }
      : { telegramChatId: undefined }),
    configuredAtMs: profile.configuredAtMs ?? nowMs,
  };

  await config.repo.upsertProfile(updated);
  // A profile that had no window and no zone has nothing computed yet, and
  // both of them decide when a release fires.
  await reindexProfile(config, updated, nowMs);
  return updated;
}

// --- notification channels -------------------------------------------------

const NOTIFY_CHANNELS: readonly NotifyChannel[] = ['email', 'telegram', 'none'];

/**
 * Deliberately permissive: the authority on whether an address works is the
 * mail that reaches it, and a stricter pattern rejects real addresses. This
 * only catches what is plainly not one, so nobody saves a typo and waits for
 * alerts that were never deliverable.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX_CHARS = 254;

/**
 * Whether this deployment can offer the one-tap connect flow.
 *
 * All three are needed and each fails differently without the others: no
 * username and there is no link to send anyone to, no token and nothing can be
 * sent, no webhook secret and the endpoint that learns the chat id refuses
 * every caller. Where it is false the UI falls back to asking for a chat id by
 * hand, which is how deployments configured before any of this still work.
 */
export function telegramConnectConfigured(config: AppConfig): boolean {
  return Boolean(
    config.telegramBotToken && config.telegramBotUsername && config.telegramWebhookSecret,
  );
}

/**
 * Whether this deployment can actually send an email alert.
 *
 * Both parts are load-bearing and fail differently without the other, the
 * same as `telegramConnectConfigured`'s three: no key and Resend refuses the
 * call, no verified sender and there is nothing to put in `from`. Mirrors
 * `emailConfigured` in lib/appConfig.ts (used by /api/health) rather than
 * reading `process.env` itself, which is what keeps this testable without an
 * environment.
 */
export function emailNotifyConfigured(config: AppConfig): boolean {
  return Boolean(
    config.resendApiKey && config.notifyFromEmail && isValidFromAddress(config.notifyFromEmail),
  );
}

/**
 * Begin connecting a Telegram chat: mint a token, remember its hash, and hand
 * back the deep link that carries it.
 *
 * The token travels to Telegram and comes back through the webhook, which is
 * what ties an anonymous `/start` to this account — see lib/telegramLink.ts.
 */
export async function startTelegramLink(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<{ url: string; expiresAtMs: number }> {
  if (!config.telegramBotUsername) {
    throw new ServiceError(
      'This deployment has no Telegram bot configured. Set TELEGRAM_BOT_USERNAME, ' +
        'TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET.',
      500,
    );
  }

  const token = newLinkToken();
  const expiresAtMs = nowMs + LINK_TOKEN_TTL_MS;
  await config.repo.createTelegramLink(profile.id, hashLinkToken(token), expiresAtMs, nowMs);

  return { url: telegramDeepLink(config.telegramBotUsername, token), expiresAtMs };
}

/**
 * Finish connecting: spend the token and bind the chat that presented it.
 *
 * Called from the public webhook, so it treats every input as hostile and
 * answers with the same 'expired' for an unknown token, a spent one, an
 * expired one and a malformed one. Distinguishing them would tell a caller
 * probing the endpoint which of its guesses had once been real.
 *
 * Connecting also switches the user to Telegram, because tapping Connect is
 * the choice — asking them to come back to Settings and pick the channel again
 * would leave the common case one silent step short of working.
 */
export async function completeTelegramLink(
  config: AppConfig,
  token: string,
  chatId: string,
  nowMs: number,
): Promise<'linked' | 'expired'> {
  if (!TOKEN_PATTERN.test(token)) return 'expired';

  const userId = await config.repo.claimTelegramLink(hashLinkToken(token), nowMs);
  if (!userId) return 'expired';

  const profile = await config.repo.getProfile(userId);
  if (!profile) return 'expired';

  await config.repo.upsertProfile({
    ...profile,
    telegramChatId: chatId,
    notifyChannel: 'telegram',
  });
  return 'linked';
}

/**
 * Tell a user something, and write down when that did not happen.
 *
 * The send's result used to be discarded entirely. That made every silent
 * failure mode indistinguishable from "nothing to report": a revoked bot
 * token, a user who blocked the bot, an unverified sender domain — each stops
 * every alert permanently, and the first one anybody would have missed is the
 * alert saying booking itself had stopped. The reason always survives in the
 * log now, but a log line nobody is tailing is not much better than nothing,
 * so a failure where a request actually went out and was refused — as
 * opposed to being turned away before dialling out, which the setup and
 * settings banners already explain — is also written to the profile, for the
 * dashboard to show. The send stays best-effort either way, because the
 * booking it describes has already happened.
 */
async function announce(
  config: AppConfig,
  profile: Profile,
  logger: Logger,
  text: string,
  nowMs: number,
): Promise<void> {
  const result = await notifyUser(config, profile, text);
  if (result.sent) {
    // Whatever was broken last time evidently isn't now — a stale reason left
    // in place would outlive the problem it named.
    if (profile.notifyFailedReason !== undefined) {
      await config.repo.upsertProfile({
        ...profile,
        notifyFailedReason: undefined,
        notifyFailedAtMs: undefined,
      });
    }
    return;
  }

  logger.log('notify.unsent', {
    userId: profile.id,
    channel: profile.notifyChannel ?? 'unset',
    reason: result.reason ?? 'unknown',
  });

  if (result.attempted) {
    await config.repo.upsertProfile({
      ...profile,
      notifyFailedReason: result.reason ?? 'unknown',
      notifyFailedAtMs: nowMs,
    });
  }
}

/**
 * Forget a connected chat.
 *
 * The channel is left where the user put it, rather than being moved to email
 * on their behalf: this app does not choose channels for people, and silently
 * rerouting a gym schedule to an inbox nobody nominated is exactly the kind of
 * helpful guess it exists to avoid. What it leaves behind — Telegram selected
 * with no chat attached — is a state the dashboard says out loud, and `notifyUser`
 * records as unsent rather than papering over.
 */
export async function disconnectTelegram(config: AppConfig, profile: Profile): Promise<Profile> {
  const updated: Profile = { ...profile, telegramChatId: undefined };
  await config.repo.upsertProfile(updated);
  return updated;
}

// --- calendar sync -----------------------------------------------------

/**
 * Turn the calendar feed on.
 *
 * Mints a token only where one is needed: an account enabling sync for the
 * first time gets a fresh one, but re-enabling after a disable — or a second
 * call that is not asking to rotate — gets the same URL back, so a calendar
 * app already subscribed to it keeps working. `regenerate` is the deliberate
 * exception, for the one legitimate reason to change it: the old link may
 * have leaked.
 */
export async function enableCalendarSync(
  config: AppConfig,
  profile: Profile,
  options: { regenerate?: boolean } = {},
): Promise<Profile> {
  const updated: Profile = {
    ...profile,
    calendarSyncEnabled: true,
    calendarFeedToken:
      options.regenerate || !profile.calendarFeedToken
        ? newCalendarFeedToken()
        : profile.calendarFeedToken,
  };
  await config.repo.upsertProfile(updated);
  return updated;
}

/**
 * Turn the feed off. The token is left in place — see `Profile.calendarFeedToken`
 * — so turning sync back on later does not hand out a different URL.
 */
export async function disableCalendarSync(config: AppConfig, profile: Profile): Promise<Profile> {
  const updated: Profile = { ...profile, calendarSyncEnabled: false };
  await config.repo.upsertProfile(updated);
  return updated;
}

/**
 * The ICS document a feed token names, or null if it names nothing servable.
 *
 * Read by a public route with no session — the token in the URL is the only
 * credential — so every reason this can fail (an unknown token, sync switched
 * off, an account that never finished setup and so has no timezone to place a
 * class in) collapses to the same null. Anything more specific would tell a
 * caller probing the endpoint which of its guesses had come closest.
 */
export async function calendarFeedFor(
  config: AppConfig,
  token: string,
  nowMs: number,
): Promise<string | null> {
  if (!CALENDAR_TOKEN_PATTERN.test(token)) return null;

  const profile = await config.repo.getProfileByCalendarToken(token);
  if (!profile || !profile.calendarSyncEnabled || !isConfigured(profile)) return null;

  // Checked here, not only by the nightly job: a calendar app's very first
  // fetch — the moment someone subscribes — has to be accurate immediately,
  // not "accurate once tonight's reindex has had a chance to run". The
  // nightly pass (`runReindex`) is the backstop for the opposite case, a feed
  // whose calendar app polls too rarely to notice a cancellation before the
  // class runs. `pending` inside this is normally empty or a handful of rows,
  // so an ordinary fetch costs nothing extra; only an account with a class
  // booked and not yet run adds a schedule read here, and only for that one
  // centre.
  await reviewBookedOccurrences(config, profile, nowMs);

  const history = await config.repo.listHistory(profile.id);
  return buildCalendarFeed(profile, history, nowMs);
}

// --- linking the Elixia account --------------------------------------------

async function sealSecret(
  config: AppConfig,
  secret: SealedElixiaSecret,
): Promise<string> {
  return encryptJson(await importEncryptionKey(config.encryptionKey), secret);
}

export async function openSecret(
  config: AppConfig,
  profile: Profile,
): Promise<SealedElixiaSecret> {
  if (!profile.elixiaSecret) throw new ServiceError('No Elixia account linked', 409);
  return decryptJson<SealedElixiaSecret>(
    await importEncryptionKey(config.encryptionKey),
    profile.elixiaSecret,
  );
}

/**
 * Verify Elixia credentials and store them sealed.
 *
 * The password is kept — encrypted — because the bot runs unattended for weeks
 * and re-authenticating is the only way to survive a session finally expiring
 * without emailing the user to come back and re-link. The UI says so plainly,
 * and `unlinkElixia` erases it.
 */
export async function linkElixia(
  config: AppConfig,
  profile: Profile,
  email: string,
  password: string,
  nowMs: number,
): Promise<Profile> {
  if (!email.trim() || !password) {
    throw new ServiceError('Elixia email and password are required', 400);
  }

  // Nothing is stored unless Elixia itself accepts the pair: an account linked
  // on unverified credentials looks healthy on the dashboard and then fails at
  // T-0, weeks later, on the one request that had to work.
  const backend = backendFor(config);
  let tokens;
  try {
    tokens = await backend.login(email.trim(), password, nowMs);
  } catch (err) {
    // Only a real rejection is reported as one. Everything else — Elixia
    // unreachable, the sign-in flow changed shape — is a failure to *check*,
    // and saying "wrong password" there sends someone hunting for a typo in
    // credentials that are fine. Either way the link is refused, because in
    // neither case has anything been verified.
    if (!(err instanceof ElixiaCredentialsRejected)) {
      const detail = config.mock ? ` (${(err as Error).message})` : '';
      throw new ServiceError(
        `Could not reach Elixia to check those credentials${detail}. Try again in a moment.`,
        502,
      );
    }
    const detail = config.mock ? ` (${(err as Error).message})` : '';
    throw new ServiceError(`Elixia rejected those credentials${detail}`, 401);
  }

  // A cookie coming back is not proof the session works. In November 2026
  // Elixia's sign-in grew a second leg into oma.elixia.fi, and the session
  // the app saved from it was refused at T-0 (docs/api.md §1). Asking the
  // booking endpoint now makes linking the end-to-end test it looks like, and
  // turns that drift into an error here instead of a missed class later.
  // Only a definite "dead" refuses the link; a check that cannot tell does
  // not stand in the way of credentials Elixia did accept.
  if (
    backend.checkSession &&
    (await backend.checkSession(tokens, AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS))) === 'dead'
  ) {
    throw new ServiceError(
      'Elixia accepted those credentials but then refused the session it issued, so nothing was ' +
        'saved. Your password is fine — this is a problem with how the app signs in.',
      502,
    );
  }

  const updated: Profile = {
    ...profile,
    elixiaEmail: email.trim(),
    elixiaSecret: await sealSecret(config, { password, tokens }),
    elixiaStatus: 'ok',
    elixiaCheckedAtMs: nowMs,
  };

  await config.repo.upsertProfile(updated);
  await reindexProfile(config, updated, nowMs);
  return updated;
}

/**
 * Change the email, the password, or both, on a link that already exists.
 *
 * The alternative — unlink, then link again — is not merely two steps instead
 * of one: `unlinkElixia` clears the due-entry queue, so using it to fix a typo
 * throws away every booking the cron had scheduled. Editing in place keeps the
 * link, and `linkElixia` reindexes from the same subscriptions afterwards.
 *
 * A blank field means different things on either side, because the form treats
 * them differently. The address arrives prefilled with the stored one, so
 * clearing it is a deliberate act and is refused rather than silently ignored.
 * The password field is never prefilled — there is nothing to prefill it with
 * that would not send the plaintext back to the browser — so leaving it empty
 * means "keep the stored one", which is what makes an address-only correction
 * possible without knowing the password by heart.
 *
 * Verification is `linkElixia`'s, unchanged: Elixia is asked to accept the
 * combination before anything is written, so a wrong new password fails the
 * edit instead of replacing a working link with a broken one.
 */
export async function updateElixiaCredentials(
  config: AppConfig,
  profile: Profile,
  changes: { email?: string; password?: string },
  nowMs: number,
): Promise<Profile> {
  if (!profile.elixiaSecret || !profile.elixiaEmail) {
    throw new ServiceError('No Elixia account linked', 409);
  }

  const email = changes.email === undefined ? profile.elixiaEmail : changes.email;
  // Only opened when it is actually needed, so an edit that supplies a password
  // still works against a secret this deployment's key can no longer decrypt.
  const password = changes.password ? changes.password : (await openSecret(config, profile)).password;

  return linkElixia(config, profile, email, password, nowMs);
}

/** Forget the stored credentials entirely and stop booking. */
export async function unlinkElixia(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<void> {
  const updated: Profile = {
    ...profile,
    elixiaEmail: undefined,
    elixiaSecret: undefined,
    elixiaStatus: 'unlinked',
    elixiaCheckedAtMs: nowMs,
  };
  await config.repo.upsertProfile(updated);
  // Scheduled releases would otherwise keep firing against a dead link.
  await config.repo.replaceDueEntries(profile.id, []);
}

/**
 * A usable Elixia session for this profile, renewed and re-sealed if needed.
 *
 * Shared by the cron and by anything that browses the schedule, so a session
 * is renewed the same way everywhere — and, crucially, *persisted* when it is,
 * rather than each caller quietly logging in again on the next request.
 *
 * Throws rather than returning null: every caller needs the session to do
 * anything at all, and the two of them want very different things to happen
 * when it cannot be had (the cron marks the link dead and notifies; a browsing
 * request just says so), which is why that handling stays with them.
 */
async function elixiaSession(
  config: AppConfig,
  profile: Profile,
  backend: BookingBackend,
  nowMs: number,
): Promise<StoredTokens> {
  const secret = await openSecret(config, profile);
  let tokens = secret.tokens;

  if (!tokens || needsRefresh(tokens, nowMs)) {
    tokens = tokens?.refreshToken
      ? await backend
          .refresh(tokens, nowMs)
          .catch(() => backend.login(profile.elixiaEmail ?? '', secret.password, nowMs))
      : // No usable refresh token: fall back to the stored password. This is
        // exactly why it is kept — otherwise the bot dies the first time a
        // session lapses and waits for the user to notice.
        await backend.login(profile.elixiaEmail ?? '', secret.password, nowMs);

    await storeSession(config, profile, secret.password, tokens, nowMs);
  }

  return tokens;
}

/**
 * A brand-new session from the stored password, saved for later runs.
 *
 * For when Elixia has refused a session that `elixiaSession` had every reason
 * to think was live — it can end one before the cookie's own expiry, and only
 * a refused request reveals that (see `renewSession` in lib/booking.ts). Always
 * a password sign-in, never a refresh: the session being replaced is the one
 * Elixia just turned away.
 */
async function renewElixiaSession(
  config: AppConfig,
  profile: Profile,
  backend: BookingBackend,
  nowMs: number,
): Promise<StoredTokens> {
  const { password } = await openSecret(config, profile);
  const tokens = await backend.login(profile.elixiaEmail ?? '', password, nowMs);
  await storeSession(config, profile, password, tokens, nowMs);
  return tokens;
}

/**
 * Pause booking for someone whose saved password Elixia has verifiably
 * rejected, and say so once. Updating the password in the app (or linking
 * again) sets the link back to 'ok', and booking resumes from the next run.
 *
 * Re-read rather than written from the caller's copy, so only the status
 * changes: the run may have saved a renewed session since it loaded the
 * profile, and that must not be overwritten with the stale one.
 */
async function pauseForRejectedPassword(
  config: AppConfig,
  profile: Profile,
  logger: Logger,
  nowMs: number,
  options: { announce: boolean } = { announce: true },
): Promise<void> {
  const current = (await config.repo.getProfile(profile.id)) ?? profile;
  await config.repo.upsertProfile({ ...current, elixiaStatus: 'expired', elixiaCheckedAtMs: nowMs });
  logger.log('session.paused', { userId: profile.id, reason: 'password rejected by Elixia' });
  if (options.announce) {
    await announce(
      config,
      current,
      logger,
      '🚨 Elixia rejected your saved password, so booking is paused.\n' +
        'Update your Elixia password in the app to start booking again.',
      nowMs,
    );
  }
}

/** The session last saved for this profile, if it can be read at all. */
async function savedSession(config: AppConfig, profile: Profile): Promise<StoredTokens | null> {
  try {
    return (await openSecret(config, profile)).tokens ?? null;
  } catch {
    return null;
  }
}

/**
 * No session at all. Still worth racing with: the class is resolved from a
 * public page, Elixia answers the booking with a plain "sign in" 401, and
 * that is what triggers the one sign-in the run is allowed — and, failing
 * it, the message that says why.
 */
function noSession(nowMs: number): StoredTokens {
  return { accessToken: '', expiresAtMs: 0, updatedAtMs: nowMs };
}

async function storeSession(
  config: AppConfig,
  profile: Profile,
  password: string,
  tokens: StoredTokens,
  nowMs: number,
): Promise<void> {
  await config.repo.upsertProfile({
    ...profile,
    elixiaSecret: await sealSecret(config, { password, tokens }),
    elixiaStatus: 'ok',
    elixiaCheckedAtMs: nowMs,
  });
}

/**
 * Run something against the live schedule, with every failure turned into a
 * status the browser can act on.
 *
 * The distinction that matters is between "you asked for something that does
 * not exist" (400, and retrying will not help) and "Elixia could not be
 * reached" (502, and it might) — collapsing the two would either send someone
 * hunting for a typo during an outage, or tell them to try again forever.
 */
async function browsingSchedule<T>(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
  fn: (backend: BookingBackend, tokens: StoredTokens) => Promise<T>,
): Promise<T> {
  const backend = backendFor(config);
  const tokens = await elixiaSession(config, profile, backend, nowMs).catch((err) => {
    if (err instanceof ServiceError) throw err;
    throw new ServiceError(
      `Elixia would not accept your saved credentials (${(err as Error).message}). Re-link your gym account.`,
      401,
    );
  });

  try {
    return await fn(backend, tokens);
  } catch (err) {
    if (err instanceof UnknownCenterError) throw new ServiceError(err.message, 400);
    if (err instanceof ServiceError) throw err;
    throw new ServiceError(
      `Could not read Elixia's schedule right now (${(err as Error).message}). Try again in a moment.`,
      502,
    );
  }
}

/** Every centre a class can be chosen from. */
export async function listCenters(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<CenterOption[]> {
  return browsingSchedule(config, profile, nowMs, (backend, tokens) => backend.listCenters(tokens));
}

/**
 * Every weekly slot published for one centre — the only classes that may be
 * subscribed to.
 *
 * What it can offer is bounded by what Elixia publishes (~14 days, the same
 * for everyone), which is more than a week, so every weekly slot appears at
 * least once.
 */
export async function listClasses(
  config: AppConfig,
  profile: Profile,
  center: string,
  nowMs: number,
): Promise<ClassOption[]> {
  const trimmed = center.trim();
  if (!trimmed) throw new ServiceError('Pick a centre first', 400);
  return browsingSchedule(config, profile, nowMs, (backend, tokens) =>
    backend.listClasses(tokens, trimmed),
  );
}

// --- dashboard -------------------------------------------------------------

export interface DashboardView {
  account: {
    bookingWindowDays: number;
    timeZone: string;
    notifyChannel: NotifyChannel;
    notifyEmail: string;
    telegramChatId: string;
    elixiaEmail: string;
    elixiaStatus: Profile['elixiaStatus'];
    calendarSyncEnabled: boolean;
    /** Empty until sync has been turned on at least once. */
    calendarFeedToken: string;
    /**
     * Whether the most recent alert could not be delivered. See
     * `Profile['notifyFailedReason']` — true only for a request that actually
     * went out and was refused, not for "no channel chosen" or "switched off",
     * which the other banners on this page already cover. The reason itself
     * stays server-side: a client-facing message says only that something
     * failed, never the provider's own error text.
     */
    notifyFailed: boolean;
    /** When that failure happened, or `null` if there isn't one. */
    notifyFailedAtMs: number | null;
  };
  /**
   * Whether this deployment can offer the one-tap connect flow. False falls
   * the UI back to asking for a chat id by hand.
   */
  telegramConnect: boolean;
  /** Whether this deployment can actually deliver an email alert. See SetupState. */
  emailConfigured: boolean;
  subscriptions: Array<Subscription & { nextReleaseAt: string | null; nextClassDate: string | null }>;
  history: BookingHistoryEntry[];
  dryRun: boolean;
  apiDiscovered: boolean;
  mock: boolean;
  ephemeralStore: boolean;
}

export async function buildDashboard(
  config: AppConfig,
  profile: ConfiguredProfile,
  nowMs: number,
): Promise<DashboardView> {
  // A finished one-time class is history, and shown there instead.
  const subscriptions = (await config.repo.listSubscriptions(profile.id)).filter(
    (s) => !isFinished(s, profile, nowMs),
  );
  const timings = timingConfig(profile);

  const withNext = subscriptions.map((s) => ({ s, next: nextRelease(s, profile, nowMs, timings) }));

  // In the order the classes will actually happen — a class this Friday
  // belongs above one next Monday even though Monday sorts first in the
  // week. Subscriptions with no upcoming occurrence (paused, or missing
  // from Elixia's schedule) have nothing to order by, so they fall to the
  // end and sort among themselves like a timetable.
  const byWhenTheyHappen = [...withNext].sort((a, b) => {
    if (a.next && b.next) return a.next.classEpochMs - b.next.classEpochMs;
    if (a.next) return -1;
    if (b.next) return 1;
    return (
      WEEK_ORDER.indexOf(a.s.weekday) - WEEK_ORDER.indexOf(b.s.weekday) ||
      a.s.startTime.localeCompare(b.s.startTime)
    );
  });

  return {
    account: {
      bookingWindowDays: profile.bookingWindowDays,
      timeZone: profile.timeZone,
      notifyChannel: profile.notifyChannel,
      notifyEmail: profile.notifyEmail ?? '',
      telegramChatId: profile.telegramChatId ?? '',
      elixiaEmail: profile.elixiaEmail ?? '',
      elixiaStatus: profile.elixiaStatus,
      calendarSyncEnabled: profile.calendarSyncEnabled ?? false,
      calendarFeedToken: profile.calendarFeedToken ?? '',
      notifyFailed: profile.notifyFailedReason !== undefined,
      notifyFailedAtMs: profile.notifyFailedAtMs ?? null,
    },
    subscriptions: byWhenTheyHappen.map(({ s, next }) => ({
      ...s,
      nextReleaseAt: next ? new Date(next.releaseEpochMs).toISOString() : null,
      nextClassDate: next ? next.classDate : null,
    })),
    telegramConnect: telegramConnectConfigured(config),
    emailConfigured: emailNotifyConfigured(config),
    history: await config.repo.listHistory(profile.id),
    dryRun: config.dryRun,
    apiDiscovered: API_DISCOVERED || config.mock,
    mock: config.mock,
    ephemeralStore: config.ephemeralStore,
  };
}

// --- subscriptions ---------------------------------------------------------

export interface SubscriptionInput {
  className?: string;
  center?: string;
  weekday?: string;
  startTime?: string;
  /** True to book only the next class whose booking opens, not every week. */
  once?: boolean;
}

export async function addSubscription(
  config: AppConfig,
  profile: Profile,
  input: SubscriptionInput,
  nowMs: number,
): Promise<Subscription> {
  const className = (input.className ?? '').trim();
  const center = (input.center ?? '').trim();
  const weekday = input.weekday as Weekday;
  const startTime = (input.startTime ?? '').trim();

  if (!className) throw new ServiceError('Class name is required', 400);
  if (!center) throw new ServiceError('Centre is required', 400);
  if (!WEEKDAYS.includes(weekday)) throw new ServiceError('Pick a valid weekday', 400);
  if (!/^\d{1,2}:\d{2}$/.test(startTime)) {
    throw new ServiceError('Start time must look like 09:00', 400);
  }

  // Checked against the live schedule, not just against the chooser that
  // offered it: a class that is not published cannot be resolved at T-0, so
  // accepting one would add a row that books nothing and says nothing until
  // the user notices weeks later that they never got in.
  const offered = await listClasses(config, profile, center, nowMs);
  const match = offered.find((option) =>
    isSameClass(option, { className, weekday, startTime }),
  );

  if (!match) {
    throw new ServiceError(
      `"${className}" at ${normalizeTime(startTime)} is not on ${center}'s schedule on ` +
        `${weekday}. Pick a class from the list — Elixia publishes about two weeks ahead.`,
      400,
    );
  }

  const existing = await config.repo.listSubscriptions(profile.id);

  // The listing's own spelling and padding, not the submitted one: booking
  // matches these against the schedule exactly, so "bodypump" or "9:00"
  // would resolve to nothing on the day.
  const slot = { className: match.className, center, weekday, startTime: match.startTime };
  const priority = existing.length + 1;

  let onceOnDate: string | undefined;
  if (input.once === true) {
    const next = isConfigured(profile)
      ? releasesFor({ id: 'new', ...slot, priority }, nowMs, timingConfig(profile)).find(
          (r) => r.releaseEpochMs > nowMs,
        )
      : undefined;
    // Never saved without its date: that would be a weekly booking.
    if (!next) throw new ServiceError('Could not work out the next date for that class', 409);
    onceOnDate = next.classDate;
  }

  // A one-time class that is over still holds its row, so adding the same
  // class again picks that row back up instead of being refused as a duplicate.
  const finished = existing.find(
    (s) =>
      isSameClass(match, s) &&
      s.center.toLowerCase() === center.toLowerCase() &&
      isFinished(s, profile, nowMs),
  );

  let subscription: Subscription;
  try {
    const restarted = finished
      ? await config.repo.restartSubscription(profile.id, finished.id, onceOnDate ?? null)
      : null;
    subscription =
      restarted ??
      (await config.repo.createSubscription({
        userId: profile.id,
        ...slot,
        priority,
        ...(onceOnDate !== undefined ? { onceOnDate } : {}),
      }));
  } catch (err) {
    // The database's unique index is the real guard — it also stops two
    // concurrent requests from both getting through.
    if (err instanceof DuplicateSubscriptionError) {
      throw new ServiceError(err.message, 409);
    }
    throw err;
  }

  // The listing already said who's running it — `match` came from the same
  // read used to validate the class above, so this costs nothing extra.
  // Best-effort and never fatal to the add: `refreshInstructors` runs
  // tonight regardless and will fill this in if it's missed here.
  if (match.instructorName) {
    try {
      await config.repo.setSubscriptionInstructor(profile.id, subscription.id, match.instructorName);
      subscription = { ...subscription, instructorName: match.instructorName };
    } catch {
      // Tonight's refresh will catch it either way.
    }
  }

  await reindexProfile(config, profile, nowMs);

  // Best-effort: check the new class's soonest occurrence right away, so a
  // one-off cancellation shows up before tonight's reindex gets to it — see
  // `reviewNextOccurrences` for the recurring version of this same check.
  // Never allowed to fail the add itself: the subscription already exists,
  // and a read that fails here is retried again tonight regardless.
  if (isConfigured(profile)) {
    const next = nextRelease(subscription, profile, nowMs, timingConfig(profile));
    if (next) {
      try {
        const [status] = await browsingSchedule(config, profile, nowMs, (backend, tokens) =>
          backend.checkAvailability(tokens, center, [
            { className: subscription.className, startTime: subscription.startTime, classDate: next.classDate },
          ]),
        );
        if (status === 'unavailable') {
          await config.repo.setSubscriptionUnavailableDate(profile.id, subscription.id, next.classDate);
          subscription = { ...subscription, unavailableClassDate: next.classDate };
        }
      } catch {
        // Tonight's reindex will catch it either way.
      }
    }
  }

  return subscription;
}

export async function mutateSubscription(
  config: AppConfig,
  profile: Profile,
  id: string,
  action: 'delete' | 'toggle',
  nowMs: number,
): Promise<void> {
  const existing = (await config.repo.listSubscriptions(profile.id)).find((s) => s.id === id);
  // Scoped to this user's own list, so one user cannot reach another's class.
  if (!existing) throw new ServiceError('No such class', 404);

  const ok =
    action === 'delete'
      ? await config.repo.deleteSubscription(profile.id, id)
      : await config.repo.setSubscriptionEnabled(profile.id, id, !existing.enabled);

  if (!ok) throw new ServiceError('No such class', 404);
  await reindexProfile(config, profile, nowMs);
}

/** What the setup pages and the settings form both submit. */
export interface SettingsInput {
  bookingWindowDays?: unknown;
  timeZone?: unknown;
  notifyChannel?: unknown;
  notifyEmail?: unknown;
  telegramChatId?: unknown;
}

/** The settings a submission decides, once every one of them has been checked. */
interface CheckedSettings {
  bookingWindowDays: number;
  timeZone: string;
  notifyChannel: NotifyChannel;
  notifyEmail: string | undefined;
  telegramChatId: string | undefined;
}

/**
 * Validate a submission against the lists the user was actually offered.
 *
 * Shared by setup and by the settings form so the two cannot drift: a value
 * the setup pages would refuse must not become storable by saving it again
 * from Settings, which is how an app with no defaults acquires one.
 *
 * `demandEverything` is the difference between them. Setup insists on all
 * three answers, because that is the whole point of it. A later save treats a
 * field the request does not carry as "not part of this form" rather than as a
 * reset: a caller sending only a booking window must not thereby move a
 * Telegram user onto email, wipe their address, or disconnect their chat.
 */
function readSettings(
  profile: Profile,
  input: SettingsInput,
  demandEverything: boolean,
): CheckedSettings {
  const bookingWindowDays =
    input.bookingWindowDays === undefined && !demandEverything
      ? profile.bookingWindowDays
      : Number(input.bookingWindowDays);

  if (!isMembershipWindow(bookingWindowDays)) {
    throw new ServiceError(
      'Choose a membership: Basic / Flexible books 7 days ahead, Premium 14',
      400,
    );
  }

  const timeZone =
    input.timeZone === undefined && !demandEverything ? profile.timeZone : input.timeZone;

  // Checked against the list rather than against `Intl`: a zone can be real,
  // resolvable, and still not one this app offered, which means it did not
  // come from the picker and nobody has seen it spelled out on screen.
  if (!isOfferedTimeZone(timeZone)) {
    throw new ServiceError('Pick a timezone from the list', 400);
  }

  const rawChannel =
    input.notifyChannel === undefined && !demandEverything
      ? profile.notifyChannel
      : String(input.notifyChannel ?? '').trim();

  const notifyChannel = rawChannel as NotifyChannel;
  if (!NOTIFY_CHANNELS.includes(notifyChannel)) {
    throw new ServiceError('Choose where booking alerts should go', 400);
  }

  let notifyEmail = profile.notifyEmail;
  if (input.notifyEmail !== undefined) {
    const raw = String(input.notifyEmail).trim();
    if (raw && (raw.length > EMAIL_MAX_CHARS || !EMAIL_PATTERN.test(raw))) {
      throw new ServiceError('That does not look like an email address', 400);
    }
    notifyEmail = raw || undefined;
  }

  // The chat id normally arrives through the connect flow, but a deployment
  // without the webhook still needs the manual field to work, blank included.
  let telegramChatId = profile.telegramChatId;
  if (input.telegramChatId !== undefined) {
    const raw = String(input.telegramChatId).trim();
    if (!raw) {
      telegramChatId = undefined;
    } else if (!isValidChatId(raw)) {
      throw new ServiceError(
        'A Telegram chat ID is a number, not a username — connect the chat instead',
        400,
      );
    } else {
      telegramChatId = raw;
    }
  }

  // Checked against the values that will actually be stored, so choosing a
  // channel with nowhere to send is refused even though each half looks fine
  // alone. Accepting it would leave someone believing they are covered while
  // every alert — including the one saying booking has stopped — is dropped.
  //
  // Only when the request actually concerns notifications, though: a save that
  // moves a timezone must not be rejected over a chat that was disconnected
  // days ago and is not on the form in front of the user.
  const touchesNotifications =
    demandEverything || input.notifyChannel !== undefined || input.notifyEmail !== undefined;

  if (touchesNotifications && notifyChannel === 'email' && !notifyEmail) {
    throw new ServiceError(
      'Add an email address to send notifications to, or choose another channel',
      400,
    );
  }
  if (touchesNotifications && notifyChannel === 'telegram' && !telegramChatId) {
    throw new ServiceError(
      'Connect your Telegram chat before choosing it, or choose another channel',
      400,
    );
  }

  return { bookingWindowDays, timeZone, notifyChannel, notifyEmail, telegramChatId };
}

export async function updateSettings(
  config: AppConfig,
  profile: ConfiguredProfile,
  input: SettingsInput,
  nowMs: number,
): Promise<ConfiguredProfile> {
  const checked = readSettings(profile, input, false);

  const updated: ConfiguredProfile = {
    ...profile,
    bookingWindowDays: checked.bookingWindowDays,
    timeZone: checked.timeZone,
    notifyChannel: checked.notifyChannel,
    ...(checked.notifyEmail ? { notifyEmail: checked.notifyEmail } : { notifyEmail: undefined }),
    ...(checked.telegramChatId
      ? { telegramChatId: checked.telegramChatId }
      : { telegramChatId: undefined }),
  };

  await config.repo.upsertProfile(updated);
  // Both the window and the zone move release instants, so the schedule must be
  // rebuilt or the cron would fire at the old times.
  await reindexProfile(config, updated, nowMs);
  return updated;
}

/** The longest a centre name or club id may plausibly be. */
const MAX_DEFAULT_LENGTH = 120;

/**
 * The centre this user last chose a class from, as the chooser wants it.
 *
 * An empty string rather than an absent field: the chooser compares it against
 * the clubs the live filter offers today, and `''` matches nothing, which is
 * exactly the behaviour a never-chosen — or since-closed — centre should have.
 */
export interface CenterDefaults {
  center: string;
}

export function centerDefaults(profile: Profile): CenterDefaults {
  return { center: profile.defaultCenter ?? '' };
}

/**
 * Remember the centre, so the next visit starts at the same gym.
 *
 * A blank clears it, which is what a chooser reset back to no centre means —
 * there is no state where forgetting has to be expressed some other way.
 *
 * Deliberately no reindex, unlike `updateSettings`: which centre someone
 * browses from moves no release instant, and rebuilding the schedule on every
 * dropdown change would be real work done for nothing.
 */
export async function saveCenterDefaults(
  config: AppConfig,
  profile: Profile,
  input: { center?: unknown },
): Promise<Profile> {
  const center = String(input.center ?? '').trim();
  if (center.length > MAX_DEFAULT_LENGTH) {
    throw new ServiceError('That centre is too long to be a real one', 400);
  }

  const updated: Profile = {
    ...profile,
    ...(center ? { defaultCenter: center } : { defaultCenter: undefined }),
  };

  await config.repo.upsertProfile(updated);
  return updated;
}

export async function planFor(
  config: AppConfig,
  profile: ConfiguredProfile,
  nowMs: number,
  horizonDays = 14,
): Promise<Array<{ className: string; classDate: string; releaseAt: string }>> {
  const subscriptions = await config.repo.listSubscriptions(profile.id);
  const timings = timingConfig(profile);

  return subscriptions.flatMap((s) =>
    releasesInRange(
      { ...s, bookingWindowDays: s.bookingWindowDays ?? profile.bookingWindowDays },
      nowMs,
      nowMs + horizonDays * 24 * 60 * 60 * 1000,
      timings,
    ).map((r) => ({
      className: s.className,
      classDate: r.classDate,
      releaseAt: new Date(r.releaseEpochMs).toISOString(),
    })),
  );
}

// --- scheduling ------------------------------------------------------------

/** Recompute one profile's upcoming releases. */
/**
 * Whether a published slot is the class a subscription means.
 *
 * The same triple `findClassId` matches on at T-0, minus the date — so if this
 * says no, booking will fail to resolve it too. Kept in one place because two
 * slightly different answers to "is this the same class?" would mean the
 * chooser accepting something the nightly check then flags, or the reverse.
 */
export function isSameClass(
  option: ClassOption,
  wanted: { className: string; weekday: string; startTime: string },
): boolean {
  return (
    option.className.trim().toLowerCase() === wanted.className.trim().toLowerCase() &&
    option.weekday === wanted.weekday &&
    option.startTime === normalizeTime(wanted.startTime)
  );
}

/**
 * Check each of a profile's classes against the published timetable, and
 * record the ones that have gone.
 *
 * This exists because of how invisible the failure is otherwise. Elixia
 * withdrawing a class does not delete anything here: the subscription stays,
 * `resolveClassId` finds nothing at T-0, and the attempt is recorded as
 * `too-early` — the very same outcome as a class whose booking window has not
 * opened yet. Weeks of "Missed" can pass without a sign that the class simply
 * no longer runs.
 *
 * Three properties matter more than the check itself:
 *
 *   * **One read per centre**, not per class. The timetable is a ~1.5MB page.
 *   * **An unreadable centre changes nothing.** A night when Elixia is down
 *     must not mark every class of every user as withdrawn — the flag would
 *     be worthless the first time it fired wrongly, so a failed read leaves
 *     that centre's classes exactly as they were.
 *   * **The first absence is what is kept**, so the dashboard can say "gone
 *     since Tuesday" rather than "gone since today", every day.
 *
 * Paused classes are skipped: they are not booking, so nothing is silently
 * failing for them, and warning about one would be noise.
 */
export async function reviewListedClasses(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<void> {
  if (profile.elixiaStatus !== 'ok') return;

  const subscriptions = (await config.repo.listSubscriptions(profile.id)).filter(
    (s) => s.enabled && !isFinished(s, profile, nowMs),
  );
  const centers = [...new Set(subscriptions.map((s) => s.center))];
  const logger = new Logger();

  for (const center of centers) {
    let offered: ClassOption[];
    try {
      offered = await listClasses(config, profile, center, nowMs);
    } catch (err) {
      // Deliberately not a flag: "we could not look" is not "it is gone".
      logger.log('listing.check.failed', {
        userId: profile.id,
        center,
        error: (err as Error).message,
      });
      continue;
    }

    for (const subscription of subscriptions.filter((s) => s.center === center)) {
      const listed = offered.some((option) => isSameClass(option, subscription));

      if (listed) {
        if (subscription.unlistedSinceMs !== undefined) {
          await config.repo.setSubscriptionUnlisted(profile.id, subscription.id, null);
        }
        continue;
      }

      // Already flagged: keep the original date and stay quiet. The owner has
      // been told once; telling them nightly is how a warning becomes noise.
      if (subscription.unlistedSinceMs !== undefined) continue;

      await config.repo.setSubscriptionUnlisted(profile.id, subscription.id, nowMs);
      logger.log('listing.withdrawn', {
        userId: profile.id,
        subscriptionId: subscription.id,
        className: subscription.className,
      });
      await announce(
        config,
        profile,
        logger,
        `⚠️ ${subscription.className} · ${subscription.weekday} ${subscription.startTime} ` +
          `at ${subscription.center} is no longer on Elixia's schedule, so it cannot be booked. ` +
          `It may have been renamed, moved or dropped — check the timetable and update it here.`,
        nowMs,
      );
    }
  }
}

/**
 * Check each of a profile's classes against the published timetable for the
 * one date that actually matters right now — its soonest upcoming occurrence
 * — and record whichever of them are genuinely missing from that date.
 *
 * `reviewListedClasses` catches a class Elixia has withdrawn altogether: gone
 * from every date in the ~14-day published window. This catches something
 * narrower: a class that still runs most weeks but is missing for one
 * specific date without the weekly slot itself going anywhere — some Elixia
 * classes are one-off. That case sails straight past the general check, since
 * the slot still shows up on some other date in the window, and would
 * otherwise only surface at T-0 — indistinguishable there from a booking
 * window that simply has not opened yet (docs/api.md §4).
 *
 * Own pass, own read, deliberately not folded into `reviewListedClasses`: see
 * `refreshInstructors` for why isolating a check that reads and writes
 * something booking itself never touches is worth doubling the reads per
 * centre — a change made for one cannot then regress the other.
 *
 * Mirrors `reviewListedClasses`'s carefulness: one read per centre (batched
 * across every subscription due there, not one fetch per subscription), and
 * an unreadable centre leaves every subscription's flag exactly as it was.
 */
export async function reviewNextOccurrences(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<void> {
  if (profile.elixiaStatus !== 'ok' || !isConfigured(profile)) return;

  const subscriptions = (await config.repo.listSubscriptions(profile.id)).filter((s) => s.enabled);
  const timings = timingConfig(profile);
  const logger = new Logger();

  const withNext = subscriptions
    .map((s) => ({ subscription: s, next: nextRelease(s, profile, nowMs, timings) }))
    .filter(
      (x): x is { subscription: Subscription; next: PlannedBooking } => x.next !== undefined,
    );

  const centers = [...new Set(withNext.map((x) => x.subscription.center))];

  for (const center of centers) {
    const inCenter = withNext.filter((x) => x.subscription.center === center);

    let statuses: ClassAvailabilityStatus[];
    try {
      statuses = await browsingSchedule(config, profile, nowMs, (backend, tokens) =>
        backend.checkAvailability(
          tokens,
          center,
          inCenter.map((x) => ({
            className: x.subscription.className,
            startTime: x.subscription.startTime,
            classDate: x.next.classDate,
          })),
        ),
      );
    } catch (err) {
      // Deliberately not a flag: "we could not look" is not "it is gone".
      logger.log('occurrence.check.failed', {
        userId: profile.id,
        center,
        error: (err as Error).message,
      });
      continue;
    }

    for (let i = 0; i < inCenter.length; i++) {
      const { subscription, next } = inCenter[i]!;
      const status = statuses[i];

      if (status === 'unavailable') {
        // Already flagged for this exact date: told once, not every night.
        if (subscription.unavailableClassDate === next.classDate) continue;

        await config.repo.setSubscriptionUnavailableDate(profile.id, subscription.id, next.classDate);
        logger.log('occurrence.unavailable', {
          userId: profile.id,
          subscriptionId: subscription.id,
          className: subscription.className,
          classDate: next.classDate,
        });
        await announce(
          config,
          profile,
          logger,
          `ℹ️ ${subscription.className} at ${subscription.center} on ${friendlyDate(next.classDate)} is not on ` +
            `Elixia's schedule for that date, so it will not be booked for this occurrence. ` +
            (subscription.onceOnDate === undefined
              ? `It may be a one-off change — later dates are checked automatically.`
              : `You asked for this date only, so no other date will be booked.`),
          nowMs,
        );
      } else if (subscription.unavailableClassDate !== undefined) {
        // Either it is listed again, or the checked date has moved on to a
        // new occurrence — either way, nothing to say about `next` yet.
        await config.repo.setSubscriptionUnavailableDate(profile.id, subscription.id, null);
      }
    }
  }
}

/**
 * Check every recent successful booking that has not happened yet against
 * Elixia's own record of who is booked, and record the ones cancelled
 * through Elixia's own app or site — this app never cancels one itself (see
 * `BookingBackend.checkBookedStatus`).
 *
 * This is the only thing that ever revisits a `booked`/`waitlisted` history
 * row once it is written, and it exists for one reason: without it, a class
 * cancelled after this app booked it stays on the calendar feed
 * (lib/calendarFeed.ts) forever, since nothing else ever looks at that row
 * again.
 *
 * Called from two places: inline from `calendarFeedFor` on every feed fetch,
 * so a newly subscribed calendar is right immediately, and from `runReindex`
 * nightly for every account with sync on, so the check does not depend on how
 * often a particular device polls. Both matter, because the answer expires —
 * see the past-class filter below.
 *
 * Scoped tightly on purpose. Only a booking's own most recent success can
 * plausibly still be upcoming — anything earlier has already happened — so
 * this is normally zero or one occurrence per subscription, not one query per
 * history row. Rows written before `center` existed are skipped outright
 * (nothing to ask Elixia about without a centre to ask it at), which only
 * affects bookings made before this check shipped.
 *
 * Mirrors `reviewNextOccurrences`'s carefulness otherwise: one read per
 * centre, batched, and an unreadable centre leaves every booking's status
 * exactly as it was rather than being read as a mass cancellation.
 */
export async function reviewBookedOccurrences(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<void> {
  if (profile.elixiaStatus !== 'ok' || !isConfigured(profile)) return;

  const logger = new Logger();

  const pending = (await config.repo.listHistory(profile.id))
    .filter(
      (entry): entry is BookingHistoryEntry & { subscriptionId: string; center: string } =>
        entry.subscriptionId !== null &&
        entry.center !== undefined &&
        !entry.dryRun &&
        // Rows already marked cancelled are asked about too: a class Elixia
        // shows booked again is put back (see the loop below).
        (entry.outcome === 'booked' || entry.outcome === 'waitlisted'),
    )
    .map((entry) => {
      const startWall = parseClassStart(entry.classDate, entry.startTime);
      const { epochMs: classEpochMs } = zonedWallClockToInstant(startWall, profile.timeZone);
      return { entry, classEpochMs };
    })
    // Already started, so there is nothing left to ask. Elixia publishes its
    // schedule from today forward, and `matchClassBookedStatus` answers
    // `unknown` for a class it cannot find — the same answer for one that was
    // cancelled and one that was attended, which is why neither can be told
    // apart afterwards. That is what makes checking *before* the class the
    // only chance there is, and why the calendar feed refuses to call a class
    // attended unless a check actually happened (lib/calendarFeed.ts).
    .filter((x) => x.classEpochMs > nowMs);

  if (pending.length === 0) return;

  const backend = backendFor(config);
  const tokens = await liveSessionForReview(config, profile, backend, logger, nowMs);
  if (!tokens) return;

  const centers = [...new Set(pending.map((x) => x.entry.center))];

  for (const center of centers) {
    const inCenter = pending.filter((x) => x.entry.center === center);

    let statuses: ClassBookedStatus[];
    try {
      statuses = await backend.checkBookedStatus(
        tokens,
        center,
        inCenter.map((x) => ({
          className: x.entry.className,
          startTime: x.entry.startTime,
          classDate: x.entry.classDate,
        })),
      );
    } catch (err) {
      // Deliberately not read as cancellation: "we could not look" is not
      // "it is gone", the same reasoning `reviewNextOccurrences` gives.
      logger.log('booked.check.failed', {
        userId: profile.id,
        center,
        error: (err as Error).message,
      });
      continue;
    }

    for (let i = 0; i < inCenter.length; i++) {
      const { entry } = inCenter[i]!;

      if (entry.cancelledAtMs !== undefined) {
        // Only a definite `booked` undoes a cancellation. It cannot come from
        // a signed-out page, which shows nothing booked — so it is the one
        // answer that proves an earlier "cancelled" was a misreading.
        if (statuses[i] !== 'booked') continue;
        const restored = await config.repo.clearHistoryCancelled(
          profile.id,
          entry.subscriptionId,
          entry.classDate,
        );
        if (restored) {
          logger.log('booking.restored', {
            userId: profile.id,
            subscriptionId: entry.subscriptionId,
            className: entry.className,
            classDate: entry.classDate,
          });
        }
        continue;
      }

      if (statuses[i] !== 'not-booked') continue;

      const marked = await config.repo.markHistoryCancelled(
        profile.id,
        entry.subscriptionId,
        entry.classDate,
        nowMs,
      );
      if (!marked) continue;

      logger.log('booking.cancelled', {
        userId: profile.id,
        subscriptionId: entry.subscriptionId,
        className: entry.className,
        classDate: entry.classDate,
      });
    }
  }
}

/**
 * The session `reviewBookedOccurrences` reads the schedule with, made sure of
 * first — or null, meaning "do not look at all".
 *
 * The schedule page is public, so a session Elixia has ended is not refused:
 * the page comes back `200` with every class unbooked, which reads as every
 * booking cancelled. Elixia has been ending sessions days before their cookie
 * says (docs/api.md §3), and the local expiry check `elixiaSession` makes
 * cannot see that. So the session is asked about directly, the same way the
 * booking run does before T-0, and a dead one is replaced by a fresh sign-in.
 *
 * Only a definite `dead` triggers that; `unknown` is what a live session
 * normally gets from the check (see `ElixiaClient.checkSession`), so it goes
 * ahead. If signing in again fails, nothing is read: no answer beats a wrong
 * one here. `matchBookedStatuses` (lib/elixia.ts) is the second line behind
 * this, for a signed-out page that gets through anyway.
 */
async function liveSessionForReview(
  config: AppConfig,
  profile: Profile,
  backend: BookingBackend,
  logger: Logger,
  nowMs: number,
): Promise<StoredTokens | null> {
  try {
    const tokens = await elixiaSession(config, profile, backend, nowMs);
    if (!backend.checkSession) return tokens;

    const check = await backend.checkSession(tokens, AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS));
    if (check !== 'dead') return tokens;

    const renewed = await renewElixiaSession(config, profile, backend, nowMs);
    logger.log('session.renewed', { userId: profile.id, when: 'booked-check' });
    return renewed;
  } catch (err) {
    logger.log('booked.check.failed', {
      userId: profile.id,
      error: err instanceof DecryptionError ? 'decryption failed' : (err as Error).message,
    });
    return null;
  }
}

/**
 * Check each of a profile's classes against the published timetable, and
 * record who the listing currently says is running it.
 *
 * Its own function, called by its own nightly job (`runInstructorSync`)
 * rather than folded into `reviewListedClasses` or the reindex, because it
 * reads and writes something the booking engine never touches: a wrong
 * instructor name shown in the UI is a cosmetic bug, and it must not be able
 * to share a failure mode with the code that decides whether a class gets
 * booked. Isolating it also means a future change to how instructors are
 * parsed — Elixia has already changed this page's shape once — cannot
 * regress booking or the unlisted-class warning.
 *
 * Mirrors `reviewListedClasses`'s carefulness: one read per centre, and a
 * centre that cannot be read leaves every subscription's instructor exactly
 * as it was, rather than blanking out a name that was true yesterday.
 */
export async function refreshInstructors(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
): Promise<void> {
  if (profile.elixiaStatus !== 'ok') return;

  const subscriptions = (await config.repo.listSubscriptions(profile.id)).filter(
    (s) => s.enabled && !isFinished(s, profile, nowMs),
  );
  const centers = [...new Set(subscriptions.map((s) => s.center))];
  const logger = new Logger();

  for (const center of centers) {
    let offered: ClassOption[];
    try {
      offered = await listClasses(config, profile, center, nowMs);
    } catch (err) {
      logger.log('instructor.check.failed', {
        userId: profile.id,
        center,
        error: (err as Error).message,
      });
      continue;
    }

    for (const subscription of subscriptions.filter((s) => s.center === center)) {
      const match = offered.find((option) => isSameClass(option, subscription));
      // Not listed tonight — leave the last known name alone. A withdrawn
      // class is `reviewListedClasses`'s concern, not this one's.
      if (!match) continue;

      const instructorName = match.instructorName ?? null;
      if (instructorName === (subscription.instructorName ?? null)) continue;

      await config.repo.setSubscriptionInstructor(profile.id, subscription.id, instructorName);
    }
  }
}

export async function reindexProfile(
  config: AppConfig,
  profile: Profile,
  nowMs: number,
  horizonDays = REINDEX_HORIZON_DAYS,
): Promise<number> {
  // An unconfigured profile has no window and no zone, so there is no instant
  // to compute — and nothing to compute it for, since linking a gym account is
  // itself behind setup.
  if (!isConfigured(profile) || profile.elixiaStatus !== 'ok') {
    await config.repo.replaceDueEntries(profile.id, []);
    return 0;
  }

  const subscriptions = (await config.repo.listSubscriptions(profile.id)).filter((s) => s.enabled);
  const toMs = nowMs + horizonDays * 24 * 60 * 60 * 1000;
  const entries: DueEntry[] = [];

  for (const subscription of subscriptions) {
    const windowDays = subscription.bookingWindowDays ?? profile.bookingWindowDays;
    for (const release of releasesInRange(
      { ...subscription, bookingWindowDays: windowDays },
      nowMs,
      toMs,
      { timeZone: profile.timeZone, bookingWindowDays: profile.bookingWindowDays },
    )) {
      entries.push({
        userId: profile.id,
        subscriptionId: subscription.id,
        releaseEpochMs: release.releaseEpochMs,
        classEpochMs: release.classEpochMs,
        classDate: release.classDate,
        ...(release.releaseNote ? { releaseNote: release.releaseNote } : {}),
      });
    }
  }

  await config.repo.replaceDueEntries(profile.id, entries);

  // Hand the same instants to QStash, where it is configured.
  //
  // Deliberately *after* the rows are written and deliberately non-fatal: the
  // rows are the source of truth the tick books from, and a QStash outage must
  // not fail the settings save that triggered this — the next reindex, nightly
  // or on the next change, republishes everything upcoming (see lib/qstash.ts).
  await publishTicks(config, entries, nowMs);

  return entries.length;
}

/**
 * Publish the tick schedule for a set of due entries.
 *
 * Swallowing the failure is the point: reporting it is useful, but a QStash
 * outage degrades to "nothing new was enqueued this run", never to a failed
 * request for the user who merely changed a setting. The nightly reindex
 * republishes, so a transient outage costs nothing.
 */
async function publishTicks(
  config: AppConfig,
  entries: readonly DueEntry[],
  nowMs: number,
): Promise<void> {
  const target = qstashTargetFor(config);
  if (!target || !config.qstashToken) return;

  const outcome = await scheduleBookingTicks(
    entries.map((entry) => entry.releaseEpochMs),
    { ...target, nowMs, publisher: createTickPublisher(config.qstashToken) },
  );

  // A scheduler that stopped working without saying so is the exact failure
  // this replaces, so its own failures are never silent.
  if (outcome.error) {
    console.warn('qstash.schedule.failed', outcome.error);
  }
}

// --- the booking tick ------------------------------------------------------

export interface TickClock {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * When the host will kill this invocation. Passed down so the retry loop
   * finishes on its own terms and still records what happened, rather than
   * being cut off mid-attempt with nothing written.
   */
  deadlineMs?: number;
}

const MINUTE_MS = 60_000;

/**
 * How much of a tick's *off-race* work may run at once.
 *
 * Preparation and follow-up are gated so a busy release minute cannot open one
 * database connection and one gym login per user simultaneously; the race to
 * T-0 never is. See lib/concurrency.ts for why gating the race would be the
 * bug rather than the fix.
 */
const TICK_CONCURRENCY = 8;

/**
 * How long the pre-race session check may take before it is read as "cannot
 * tell". Short against the ~20s a tick wakes early, so a hanging check
 * can only ever cost the check, never the race.
 */
const SESSION_CHECK_TIMEOUT_MS = 3_000;

/** Everything one user's bookings need in hand before the release instant. */
interface PreparedUser {
  profile: ConfiguredProfile;
  subscriptions: Subscription[];
  tokens: StoredTokens;
  /**
   * Sign in again after Elixia refuses `tokens`. Shared by every booking this
   * user has in the tick, so classes released at the same instant cost one
   * sign-in between them rather than one each.
   */
  renewSession: () => Promise<StoredTokens>;
}

/**
 * Book everything due right now, across all users.
 *
 * The window spans the previous, current and next minute: the next minute gives
 * the handler lead time to prepare a session before sleeping to the exact
 * instant, and the previous one means a tick that fires late still finds the
 * slot rather than skipping it.
 *
 * **Every due booking races on its own.** This used to be one loop — user after
 * user, class after class — which quietly made a release a queue: the second
 * user's booking did not begin its sleep to T-0 until the first user's had
 * finished retrying, written history and sent a notification. One user retrying
 * for ten seconds pushed everyone behind them ten seconds past the instant they
 * were promised, and the further down the loop you were, the worse it got.
 * There is no ordering here worth that: the bookings are independent, and the
 * whole design of lib/booking.ts is that nothing stands between T-0 and the
 * POST. So preparation runs for all users at once, every booking then sleeps to
 * its own release, and history and notifications happen afterwards, off
 * everyone else's critical path.
 */
export async function runDueBookings(
  config: AppConfig,
  nowMs: number = Date.now(),
  clock: TickClock = {},
): Promise<number> {
  const logger = new Logger(clock.now);
  const entries = await config.repo.claimDue(nowMs - MINUTE_MS, nowMs + MINUTE_MS, nowMs);
  logger.log('cron.tick', { dueCount: entries.length });
  if (entries.length === 0) return 0;

  const byUser = new Map<string, DueEntry[]>();
  for (const entry of entries) {
    byUser.set(entry.userId, [...(byUser.get(entry.userId) ?? []), entry]);
  }

  const backend = backendFor(config);
  const gate = createLimiter(TICK_CONCURRENCY);

  const handledPerUser = await Promise.all(
    [...byUser].map(([userId, userEntries]) =>
      bookForUser(config, backend, gate, userId, userEntries, nowMs, clock),
    ),
  );

  return handledPerUser.reduce((total, n) => total + n, 0);
}

/**
 * One user's share of a tick: prepare once, then race every entry at once.
 *
 * Failures are contained here rather than propagating. Now that users run
 * concurrently, letting one rejection out of `Promise.all` would abandon
 * everybody else's bookings mid-race — a database hiccup reading one profile
 * would cost every other user their slot, which is precisely the coupling this
 * function exists to remove.
 */
async function bookForUser(
  config: AppConfig,
  backend: BookingBackend,
  gate: Limiter,
  userId: string,
  entries: DueEntry[],
  nowMs: number,
  clock: TickClock,
): Promise<number> {
  const logger = new Logger(clock.now);

  let loaded: PreparedUser | null;
  try {
    loaded = await gate(() => prepareUser(config, backend, logger, userId, nowMs));
  } catch (err) {
    logger.log('user.failed', { userId, stage: 'prepare', error: (err as Error).message });
    return 0;
  }
  if (!loaded) return 0;

  const prepared = loaded;
  const results = await Promise.all(
    entries.map((entry) => bookEntry(config, backend, gate, prepared, entry, nowMs, clock)),
  );

  return results.filter(Boolean).length;
}

/**
 * Load the profile, its classes and a live gym session.
 *
 * Returns null when this user has nothing to do — the two "skip quietly"
 * cases below — and throws only when something unexpected went wrong.
 */
async function prepareUser(
  config: AppConfig,
  backend: BookingBackend,
  logger: Logger,
  userId: string,
  nowMs: number,
): Promise<PreparedUser | null> {
  const profile = await config.repo.getProfile(userId);
  // Unconfigured is not merely unusual here, it is unreachable: linking a gym
  // account is behind setup, and a due entry only exists for a linked one.
  // Skipping rather than defaulting keeps it that way — a release computed
  // from a guessed timezone fires at the wrong minute and books nothing.
  if (!profile || !isConfigured(profile) || profile.elixiaStatus !== 'ok') return null;

  const subscriptions = await config.repo.listSubscriptions(userId);

  let renewal: Promise<StoredTokens> | null = null;
  const renewSession = (): Promise<StoredTokens> =>
    (renewal ??= renewElixiaSession(config, profile, backend, nowMs));

  // Prepare the session before sleeping to T-0, never during the race.
  //
  // Only a password Elixia has *verifiably* rejected pauses booking — Keycloak
  // serving its form again with the error banner (`performElixiaLogin`).
  // Every other failure leaves booking running: on 2026-11-12 a change on
  // Elixia's side broke the sign-in itself, and pausing on any failure
  // paused accounts whose passwords were fine. So for anything else the run
  // goes on with whatever session it has (or none), and the booking reports
  // its own failure, with the reason, like any other miss.
  let tokens: StoredTokens;
  try {
    tokens = await elixiaSession(config, profile, backend, nowMs);
  } catch (err) {
    logger.log('session.unavailable', {
      userId,
      error: err instanceof DecryptionError ? 'decryption failed' : (err as Error).message,
    });
    if (err instanceof ElixiaCredentialsRejected) {
      await pauseForRejectedPassword(config, profile, logger, nowMs);
      return null;
    }
    tokens = (await savedSession(config, profile)) ?? noSession(nowMs);
    // A saved login that cannot be read cannot be signed in with either, so
    // trying again later in the run would only fail the same way.
    if (err instanceof DecryptionError) {
      const unreadable = Promise.reject(err);
      unreadable.catch(() => {});
      renewal = unreadable;
    }
  }

  // --- Is the session still good? Ask now, not at T-0. ----------------------
  //
  // Elixia can end a session days before its cookie expires (docs/api.md §3),
  // and nothing above notices: the expiry check is local and the schedule page
  // is public. Found out at T-0, the fix — a fresh sign-in — happens inside
  // the race and costs the booking seconds. Found out here, ~20s early
  // (TICK_LEAD_MS), the race starts with a session Elixia accepts.
  //
  // Here, inside the gate, because it is preparation: one request per user,
  // throttled with the rest of it, never on the race's own path. Fails open
  // everywhere. A check that cannot tell, or a sign-in that fails, leaves the
  // run with the session it had — the 401 handling at T-0 is still behind it,
  // and is free to try the sign-in again, which is why a failure here clears
  // the shared attempt instead of leaving T-0 to inherit it.
  if (backend.checkSession) {
    const check = await backend.checkSession(
      tokens,
      AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    );
    logger.log('session.checked', { userId, check });
    if (check === 'dead') {
      try {
        tokens = await renewSession();
        logger.log('session.renewed', { userId, when: 'before-race' });
      } catch (err) {
        if (err instanceof ElixiaCredentialsRejected) {
          await pauseForRejectedPassword(config, profile, logger, nowMs);
          return null;
        }
        // Cleared so T-0 may try again: this was not a verdict on the
        // password, and the next attempt may well get through.
        if (!(err instanceof DecryptionError)) renewal = null;
        logger.log('session.renew-failed', {
          userId,
          when: 'before-race',
          error: (err as Error).message,
        });
      }
    }
  }

  return { profile, subscriptions, tokens, renewSession };
}

/**
 * Race one release, then record it.
 *
 * The logger is per-booking, not shared with the rest of the tick: every line
 * it writes is stamped with its offset from *this* booking's T-0, and two
 * bookings running side by side have two different T-0s. A shared logger would
 * measure one booking's lines against the other's release instant, which turns
 * the one number the log exists to report into a lie.
 */
async function bookEntry(
  config: AppConfig,
  backend: BookingBackend,
  gate: Limiter,
  prepared: PreparedUser,
  entry: DueEntry,
  nowMs: number,
  clock: TickClock,
): Promise<boolean> {
  const { profile, subscriptions, tokens, renewSession } = prepared;
  const subscription = subscriptions.find((s) => s.id === entry.subscriptionId);
  // The schedule is derived data; live subscriptions are the authority.
  if (!subscription || !subscription.enabled) return false;

  const logger = new Logger(clock.now);

  // Already confirmed missing from this exact date by the nightly review
  // (see `reviewNextOccurrences`) — never attempted, so it costs no retry
  // budget and cannot report a misleading "too-early"/"failed" outcome for a
  // class that was never going to resolve. Re-checked fresh every night, so
  // a one-off that comes back is booked again without anyone having to do
  // anything.
  if (subscription.unavailableClassDate === entry.classDate) {
    logger.log('booking.skipped', {
      userId: profile.id,
      subscriptionId: subscription.id,
      classDate: entry.classDate,
      reason: 'confirmed unavailable for this date',
    });
    return false;
  }

  try {
    const report = await executeBooking(
      {
        desired: {
          ...subscription,
          bookingWindowDays: subscription.bookingWindowDays ?? profile.bookingWindowDays,
        },
        releaseEpochMs: entry.releaseEpochMs,
        classEpochMs: entry.classEpochMs,
        classDate: entry.classDate,
        ...(entry.releaseNote ? { releaseNote: entry.releaseNote } : {}),
      },
      {
        book: (t, classId, signal) => backend.book(t, classId, signal),
        resolveClassId: (planned) => backend.resolveClassId(tokens, subscription, planned.classDate),
        tokens,
        renewSession,
        logger,
        config: timingConfig(profile),
        dryRun: config.dryRun,
        ...(clock.now ? { now: clock.now } : {}),
        ...(clock.sleep ? { sleep: clock.sleep } : {}),
        ...(clock.deadlineMs !== undefined ? { deadlineMs: clock.deadlineMs } : {}),
      },
    );

    // Gated: the slot is already won or lost by now, and a hundred users all
    // writing history and sending mail at once is load nobody is waiting on.
    await gate(async () => {
      await config.repo.appendHistory(profile.id, {
        atMs: nowMs,
        subscriptionId: subscription.id,
        className: subscription.className,
        classDate: entry.classDate,
        startTime: subscription.startTime,
        outcome: report.outcome.kind,
        ...('detail' in report.outcome ? { detail: report.outcome.detail } : {}),
        attempts: report.attempts,
        firstAttemptOffsetMs: report.firstAttemptOffsetMs,
        bookRequestOffsetMs: report.bookRequestOffsetMs,
        firstAttemptOutcome: report.firstAttemptOutcome,
        dryRun: report.dryRun,
        center: subscription.center,
        ...(report.durationMin !== undefined ? { durationMin: report.durationMin } : {}),
      });

      await announce(config, profile, logger, describeReport(report), nowMs);

      // Elixia rejected the password when the race tried signing in again.
      // The message just sent already says booking is paused, so no second
      // one.
      if (report.outcome.kind === 'unauthorized' && report.outcome.signIn === 'refused') {
        await pauseForRejectedPassword(config, profile, logger, nowMs, { announce: false });
      }
    });

    return true;
  } catch (err) {
    logger.log('booking.failed', {
      userId: profile.id,
      subscriptionId: subscription.id,
      error: (err as Error).message,
    });
    return false;
  }
}

/** Nightly: reproject every linked profile, and drop releases long past. */
export interface ReindexOptions {
  /**
   * Wall-clock instant the run must be finished by, so the listing review can
   * be abandoned rather than the whole invocation being killed mid-flight.
   */
  deadlineMs?: number;
}

export async function runReindex(
  config: AppConfig,
  nowMs: number = Date.now(),
  options: ReindexOptions = {},
): Promise<number> {
  const logger = new Logger();
  const profiles = await config.repo.listLinkedProfiles();

  // Two passes, and the order is the point. Indexing is database-only and
  // fast; reviewing reads a ~1.5MB page per centre per profile, inside a
  // function with a hard duration cap. Interleaved, one slow night would kill
  // the invocation partway through and leave every profile after that point
  // with no computed releases — booking nothing at all, which is a far worse
  // failure than an unreviewed listing. So every profile is indexed first,
  // and the review is what gets dropped when the clock runs out.
  let indexed = 0;
  for (const profile of profiles) {
    indexed += await reindexProfile(config, profile, nowMs);
  }

  let reviewed = 0;
  for (const profile of profiles) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break;
    await reviewListedClasses(config, profile, nowMs);
    reviewed += 1;
  }

  // Third pass, same reasoning as the second: `reviewNextOccurrences` reads
  // a ~1.5MB page per centre too, so it is what gets dropped when the clock
  // runs out rather than risking the indexing pass above.
  let occurrencesReviewed = 0;
  for (const profile of profiles) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break;
    await reviewNextOccurrences(config, profile, nowMs);
    occurrencesReviewed += 1;
  }

  // Fourth pass, and the only one that skips most accounts outright: a
  // cancellation is only worth chasing for a profile that has a feed to keep
  // honest.
  //
  // This used to be left entirely to `calendarFeedFor`'s inline run, on the
  // reasoning that a subscribed calendar polls often enough on its own. It
  // does not, reliably: an iOS subscription can be set to refresh weekly, and
  // a check that only happens when someone's phone asks is hostage to that
  // setting. What made that gamble untenable is that the answer expires —
  // Elixia publishes its schedule from today forward, so once a class has
  // run, whether it was cancelled first can no longer be established at all
  // (see lib/calendarFeed.ts). A poll that arrives after the class is too
  // late to be worth anything. A nightly pass bounds the delay to a day
  // regardless of any device.
  let bookingsReviewed = 0;
  for (const profile of profiles) {
    if (!profile.calendarSyncEnabled) continue;
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break;
    await reviewBookedOccurrences(config, profile, nowMs);
    bookingsReviewed += 1;
  }

  const pruned = await config.repo.pruneDueEntries(nowMs - 24 * 60 * 60 * 1000);
  logger.log('cron.reindex', {
    profiles: profiles.length,
    indexed,
    pruned,
    reviewed,
    // Persistently non-zero means the job is outgrowing its window: the
    // profiles at the end of the list are never getting reviewed.
    reviewSkipped: profiles.length - reviewed,
    occurrencesReviewed,
    occurrencesReviewSkipped: profiles.length - occurrencesReviewed,
    bookingsReviewed,
  });
  return indexed;
}

/**
 * Nightly: refresh every linked profile's known instructor names.
 *
 * Deliberately its own top-level job rather than a third pass inside
 * `runReindex` — see `refreshInstructors` for why the isolation matters. It
 * takes the same `deadlineMs` shape as reindexing for the same reason: reading
 * a ~1.5MB schedule page per centre per profile can outgrow a single
 * invocation's budget long before every profile is covered, and it is better
 * to leave the rest for tomorrow night than to let one slow run be killed
 * mid-write.
 */
export async function runInstructorSync(
  config: AppConfig,
  nowMs: number = Date.now(),
  options: ReindexOptions = {},
): Promise<number> {
  const logger = new Logger();
  const profiles = await config.repo.listLinkedProfiles();

  let refreshed = 0;
  for (const profile of profiles) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break;
    await refreshInstructors(config, profile, nowMs);
    refreshed += 1;
  }

  logger.log('cron.instructors', {
    profiles: profiles.length,
    refreshed,
    refreshSkipped: profiles.length - refreshed,
  });
  return refreshed;
}
