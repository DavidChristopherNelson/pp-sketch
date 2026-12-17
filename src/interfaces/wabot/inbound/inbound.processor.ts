import { performance } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { context, SpanStatusCode } from '@opentelemetry/api';
import { MessageJobDto } from './wabot-inbound.dto';
import { UserService } from '../../../users/user.service';
import { UserActivityService } from '../../../users/user-activity.service';
import { STREAK_DAY_MIN_ACTIVE_MS } from '../../../users/active-time';
import { MediaMetaDataService } from '../../../media-meta-data/media-meta-data.service';
import { LiteracyLessonService } from '../../../literacy/literacy-lesson/literacy-lesson.service';
import { WabotOutboundService } from '../outbound/outbound.service';
import { OutboundMediaItem } from '../outbound/outbound.dto';
import {
  startChildSpanWithContext,
  injectCarrier,
  injectCarrierFromContext,
} from '../../../otel/otel';
import {
  buildJobAttributes,
  fieldDeviceMutedReply,
  fieldDeviceTrigger,
  fieldDeviceWipe,
  wabotInboundJobDuration,
} from '../../../otel/metrics';
import { toLogId } from '../../../otel/pii';
import { WELCOME_MESSAGE_STATE_TRANSITION_ID } from '../../../literacy/literacy-lesson/literacy-lesson.machine';
import { rearmHailMary } from '../../../notifier/hail-mary.processor';
import { OutboundMessageService } from '../../../outbound-messages/outbound-message.service';
import type {
  OutboundSentItem,
  OutboundTrigger,
} from '../../../outbound-messages/outbound-message.dto';
import { OnboardingService } from '../../../onboarding/onboarding.service';
import type { FindMediaByStateTransitionIdResult } from '../../../media-meta-data/media-meta-data.dto';
import {
  appendMediaItems,
  handleSendResult,
  parseNfmReplyAnswerId,
  persistAndTranscribeAudio,
  rearmHailMaryBestEffort,
  sendAudioOnlyRedirect,
  sendFallbackAndHandle,
  sendStidOrFallbackText,
} from './inbound.utils';
import {
  canUseTriggers,
  MUTE_ACTIVE_FALLBACK_TEXT,
  MUTE_ACTIVE_STATE_TRANSITION_ID,
  MUTE_DURATION_MINUTES,
  TIMER_SET_FALLBACK_TEXT,
  TIMER_SET_STATE_TRANSITION_ID,
  parseTriggerPhrase,
} from './trigger-phrases';
import { clearMute, getMuteState, setMute } from '../../redis/mute';

const logger = new Logger('WabotInboundProcessor');

// Daily active-minute milestones. When the latest turn lifts today's active
// time over one of these, `threshold-reached-{minutes}-active-minutes-today`
// is prepended to the outbound state transition ids — at most once per day
// per threshold (the crossing test only matches the tipping turn).
const ACTIVE_MINUTE_THRESHOLDS = [5, 10, 15, 20, 25, 30, 45, 60];

// Day-streak milestones. On the turn that makes today count towards the
// streak (today's active time crossing STREAK_DAY_MIN_ACTIVE_MS),
// `{days}-day-streak` is emitted for streaks of 2…MAX_STREAK_DAYS consecutive
// IST days — at most once per day. Longer streaks are silent.
const MAX_STREAK_DAYS = 100;

// All-time active-hour milestones. When the latest turn lifts the user's
// total active time (every session, every day) over one of these,
// `{hours}-active-hours-total` is emitted — once ever per threshold.
const ACTIVE_HOUR_THRESHOLDS = [1, 2, 5, 10, 20, 50, 100];

type JobOutcome = 'success' | 'skipped' | 'error';

// Usage milestone stids the turn just crossed, in send order: daily usage,
// day streak, total usage. Runs on every lesson turn — voice note or flow
// tap, both are activity events (users/active-time.ts) — after the turn's
// media row exists, so "the latest turn" is this one.
async function usageMilestoneStids(
  userActivityService: UserActivityService,
  userId: string,
): Promise<string[]> {
  const {
    withLatestTurn,
    withoutLatestTurn,
    totalWithLatestTurn,
    totalWithoutLatestTurn,
    priorStreakDays,
  } = await userActivityService.getTodayActiveTime(userId);
  const milestones: string[] = [];
  for (const minutes of ACTIVE_MINUTE_THRESHOLDS) {
    const thresholdMs = minutes * 60_000;
    if (withoutLatestTurn < thresholdMs && withLatestTurn >= thresholdMs) {
      milestones.push(`threshold-reached-${minutes}-active-minutes-today`);
      // A single turn adds <298s of active time (a gap ending in a flow
      // tap; <120s ending in a voice note — active-time.ts) while thresholds
      // are ≥5min apart, so at most one can cross.
      break;
    }
  }
  if (
    withoutLatestTurn < STREAK_DAY_MIN_ACTIVE_MS &&
    withLatestTurn >= STREAK_DAY_MIN_ACTIVE_MS
  ) {
    const streakDays = priorStreakDays + 1;
    if (streakDays >= 2 && streakDays <= MAX_STREAK_DAYS) {
      milestones.push(`${streakDays}-day-streak`);
    }
  }
  for (const hours of ACTIVE_HOUR_THRESHOLDS) {
    const thresholdMs = hours * 3_600_000;
    if (
      totalWithoutLatestTurn < thresholdMs &&
      totalWithLatestTurn >= thresholdMs
    ) {
      milestones.push(`${hours}-active-hours-total`);
      // Thresholds are ≥1h apart — at most one can cross per turn.
      break;
    }
  }
  return milestones;
}

export async function processWabotInboundJob(
  job: Job<MessageJobDto>,
  userService: UserService,
  mediaMetaDataService: MediaMetaDataService,
  literacyLessonService: LiteracyLessonService,
  wabotOutbound: WabotOutboundService,
  userActivityService: UserActivityService,
  outboundMessages: OutboundMessageService,
  onboardingService: OnboardingService,
): Promise<void> {
  const payload = job.data;

  // Start span (preserve baggage from incoming carrier so it flows back
  // out to wabot on any outbound sendMessage calls).
  const { span, ctx } = startChildSpanWithContext(
    'wabot-inbound-processor',
    payload.otel.carrier,
  );

  span.setAttribute('wabot.wamid', toLogId(payload.message.id, 'm'));
  span.setAttribute(
    'wabot.user.external_id_hash',
    toLogId(payload.message.from),
  );
  span.setAttribute('wabot.message.type', payload.message.type);
  span.setAttribute('wabot.consecutive', !!payload.consecutive);

  const startTime = performance.now();
  let outcome: JobOutcome = 'error';
  let path: string | undefined;

  try {
    await context.with(ctx, async () => {
      // 1. System message — phone number change
      if (payload.message.type === 'system') {
        path = 'system';
        const oldPhone = payload.message.from;
        const newPhone = payload.message.system!.wa_id;

        const updated = await userService.update({
          external_id: oldPhone,
          new_external_id: newPhone,
        });

        if (!updated) {
          logger.error(
            `System message: user not found for old phone ${toLogId(oldPhone)}`,
          );
          throw new Error('User not found for phone number change');
        }

        logger.log(
          `Updated user phone: ${toLogId(oldPhone)} → ${toLogId(newPhone)}`,
        );
        outcome = 'success';
        return;
      }

      // 2. Consecutive message — ignore
      if (payload.consecutive) {
        path = 'consecutive-skip';
        logger.log(
          `Ignoring consecutive message from ${toLogId(payload.message.from)}`,
        );
        outcome = 'skipped';
        return;
      }

      // 3. Find or create user
      let user = await userService.find({
        external_id: payload.message.from,
      });

      if (!user) {
        path = 'new-user';

        // Try to find referrer from text body
        let referrerExternalId: string | undefined;

        if (payload.message.type === 'text' && payload.message.text) {
          const body = payload.message.text.body;
          const tokens = body.split(/\s+/);
          for (const token of tokens) {
            const candidates = [
              token,
              ...Array.from(token.matchAll(/\d{7,}/g)).map((m) => m[0]),
            ];
            for (const candidate of candidates) {
              const parsed = parsePhoneNumberFromString(candidate, 'IN');
              if (
                parsed &&
                parsed.isValid() &&
                parsed.format('E.164') !== payload.message.from
              ) {
                referrerExternalId = parsed.format('E.164');
                break;
              }
            }
            if (referrerExternalId) break;
          }
        }

        // Create user
        try {
          if (referrerExternalId) {
            const referrer = await userService.find({
              external_id: referrerExternalId,
            });
            if (!referrer) {
              logger.log(
                `Referrer ${toLogId(referrerExternalId)} not found — creating user without referrer`,
              );
              referrerExternalId = undefined;
            }
          }

          user = await userService.create({
            external_id: payload.message.from,
            referrer_external_id: referrerExternalId,
          });
        } catch (err) {
          logger.error(
            `Failed to create user ${toLogId(payload.message.from)}: ${(err as Error).message}`,
          );
          await sendFallbackAndHandle(wabotOutbound, payload, ctx);
          throw err;
        }

        // Save user's message
        let userMessageId: string | undefined;
        try {
          if (payload.message.type === 'text') {
            const textEntity = await mediaMetaDataService.createTextMedia({
              text: payload.message.text!.body,
              user,
            });
            userMessageId = textEntity.id;
          } else if (payload.message.type === 'audio') {
            const audioEntity =
              await mediaMetaDataService.createWhatsappAudioMedia({
                wa_media_url: payload.message.audio!.url,
                user,
                otel_carrier: injectCarrier(span),
              });
            userMessageId = audioEntity.id;
            try {
              await rearmHailMary({
                user_id: user.id,
                user_external_id: user.external_id,
                user_message_id: audioEntity.id,
                otel_carrier: injectCarrier(span),
              });
            } catch (err) {
              logger.warn(
                `rearmHailMary failed for new user ${toLogId(user.external_id)}: ${(err as Error).message}`,
              );
            }
          } else {
            logger.error(
              `New user ${toLogId(user.external_id)} sent unsupported type "${payload.message.type}" — sending welcome only`,
            );
          }
        } catch (err) {
          logger.warn(
            `Failed to save new user message: ${(err as Error).message}`,
          );
        }

        // Build outbound media: welcome + the onboarding opener
        const onboardingMedia: OutboundMediaItem[] = [];
        const onboardingStids: string[] = [];
        const onboardingRecords: OutboundSentItem[] = [];

        try {
          const welcomeMedia =
            await mediaMetaDataService.findMediaByStateTransitionId(
              WELCOME_MESSAGE_STATE_TRANSITION_ID,
            );
          appendMediaItems(
            onboardingMedia,
            welcomeMedia,
            onboardingRecords,
            WELCOME_MESSAGE_STATE_TRANSITION_ID,
          );
          onboardingStids.push(WELCOME_MESSAGE_STATE_TRANSITION_ID);
        } catch (err) {
          logger.warn(
            `Failed to fetch welcome media: ${(err as Error).message}`,
          );
        }

        // Parent onboarding starts here (first turn: no classification —
        // handleTurn inserts the askGuardian row and returns its prompt).
        // The referral link and lesson one are sent when onboarding
        // completes (OnboardingService.handleTurn, done state).
        if (userMessageId) {
          try {
            const turn = await onboardingService.handleTurn({
              user,
              user_message_id: userMessageId,
            });
            for (const stid of turn.stateTransitionIds) {
              const stidMedia =
                await mediaMetaDataService.findMediaByStateTransitionId(stid);
              warnIfEmpty(stid, stidMedia);
              appendMediaItems(
                onboardingMedia,
                stidMedia,
                onboardingRecords,
                stid,
              );
              onboardingStids.push(stid);
            }
            for (const text of turn.texts) {
              onboardingMedia.push({ type: 'text', body: text });
            }
          } catch (err) {
            logger.warn(
              `Failed to start onboarding for new user ${toLogId(user.external_id)}: ${(err as Error).message}`,
            );
          }
        } else {
          logger.warn(
            `New-user onboarding start skipped: userMessageId is undefined`,
          );
        }

        if (onboardingMedia.length > 0) {
          try {
            const result = await wabotOutbound.sendMessage({
              user_external_id: user.external_id,
              wamid: payload.message.id,
              media: onboardingMedia,
              otel_carrier: injectCarrierFromContext(ctx),
            });
            handleSendResult(result, 'new-user-onboarding');
            if (result.status >= 200 && result.status < 300) {
              // Referral link + sentence text are not entity-backed and are
              // NOT audit-logged until sentences become media entities.
              await outboundMessages.recordSent({
                user_id: user.id,
                user_message_id: userMessageId ?? null,
                trigger: 'new-user-onboarding',
                items: onboardingRecords,
              });
            }
          } catch (err) {
            logger.warn(
              `Failed to send new-user onboarding: ${(err as Error).message}`,
            );
          }
        }

        outcome = 'success';
        return;
      }

      // 4. Check timestamp (20 second staleness). Interactive replies are
      // exempt: a comprehension flow tap legitimately arrives minutes after
      // the flow message was sent.
      const tsRaw = parseInt(payload.message.timestamp, 10);
      const tsMs = tsRaw <= 9_999_999_999 ? tsRaw * 1000 : tsRaw;

      if (
        payload.message.type !== 'interactive' &&
        Date.now() - tsMs > 20_000
      ) {
        path = 'stale-skip';
        logger.warn(
          `Message from ${toLogId(payload.message.from)} is older than 20s — skipping`,
        );
        outcome = 'skipped';
        return;
      }

      let userMessageId: string;
      let stateTransitionIds: string[];
      let sentenceText: string | undefined;
      // Level 11+ flow-mode: passage text for INSIDE the flow (at most one
      // flow per turn, so one value covers the bundle).
      let flowPassageText: string | undefined;
      // Runtime text with no media row (sentence prompt, referral link) —
      // sent as text items after the stid media in step 9.
      let texts: string[] = [];
      let trigger: OutboundTrigger = 'inbound-reply';

      // 4a. Trigger phrases (trigger-phrases.ts). Only a TRIGGER_ROLES
      // account's (field_device, education_official) TEXT that is exactly one
      // of the hardcoded phrases; every other text falls through to the
      // audio-only redirect.
      const triggerPhrase =
        canUseTriggers(user.role) && payload.message.type === 'text'
          ? parseTriggerPhrase(payload.message.text?.body ?? '')
          : null;
      if (triggerPhrase) {
        span.setAttribute('pp.trigger.kind', triggerPhrase.kind);
        span.setAttribute('pp.trigger.role', user.role ?? '');
      }

      // `timerN`: the bot goes quiet N minutes from now, for 30 minutes.
      // One Redis key, read lazily in 4b — no job wakes up at either end.
      if (triggerPhrase?.kind === 'timer') {
        path = 'trigger-timer';
        span.setAttribute('pp.trigger.minutes', triggerPhrase.minutes);
        try {
          const window = await setMute({
            userId: user.id,
            delayMinutes: triggerPhrase.minutes,
            durationMinutes: MUTE_DURATION_MINUTES,
          });
          logger.log(
            `field-device trigger timer${String(triggerPhrase.minutes)}: user ${toLogId(user.external_id)} mute ${new Date(window.from).toISOString()} → ${new Date(window.until).toISOString()}`,
          );
          await sendStidOrFallbackText(
            mediaMetaDataService,
            wabotOutbound,
            outboundMessages,
            {
              user,
              payload,
              ctx,
              stateTransitionId: TIMER_SET_STATE_TRANSITION_ID,
              fallbackText: TIMER_SET_FALLBACK_TEXT(triggerPhrase.minutes),
            },
          );
        } catch (err) {
          fieldDeviceTrigger.add(1, { kind: 'timer', outcome: 'error' });
          throw err;
        }
        fieldDeviceTrigger.add(1, { kind: 'timer', outcome: 'ok' });
        outcome = 'success';
        return;
      }

      // 4b. Mute check — TRIGGER_ROLES only (nobody else can set a window),
      // and never for a trigger: a levelN sent mid-mute must still run. A
      // muted message is answered with mute-active and otherwise dropped:
      // not stored, not transcribed, not graded. Fails open (redis/mute.ts).
      if (!triggerPhrase && canUseTriggers(user.role)) {
        const muteState = await getMuteState(user.id);
        span.setAttribute('pp.mute.state', muteState);
        if (muteState === 'muted') {
          path = 'muted';
          fieldDeviceMutedReply.add(1);
          logger.log(
            `field-device muted: ${payload.message.type} from ${toLogId(user.external_id)} answered with ${MUTE_ACTIVE_STATE_TRANSITION_ID}`,
          );
          await sendStidOrFallbackText(
            mediaMetaDataService,
            wabotOutbound,
            outboundMessages,
            {
              user,
              payload,
              ctx,
              stateTransitionId: MUTE_ACTIVE_STATE_TRANSITION_ID,
              fallbackText: MUTE_ACTIVE_FALLBACK_TEXT,
            },
          );
          outcome = 'success';
          return;
        }
      }

      if (triggerPhrase?.kind === 'level') {
        // `levelN`: hand the phone to the next child. Wipe everything the
        // previous child sent, then start a fresh lesson at level N. Falls
        // through to step 9 like the lesson paths.
        path = 'trigger-level';
        span.setAttribute('pp.trigger.level', triggerPhrase.level);
        try {
          // 1–3. Bucket objects, then the media rows (the cascade removes
          // transcripts, lesson states, graded scores and audit rows — which
          // leaves the seed scores as each letter's latest, i.e. weighting
          // reset). A failed wipe never blocks the new lesson: the data
          // stays until the next levelN retries it, and the counter + error
          // log make that visible.
          try {
            const wipe = await mediaMetaDataService.deleteUserInboundMedia(
              user.id,
            );
            fieldDeviceWipe.add(1, { outcome: wipe.outcome });
            span.setAttribute('pp.wipe.outcome', wipe.outcome);
            span.setAttribute('pp.wipe.rows_deleted', wipe.rows_deleted);
            span.setAttribute('pp.wipe.s3_objects', wipe.s3_objects);
            span.setAttribute('pp.wipe.s3_failed', wipe.s3_failed);
            logger.log(
              `field-device wipe: user ${toLogId(user.external_id)} outcome=${wipe.outcome} rows_deleted=${String(wipe.rows_deleted)} s3_objects=${String(wipe.s3_objects)} s3_failed=${String(wipe.s3_failed)}`,
            );
          } catch (err) {
            fieldDeviceWipe.add(1, { outcome: 'error' });
            span.setAttribute('pp.wipe.outcome', 'error');
            logger.error(
              `field-device wipe FAILED for ${toLogId(user.external_id)} — previous data retained until the next levelN: ${(err as Error).message}`,
            );
          }

          // 4. The trigger message itself anchors the new lesson row. It is
          // created AFTER the wipe, or the wipe would take it too (which is
          // also what makes a BullMQ retry clean up the failed attempt).
          const triggerEntity = await mediaMetaDataService.createTextMedia({
            text: payload.message.text!.body,
            user,
            media_details: { field_device_trigger: true },
          });
          userMessageId = triggerEntity.id;
          const lesson = await literacyLessonService.processAnswer({
            user,
            user_message_id: userMessageId,
            forced_level: triggerPhrase.level,
          });

          // 5. A new child starts unmuted.
          const muteCleared = await clearMute(user.id);
          span.setAttribute('pp.mute.cleared', muteCleared);

          await rearmHailMaryBestEffort({ user, userMessageId, span });
          stateTransitionIds = [...lesson.stateTransitionIds];
          sentenceText = lesson.sentenceText;
          flowPassageText = lesson.flowPassageText;
          trigger = 'field-device-trigger';
          logger.log(
            `field-device trigger level${String(triggerPhrase.level)}: user ${toLogId(user.external_id)} fresh lesson stids=[${stateTransitionIds.join(', ')}] mute_cleared=${String(muteCleared)}`,
          );
        } catch (err) {
          fieldDeviceTrigger.add(1, { kind: 'level', outcome: 'error' });
          throw err;
        }
        fieldDeviceTrigger.add(1, { kind: 'level', outcome: 'ok' });
      } else if (payload.message.type === 'interactive') {
        // 4c. Comprehension flow submission (interactive → nfm_reply). The
        // answer id inside response_json is untrusted device input —
        // processAnswer validates it against the current lesson's passage and
        // returns {ignored: true} for anything mistimed or forged.
        path = 'comprehension-answer';
        const answerId = parseNfmReplyAnswerId(payload.message.interactive);
        if (!answerId) {
          logger.warn(
            `Unparseable nfm_reply from ${toLogId(user.external_id)} — skipping`,
          );
          outcome = 'skipped';
          return;
        }

        // Anchor row for the lesson-state FK (the tap is the user's message).
        const tapEntity = await mediaMetaDataService.createTextMedia({
          text: answerId,
          user,
          media_details: { nfm_reply: true },
        });
        userMessageId = tapEntity.id;

        const result1 = await literacyLessonService.processAnswer({
          user,
          user_message_id: userMessageId,
          comprehension_answer_id: answerId,
        });
        if (result1.ignored) {
          logger.warn(
            `Comprehension answer ignored for ${toLogId(user.external_id)} — no lesson awaiting it`,
          );
          // The tap did nothing, so its anchor row must not count as an
          // activity event (active-time.ts reads rolled_back = false) or as
          // the user's latest message.
          try {
            await mediaMetaDataService.markRolledBack(userMessageId);
          } catch (err) {
            logger.warn(
              `Failed to roll back ignored tap ${userMessageId}: ${(err as Error).message}`,
            );
          }
          outcome = 'skipped';
          return;
        }
        // A tap is the user's latest message just like a voice note — without
        // this a tap-only (level 11+) student never re-arms the timer.
        await rearmHailMaryBestEffort({ user, userMessageId, span });
        stateTransitionIds = [...result1.stateTransitionIds];
        sentenceText = result1.sentenceText;
        flowPassageText = result1.flowPassageText;

        // Lesson complete — chain the next lesson's prompt, like the audio
        // path does.
        if (result1.isComplete) {
          const result2 = await literacyLessonService.processAnswer({
            user,
            user_message_id: userMessageId,
          });
          stateTransitionIds.push(...result2.stateTransitionIds);
          sentenceText = result2.sentenceText;
          flowPassageText = result2.flowPassageText;
        }

        // A tap is an activity event too (it closes the time spent reading
        // the passage and question), so it can cross a usage milestone.
        stateTransitionIds.unshift(
          ...(await usageMilestoneStids(userActivityService, user.id)),
        );
      } else if (payload.message.type !== 'audio') {
        // 5. Anything that is not a voice note — onboarded or not.
        path = 'non-audio-redirect';
        await sendAudioOnlyRedirect(mediaMetaDataService, wabotOutbound, {
          user,
          payload,
          ctx,
        });
        outcome = 'success';
        return;
      } else if (!userService.isOnboarded(user)) {
        // 5a. Parent onboarding gate. Un-onboarded users (post-cutoff, no
        // consent/birth year yet) send their voice notes to the onboarding
        // machine, classified per state. Falls through to step 9 like the
        // lesson paths.
        path = 'onboarding';
        const { audioEntity, transcripts } = await persistAndTranscribeAudio(
          mediaMetaDataService,
          { payload, user, span },
        );
        userMessageId = audioEntity.id;
        // A prior attempt may have written this message's onboarding row
        // before failing downstream — drop it so the turn re-runs cleanly.
        if (job.attemptsMade > 0) {
          await onboardingService.rollback(userMessageId);
        }
        ({ stateTransitionIds, texts } = await onboardingService.handleTurn({
          user,
          transcripts,
          user_message_id: userMessageId,
        }));
        trigger = 'onboarding';
      } else {
        // 6. Process audio message
        path = 'audio-reply';
        // 6 + 7. Persist the voice note and find its transcripts
        const { audioEntity, transcripts } = await persistAndTranscribeAudio(
          mediaMetaDataService,
          { payload, user, span },
        );
        userMessageId = audioEntity.id;

        // On retry, wipe any partial DB writes from prior attempts so
        // processAnswer runs against a clean slate for this user_message_id.
        if (job.attemptsMade > 0) {
          await literacyLessonService.cleanupPartialState(userMessageId);
        }

        // The voice note's length (container-parsed at ingest): the
        // reading-speed gate inside processAnswer and the wpm stid below.
        const durationMs = (
          audioEntity.media_details as { duration_ms?: number } | null
        )?.duration_ms;

        // 8. Process answer
        const result1 = await literacyLessonService.processAnswer({
          user,
          transcripts,
          user_message_id: userMessageId,
          audio_duration_ms: typeof durationMs === 'number' ? durationMs : null,
        });
        stateTransitionIds = [...result1.stateTransitionIds];
        sentenceText = result1.sentenceText;
        flowPassageText = result1.flowPassageText;

        // If lesson complete, start fresh
        if (result1.isComplete) {
          const result2 = await literacyLessonService.processAnswer({
            user,
            user_message_id: userMessageId,
          });
          stateTransitionIds.push(...result2.stateTransitionIds);
          sentenceText = result2.sentenceText;
          flowPassageText = result2.flowPassageText;
        }

        // Reading-speed stid — synthetic like the milestone stids below (the
        // machine never emits it). Media rows are unseeded for now: an empty
        // lookup is expected and simply sends nothing. wpm >= 0 by
        // construction (wordCount >= 1, durationMs > 0), so no negative
        // branch exists; 0 doubles as the corrupt-duration signal (absurdly
        // long container clock), 200plus as the corrupt-short one.
        if (
          result1.completedReading &&
          typeof durationMs === 'number' &&
          durationMs > 0
        ) {
          const wpm = Math.round(
            result1.completedReading.wordCount / (durationMs / 60_000),
          );
          const stid =
            wpm === 0
              ? '0-wpm-reading-speed'
              : wpm > 200
                ? '200plus-wpm-reading-speed'
                : `${wpm}-wpm-reading-speed`;
          // After result1's stids (this reading's own outcome media) and
          // before result2's fresh-lesson prompts, so speed feedback lands
          // between "well done" and the next passage.
          stateTransitionIds.splice(result1.stateTransitionIds.length, 0, stid);
        }

        // Usage milestones, prepended in a fixed order: daily usage, day
        // streak, total usage.
        stateTransitionIds.unshift(
          ...(await usageMilestoneStids(userActivityService, user.id)),
        );
      }

      // 9. Build outbound media
      const outboundMedia: OutboundMediaItem[] = [];
      const sentRecords: OutboundSentItem[] = [];

      for (const stid of stateTransitionIds) {
        const media =
          await mediaMetaDataService.findMediaByStateTransitionId(stid);
        // Lesson stids may legitimately be unseeded (reading-speed,
        // milestones); an onboarding prompt with no media is a config gap.
        if (trigger === 'onboarding') warnIfEmpty(stid, media);
        appendMediaItems(
          outboundMedia,
          media,
          sentRecords,
          stid,
          flowPassageText,
        );
      }

      // Sentence text is generated at runtime — no media row exists for it,
      // so it is sent as a plain text message after the pre-generated prompt
      // media. At most one of result1/result2 carries it (a snapshot sitting
      // in the sentence state is never complete).
      if (sentenceText) {
        texts.push(sentenceText);
      }
      for (const text of texts) {
        outboundMedia.push({ type: 'text', body: text });
      }

      // Flows go after EVERYTHING else in the turn, not just after their own
      // stid's media: the question must be the last thing the student sees
      // (e.g. reading-speed video → then the comprehension flow).
      const flows = outboundMedia.filter((item) => item.type === 'flow');
      if (flows.length > 0) {
        const rest = outboundMedia.filter((item) => item.type !== 'flow');
        outboundMedia.splice(0, outboundMedia.length, ...rest, ...flows);
      }

      // 10. Send outbound
      const sendResult = await wabotOutbound.sendMessage({
        user_external_id: user.external_id,
        wamid: payload.message.id,
        consecutive: payload.consecutive,
        media: outboundMedia,
        otel_carrier: injectCarrierFromContext(ctx),
      });

      // Audit rows are written BEFORE the delivered check so a rolled-back
      // send still finds them to flip (markRolledBack updates by
      // user_message_id). Dynamic sentence text is not entity-backed and is
      // not logged until sentences become media entities.
      if (sendResult.status >= 200 && sendResult.status < 300) {
        await outboundMessages.recordSent({
          user_id: user.id,
          user_message_id: userMessageId,
          trigger,
          items: sentRecords,
        });
      }

      if (sendResult.status >= 200 && sendResult.status < 300) {
        if (sendResult.body.delivered) {
          logger.log(`Message delivered to ${toLogId(user.external_id)}`);
        } else {
          // Inflight expired — roll back
          logger.log(
            `Inflight expired for ${toLogId(user.external_id)} — rolling back`,
          );
          await mediaMetaDataService.markRolledBack(userMessageId);
          if (trigger === 'onboarding') {
            await onboardingService.rollback(userMessageId);
          }
        }
        outcome = 'success';
      } else if (sendResult.status >= 400 && sendResult.status < 500) {
        logger.error(
          `sendMessage 4XX: ${sendResult.status} for ${toLogId(user.external_id)}`,
        );
        throw new Error(`sendMessage 4XX: ${sendResult.status}`);
      } else {
        const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        if (isLastAttempt) {
          logger.error(
            `sendMessage 5XX (final attempt): ${sendResult.status} for ${toLogId(user.external_id)}`,
          );
        } else {
          logger.warn(
            `sendMessage 5XX (attempt ${job.attemptsMade + 1}): ${sendResult.status} for ${toLogId(user.external_id)}`,
          );
        }
        throw new Error(`sendMessage 5XX: ${sendResult.status}`);
      }
    });
  } catch (err) {
    outcome = 'error';
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: (err as Error).message,
    });
    span.recordException(err as Error);
    throw err;
  } finally {
    if (path !== undefined) {
      span.setAttribute('pp.path', path);
    }
    span.setAttribute('pp.outcome', outcome);
    span.end();
    wabotInboundJobDuration.record(
      performance.now() - startTime,
      buildJobAttributes(outcome),
    );
  }
}

// Onboarding prompts are fixed stids that must be seeded; an empty lookup
// sends nothing for that stid, so make the gap visible.
function warnIfEmpty(
  stid: string,
  media: FindMediaByStateTransitionIdResult,
): void {
  if (Object.values(media).every((v) => v == null)) {
    logger.warn(`No media seeded for ${stid} — sending nothing for it`);
  }
}
