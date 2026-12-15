import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { SpanStatusCode } from '@opentelemetry/api';
import { Repository, DataSource } from 'typeorm';
import * as path from 'path';
import * as fs from 'fs';
import { createActor, type InputFrom } from 'xstate';
import { LiteracyLessonStateEntity } from './literacy-lesson-state.entity';
import { ScoreService } from '../score/score.service';
import type { User } from '../../users/user.dto';
import { tracer } from '../../otel/otel';
import {
  COMPREHENSION_ANSWER_CORRECT_STATE_TRANSITION_ID,
  COMPREHENSION_ANSWER_INCORRECT_STATE_TRANSITION_ID,
  machine,
  STALE_LESSON_RESTART_STATE_TRANSITION_ID,
  LETTER_SCORE_FLOOR_STID_SUFFIX,
} from './literacy-lesson.machine';
import {
  LessonSnapshot,
  LiteracyLessonState,
  ProcessAnswerOptions,
  ProcessAnswerResult,
  validateProcessAnswerOptions,
} from './literacy-lesson.dto';
import { splitLessonWords } from './lesson-words.utils';
import { AserService, type AserPlan } from '../aser/aser.service';
import {
  applyAserTurn,
  ASER_GAME_LINK_LETTERS,
  ASER_GAME_LINK_SCORE,
  ASER_GAME_LINK_STIDS,
  ASER_LETTER_IMAGE_CORRECT_STID,
  type AserLetterCounts,
  type AserState,
} from '../aser/aser';
import {
  SENTENCE_RECENT_ROWS_WINDOW,
  TurnRow,
  computeSentenceBandSignal,
  hasOpenTurn,
} from './sentence-band-signal.utils';

const RECENT_WORDS_TO_EXCLUDE = 10;
const SNAPSHOT_THRESHOLD_ADD_WORD_LENGTH = 6;
const SNAPSHOT_THRESHOLD_KEEP_WORD_LENGTH_SAME = 10;
const MIN_UNIQUE_WORDS_FOR_PROGRESS = 3;
const MIN_WORD_LENGTH_FLOOR = 2;
// One step per lesson (2026-11): a new lesson's level is at most this far
// from the previous lesson's level, up or down. Every progression rule below
// moves by one; selectNextString also clamps its result to this as a
// backstop. The one exception is the lesson right after an ASER test —
// onboarding or retest — which is selected at the test's placement level
// (`forcedLevel`), however far that is from the previous level.
const MAX_LEVEL_STEP = 1;
// Above this lesson level the student gets a reading passage (LLM-generated,
// selected from media_metadata by media_details.level) instead of single
// words. Passage levels are computed from word count at seeding time:
// <10 words → 8, <40 → 9, <70 → 10, <110 → 11, else 12.
import { PASSAGE_COMPREHENSION_INITIAL_SUFFIX } from '../../media-meta-data/llm-generate.dto';

const SENTENCE_LEVEL_THRESHOLD = 7;
// Level 11+ (2026-09): no read-aloud — the lesson opens on the comprehension
// flow with the passage text inside it. Keyed on the STUDENT's selected
// level (the passage is always at that level — see selectPassage).
const PASSAGE_FLOW_LEVEL_THRESHOLD = 11;
const MAX_LESSON_LEVEL = 12;
// Ops lever: MAX_LESSON_LEVEL_CAP (env) lowers the selection ceiling — e.g. 7
// brings every student down into the word band while the passage bank is
// re-seeded (the 2026-08 TEMP cap of #65/#72, now toggled via Railway instead
// of a code revert). A student above the cap comes down ONE level per lesson
// (MAX_LEVEL_STEP), not all at once. Unset or outside
// [MIN_WORD_LENGTH_FLOOR, MAX_LESSON_LEVEL] means no extra cap. Read per
// selection so specs can toggle it; in prod a Railway variable change
// redeploys the service.
function effectiveMaxLessonLevel(): number {
  const cap = parseInt(process.env.MAX_LESSON_LEVEL_CAP ?? '', 10);
  return cap >= MIN_WORD_LENGTH_FLOOR && cap <= MAX_LESSON_LEVEL
    ? cap
    : MAX_LESSON_LEVEL;
}
// Sentence-band (level ≥ 8) progression: the SQL only ships the raw recent
// turns + a lifetime done count; grouping into lessons and the ±1/hold
// decision live in the pure computeSentenceBandSignal
// (sentence-band-signal.utils.ts), which also owns
// SENTENCE_RECENT_ROWS_WINDOW (the row-scan window doubles as its
// entire-history-visible threshold).
// Passages excluded from re-selection: effectively EVERY passage the student
// has ever been assigned (was 10 — a student saw the same passage again after
// ten others). A student never sees a passage twice while any unseen passage
// exists at any lesson level; only when the whole bank is exhausted does
// selectPassage fall back to least-recently-seen reuse (see its ladder).
// The list is per student (hundreds to low thousands of ids), so shipping it
// as one array is cheap.
const RECENT_PASSAGES_TO_EXCLUDE = 10_000_000;
// The three machine transitions that land in the `sentence` state — the
// student is holding the reading passage and expected to record a full read
// (see literacy-lesson.machine.ts). Extends the stale-restart window only.
const PASSAGE_READ_STIDS = new Set([
  'sentence-start-sentence-initial',
  'sentence-sentence-wrong-retry',
  'sentence-word-sentence-correct-retrySentence',
]);
// The four machine transitions that record a CORRECT full passage read
// (level 8 → complete, level 9+ → comprehension; first try or retry). The
// stid alone is not enough: the comprehension state's voice-note nudge
// re-emits `…-sentence-comprehension-correct-retry` with answerCorrect null,
// so callers must also check answerCorrect === true.
const CORRECT_PASSAGE_READ_STID_RE =
  /-sentence-(?:complete|comprehension)-correct-(?:first|retry)$/;
// Joins the per-engine STT transcripts for the word-lesson evaluators. The
// tilde is stripped by their clean() step so it can never match anything,
// but it stops the tail of one engine's transcript and the head of the
// other's from jointly forming a correct answer. Deliberately NOT '|', which
// reads like the Devanagari danda (।) and could plausibly appear in a
// transcript; a tilde never occurs naturally in Hindi STT output. Sentence
// evaluation ignores the combined string entirely and works on the
// per-engine transcripts.
const TRANSCRIPT_JOIN = ' ~ ';

interface NextString {
  word: string;
  sentence: string[] | null;
  // Difficulty cap this lesson was selected at, persisted so the next
  // selection ratchets from the stored value instead of re-deriving from the
  // last word's length (which could never climb).
  level: number;
  // media_metadata id of the selected reading passage; null for word lessons.
  passageId: string | null;
  // The passage's own word-count level (media_details.level) — the same as
  // `level` for a normal lesson, since selectPassage only serves the
  // student's own level. The lesson machine keys its level-8
  // skip-comprehension guard on THIS value because the generation gates are
  // keyed on it too. Null for word lessons.
  passageLevel: number | null;
}

// Lesson level of a persisted `word` column value: grapheme count for a
// single word, 7 + log2(word count) for a stored sentence (the inverse of
// the 2^(level − 7) sizing rule).
function lessonLevel(stored: string): number {
  const parts = splitLessonWords(stored);
  if (parts.length > 1) {
    return SENTENCE_LEVEL_THRESHOLD + Math.ceil(Math.log2(parts.length));
  }
  return Array.from(parts[0] ?? stored).length;
}

@Injectable()
export class LiteracyLessonService {
  private readonly logger = new Logger(LiteracyLessonService.name);
  private readonly wordList: string[];

  constructor(
    @InjectRepository(LiteracyLessonStateEntity)
    private readonly lessonStateRepo: Repository<LiteracyLessonStateEntity>,
    private readonly dataSource: DataSource,
    private readonly scoreService: ScoreService,
    // ASER test delivery (aser/aser.service.ts). Optional only so unit specs
    // that predate it can build the service without it — Nest always
    // injects it (LiteracyLessonModule provides it).
    @Optional() private readonly aserService?: AserService,
  ) {
    const wordListPath = path.join(__dirname, 'word-list.json');
    this.wordList = JSON.parse(
      fs.readFileSync(wordListPath, 'utf-8'),
    ) as string[];
  }

  async processAnswer(
    options: ProcessAnswerOptions,
  ): Promise<ProcessAnswerResult> {
    return tracer.startActiveSpan('literacy.processAnswer', async (span) => {
      try {
        // 1. Validate
        const validated = validateProcessAnswerOptions(options);
        span.setAttribute('pp.user.id', validated.user.id);
        span.setAttribute(
          'pp.lesson.user_message_id',
          validated.user_message_id,
        );

        // 2. Build combined transcript
        let combinedTranscript: string | undefined;
        let transcriptTexts: string[] | undefined;
        if (validated.transcripts && validated.transcripts.length > 0) {
          transcriptTexts = validated.transcripts.map((t) => t.text ?? '');
          combinedTranscript = transcriptTexts.join(TRANSCRIPT_JOIN);
        }

        // 3. Find current state
        const currentState = await this.findCurrentState(validated.user.id);

        // 3b. Comprehension flow submission — separate path: staleness rules
        // don't apply (a flow tap may arrive minutes later) and the answer id
        // comes from the user's device, so it is validated against the
        // current lesson's passage before anything is recorded.
        if (validated.comprehension_answer_id) {
          const result = await this.handleComprehensionAnswer(
            validated.user.id,
            validated.user_message_id,
            validated.comprehension_answer_id,
            currentState,
          );
          span.setAttribute('pp.lesson.path', 'comprehension-answer');
          span.setAttribute('pp.lesson.ignored', result.ignored === true);
          if (result.stateTransitionIds.length > 0) {
            span.setAttribute(
              'pp.lesson.state_transition_id',
              result.stateTransitionIds[0],
            );
          }
          return result;
        }

        // 4. Determine fresh or continue
        let startFresh = false;
        let isStaleRestart = false;
        let lessonPath:
          | 'fresh'
          | 'stale-restart'
          | 'continue'
          | 'complete-restart'
          | 'forced-level' = 'continue';
        // Field-device levelN trigger: always a fresh lesson at that level,
        // never the stale-restart prompt, never an ASER item.
        const forcedLevel = validated.forced_level ?? null;
        if (forcedLevel !== null) {
          startFresh = true;
          lessonPath = 'forced-level';
          span.setAttribute('pp.lesson.forced_level', forcedLevel);
        } else if (!currentState) {
          startFresh = true;
          lessonPath = 'fresh';
        } else {
          const age = Date.now() - new Date(currentState.created_at).getTime();
          // Staleness window: reading (and rehearsing) a full passage takes
          // far longer than a single-word answer, so the three transitions
          // that leave the student holding the passage awaiting a read get
          // 4 min 58 s; everything else keeps 2 min. The 15-min hard
          // restart above is unchanged.
          const lastStid =
            currentState.snapshot?.context?.stateTransitionId ?? '';
          // Reading the passage INSIDE the flow (level 11+) takes as long as
          // reading it aloud, so that wait gets the long window too.
          const awaitingPassageRead =
            PASSAGE_READ_STIDS.has(lastStid) ||
            lastStid.endsWith(`-${PASSAGE_COMPREHENSION_INITIAL_SUFFIX}`);
          const staleMs = awaitingPassageRead ? 298_000 : 120_000;
          if (age > 900_000) {
            startFresh = true;
            lessonPath = 'fresh';
          } else if (age > staleMs) {
            startFresh = true;
            isStaleRestart = true;
            lessonPath = 'stale-restart';
          } else if (currentState.snapshot?.status === 'done') {
            startFresh = true;
            lessonPath = 'complete-restart';
          }
        }
        span.setAttribute('pp.lesson.path', lessonPath);

        let snapshot: LessonSnapshot;
        // Difficulty cap written onto this row: freshly computed for a new
        // lesson, carried forward from the current lesson's row on continue.
        // Null for a continue against a pre-migration row that never had a
        // level (self-heals on the next fresh selection) and for every ASER
        // row. The lesson after a finished test — onboarding or retest — is
        // selected at the test's placement level (`forcedLevel`).
        let selectedLevel: number | null;
        // ASER (aser/aser.ts): the test state before this turn. ASER uses
        // only the lesson loop's own stids — none are added here.
        const prevAser: AserState | null =
          (currentState?.snapshot?.context as { aser?: AserState | null })
            ?.aser ?? null;
        let aserBefore: AserState | null = null;
        // First-test letter image left unanswered (aser.service): this new
        // lesson opens with the game link instead of the stale prompt.
        let gameLinkStid: string | null = null;

        if (startFresh) {
          // 5. Start a new lesson — an ASER item when a test is due or in
          // progress, otherwise the normal selection.
          const plan: AserPlan | null =
            forcedLevel !== null
              ? { kind: 'normal', forcedLevel, finishedAser: null }
              : this.aserService
                ? await this.aserService.planFreshLesson(
                    validated.user.id,
                    prevAser,
                  )
                : null;
          let input: InputFrom<typeof machine>;
          if (plan?.kind === 'normal' && plan.gameLinkStid) {
            gameLinkStid = plan.gameLinkStid;
            isStaleRestart = false;
            // Before the selection, so it can pick words with these letters.
            await this.setGameLinkScores(
              validated.user,
              validated.user_message_id,
            );
          }
          if (plan?.kind === 'aser') {
            selectedLevel = null;
            input = {
              ...plan.input,
              aser: plan.aser,
              userMessageId: validated.user_message_id,
            };
            span.setAttribute('pp.lesson.aser.run', plan.aser.run);
            span.setAttribute('pp.lesson.aser.stage', plan.aser.stage);
          } else {
            const lesson = await this.selectNextString(
              validated.user.id,
              plan?.forcedLevel ?? null,
            );
            selectedLevel = lesson.level;
            input = {
              word: lesson.word,
              sentence: lesson.sentence ?? undefined,
              passageId: lesson.passageId ?? undefined,
              level: lesson.passageLevel ?? undefined,
              readInFlow:
                lesson.passageId != null &&
                lesson.level >= PASSAGE_FLOW_LEVEL_THRESHOLD,
              // A run that had to end at this start rides on this row.
              aser: plan?.finishedAser ?? null,
              userMessageId: validated.user_message_id,
            };
          }
          const actor = createActor(machine, { input });
          actor.start();

          snapshot = actor.getSnapshot();
          actor.stop();
        } else {
          selectedLevel = currentState!.level ?? null;
          // 6. Rehydrate and run
          if (combinedTranscript === undefined) {
            throw new BadRequestException(
              'Rehydrating an existing lesson requires a student answer',
            );
          }

          const restoredSnapshot = {
            ...currentState!.snapshot,
            context: {
              ...currentState!.snapshot.context,
              userMessageId: validated.user_message_id,
            },
          } as unknown as LessonSnapshot;

          const actor = createActor(machine, {
            snapshot: restoredSnapshot,
            input: { word: '', userMessageId: '' },
          });
          actor.start();

          actor.send({
            type: 'ANSWER',
            studentAnswer: combinedTranscript,
            studentTranscripts: transcriptTexts,
            // the voice note's length, for the reading-speed gate
            durationMs: validated.audio_duration_ms ?? null,
          });

          snapshot = actor.getSnapshot();
          actor.stop();

          // 6b. ASER: count the item's first answer / note a paragraph
          // drill word, on a plain copy of the snapshot (the machine
          // never touches context.aser).
          if (prevAser && prevAser.status === 'in_progress') {
            aserBefore = prevAser;
            const plain = JSON.parse(
              JSON.stringify(snapshot),
            ) as LessonSnapshot;
            const ctx = plain.context;
            const prevCtx = currentState!.snapshot.context as {
              wrongLetters?: string[];
              aserLetters?: AserLetterCounts | null;
            };
            (ctx as { aser: AserState | null }).aser = applyAserTurn(prevAser, {
              answerCorrect: ctx.answerCorrect ?? null,
              stateTransitionId: ctx.stateTransitionId,
              word: ctx.word,
              machineState: String(plain.value),
              askedLetter: prevCtx.wrongLetters?.[0] ?? null,
              lettersBefore: prevCtx.aserLetters ?? null,
              lettersAfter: ctx.aserLetters ?? null,
            });
            snapshot = plain;
          }
        }
        const aserAfter: AserState | null =
          (snapshot.context as { aser?: AserState | null }).aser ?? null;
        // The test ended on this turn (its last item's first answer) — logged
        // only; the student just carries on with the lesson.
        const aserCompleted =
          aserBefore?.status === 'in_progress' && aserAfter?.status === 'done';
        if (aserAfter) {
          span.setAttribute('pp.lesson.aser.run', aserAfter.run);
          span.setAttribute('pp.lesson.aser.status', aserAfter.status);
        }
        if (aserCompleted && aserAfter) {
          this.logger.log(
            `processAnswer: ASER run ${aserAfter.run} done for user ${validated.user.id} — ${String(aserAfter.result)}`,
          );
        }

        // 7. Read pending scores
        const pendingCorrect: string[] = snapshot.context.pendingCorrect ?? [];
        const pendingIncorrect: string[] =
          snapshot.context.pendingIncorrect ?? [];

        // 8. Persist snapshot
        const answer: string | null = snapshot.context.answer ?? null;
        const answerCorrect: boolean | null =
          snapshot.context.answerCorrect ?? null;
        // For a sentence lesson the word column always holds the full
        // space-joined sentence (even mid-drill, when context.word is the
        // drilled word) — recency exclusion and lesson-level derivation in
        // selectNextString read it back.
        const persistedWord: string = snapshot.context.sentence?.length
          ? snapshot.context.sentence.join(' ')
          : snapshot.context.word;
        const passageId: string | null = snapshot.context.passageId ?? null;
        const rows: unknown[] = await this.dataSource.query(
          `INSERT INTO literacy_lesson_states (user_id, user_message_id, word, answer, answer_correct, snapshot, level, passage_id, created_at)
           SELECT $1, $2, $3, $4, $5, $6, $7, $8, now()
           FROM media_metadata m
           WHERE m.id = $2 AND m.rolled_back = false
           RETURNING *`,
          [
            validated.user.id,
            validated.user_message_id,
            persistedWord,
            answer,
            answerCorrect,
            JSON.stringify(snapshot),
            selectedLevel,
            passageId,
          ],
        );

        if (rows.length === 0) {
          this.logger.warn(
            `processAnswer: INSERT returned 0 rows — media ${validated.user_message_id} rolled_back=true or does not exist`,
          );
          throw new Error(
            'Media was rolled back — cannot persist lesson state',
          );
        }
        // 9. Record scores. Letters whose wrong answer hit the -10 floor
        // get `${letter}-letter-score-floor` appended at the END of this
        // turn's stids (after the turn's own outcome media), every time it
        // happens. The machine penalises one letter per turn, so at most one.
        const flooredStids: string[] = [];
        if (pendingCorrect.length > 0 || pendingIncorrect.length > 0) {
          try {
            const { floored } = await this.scoreService.gradeAndRecord({
              user: validated.user,
              correct: pendingCorrect.length > 0 ? pendingCorrect : undefined,
              incorrect:
                pendingIncorrect.length > 0 ? pendingIncorrect : undefined,
              userMessageId: validated.user_message_id,
            });
            flooredStids.push(
              ...floored.map((g) => `${g}-${LETTER_SCORE_FLOOR_STID_SUFFIX}`),
            );
          } catch (err) {
            this.logger.warn(
              `processAnswer: gradeAndRecord failed: ${(err as Error).message}`,
            );
          }
        }

        // 10. Return
        const snapshotContext = snapshot.context as {
          stateTransitionId: string;
          word?: unknown;
        };
        // 9b. First-test letter image path ended on the game link: set
        // क ब र स before the next lesson (chained by the caller on
        // isComplete) is selected.
        if (
          !startFresh &&
          ASER_GAME_LINK_STIDS.has(snapshotContext.stateTransitionId) &&
          aserAfter?.status === 'done'
        ) {
          await this.setGameLinkScores(
            validated.user,
            validated.user_message_id,
          );
        }

        const stateTransitionIds = isStaleRestart
          ? [
              STALE_LESSON_RESTART_STATE_TRANSITION_ID,
              snapshotContext.stateTransitionId,
            ]
          : gameLinkStid
            ? [gameLinkStid, snapshotContext.stateTransitionId]
            : [snapshotContext.stateTransitionId];
        // A named letter on the first-test letter image: the praise, then
        // the ASER letter test's own opening prompt.
        if (
          snapshotContext.stateTransitionId === ASER_LETTER_IMAGE_CORRECT_STID
        ) {
          const firstLetter = (snapshot.context as { wrongLetters?: string[] })
            .wrongLetters?.[0];
          if (firstLetter) {
            stateTransitionIds.push(
              `${firstLetter}-word-routeWrongLetter-drillLetters`,
            );
          }
        }
        stateTransitionIds.push(...flooredStids);

        const isComplete = snapshot.status === 'done';
        span.setAttribute(
          'pp.lesson.state_transition_id',
          snapshotContext.stateTransitionId,
        );
        span.setAttribute('pp.lesson.is_complete', isComplete);
        if (typeof snapshotContext.word === 'string') {
          span.setAttribute('pp.lesson.word', snapshotContext.word);
        }

        // The next prompt is the sentence itself (fresh sentence lesson or a
        // retry after a word drill). Its text is generated at runtime, so the
        // caller must send it as a text message — see ProcessAnswerResult.
        // Display uses the passage row's RAW text (danda, commas, title
        // separator intact) — the tokenized join strips punctuation and is
        // for alignment/scoring only; it remains the fallback for
        // pre-passage snapshots or a missing/rolled-back passage row.
        let sentenceText: string | undefined;
        if (
          snapshot.value === 'sentence' &&
          snapshot.context.sentence?.length
        ) {
          sentenceText = snapshot.context.sentence.join(' ');
          if (snapshot.context.passageId) {
            const passageRows: Array<{ text: string | null }> =
              await this.dataSource.query(
                `SELECT text FROM media_metadata
                 WHERE id = $1 AND rolled_back = false`,
                [snapshot.context.passageId],
              );
            if (passageRows[0]?.text) {
              sentenceText = passageRows[0].text;
            }
          }
        }
        if (sentenceText !== undefined) {
          span.setAttribute('pp.lesson.sentence', sentenceText);
        }

        // Level 11+ flow-mode lesson awaiting its tap (initial send or the
        // voice-note nudge): the passage rides INSIDE the flow, so the caller
        // gets its raw text for flow_action_payload.data.passage_text and
        // never a plain text message (sentenceText stays unset here).
        let flowPassageText: string | undefined;
        if (
          snapshot.value === 'comprehension' &&
          snapshot.context.readInFlow === true &&
          snapshot.context.passageId
        ) {
          const passageRows: Array<{ text: string | null }> =
            await this.dataSource.query(
              `SELECT text FROM media_metadata
               WHERE id = $1 AND rolled_back = false`,
              [snapshot.context.passageId],
            );
          flowPassageText =
            passageRows[0]?.text ?? snapshot.context.sentence?.join(' ');
        }

        // This turn was a CORRECT passage read (level 8 → done, 9+ → awaiting
        // comprehension — lesson completion is irrelevant): hand the caller
        // the token count so it can derive a reading-speed stid. Token array,
        // never the raw passage text — the count must match what alignment
        // scored, and punctuation is not a word.
        const sentenceTokens = snapshot.context.sentence;
        // ASER rows carry no selected level: use the passage's own.
        const readLevel = selectedLevel ?? snapshot.context.level ?? null;
        const completedReading =
          snapshot.context.answerCorrect === true &&
          CORRECT_PASSAGE_READ_STID_RE.test(
            snapshotContext.stateTransitionId,
          ) &&
          sentenceTokens != null &&
          sentenceTokens.length > 0 &&
          readLevel != null &&
          readLevel > SENTENCE_LEVEL_THRESHOLD
            ? { wordCount: sentenceTokens.length, level: readLevel }
            : undefined;

        return {
          stateTransitionIds,
          isComplete,
          sentenceText,
          completedReading,
          flowPassageText,
        };
      } catch (err) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: (err as Error).message,
        });
        span.recordException(err as Error);
        throw err;
      } finally {
        span.end();
      }
    });
  }

  // Handles a comprehension flow submission. The answerId arrived from the
  // student's device via nfm_reply, so it is UNTRUSTED: it must resolve to a
  // live answer-option row whose question belongs to the current lesson's
  // passage, and the machine must actually be awaiting a comprehension
  // answer. Anything else is ignored (nothing persisted, nothing sent).
  private async handleComprehensionAnswer(
    userId: string,
    userMessageId: string,
    answerId: string,
    currentState: LiteracyLessonState | null,
  ): Promise<ProcessAnswerResult> {
    const ignored: ProcessAnswerResult = {
      stateTransitionIds: [],
      isComplete: false,
      ignored: true,
    };
    if (
      !currentState ||
      currentState.snapshot?.status === 'done' ||
      currentState.snapshot?.value !== 'comprehension' ||
      !currentState.passage_id
    ) {
      this.logger.warn(
        `handleComprehensionAnswer: no comprehension in flight for user ${userId} (answer ${answerId}) — ignoring`,
      );
      return ignored;
    }

    const options: Array<{ id: string; media_details: { correct?: unknown } }> =
      await this.dataSource.query(
        `SELECT o.id, o.media_details
         FROM media_metadata o
         JOIN media_metadata q ON q.id = o.input_media_id
         WHERE o.id = $1 AND o.rolled_back = false
           AND q.rolled_back = false AND q.input_media_id = $2`,
        [answerId, currentState.passage_id],
      );
    if (options.length === 0) {
      this.logger.warn(
        `handleComprehensionAnswer: answer ${answerId} does not belong to passage ${currentState.passage_id} for user ${userId} — ignoring`,
      );
      return ignored;
    }
    const answerCorrect = options[0].media_details?.correct === true;

    const restoredSnapshot = {
      ...currentState.snapshot,
      context: {
        ...currentState.snapshot.context,
        userMessageId,
      },
    } as unknown as LessonSnapshot;
    const actor = createActor(machine, {
      snapshot: restoredSnapshot,
      input: { word: '', userMessageId: '' },
    });
    actor.start();
    actor.send({ type: 'COMPREHENSION_ANSWER', answerId, answerCorrect });
    const snapshot = actor.getSnapshot();
    actor.stop();

    const persistedWord: string | null = snapshot.context.sentence?.length
      ? snapshot.context.sentence.join(' ')
      : (snapshot.context.word ?? null);
    const rows: unknown[] = await this.dataSource.query(
      `INSERT INTO literacy_lesson_states (user_id, user_message_id, word, answer, answer_correct, snapshot, level, passage_id, created_at)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, now()
       FROM media_metadata m
       WHERE m.id = $2 AND m.rolled_back = false
       RETURNING *`,
      [
        userId,
        userMessageId,
        persistedWord,
        answerId,
        answerCorrect,
        JSON.stringify(snapshot),
        currentState.level,
        currentState.passage_id,
      ],
    );
    if (rows.length === 0) {
      this.logger.warn(
        `handleComprehensionAnswer: INSERT returned 0 rows — media ${userMessageId} rolled_back=true or does not exist`,
      );
      throw new Error('Media was rolled back — cannot persist lesson state');
    }

    this.logger.log(
      `handleComprehensionAnswer: user ${userId} answered ${answerId} correct=${String(answerCorrect)}`,
    );
    // The machine's stid is the same for a right and a wrong tap (it is the
    // tapped option's explanation key), so the outcome rides on a second,
    // fixed stid. Returned only — the persisted snapshot keeps the machine's
    // stid, which is what sentence-band progression reads back.
    return {
      stateTransitionIds: [
        snapshot.context.stateTransitionId,
        answerCorrect
          ? COMPREHENSION_ANSWER_CORRECT_STATE_TRANSITION_ID
          : COMPREHENSION_ANSWER_INCORRECT_STATE_TRANSITION_ID,
      ],
      isComplete: snapshot.status === 'done',
    };
  }

  // Random ready reading passage AT the student's level that they have
  // never been assigned (`seenPassageIds` = every passage in their history,
  // newest first). When they have been assigned every passage at that level,
  // one of those is served again, least-recently-seen first (`reused: true`,
  // so the caller can log/alert: time to seed more at that level). A passage
  // from another level is never served. Null only when the level has no
  // ready passage at all.
  private async selectPassage(
    level: number,
    seenPassageIds: string[],
  ): Promise<{
    id: string;
    text: string;
    level: number;
    reused: boolean;
  } | null> {
    interface PassageRow {
      id: string;
      text: string;
      level: number;
    }
    const select = `SELECT id, text, (media_details->>'level')::int AS level
       FROM media_metadata
       WHERE media_type = 'text' AND status = 'ready' AND rolled_back = false
         AND media_details->>'role' = 'passage'
         AND (media_details->>'level')::int = $1`;
    // 1. Unseen.
    let rows: PassageRow[] = await this.dataSource.query(
      `${select} AND NOT (id = ANY($2::uuid[]))
       ORDER BY random() LIMIT 1`,
      [level, seenPassageIds],
    );
    if (rows.length > 0) return { ...rows[0], reused: false };
    if (seenPassageIds.length === 0) return null; // nothing to reuse
    // 2. Level exhausted → least-recently-seen first ($2 is newest-first, so
    //    the highest array position is the oldest).
    rows = await this.dataSource.query(
      `${select} AND id = ANY($2::uuid[])
       ORDER BY array_position($2::uuid[], id) DESC, random() LIMIT 1`,
      [level, seenPassageIds],
    );
    return rows[0] ? { ...rows[0], reused: true } : null;
  }

  // First-test letter image path ended on the game link: क ब र स are set to
  // ASER_GAME_LINK_SCORE (aser/aser.ts). Best effort, like grading.
  private async setGameLinkScores(
    user: User,
    userMessageId: string,
  ): Promise<void> {
    try {
      await Promise.all(
        ASER_GAME_LINK_LETTERS.map((grapheme) =>
          this.scoreService.create({
            user,
            letter_grapheme: grapheme,
            score: ASER_GAME_LINK_SCORE,
            user_message_id: userMessageId,
          }),
        ),
      );
    } catch (err) {
      this.logger.warn(
        `setGameLinkScores: failed for user ${user.id}: ${(err as Error).message}`,
      );
    }
  }

  async findCurrentState(userId: string): Promise<LiteracyLessonState | null> {
    const entity = await this.lessonStateRepo.findOne({
      where: { user_id: userId },
      order: { created_at: 'DESC' },
    });
    // jsonb column is `Record<string, unknown>` at the entity level; we trust
    // it conforms to LessonSnapshot because we control writes.
    return (entity ?? null) as LiteracyLessonState | null;
  }

  async cleanupPartialState(userMessageId: string): Promise<void> {
    const { scoresDeleted, statesDeleted } = await this.dataSource.transaction(
      async (manager) => {
        const scoreRows: unknown[] = await manager.query(
          `DELETE FROM scores WHERE user_message_id = $1 RETURNING id`,
          [userMessageId],
        );
        const stateRows: unknown[] = await manager.query(
          `DELETE FROM literacy_lesson_states WHERE user_message_id = $1 RETURNING id`,
          [userMessageId],
        );
        return {
          scoresDeleted: scoreRows.length,
          statesDeleted: stateRows.length,
        };
      },
    );
    this.logger.log(
      `cleanupPartialState: user_message_id=${userMessageId} scores_deleted=${scoresDeleted} lesson_states_deleted=${statesDeleted}`,
    );
  }

  // `forcedLevel`: an ASER test's placement (onboarding or retest) — the
  // lesson right after the test is selected AT that level, skipping the
  // ratchet and the one-step clamp.
  private async selectNextString(
    userId: string,
    forcedLevel: number | null = null,
  ): Promise<NextString> {
    return tracer.startActiveSpan('literacy.selectNextString', async (span) => {
      span.setAttribute('pp.user.id', userId);
      try {
        // Single DB round-trip
        interface SelectNextWordRow {
          letter_scores: { grapheme: string; score: number }[];
          recent_words: string[];
          unique_in_add_window: number;
          unique_in_keep_window: number;
          // Cap of the most recent row that HAS a stored level. Null when
          // every row is null (post-migration cold state) — the caller then
          // derives the base from the most recent word's length.
          prev_level: number | null;
          // Sentence-band (level ≥ 8) inputs: raw window rows (newest
          // first) + lifetime completion count. Grouping/decision happen in
          // computeSentenceBandSignal.
          recent_turns: TurnRow[];
          lifetime_done_count: number;
          recent_passage_ids: string[];
        }
        const rows: SelectNextWordRow[] = await this.dataSource.query(
          `WITH recent_distinct_words AS (
            SELECT word, MAX(created_at) AS latest_at
            FROM literacy_lesson_states
            WHERE user_id = $1
            GROUP BY word
            ORDER BY latest_at DESC
            LIMIT $2
          ),
          recent_rows AS (
            -- is_done: xstate writes status 'done' only when the machine
            -- reaches its 'complete' final state; timed-out/abandoned words
            -- never get a done row, so they must not count toward progression.
            SELECT word,
                   answer_correct,
                   ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rn,
                   (snapshot->>'status' = 'done') AS is_done,
                   snapshot->'context'->>'stateTransitionId' AS stid
            FROM literacy_lesson_states
            WHERE user_id = $1
              -- ASER test turns count like lesson turns (2026-11), except the
              -- letter level: an ASER row (it has no level) whose item is a
              -- letter, or the letter lesson before its first answer.
              AND NOT (
                snapshot->'context'->>'aser' IS NOT NULL
                AND level IS NULL
                AND COALESCE(snapshot->'context'->'aser'->'item'->>'stage', 'letter') = 'letter'
              )
            ORDER BY created_at DESC
            LIMIT $3
          ),
          latest_scores AS (
            SELECT DISTINCT ON (s.letter_id) l.grapheme, s.score
            FROM scores s
            JOIN letters l ON l.id = s.letter_id
            WHERE s.user_id = $1
            ORDER BY s.letter_id, s.created_at DESC
          ),
          recent_passages AS (
            SELECT passage_id, MAX(created_at) AS latest_at
            FROM literacy_lesson_states
            WHERE user_id = $1 AND passage_id IS NOT NULL
            GROUP BY passage_id
            ORDER BY latest_at DESC
            LIMIT $6
          )
          SELECT
            COALESCE(
              (SELECT json_agg(json_build_object('grapheme', grapheme, 'score', score))
               FROM latest_scores),
              '[]'::json
            ) AS letter_scores,
            COALESCE(
              (SELECT json_agg(word ORDER BY latest_at DESC)
               FROM recent_distinct_words),
              '[]'::json
            ) AS recent_words,
            COALESCE(
              (SELECT COUNT(DISTINCT word)::int FROM recent_rows WHERE rn <= $4 AND is_done),
              0
            ) AS unique_in_add_window,
            COALESCE(
              (SELECT COUNT(DISTINCT word)::int FROM recent_rows WHERE rn <= $5 AND is_done),
              0
            ) AS unique_in_keep_window,
            (SELECT s.level FROM literacy_lesson_states s
              WHERE s.user_id = $1 AND s.level IS NOT NULL
              ORDER BY s.created_at DESC
              LIMIT 1) AS prev_level,
            COALESCE(
              (SELECT json_agg(json_build_object('rn', rn, 'is_done', is_done, 'stid', stid, 'answer_correct', answer_correct) ORDER BY rn ASC)
               FROM recent_rows),
              '[]'::json
            ) AS recent_turns,
            (SELECT COUNT(*)::int FROM literacy_lesson_states
              WHERE user_id = $1 AND snapshot->>'status' = 'done'
                AND NOT (
                  snapshot->'context'->>'aser' IS NOT NULL
                  AND level IS NULL
                  AND COALESCE(snapshot->'context'->'aser'->'item'->>'stage', 'letter') = 'letter'
                )
            ) AS lifetime_done_count,
            COALESCE(
              (SELECT json_agg(passage_id ORDER BY latest_at DESC)
               FROM recent_passages),
              '[]'::json
            ) AS recent_passage_ids`,
          [
            userId,
            RECENT_WORDS_TO_EXCLUDE,
            SENTENCE_RECENT_ROWS_WINDOW,
            SNAPSHOT_THRESHOLD_ADD_WORD_LENGTH,
            SNAPSHOT_THRESHOLD_KEEP_WORD_LENGTH_SAME,
            RECENT_PASSAGES_TO_EXCLUDE,
          ],
        );

        const data = rows[0];
        const letterScores = data.letter_scores;
        const recentWords = data.recent_words;
        const uniqueInAddWindow = Number(data.unique_in_add_window);
        const uniqueInKeepWindow = Number(data.unique_in_keep_window);
        // Ratchet base: the last stored cap, or (cold state) the most recent
        // word's own level. recentWords[0] is the most recent row's word
        // because recent_distinct_words orders by MAX(created_at) DESC.
        const prevLevel =
          data.prev_level === null || data.prev_level === undefined
            ? null
            : Number(data.prev_level);

        // Build score map
        const scoreMap = new Map<string, number>();
        for (const ls of letterScores) {
          scoreMap.set(ls.grapheme, ls.score);
        }

        // Exclude recent words. A stored sentence lesson contributes each of
        // its component words to the exclusion set (punctuation-tolerant so a
        // future punctuated paragraph still excludes its clean words).
        const recentSet = new Set(recentWords.flatMap(splitLessonWords));
        let candidates = this.wordList.filter((w) => !recentSet.has(w));

        // Determine max lesson level. The base is the stored cap (ratchet),
        // falling back to the most recent word's own level only when no row
        // has a stored level yet (post-migration cold state). recentWords is
        // empty only at a user's very first selection: there is no previous
        // level then, and that lesson is the onboarding ASER placement
        // (`forcedLevel`) or, without one, the floor clamp below.
        const hasPreviousLevel = prevLevel !== null || recentWords.length > 0;
        const base = prevLevel ?? lessonLevel(recentWords[0] ?? '');

        // Open-turn hold (both bands): a row newer than the last completed
        // lesson means a selection already ran on this evidence and nothing
        // was completed since (timeout, 7pm notifier, hail-mary, stale
        // restart). Hold instead of re-applying the same up/down decision.
        // The clamps below (floor, env cap, forcedLevel) still apply.
        const openTurnHold = hasOpenTurn(data.recent_turns ?? []);
        span.setAttribute('pp.lesson.level.open_turn_hold', openTurnHold);

        let maxLength: number;
        if (openTurnHold) {
          maxLength = base;
        } else if (base > SENTENCE_LEVEL_THRESHOLD) {
          // Sentence band (level ≥ 8): grouping + decision live in the pure
          // signal function (see sentence-band-signal.utils.ts for the
          // lesson-validity and rule-ordering rationale).
          const signal = computeSentenceBandSignal(
            data.recent_turns,
            Number(data.lifetime_done_count),
          );
          if (signal.decision === 'increment') {
            maxLength = base + 1;
          } else if (signal.decision === 'decrement') {
            maxLength = base - 1;
          } else {
            maxLength = base;
          }
          span.setAttribute(
            'pp.lesson.sentence.both_first_try_pass',
            signal.bothFirstTryPass,
          );
          span.setAttribute(
            'pp.lesson.sentence.both_entered_image',
            signal.bothEnteredImage,
          );
          span.setAttribute(
            'pp.lesson.sentence.both_failed_out',
            signal.bothFailedOut,
          );
          span.setAttribute(
            'pp.lesson.sentence.done_in_window',
            signal.doneInWindow,
          );
          span.setAttribute(
            'pp.lesson.sentence.low_completion_decrement',
            signal.lowCompletionDecrement,
          );
        } else {
          // Word section (level ≤ 7): one step up, hold, or one step down.
          // No "too little history" hold (removed 2026-11): the ASER test's
          // word / paragraph / story turns are in recent_rows, so a student
          // fresh from a test is judged on those.
          if (uniqueInAddWindow >= MIN_UNIQUE_WORDS_FOR_PROGRESS) {
            maxLength = base + 1;
          } else if (uniqueInKeepWindow >= MIN_UNIQUE_WORDS_FOR_PROGRESS) {
            maxLength = base;
          } else {
            maxLength = base - 1;
          }
        }
        if (forcedLevel != null) {
          maxLength = forcedLevel;
          span.setAttribute('pp.lesson.aser.placement_level', forcedLevel);
        }
        maxLength = Math.max(maxLength, MIN_WORD_LENGTH_FLOOR);
        maxLength = Math.min(maxLength, MAX_LESSON_LEVEL);
        maxLength = Math.min(maxLength, effectiveMaxLessonLevel());
        if (forcedLevel == null && hasPreviousLevel) {
          // One step per lesson, applied last so nothing above — the env cap
          // included — moves a student more than MAX_LEVEL_STEP in a lesson.
          maxLength = Math.min(
            Math.max(maxLength, base - MAX_LEVEL_STEP),
            base + MAX_LEVEL_STEP,
          );
        }
        // The level recorded on the lesson row. It stays the student's level
        // even when a word lesson has to stand in for a missing passage.
        const level = maxLength;
        span.setAttribute('pp.lesson.word.max_length', maxLength);
        span.setAttribute('pp.lesson.word.prev_level', prevLevel ?? -1);

        // Passage lesson: a random ready reading passage at the student's
        // level (media_details.level, set from word count at seeding time)
        // that they have not been assigned; once they have been assigned all
        // of them, the least recently seen one again. Never a passage from
        // another level. When the level has no passage at all, the student
        // gets a level-7 word lesson and KEEPS their level.
        if (maxLength > SENTENCE_LEVEL_THRESHOLD) {
          const passage = await this.selectPassage(
            maxLength,
            data.recent_passage_ids ?? [],
          );
          if (passage) {
            const sentence = splitLessonWords(passage.text);
            span.setAttribute('pp.lesson.word.selection', 'passage');
            span.setAttribute('pp.lesson.passage_id', passage.id);
            span.setAttribute('pp.lesson.word.count', sentence.length);
            span.setAttribute('pp.lesson.passage.reused', passage.reused);
            if (passage.reused) {
              // Every passage at this level has been assigned to this student
              // already — seed more; least-recently-seen is served.
              this.logger.warn(
                `selectNextString: level ${String(maxLength)} passages exhausted — reusing ${passage.id} (user on the span)`,
              );
            }
            this.logger.log(
              `selectNextString: passage=${passage.id} level=${String(maxLength)} words=${String(sentence.length)}`,
            );
            return {
              word: '',
              sentence,
              level,
              passageId: passage.id,
              passageLevel: passage.level,
            };
          }
          this.logger.warn(
            `selectNextString: no ready reading passage for level ${maxLength} — serving a level-${SENTENCE_LEVEL_THRESHOLD} word lesson, level kept`,
          );
          span.setAttribute(
            'pp.lesson.word.selection',
            'passage-missing-word-fallback',
          );
          maxLength = SENTENCE_LEVEL_THRESHOLD;
        }

        // Filter by length
        candidates = candidates.filter(
          (w) => Array.from(w).length <= maxLength,
        );

        // Baseline = mean of "reviewed" letter scores. Seed values arrive in
        // 0.5 increments; live grading uses non-half deltas (e.g. ±1.01,
        // ±3.001), so a score that is NOT a multiple of 0.5 indicates the
        // letter has actually been graded. Baseline shifts difficulty to be
        // measured relative to the user's current ability.
        const reviewedScores: number[] = [];
        for (const score of scoreMap.values()) {
          if (!Number.isInteger(score * 2)) {
            reviewedScores.push(score);
          }
        }
        const baseline =
          reviewedScores.length === 0
            ? 0
            : reviewedScores.reduce((sum, v) => sum + v, 0) /
              reviewedScores.length;
        span.setAttribute('pp.lesson.word.baseline', baseline);
        span.setAttribute(
          'pp.lesson.word.reviewed_count',
          reviewedScores.length,
        );

        // Score each word: reviewed letters use (raw − baseline); seed letters
        // keep their raw score; unknown letters contribute 0 (and trigger a
        // single WARN below).
        const unknownGraphemes = new Set<string>();
        const scored = candidates.map((word) => {
          const wordScore = Array.from(word).reduce((sum, char) => {
            const score = scoreMap.get(char);
            if (score === undefined) {
              unknownGraphemes.add(char);
              return sum;
            }
            if (Number.isInteger(score * 2)) {
              return sum + score;
            }
            return sum + (score - baseline);
          }, 0);
          return { word, wordScore };
        });

        if (unknownGraphemes.size > 0) {
          this.logger.warn(
            `selectNextString: ${unknownGraphemes.size} unknown grapheme(s) for user ${userId}: [${Array.from(unknownGraphemes).join(', ')}]`,
          );
        }

        // Safety fallback
        if (scored.length === 0) {
          this.logger.warn(
            'selectNextString: no candidates after filtering — falling back to random two-letter word',
          );
          const twoLetterWords = this.wordList.filter(
            (w) => Array.from(w).length === 2,
          );
          const fallbackWord =
            twoLetterWords[Math.floor(Math.random() * twoLetterWords.length)];
          span.setAttribute(
            'pp.lesson.word.selection',
            'fallback-random-two-letter',
          );
          span.setAttribute('pp.lesson.word.selected', fallbackWord);
          return {
            word: fallbackWord,
            sentence: null,
            level,
            passageId: null,
            passageLevel: null,
          };
        }

        // Tie-break: minimum score → longest grapheme count → random.
        const SCORE_EPS = 1e-9;
        const minScore = Math.min(...scored.map((s) => s.wordScore));
        const minTies = scored.filter(
          (s) => Math.abs(s.wordScore - minScore) < SCORE_EPS,
        );
        const maxLen = Math.max(
          ...minTies.map((s) => Array.from(s.word).length),
        );
        const longestTies = minTies.filter(
          (s) => Array.from(s.word).length === maxLen,
        );
        const selected =
          longestTies[Math.floor(Math.random() * longestTies.length)].word;

        const topFive = [...scored]
          .sort((a, b) => a.wordScore - b.wordScore)
          .slice(0, 5)
          .map((s) => `${s.word}=${s.wordScore.toFixed(3)}`)
          .join(', ');

        span.setAttribute(
          'pp.lesson.word.selection',
          'min-score-longest-tie-break',
        );
        span.setAttribute('pp.lesson.word.selected', selected);
        span.setAttribute(
          'pp.lesson.word.unique_in_add_window',
          uniqueInAddWindow,
        );
        span.setAttribute(
          'pp.lesson.word.unique_in_keep_window',
          uniqueInKeepWindow,
        );
        span.setAttribute('pp.lesson.word.top_5', topFive);

        this.logger.log(
          `selectNextString: selected=${selected} max_length=${String(maxLength)} baseline=${baseline.toFixed(3)} reviewed=${String(reviewedScores.length)} unique_in_add_window=${String(uniqueInAddWindow)} unique_in_keep_window=${String(uniqueInKeepWindow)} candidates=${String(scored.length)} top5=[${topFive}]`,
        );
        return {
          word: selected,
          sentence: null,
          level,
          passageId: null,
          passageLevel: null,
        };
      } catch (err) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: (err as Error).message,
        });
        span.recordException(err as Error);
        throw err;
      } finally {
        span.end();
      }
    });
  }
}
