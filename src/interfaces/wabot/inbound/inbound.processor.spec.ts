process.env.DASHBOARD_PUBLIC_URL = 'https://dashboard.lifteracy.ai';
process.env.LOG_PII_HMAC_KEY = process.env.LOG_PII_HMAC_KEY ?? 'a'.repeat(64);

import { Job } from 'bullmq';
import { processWabotInboundJob } from './inbound.processor';
import { MessageJobDto } from './wabot-inbound.dto';

jest.mock('../../../notifier/hail-mary.processor', () => ({
  rearmHailMary: jest.fn().mockResolvedValue(undefined),
}));

// Span mock hoisted to module scope so tests can assert setAttribute calls
// (the span attributes are part of the observable trace contract — and many
// mutants live in the attribute keys / values / the path+outcome assignments).
const mockSpanSetAttribute = jest.fn();
const mockSpanSetStatus = jest.fn();
const mockSpanRecordException = jest.fn();
jest.mock('../../../otel/otel', () => ({
  startChildSpanWithContext: jest.fn(() => ({
    span: {
      setAttribute: mockSpanSetAttribute,
      setStatus: mockSpanSetStatus,
      recordException: mockSpanRecordException,
      end: jest.fn(),
    },
    ctx: { __ctx: true },
  })),
  // Distinct sentinels so payload otel_carrier args can be asserted exactly:
  // injectCarrier(span) carries the span; injectCarrierFromContext(ctx) the ctx.
  injectCarrier: jest.fn(() => ({ from: 'span' })),
  injectCarrierFromContext: jest.fn(() => ({ from: 'ctx' })),
}));

const mockTriggerCounter = jest.fn();
const mockWipeCounter = jest.fn();
const mockMutedReplyCounter = jest.fn();
jest.mock('../../../otel/metrics', () => ({
  wabotInboundJobDuration: { record: jest.fn() },
  buildJobAttributes: (outcome: string) => ({ outcome, load_test: 'false' }),
  fieldDeviceTrigger: { add: (...a: unknown[]) => mockTriggerCounter(...a) },
  fieldDeviceWipe: { add: (...a: unknown[]) => mockWipeCounter(...a) },
  fieldDeviceMutedReply: {
    add: (...a: unknown[]) => mockMutedReplyCounter(...a),
  },
}));

// Field-device mute store (BullMQ Redis) — never a real connection in specs.
const mockSetMute = jest.fn();
const mockGetMuteState = jest.fn();
const mockClearMute = jest.fn();
jest.mock('../../redis/mute', () => ({
  setMute: (...a: unknown[]) => mockSetMute(...a),
  getMuteState: (...a: unknown[]) => mockGetMuteState(...a),
  clearMute: (...a: unknown[]) => mockClearMute(...a),
}));

jest.mock('../../../otel/baggage-keys', () => ({
  BAGGAGE_LOAD_TEST: 'padhaipal.load_test',
  BAGGAGE_TEST_PHASE: 'padhaipal.test_phase',
  PROPAGATED_BAGGAGE_KEYS: ['padhaipal.load_test', 'padhaipal.test_phase'],
}));

function createAudioJob(
  overrides: { attemptsMade?: number } = {},
): Job<MessageJobDto> {
  return {
    data: {
      message: {
        from: '+910000000001',
        id: 'wamid-test-1',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'audio',
        audio: { url: 'https://example.com/audio' },
      },
      otel: { carrier: {} },
    } as any,
    attemptsMade: overrides.attemptsMade ?? 0,
    opts: { attempts: 3 },
  } as any;
}

function makeMocks(
  opts: {
    isComplete?: boolean;
    activeTime?: {
      withLatestTurn?: number;
      withoutLatestTurn?: number;
      totalWithLatestTurn?: number;
      totalWithoutLatestTurn?: number;
      priorStreakDays?: number;
    };
  } = {},
) {
  const user = { id: 'user-1', external_id: '+910000000001' };
  const audioEntity = { id: 'audio-entity-1' };

  const userService = {
    find: jest.fn().mockResolvedValue(user),
    create: jest.fn(),
    update: jest.fn(),
    // Existing users in these specs are onboarded unless a test says
    // otherwise (see the parent-onboarding describe).
    isOnboarded: jest.fn().mockReturnValue(true),
  };
  const mediaMetaDataService = {
    createWhatsappAudioMedia: jest.fn().mockResolvedValue(audioEntity),
    findTranscripts: jest.fn().mockResolvedValue([{ text: 'ओम' }]),
    findMediaByStateTransitionId: jest.fn().mockResolvedValue({}),
    markRolledBack: jest.fn().mockResolvedValue(undefined),
    createTextMedia: jest.fn(),
    deleteUserInboundMedia: jest.fn().mockResolvedValue({
      outcome: 'ok',
      rows_deleted: 4,
      s3_objects: 2,
      s3_failed: 0,
    }),
  };
  const literacyLessonService = {
    processAnswer: jest.fn().mockResolvedValue({
      stateTransitionIds: ['sid-1'],
      isComplete: opts.isComplete ?? false,
    }),
    cleanupPartialState: jest.fn().mockResolvedValue(undefined),
  };
  const wabotOutbound = {
    sendMessage: jest
      .fn()
      .mockResolvedValue({ status: 200, body: { delivered: true } }),
  };
  const userActivityService = {
    getTodayActiveTime: jest.fn().mockResolvedValue({
      withLatestTurn: 0,
      withoutLatestTurn: 0,
      totalWithLatestTurn: 0,
      totalWithoutLatestTurn: 0,
      priorStreakDays: 0,
      ...opts.activeTime,
    }),
  };
  const outboundMessages = {
    recordSent: jest.fn().mockResolvedValue(undefined),
  };
  const onboardingService = {
    handleTurn: jest.fn().mockResolvedValue({
      stateTransitionIds: ['onboarding-ask-guardian'],
      texts: [],
    }),
    rollback: jest.fn().mockResolvedValue(undefined),
  };

  return {
    userService,
    mediaMetaDataService,
    literacyLessonService,
    wabotOutbound,
    userActivityService,
    outboundMessages,
    onboardingService,
  };
}

async function runJob(
  job: Job<MessageJobDto>,
  mocks: ReturnType<typeof makeMocks>,
): Promise<void> {
  await processWabotInboundJob(
    job,
    mocks.userService as any,
    mocks.mediaMetaDataService as any,
    mocks.literacyLessonService as any,
    mocks.wabotOutbound as any,
    mocks.userActivityService as any,
    mocks.outboundMessages as any,
    mocks.onboardingService as any,
  );
}

// Welcome + ask-guardian prompt media, so new-user sends have something to
// carry now that the referral link is sent at onboarding completion.
const PROMPT_TEXT_MEDIA = { text: { id: 'prompt-text', text: 'नमस्ते!' } };

describe('processWabotInboundJob — cleanupPartialState on retry', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('does not call cleanupPartialState on first attempt', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob({ attemptsMade: 0 }), mocks);

    expect(
      mocks.literacyLessonService.cleanupPartialState,
    ).not.toHaveBeenCalled();
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledTimes(1);
  });

  it('calls cleanupPartialState exactly once on retry with the audio entity id', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob({ attemptsMade: 1 }), mocks);

    expect(
      mocks.literacyLessonService.cleanupPartialState,
    ).toHaveBeenCalledTimes(1);
    expect(
      mocks.literacyLessonService.cleanupPartialState,
    ).toHaveBeenCalledWith('audio-entity-1');
  });

  it('calls cleanupPartialState before processAnswer on retry', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob({ attemptsMade: 1 }), mocks);

    const cleanupOrder =
      mocks.literacyLessonService.cleanupPartialState.mock
        .invocationCallOrder[0];
    const processOrder =
      mocks.literacyLessonService.processAnswer.mock.invocationCallOrder[0];

    expect(cleanupOrder).toBeDefined();
    expect(processOrder).toBeDefined();
    expect(cleanupOrder).toBeLessThan(processOrder);
  });

  it('calls cleanupPartialState only once on retry even when processAnswer completes and triggers the fresh-start second call', async () => {
    const mocks = makeMocks({ isComplete: true });
    await runJob(createAudioJob({ attemptsMade: 2 }), mocks);

    expect(
      mocks.literacyLessonService.cleanupPartialState,
    ).toHaveBeenCalledTimes(1);
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledTimes(2);
  });
});

// ─── Builders for non-audio scenarios ───────────────────────────────────────

function makeSystemJob(): Job<MessageJobDto> {
  return {
    data: {
      message: {
        from: '+910000000001',
        id: 'wamid-sys-1',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'system',
        system: { body: 'phone changed', wa_id: '+910000000002' },
      },
      otel: { carrier: {} },
    } as any,
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as any;
}

function makeTextJob(
  body: string,
  opts: { consecutive?: boolean } = {},
): Job<MessageJobDto> {
  return {
    data: {
      message: {
        from: '+910000000001',
        id: 'wamid-text-1',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body },
      },
      otel: { carrier: {} },
      ...(opts.consecutive !== undefined
        ? { consecutive: opts.consecutive }
        : {}),
    } as any,
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as any;
}

function makeVideoJob(): Job<MessageJobDto> {
  return {
    data: {
      message: {
        from: '+910000000001',
        id: 'wamid-vid-1',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'video',
        video: { url: 'https://wa/v.mp4' },
      },
      otel: { carrier: {} },
    } as any,
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as any;
}

describe('processWabotInboundJob — system messages (phone change)', () => {
  afterEach(() => jest.clearAllMocks());

  it('updates the user external_id and short-circuits before touching media', async () => {
    const mocks = makeMocks();
    mocks.userService.update.mockResolvedValue({
      id: 'u1',
      external_id: '+910000000002',
    });

    await runJob(makeSystemJob(), mocks);

    expect(mocks.userService.update).toHaveBeenCalledWith({
      external_id: '+910000000001',
      new_external_id: '+910000000002',
    });
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).not.toHaveBeenCalled();
    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
  });

  it('throws when the user to update is not found', async () => {
    const mocks = makeMocks();
    mocks.userService.update.mockResolvedValue(null);

    await expect(runJob(makeSystemJob(), mocks)).rejects.toThrow(
      'User not found for phone number change',
    );
  });
});

describe('processWabotInboundJob — consecutive messages', () => {
  afterEach(() => jest.clearAllMocks());

  it('skips silently without calling any downstream service', async () => {
    const mocks = makeMocks();
    await runJob(makeTextJob('hi', { consecutive: true }), mocks);

    expect(mocks.userService.find).not.toHaveBeenCalled();
    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
  });
});

describe('processWabotInboundJob — new user onboarding', () => {
  afterEach(() => jest.clearAllMocks());

  it('creates a user without referrer when text has no parseable number', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValueOnce(null); // self lookup misses
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'text-1',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );

    await runJob(makeTextJob('hello world'), mocks);

    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: undefined,
    });
    // Welcome media + the onboarding opener; NO referral link and NO lesson
    // (both come at onboarding completion).
    expect(mocks.onboardingService.handleTurn).toHaveBeenCalledWith({
      user: { id: 'u-new', external_id: '+910000000001' },
      user_message_id: 'text-1',
    });
    expect(
      mocks.mediaMetaDataService.findMediaByStateTransitionId,
    ).toHaveBeenCalledWith('welcome-message');
    expect(
      mocks.mediaMetaDataService.findMediaByStateTransitionId,
    ).toHaveBeenCalledWith('onboarding-ask-guardian');
    expect(mocks.literacyLessonService.processAnswer).not.toHaveBeenCalled();
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
    const media = (
      mocks.wabotOutbound.sendMessage.mock.calls[0][0] as {
        media: { type: string; body?: string }[];
      }
    ).media;
    expect(media).toEqual([
      { type: 'text', body: 'नमस्ते!' },
      { type: 'text', body: 'नमस्ते!' },
    ]);
    expect(
      media.some((m) => m.body?.includes('dashboard.lifteracy.ai/r/')),
    ).toBe(false);
  });

  it('parses a referrer phone from the text body and uses it when found', async () => {
    const mocks = makeMocks();
    // Self lookup misses, referrer lookup hits
    mocks.userService.find
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'ref-1', external_id: '+919999999999' });
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'text-1',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    );

    await runJob(makeTextJob('thanks 9999999999'), mocks);

    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: '+919999999999',
    });
  });

  it('falls back to no-referrer when the parsed referrer is not found in DB', async () => {
    const mocks = makeMocks();
    mocks.userService.find
      .mockResolvedValueOnce(null) // self miss
      .mockResolvedValueOnce(null); // referrer miss
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'text-1',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    );

    await runJob(makeTextJob('thanks 9999999999'), mocks);

    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: undefined,
    });
  });

  it('sends a fallback message and rethrows when user creation fails', async () => {
    process.env.FALL_BACK_MESSAGE_PUBLIC_URL = 'https://cdn/fallback.mp4';
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValueOnce(null);
    mocks.userService.create.mockRejectedValue(new Error('DB constraint'));

    await expect(runJob(makeTextJob('hi'), mocks)).rejects.toThrow(
      'DB constraint',
    );
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [{ type: 'video', url: 'https://cdn/fallback.mp4' }],
      }),
    );
  });

  it('tolerates fallback sendMessage failure when user creation fails (still rethrows original)', async () => {
    process.env.FALL_BACK_MESSAGE_PUBLIC_URL = 'https://cdn/fallback.mp4';
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValueOnce(null);
    mocks.userService.create.mockRejectedValue(new Error('DB constraint'));
    mocks.wabotOutbound.sendMessage.mockRejectedValue(new Error('wabot down'));

    await expect(runJob(makeTextJob('hi'), mocks)).rejects.toThrow(
      'DB constraint',
    );
  });

  it('tolerates createTextMedia failure: sends the welcome only, onboarding starts on the next message', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValueOnce(null);
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockRejectedValue(
      new Error('save failed'),
    );
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );

    await runJob(makeTextJob('hi'), mocks);

    expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
  });

  it('saves audio media + rearms hail-mary for new audio user', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValueOnce(null);
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );
    // No transcripts → processAnswer not called for first audio (the new-user
    // path uses userMessageId from createWhatsappAudioMedia but does not
    // require transcripts).

    const job = createAudioJob({ attemptsMade: 0 });
    await runJob(job, mocks);

    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
    // rearmHailMary is mocked at top of file; just verify the path didn't
    // throw and a send happened.
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
  });

  it('sends the welcome only (no onboarding start) when the first message is an unsupported type (video)', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValueOnce(null);
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );

    await runJob(makeVideoJob(), mocks);

    // No user_message_id for video → no onboarding row yet; the gate picks
    // the user up on their next message.
    expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    expect(mocks.literacyLessonService.processAnswer).not.toHaveBeenCalled();
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
    expect(
      mocks.mediaMetaDataService.findMediaByStateTransitionId,
    ).toHaveBeenCalledTimes(1);
  });
});

describe('processWabotInboundJob — stale message guard', () => {
  afterEach(() => jest.clearAllMocks());

  it('skips messages older than 20s without sending anything', async () => {
    const mocks = makeMocks();
    const oldTs = String(Math.floor((Date.now() - 30_000) / 1000));
    const job: Job<MessageJobDto> = {
      data: {
        message: {
          from: '+910000000001',
          id: 'wamid-old',
          timestamp: oldTs,
          type: 'audio',
          audio: { url: 'https://example.com/audio' },
        },
        otel: { carrier: {} },
      } as any,
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as any;

    await runJob(job, mocks);

    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).not.toHaveBeenCalled();
  });

  it('accepts millisecond-precision timestamps (>10 digits) as already-ms', async () => {
    const mocks = makeMocks();
    // 13-digit ms timestamp from "now"
    const tsMs = String(Date.now());
    const job: Job<MessageJobDto> = {
      data: {
        message: {
          from: '+910000000001',
          id: 'wamid-ms',
          timestamp: tsMs,
          type: 'audio',
          audio: { url: 'https://example.com/audio' },
        },
        otel: { carrier: {} },
      } as any,
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as any;

    await runJob(job, mocks);
    // Not skipped → did proceed to processing
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
  });
});

describe('processWabotInboundJob — non-audio existing-user message', () => {
  afterEach(() => jest.clearAllMocks());

  it('sends the audio-only-request prompt video when present', async () => {
    const mocks = makeMocks();
    // existing user
    mocks.userService.find.mockResolvedValue({
      id: 'u1',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue({
      video: { wa_media_url: 'https://wa/audio-only.mp4', media_details: null },
    });

    await runJob(makeTextJob('hello'), mocks);

    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [{ type: 'video', url: 'https://wa/audio-only.mp4' }],
      }),
    );
  });

  it('throws when the audio-only-request prompt video is missing', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValue({
      id: 'u1',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    );

    await expect(runJob(makeTextJob('hello'), mocks)).rejects.toThrow(
      /audio-only redirect media missing/,
    );
  });
});

describe('processWabotInboundJob — audio existing-user delivery paths', () => {
  afterEach(() => jest.clearAllMocks());

  it('rolls back the user message when sendMessage 2xx returns delivered=false', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 200,
      body: { delivered: false },
    });

    await runJob(createAudioJob(), mocks);

    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalledWith(
      'audio-entity-1',
    );
  });

  it('throws "sendMessage 4XX: NNN" on a 4XX outbound response', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 422,
      body: { delivered: false, error_code: 131000 },
    });
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      'sendMessage 4XX: 422',
    );
    expect(mocks.mediaMetaDataService.markRolledBack).not.toHaveBeenCalled();
  });

  it('throws "sendMessage 5XX" on a 5XX (non-final attempt)', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 503,
      body: { delivered: false },
    });
    await expect(
      runJob(createAudioJob({ attemptsMade: 0 }), mocks),
    ).rejects.toThrow('sendMessage 5XX: 503');
  });

  it('throws "sendMessage 5XX" on a 5XX (final attempt)', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 502,
      body: { delivered: false },
    });
    // attemptsMade=2 + attempts=3 → 2+1>=3 → final
    await expect(
      runJob(createAudioJob({ attemptsMade: 2 }), mocks),
    ).rejects.toThrow('sendMessage 5XX: 502');
  });

  it('starts a fresh lesson when the first processAnswer returns isComplete=true', async () => {
    const mocks = makeMocks({ isComplete: true });
    await runJob(createAudioJob(), mocks);

    // First call has transcripts, second is the fresh start (no transcripts)
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledTimes(2);
    const firstCallArgs =
      mocks.literacyLessonService.processAnswer.mock.calls[0][0];
    const secondCallArgs =
      mocks.literacyLessonService.processAnswer.mock.calls[1][0];
    expect(firstCallArgs.transcripts).toBeDefined();
    expect(secondCallArgs.transcripts).toBeUndefined();
  });

  it('throws "No transcripts" when findTranscripts returns []', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.findTranscripts.mockResolvedValue([]);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      'No transcripts',
    );
  });
});

describe('processWabotInboundJob — active-minute milestones', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  const MIN = 60_000;

  // stids passed to findMediaByStateTransitionId, in call order.
  function calledStids(mocks: ReturnType<typeof makeMocks>): string[] {
    return mocks.mediaMetaDataService.findMediaByStateTransitionId.mock.calls.map(
      (c: any[]) => c[0],
    );
  }

  it('does not prepend a milestone stid when no threshold is crossed', async () => {
    const mocks = makeMocks({
      activeTime: { withLatestTurn: 4 * MIN, withoutLatestTurn: 3 * MIN },
    });
    await runJob(createAudioJob(), mocks);

    const stids = calledStids(mocks);
    expect(stids).toEqual(['sid-1']);
  });

  it('prepends the 5-minute stid when the latest turn crosses 5 minutes', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 5 * MIN + 1_000,
        withoutLatestTurn: 5 * MIN - 1_000,
      },
    });
    await runJob(createAudioJob(), mocks);

    const stids = calledStids(mocks);
    expect(stids[0]).toBe('threshold-reached-5-active-minutes-today');
    expect(stids).toContain('sid-1');
  });

  it('fires when withLatestTurn lands EXACTLY on the threshold (>= not >)', async () => {
    const mocks = makeMocks({
      activeTime: { withLatestTurn: 5 * MIN, withoutLatestTurn: 5 * MIN - 1 },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)[0]).toBe(
      'threshold-reached-5-active-minutes-today',
    );
  });

  it('does NOT re-fire on the next turn when withoutLatestTurn EXACTLY equals the threshold (< not <=)', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 5 * MIN + 30_000,
        withoutLatestTurn: 5 * MIN,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['sid-1']);
  });

  it('emits the matching stid for a mid-list threshold (10 minutes)', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 10 * MIN + 500,
        withoutLatestTurn: 10 * MIN - 500,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)[0]).toBe(
      'threshold-reached-10-active-minutes-today',
    );
  });

  it('emits the matching stid for the highest threshold (60 minutes)', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 60 * MIN + 500,
        withoutLatestTurn: 60 * MIN - 500,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)[0]).toBe(
      'threshold-reached-60-active-minutes-today',
    );
  });

  it('emits at most ONE milestone even if the values straddle several thresholds (break after first match)', async () => {
    // Cannot happen in production (a turn adds <60s of active time) but the
    // loop must still be safe: only the lowest crossed threshold fires.
    const mocks = makeMocks({
      activeTime: { withLatestTurn: 21 * MIN, withoutLatestTurn: 1 * MIN },
    });
    await runJob(createAudioJob(), mocks);

    const stids = calledStids(mocks);
    expect(stids[0]).toBe('threshold-reached-5-active-minutes-today');
    expect(stids).toEqual([
      'threshold-reached-5-active-minutes-today',
      'sid-1',
    ]);
  });

  it('calls getTodayActiveTime exactly once with the resolved user id', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);

    expect(mocks.userActivityService.getTodayActiveTime).toHaveBeenCalledTimes(
      1,
    );
    expect(mocks.userActivityService.getTodayActiveTime).toHaveBeenCalledWith(
      'user-1',
    );
  });
});

describe('processWabotInboundJob — day-streak milestones', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  const MIN = 60_000;
  // The turn that lifts today over the 5-minute streak minimum.
  const TIPPING = {
    withLatestTurn: 5 * MIN + 1_000,
    withoutLatestTurn: 5 * MIN - 1_000,
  };

  function calledStids(mocks: ReturnType<typeof makeMocks>): string[] {
    return mocks.mediaMetaDataService.findMediaByStateTransitionId.mock.calls.map(
      (c: any[]) => c[0],
    );
  }

  it('emits {N}-day-streak after the daily stid on the tipping turn (1 prior day → 2)', async () => {
    const mocks = makeMocks({
      activeTime: { ...TIPPING, priorStreakDays: 1 },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual([
      'threshold-reached-5-active-minutes-today',
      '2-day-streak',
      'sid-1',
    ]);
  });

  it('emits no streak stid on day one (no prior qualifying day)', async () => {
    const mocks = makeMocks({
      activeTime: { ...TIPPING, priorStreakDays: 0 },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual([
      'threshold-reached-5-active-minutes-today',
      'sid-1',
    ]);
  });

  it('emits the top streak of 100 days (99 prior days)', async () => {
    const mocks = makeMocks({
      activeTime: { ...TIPPING, priorStreakDays: 99 },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)[1]).toBe('100-day-streak');
  });

  it('is silent for streaks longer than 100 days', async () => {
    const mocks = makeMocks({
      activeTime: { ...TIPPING, priorStreakDays: 100 },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual([
      'threshold-reached-5-active-minutes-today',
      'sid-1',
    ]);
  });

  it('fires when today lands EXACTLY on 5 minutes (>= not >)', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 5 * MIN,
        withoutLatestTurn: 5 * MIN - 1,
        priorStreakDays: 4,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toContain('5-day-streak');
  });

  it('does NOT fire before today reaches 5 minutes', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 4 * MIN,
        withoutLatestTurn: 3 * MIN,
        priorStreakDays: 4,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['sid-1']);
  });

  it('does NOT re-fire on later turns the same day (withoutLatestTurn already at 5 minutes)', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 5 * MIN + 30_000,
        withoutLatestTurn: 5 * MIN,
        priorStreakDays: 4,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['sid-1']);
  });

  it('does NOT fire on a later daily threshold (10 minutes)', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 10 * MIN + 500,
        withoutLatestTurn: 10 * MIN - 500,
        priorStreakDays: 4,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual([
      'threshold-reached-10-active-minutes-today',
      'sid-1',
    ]);
  });
});

describe('processWabotInboundJob — total active-hour milestones', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  const MIN = 60_000;
  const HOUR = 60 * MIN;

  function calledStids(mocks: ReturnType<typeof makeMocks>): string[] {
    return mocks.mediaMetaDataService.findMediaByStateTransitionId.mock.calls.map(
      (c: any[]) => c[0],
    );
  }

  it.each([1, 2, 5, 10, 20, 50, 100])(
    'emits %i-active-hours-total when the latest turn crosses that many hours',
    async (hours) => {
      const mocks = makeMocks({
        activeTime: {
          totalWithLatestTurn: hours * HOUR + 500,
          totalWithoutLatestTurn: hours * HOUR - 500,
        },
      });
      await runJob(createAudioJob(), mocks);

      expect(calledStids(mocks)).toEqual([
        `${hours}-active-hours-total`,
        'sid-1',
      ]);
    },
  );

  it('emits nothing between thresholds (3 hours)', async () => {
    const mocks = makeMocks({
      activeTime: {
        totalWithLatestTurn: 3 * HOUR + 500,
        totalWithoutLatestTurn: 3 * HOUR - 500,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['sid-1']);
  });

  it('fires when the total lands EXACTLY on the threshold (>= not >)', async () => {
    const mocks = makeMocks({
      activeTime: {
        totalWithLatestTurn: HOUR,
        totalWithoutLatestTurn: HOUR - 1,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)[0]).toBe('1-active-hours-total');
  });

  it('does NOT re-fire on the next turn when the total without the latest turn EXACTLY equals the threshold (< not <=)', async () => {
    const mocks = makeMocks({
      activeTime: {
        totalWithLatestTurn: HOUR + 30_000,
        totalWithoutLatestTurn: HOUR,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['sid-1']);
  });

  it('emits at most ONE hour milestone even if the values straddle several', async () => {
    const mocks = makeMocks({
      activeTime: {
        totalWithLatestTurn: 6 * HOUR,
        totalWithoutLatestTurn: 30 * MIN,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['1-active-hours-total', 'sid-1']);
  });

  it('is independent of the daily thresholds — fires on a day under 5 minutes', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 2 * MIN,
        withoutLatestTurn: 1 * MIN,
        totalWithLatestTurn: 2 * HOUR + 500,
        totalWithoutLatestTurn: 2 * HOUR - 500,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual(['2-active-hours-total', 'sid-1']);
  });

  it('orders the milestones daily → streak → total, ahead of the lesson stids', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 5 * MIN + 1_000,
        withoutLatestTurn: 5 * MIN - 1_000,
        priorStreakDays: 6,
        totalWithLatestTurn: 10 * HOUR + 1_000,
        totalWithoutLatestTurn: 10 * HOUR - 1_000,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual([
      'threshold-reached-5-active-minutes-today',
      '7-day-streak',
      '10-active-hours-total',
      'sid-1',
    ]);
  });

  it('puts the total stid straight after the daily stid on a turn with no streak stid', async () => {
    const mocks = makeMocks({
      activeTime: {
        withLatestTurn: 10 * MIN + 500,
        withoutLatestTurn: 10 * MIN - 500,
        priorStreakDays: 6,
        totalWithLatestTurn: HOUR + 500,
        totalWithoutLatestTurn: HOUR - 500,
      },
    });
    await runJob(createAudioJob(), mocks);

    expect(calledStids(mocks)).toEqual([
      'threshold-reached-10-active-minutes-today',
      '1-active-hours-total',
      'sid-1',
    ]);
  });
});

// ─── mutation hardening ──────────────────────────────────────────────────────
// Tightens assertions so Stryker mutants in this processor are killed:
//   - exact `toHaveBeenCalledWith` args (kills ObjectLiteral `{}` mutants)
//   - span.setAttribute key/value + path/outcome (kills string + boolean mutants)
//   - timestamp ms/sec and 20s-staleness boundaries (kills equality mutants)
//   - referrer-from-text regex / self-exclusion / first-match (kills regex +
//     conditional mutants)
//   - logged messages (kills the log-template StringLiteral mutants)
import { Logger } from '@nestjs/common';

describe('processWabotInboundJob — exact downstream call args (audio reply)', () => {
  afterEach(() => jest.clearAllMocks());

  it('passes the exact wa_media_url + resolved user + span carrier to createWhatsappAudioMedia', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalledWith({
      wa_media_url: 'https://example.com/audio',
      user: { id: 'user-1', external_id: '+910000000001' },
      otel_carrier: { from: 'span' },
    });
  });

  it('re-arms hail-mary with the exact user + audio-entity id + span carrier', async () => {
    const { rearmHailMary } = jest.requireMock(
      '../../../notifier/hail-mary.processor',
    );
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(rearmHailMary).toHaveBeenCalledWith({
      user_id: 'user-1',
      user_external_id: '+910000000001',
      user_message_id: 'audio-entity-1',
      otel_carrier: { from: 'span' },
    });
  });

  it('calls processAnswer with the resolved user, the transcripts, and the audio-entity id', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledWith({
      user: { id: 'user-1', external_id: '+910000000001' },
      transcripts: [{ text: 'ओम' }],
      user_message_id: 'audio-entity-1',
      // this fixture's audio entity carries no duration_ms → no speed gate
      audio_duration_ms: null,
    });
  });

  it('finds transcripts for the exact audio entity', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(mocks.mediaMetaDataService.findTranscripts).toHaveBeenCalledWith({
      media_metadata: { id: 'audio-entity-1' },
    });
  });

  it('sends the outbound message with exact external_id, wamid, and the ctx carrier', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    const arg = mocks.wabotOutbound.sendMessage.mock.calls[0][0];
    expect(arg.user_external_id).toBe('+910000000001');
    expect(arg.wamid).toBe('wamid-test-1');
    expect(arg.otel_carrier).toEqual({ from: 'ctx' });
    expect(Array.isArray(arg.media)).toBe(true);
  });

  it('resolves the user by external_id (exact lookup args)', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(mocks.userService.find).toHaveBeenCalledWith({
      external_id: '+910000000001',
    });
  });
});

describe('processWabotInboundJob — span attributes', () => {
  afterEach(() => jest.clearAllMocks());

  it('tags wamid, message type, consecutive=false, and pp.path/pp.outcome on the audio path', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    const calls = mockSpanSetAttribute.mock.calls;
    expect(calls).toContainEqual([
      'wabot.wamid',
      expect.stringMatching(/^m_[0-9a-f]{10}$/),
    ]);
    expect(calls).toContainEqual(['wabot.message.type', 'audio']);
    expect(calls).toContainEqual(['wabot.consecutive', false]);
    expect(calls).toContainEqual(['pp.path', 'audio-reply']);
    expect(calls).toContainEqual(['pp.outcome', 'success']);
  });

  it('records consecutive=true when the message is flagged consecutive', async () => {
    const mocks = makeMocks();
    const job = createAudioJob();
    (job.data as { consecutive?: boolean }).consecutive = true;
    await runJob(job, mocks);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'wabot.consecutive',
      true,
    ]);
    // consecutive short-circuits → skipped outcome, consecutive-skip path.
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.path',
      'consecutive-skip',
    ]);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.outcome',
      'skipped',
    ]);
  });

  it('tags pp.path=system + pp.outcome=success on a phone-change message', async () => {
    const mocks = makeMocks();
    mocks.userService.update.mockResolvedValue({
      id: 'u1',
      external_id: '+910000000002',
    });
    await runJob(makeSystemJob(), mocks);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.path',
      'system',
    ]);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.outcome',
      'success',
    ]);
  });

  it('tags pp.outcome=error when the job throws (no-transcripts path)', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.findTranscripts.mockResolvedValue([]);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow();
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.outcome',
      'error',
    ]);
    // path was set to 'audio-reply' before the throw.
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.path',
      'audio-reply',
    ]);
  });

  it('tags pp.path=stale-skip + pp.outcome=skipped for an old message', async () => {
    const mocks = makeMocks();
    const job = createAudioJob();
    job.data.message.timestamp = String(Math.floor(Date.now() / 1000) - 60);
    await runJob(job, mocks);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.path',
      'stale-skip',
    ]);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.outcome',
      'skipped',
    ]);
  });

  it('tags pp.path=non-audio-redirect on a fresh-but-existing-user text message', async () => {
    const mocks = makeMocks();
    // existing user (find returns user), text type → audio-only redirect.
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue({
      video: { wa_media_url: 'https://wa/audio-only.mp4', media_details: null },
    });
    await runJob(makeTextJob('hello'), mocks);
    expect(mockSpanSetAttribute.mock.calls).toContainEqual([
      'pp.path',
      'non-audio-redirect',
    ]);
  });
});

describe('processWabotInboundJob — timestamp boundaries', () => {
  afterEach(() => jest.clearAllMocks());

  function audioJobAtTimestamp(ts: string): Job<MessageJobDto> {
    const job = createAudioJob();
    job.data.message.timestamp = ts;
    return job;
  }

  it('treats a 10-digit (seconds) timestamp of "now" as fresh (× 1000)', async () => {
    const mocks = makeMocks();
    const nowSec = Math.floor(Date.now() / 1000); // ≤ 9_999_999_999 → seconds
    await runJob(audioJobAtTimestamp(String(nowSec)), mocks);
    // Fresh → proceeds to process (not stale-skip).
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
  });

  it('treats a 13-digit (millisecond) timestamp of "now" as already-ms (no × 1000)', async () => {
    const mocks = makeMocks();
    const nowMs = Date.now(); // > 9_999_999_999 → already ms
    await runJob(audioJobAtTimestamp(String(nowMs)), mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
  });

  it('a seconds timestamp 25s in the past is stale (kills the >20000 / >=20000 boundary)', async () => {
    const mocks = makeMocks();
    const ts = String(Math.floor(Date.now() / 1000) - 25);
    await runJob(audioJobAtTimestamp(ts), mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).not.toHaveBeenCalled();
  });

  it('a seconds timestamp ~5s in the past is fresh (well under 20s)', async () => {
    const mocks = makeMocks();
    const ts = String(Math.floor(Date.now() / 1000) - 5);
    await runJob(audioJobAtTimestamp(ts), mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
  });
});

describe('processWabotInboundJob — referrer extraction (new user, from text)', () => {
  afterEach(() => jest.clearAllMocks());

  function newUserText(body: string) {
    const mocks = makeMocks();
    // 1st find = self (miss), 2nd find = referrer lookup.
    mocks.userService.find.mockReset();
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    );
    return { mocks, job: makeTextJob(body) };
  }

  it('extracts a 10-digit referrer number from the text and looks it up', async () => {
    const { mocks, job } = newUserText('मेरा रेफरल 9876543210 है');
    mocks.userService.find
      .mockResolvedValueOnce(null) // self
      .mockResolvedValueOnce({ id: 'ref-1', external_id: '+919876543210' }); // referrer
    await runJob(job, mocks);
    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: '+919876543210',
    });
  });

  it('does NOT treat a short (<7 digit) number as a referrer (kills the \\d{7,} regex mutant)', async () => {
    const { mocks, job } = newUserText('code 123456'); // only 6 digits
    mocks.userService.find.mockResolvedValue(null);
    await runJob(job, mocks);
    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: undefined,
    });
  });

  it("excludes the sender's own number from being used as a referrer", async () => {
    // The sender is +910000000001 → digits 910000000001 in the text must be
    // rejected by the `format(E.164) !== from` self-exclusion guard.
    const { mocks, job } = newUserText('this is my own number 910000000001');
    mocks.userService.find.mockResolvedValue(null);
    await runJob(job, mocks);
    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: undefined,
    });
  });

  it('falls back to no referrer when the parsed referrer is not in the DB', async () => {
    const { mocks, job } = newUserText('ref 9876543210');
    mocks.userService.find
      .mockResolvedValueOnce(null) // self
      .mockResolvedValueOnce(null); // referrer not found
    await runJob(job, mocks);
    expect(mocks.userService.create).toHaveBeenCalledWith({
      external_id: '+910000000001',
      referrer_external_id: undefined,
    });
  });
});

describe('processWabotInboundJob — logged messages', () => {
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllMocks();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  function loggedMessages(spy: jest.SpyInstance): string {
    return spy.mock.calls.map((c) => String(c[0])).join('\n');
  }

  it('logs the phone-change with both hashed numbers', async () => {
    const mocks = makeMocks();
    mocks.userService.update.mockResolvedValue({
      id: 'u1',
      external_id: '+910000000002',
    });
    await runJob(makeSystemJob(), mocks);
    expect(loggedMessages(logSpy)).toMatch(/Updated user phone/);
  });

  it('logs an error when the phone-change user is not found', async () => {
    const mocks = makeMocks();
    mocks.userService.update.mockResolvedValue(null);
    await expect(runJob(makeSystemJob(), mocks)).rejects.toThrow();
    expect(loggedMessages(errorSpy)).toMatch(/user not found for old phone/i);
  });

  it('logs the consecutive-skip message', async () => {
    const mocks = makeMocks();
    await runJob(makeTextJob('hi', { consecutive: true }), mocks);
    expect(loggedMessages(logSpy)).toMatch(/Ignoring consecutive message/);
  });

  it('logs the stale-skip message for an old message', async () => {
    const mocks = makeMocks();
    const job = createAudioJob();
    job.data.message.timestamp = String(Math.floor(Date.now() / 1000) - 60);
    await runJob(job, mocks);
    expect(loggedMessages(warnSpy)).toMatch(/older than 20s/);
  });

  it('logs an error and throws when the audio-only redirect media is missing', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    ); // no .video
    await expect(runJob(makeTextJob('hello'), mocks)).rejects.toThrow(
      /audio-only redirect media missing/,
    );
    expect(loggedMessages(errorSpy)).toMatch(/Missing media for/);
  });

  it('logs "No transcripts found" before throwing', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.findTranscripts.mockResolvedValue([]);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow();
    expect(loggedMessages(errorSpy)).toMatch(/No transcripts found/);
  });

  it('logs delivery success for the audio reply', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(loggedMessages(logSpy)).toMatch(/Message delivered/);
  });
});

describe('processWabotInboundJob — outbound delivery branches (audio reply)', () => {
  afterEach(() => jest.clearAllMocks());

  it('rolls back the user message when the send is accepted but not delivered', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 200,
      body: { delivered: false },
    });
    await runJob(createAudioJob(), mocks);
    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalledWith(
      'audio-entity-1',
    );
  });

  it('does NOT roll back when delivered=true', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    expect(mocks.mediaMetaDataService.markRolledBack).not.toHaveBeenCalled();
  });

  it('throws on a 4XX send response (kills the 400-range conditional)', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 422,
      body: { delivered: false },
    });
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      /sendMessage 4XX: 422/,
    );
    expect(mocks.mediaMetaDataService.markRolledBack).not.toHaveBeenCalled();
  });

  it('throws on a 5XX send response (final attempt)', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 503,
      body: { delivered: false },
    });
    await expect(
      runJob(createAudioJob({ attemptsMade: 2 }), mocks),
    ).rejects.toThrow(/sendMessage 5XX: 503/);
  });
});

// ─── mutation hardening, batch 2 ─────────────────────────────────────────────

describe('processWabotInboundJob — span/start identifiers', () => {
  afterEach(() => jest.clearAllMocks());

  it('starts the child span named "wabot-inbound-processor" with the incoming carrier', async () => {
    const { startChildSpanWithContext } =
      jest.requireMock('../../../otel/otel');
    const mocks = makeMocks();
    const job = createAudioJob();
    (job.data as { otel: { carrier: unknown } }).otel = {
      carrier: { traceparent: 'tp-in' },
    };
    await runJob(job, mocks);
    expect(startChildSpanWithContext).toHaveBeenCalledWith(
      'wabot-inbound-processor',
      { traceparent: 'tp-in' },
    );
  });

  it('tags the hashed external_id under the wabot.user.external_id_hash key', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    const keys = mockSpanSetAttribute.mock.calls.map((c) => c[0]);
    expect(keys).toContain('wabot.user.external_id_hash');
  });
});

describe('processWabotInboundJob — send-status boundaries (audio reply)', () => {
  afterEach(() => jest.clearAllMocks());

  function sendStatus(status: number, delivered = false) {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status,
      body: { delivered },
    });
    return mocks;
  }

  it('200 delivered → success, no rollback', async () => {
    const mocks = sendStatus(200, true);
    await runJob(createAudioJob(), mocks);
    expect(mocks.mediaMetaDataService.markRolledBack).not.toHaveBeenCalled();
  });

  it('299 delivered=false → treated as 2xx → rolls back (kills the <300 → <=300 boundary)', async () => {
    const mocks = sendStatus(299, false);
    await runJob(createAudioJob(), mocks);
    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalledWith(
      'audio-entity-1',
    );
  });

  it('300 → NOT 2xx → falls through to the 5XX throw (kills <300 → <=300)', async () => {
    const mocks = sendStatus(300, true);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      /sendMessage 5XX: 300/,
    );
    expect(mocks.mediaMetaDataService.markRolledBack).not.toHaveBeenCalled();
  });

  it('400 → 4XX throw (lower boundary of the 400-range)', async () => {
    const mocks = sendStatus(400);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      /sendMessage 4XX: 400/,
    );
  });

  it('499 → 4XX throw (upper boundary of the 400-range)', async () => {
    const mocks = sendStatus(499);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      /sendMessage 4XX: 499/,
    );
  });

  it('500 → 5XX throw (kills the <500 upper-bound of the 4XX range)', async () => {
    const mocks = sendStatus(500);
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      /sendMessage 5XX: 500/,
    );
  });

  it('5XX on a non-final attempt still throws (warn branch)', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const mocks = sendStatus(503);
    await expect(
      runJob(createAudioJob({ attemptsMade: 0 }), mocks),
    ).rejects.toThrow(/sendMessage 5XX: 503/);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /sendMessage 5XX \(attempt 1\)/,
    );
    warnSpy.mockRestore();
  });
});

describe('processWabotInboundJob — exact boundary timestamps', () => {
  afterEach(() => jest.clearAllMocks());

  it('timestamp exactly 9_999_999_999 is treated as SECONDS (× 1000 → future → fresh)', async () => {
    // 9_999_999_999 is the inclusive boundary: <= keeps it in the seconds
    // branch (×1000 → year 2286 → not stale). The `<` mutant would treat it
    // as ms (no ×1000 → ancient → stale-skip).
    const mocks = makeMocks();
    const job = createAudioJob();
    job.data.message.timestamp = '9999999999';
    await runJob(job, mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
  });

  it('a message exactly 20_000 ms old is NOT stale (kills the >20000 → >=20000 boundary)', async () => {
    const mocks = makeMocks();
    const T = 1_900_000_000_000; // fixed "now" in ms
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(T);
    const job = createAudioJob();
    // 13-digit ms timestamp exactly 20s before "now": Date.now()-tsMs === 20000.
    job.data.message.timestamp = String(T - 20_000);
    await runJob(job, mocks);
    // `> 20000` is false at exactly 20000 → message processed (not skipped).
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it('a message 20_001 ms old IS stale', async () => {
    const mocks = makeMocks();
    const T = 1_900_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(T);
    const job = createAudioJob();
    job.data.message.timestamp = String(T - 20_001);
    await runJob(job, mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });
});

describe('processWabotInboundJob — complete-restart second lesson', () => {
  afterEach(() => jest.clearAllMocks());

  it('on isComplete, calls processAnswer a second time with the same user + message but no transcripts', async () => {
    const mocks = makeMocks({ isComplete: true });
    await runJob(createAudioJob(), mocks);
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledTimes(2);
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenNthCalledWith(
      2,
      {
        user: { id: 'user-1', external_id: '+910000000001' },
        user_message_id: 'audio-entity-1',
      },
    );
  });
});

describe('processWabotInboundJob — new-user exact downstream args', () => {
  afterEach(() => jest.clearAllMocks());

  function newUserAudio() {
    const mocks = makeMocks();
    mocks.userService.find.mockReset();
    mocks.userService.find.mockResolvedValue(null); // brand-new user
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );
    return mocks;
  }

  it('saves a new TEXT user message with the exact body + resolved user', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockReset();
    mocks.userService.find.mockResolvedValue(null);
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    );
    await runJob(makeTextJob('नमस्ते'), mocks);
    expect(mocks.mediaMetaDataService.createTextMedia).toHaveBeenCalledWith({
      text: 'नमस्ते',
      user: { id: 'u-new', external_id: '+910000000001' },
    });
  });

  it('saves a new AUDIO user message + re-arms hail-mary with the span carrier', async () => {
    const { rearmHailMary } = jest.requireMock(
      '../../../notifier/hail-mary.processor',
    );
    const mocks = newUserAudio();
    mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
      id: 'audio-new',
    });
    await runJob(createAudioJob(), mocks);
    expect(
      mocks.mediaMetaDataService.createWhatsappAudioMedia,
    ).toHaveBeenCalledWith({
      wa_media_url: 'https://example.com/audio',
      user: { id: 'u-new', external_id: '+910000000001' },
      otel_carrier: { from: 'span' },
    });
    expect(rearmHailMary).toHaveBeenCalledWith({
      user_id: 'u-new',
      user_external_id: '+910000000001',
      user_message_id: 'audio-new',
      otel_carrier: { from: 'span' },
    });
  });

  it("starts the new user's onboarding with their user_message_id (no first lesson)", async () => {
    const mocks = newUserAudio();
    mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
      id: 'audio-new',
    });
    await runJob(createAudioJob(), mocks);
    expect(mocks.onboardingService.handleTurn).toHaveBeenCalledWith({
      user: { id: 'u-new', external_id: '+910000000001' },
      user_message_id: 'audio-new',
    });
    expect(mocks.literacyLessonService.processAnswer).not.toHaveBeenCalled();
  });

  it('appends handleTurn texts after the stid media in the welcome bundle', async () => {
    const mocks = newUserAudio();
    mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
      id: 'audio-new',
    });
    mocks.onboardingService.handleTurn.mockResolvedValue({
      stateTransitionIds: ['onboarding-ask-guardian'],
      texts: ['extra'],
    });
    await runJob(createAudioJob(), mocks);
    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media;
    expect(media[media.length - 1]).toEqual({ type: 'text', body: 'extra' });
  });

  it('sends the onboarding bundle with the ctx carrier', async () => {
    const mocks = newUserAudio();
    mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
      id: 'audio-new',
    });
    await runJob(createAudioJob(), mocks);
    const arg = mocks.wabotOutbound.sendMessage.mock.calls[0][0];
    expect(arg.user_external_id).toBe('+910000000001');
    expect(arg.otel_carrier).toEqual({ from: 'ctx' });
  });
});

describe('processWabotInboundJob — failure tolerance (no-coverage catch blocks)', () => {
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllMocks();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });
  const warned = () => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

  function newUser() {
    const mocks = makeMocks();
    mocks.userService.find.mockReset();
    mocks.userService.find.mockResolvedValue(null);
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );
    return mocks;
  }

  it('tolerates rearmHailMary throwing for a NEW audio user (logs, still sends onboarding)', async () => {
    const { rearmHailMary } = jest.requireMock(
      '../../../notifier/hail-mary.processor',
    );
    rearmHailMary.mockRejectedValueOnce(new Error('queue down'));
    const mocks = newUser();
    mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
      id: 'audio-new',
    });
    await runJob(createAudioJob(), mocks);
    expect(warned()).toMatch(/rearmHailMary failed for new user/);
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled(); // still onboards
  });

  it('tolerates the welcome-media lookup throwing (logs, continues onboarding)', async () => {
    const mocks = newUser();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    // First findMediaByStateTransitionId call (welcome) throws; later calls ok.
    mocks.mediaMetaDataService.findMediaByStateTransitionId
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue(PROMPT_TEXT_MEDIA);
    await runJob(makeTextJob('hi'), mocks);
    expect(warned()).toMatch(/Failed to fetch welcome media/);
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
  });

  it('tolerates the onboarding start throwing (logs, still sends the welcome)', async () => {
    const mocks = newUser();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    mocks.onboardingService.handleTurn.mockRejectedValue(
      new Error('onboarding boom'),
    );
    await runJob(makeTextJob('hi'), mocks);
    expect(warned()).toMatch(/Failed to start onboarding for new user/);
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
  });

  it('tolerates the onboarding send throwing (logs, does not fail the job)', async () => {
    const mocks = newUser();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    mocks.wabotOutbound.sendMessage.mockRejectedValue(new Error('wabot down'));
    await expect(runJob(makeTextJob('hi'), mocks)).resolves.toBeUndefined();
    expect(warned()).toMatch(/Failed to send new-user onboarding/);
  });

  it('skips the onboarding start when no user_message_id was produced (unsupported type)', async () => {
    const mocks = newUser();
    // Video type for a new user → no text/audio entity → userMessageId undefined.
    await runJob(makeVideoJob(), mocks);
    expect(warned()).toMatch(/New-user onboarding start skipped/);
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /sent unsupported type/,
    );
  });

  it('logs and falls back when a referrer is parsed but not found in the DB', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockReset();
    mocks.userService.find
      .mockResolvedValueOnce(null) // self
      .mockResolvedValueOnce(null); // referrer not found
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );
    await runJob(makeTextJob('ref 9876543210'), mocks);
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /Referrer .* not found/,
    );
  });

  it('on user-create failure: sends the fallback video and logs, then rethrows', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockReset();
    mocks.userService.find.mockResolvedValue(null);
    mocks.userService.create.mockRejectedValue(new Error('dup key'));
    await expect(runJob(makeTextJob('hi'), mocks)).rejects.toThrow('dup key');
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /Failed to create user/,
    );
    // Fallback video send attempted.
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
  });
});

describe('processWabotInboundJob — new-user send label', () => {
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllMocks();
    errorSpy.mockRestore();
  });

  it('logs a 4XX from the new-user onboarding send under the new-user-onboarding label', async () => {
    const mocks = makeMocks();
    mocks.userService.find.mockReset();
    mocks.userService.find.mockResolvedValue(null);
    mocks.userService.create.mockResolvedValue({
      id: 'u-new',
      external_id: '+910000000001',
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({ id: 't1' });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      PROMPT_TEXT_MEDIA,
    );
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 422,
      body: {},
    });
    await runJob(makeTextJob('hi'), mocks);
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /new-user-onboarding sendMessage 4XX: 422/,
    );
  });
});

describe('processWabotInboundJob — sentence text rendering', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('appends the runtime-generated sentence as a trailing text message', async () => {
    const mocks = makeMocks();
    mocks.literacyLessonService.processAnswer.mockResolvedValue({
      stateTransitionIds: ['sentence-start-sentence-initial'],
      isComplete: false,
      sentenceText: 'नल घर कमल',
    });
    await runJob(createAudioJob(), mocks);
    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media;
    expect(media[media.length - 1]).toEqual({
      type: 'text',
      body: 'नल घर कमल',
    });
  });

  it('uses the fresh lesson’s sentenceText when the first lesson completes', async () => {
    const mocks = makeMocks();
    mocks.literacyLessonService.processAnswer
      .mockResolvedValueOnce({
        stateTransitionIds: ['कमल-word-complete-correct-first'],
        isComplete: true,
      })
      .mockResolvedValueOnce({
        stateTransitionIds: ['sentence-start-sentence-initial'],
        isComplete: false,
        sentenceText: 'अब सूरज',
      });
    await runJob(createAudioJob(), mocks);
    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media;
    expect(media[media.length - 1]).toEqual({
      type: 'text',
      body: 'अब सूरज',
    });
  });

  it('appends no text message when no sentence is in play', async () => {
    const mocks = makeMocks();
    await runJob(createAudioJob(), mocks);
    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media;
    expect(
      media.filter((m: { type: string }) => m.type === 'text'),
    ).toHaveLength(0);
  });
});

describe('processWabotInboundJob — outbound_messages audit recording', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('records entity-backed items with trigger inbound-reply after a 2xx send', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue({
      audio: { id: 'media-a', wa_media_url: 'https://a', media_details: null },
    });
    await runJob(createAudioJob(), mocks);
    expect(mocks.outboundMessages.recordSent).toHaveBeenCalledWith({
      user_id: 'user-1',
      user_message_id: 'audio-entity-1',
      trigger: 'inbound-reply',
      items: [{ media_metadata_id: 'media-a', state_transition_id: 'sid-1' }],
    });
  });

  it('does NOT record when wabot rejects the send (4xx)', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 400,
      body: { delivered: false, reason: 'whatsapp-error' },
    });
    await expect(runJob(createAudioJob(), mocks)).rejects.toThrow(
      'sendMessage 4XX',
    );
    expect(mocks.outboundMessages.recordSent).not.toHaveBeenCalled();
  });

  it('records BEFORE the rolled-back branch so flips can find the rows', async () => {
    const order: string[] = [];
    const mocks = makeMocks();
    mocks.outboundMessages.recordSent.mockImplementation(async () => {
      order.push('record');
    });
    mocks.mediaMetaDataService.markRolledBack.mockImplementation(async () => {
      order.push('rollback');
    });
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 200,
      body: { delivered: false, reason: 'inflight-expired' },
    });
    await runJob(createAudioJob(), mocks);
    expect(order).toEqual(['record', 'rollback']);
  });
});

// ─── comprehension flow replies (nfm_reply, 2026-07) ─────────────────────────

function createInteractiveJob(responseJson: string): Job<MessageJobDto> {
  return {
    data: {
      message: {
        from: '+910000000001',
        id: 'wamid-tap-1',
        // Flow taps are exempt from the 20s staleness guard — use an old ts
        // deliberately so a regression re-applying the guard fails here.
        timestamp: String(Math.floor(Date.now() / 1000) - 600),
        type: 'interactive',
        interactive: {
          type: 'nfm_reply',
          nfm_reply: {
            name: 'flow',
            body: 'Sent',
            response_json: responseJson,
          },
        },
      },
      otel: { carrier: {} },
    } as any,
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as any;
}

describe('processWabotInboundJob — comprehension flow replies', () => {
  it('routes the tapped answer into processAnswer and sends the reply bundle', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer
      .mockResolvedValueOnce({
        stateTransitionIds: ['opt-9-comprehension-complete'],
        isComplete: true,
      })
      .mockResolvedValueOnce({
        stateTransitionIds: ['sentence-start-sentence-initial'],
        isComplete: false,
        sentenceText: 'अब कमल',
      });

    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);

    expect(mocks.mediaMetaDataService.createTextMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'opt-9',
        media_details: { nfm_reply: true },
      }),
    );
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        user_message_id: 'tap-entity-1',
        comprehension_answer_id: 'opt-9',
      }),
    );
    // Lesson completed → next lesson chained, sentence text sent as text item.
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledTimes(2);
    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media;
    expect(media).toContainEqual({ type: 'text', body: 'अब कमल' });
    expect(mockSpanSetAttribute).toHaveBeenCalledWith(
      'pp.path',
      'comprehension-answer',
    );
    // A tap is an activity event: the usage milestones are checked once.
    expect(mocks.userActivityService.getTodayActiveTime).toHaveBeenCalledTimes(
      1,
    );
    expect(mocks.userActivityService.getTodayActiveTime).toHaveBeenCalledWith(
      'user-1',
    );
    // …and it re-arms the hail-mary timer against the tap's own row.
    const { rearmHailMary } = jest.requireMock(
      '../../../notifier/hail-mary.processor',
    );
    expect(rearmHailMary).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-1',
        user_external_id: '+910000000001',
        user_message_id: 'tap-entity-1',
      }),
    );
  });

  it('prepends the usage milestones a tap crosses (daily minutes, streak, total hours)', async () => {
    const mocks = makeMocks({
      activeTime: {
        // This tap closed a 4-minute read: 3 → 7 min today, 59 → 63 min total.
        withoutLatestTurn: 3 * 60_000,
        withLatestTurn: 7 * 60_000,
        totalWithoutLatestTurn: 59 * 60_000,
        totalWithLatestTurn: 63 * 60_000,
        priorStreakDays: 2,
      },
    });
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer
      .mockResolvedValueOnce({
        stateTransitionIds: [
          'opt-9-comprehension-complete',
          'comprehension-answer-correct',
        ],
        isComplete: true,
      })
      .mockResolvedValueOnce({
        stateTransitionIds: ['p2-passage-comprehension-initial'],
        isComplete: false,
      });

    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);

    expect(
      mocks.mediaMetaDataService.findMediaByStateTransitionId.mock.calls.map(
        (c: unknown[]) => c[0],
      ),
    ).toEqual([
      'threshold-reached-5-active-minutes-today',
      '3-day-streak',
      '1-active-hours-total',
      'opt-9-comprehension-complete',
      'comprehension-answer-correct',
      'p2-passage-comprehension-initial',
    ]);
  });

  it('tolerates rearmHailMary throwing on a tap (logs, still replies)', async () => {
    const { rearmHailMary } = jest.requireMock(
      '../../../notifier/hail-mary.processor',
    );
    rearmHailMary.mockRejectedValueOnce(new Error('queue down'));
    const mocks = makeMocks();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer.mockResolvedValue({
      stateTransitionIds: ['opt-9-comprehension-complete'],
      isComplete: false,
    });
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue({
      audio: { id: 'm-expl', wa_media_url: 'https://wa/expl.ogg' },
    });
    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('sends the outcome stid media after the explanation and before the next lesson', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer
      .mockResolvedValueOnce({
        stateTransitionIds: [
          'opt-9-comprehension-complete',
          'comprehension-answer-correct',
        ],
        isComplete: true,
      })
      .mockResolvedValueOnce({
        stateTransitionIds: ['sentence-start-sentence-initial'],
        isComplete: false,
      });
    const mediaByStid: Record<string, unknown> = {
      'opt-9-comprehension-complete': {
        audio: { id: 'm-expl', wa_media_url: 'https://wa/expl.ogg' },
      },
      'comprehension-answer-correct': {
        sticker: { id: 'm-sticker', wa_media_url: 'https://wa/star.webp' },
      },
      'sentence-start-sentence-initial': {
        audio: { id: 'm-next', wa_media_url: 'https://wa/next.ogg' },
      },
    };
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockImplementation(
      async (stid: string) => mediaByStid[stid] ?? {},
    );

    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);

    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media as {
      url: string;
    }[];
    expect(media.map((m) => m.url)).toEqual([
      'https://wa/expl.ogg',
      'https://wa/star.webp',
      'https://wa/next.ogg',
    ]);
  });

  it('skips (no send, no rows) when the lesson was not awaiting an answer', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer.mockResolvedValue({
      stateTransitionIds: [],
      isComplete: false,
      ignored: true,
    });
    const { rearmHailMary } = jest.requireMock(
      '../../../notifier/hail-mary.processor',
    );
    rearmHailMary.mockClear();
    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);
    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'skipped');
    // The tap did nothing: its anchor row is rolled back so it is neither an
    // activity event nor the user's latest message; no timer, no milestones.
    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalledWith(
      'tap-entity-1',
    );
    expect(rearmHailMary).not.toHaveBeenCalled();
    expect(mocks.userActivityService.getTodayActiveTime).not.toHaveBeenCalled();
  });

  it('an ignored tap is still skipped when rolling its row back fails', async () => {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer.mockResolvedValue({
      stateTransitionIds: [],
      isComplete: false,
      ignored: true,
    });
    mocks.mediaMetaDataService.markRolledBack.mockRejectedValueOnce(
      new Error('db down'),
    );
    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);
    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'skipped');
  });

  it.each([
    ['not json', 'garbage'],
    ['missing answer_id', '{"other":"x"}'],
    ['non-string answer_id', '{"answer_id":42}'],
    ['oversized answer_id', `{"answer_id":"${'x'.repeat(200)}"}`],
  ])('skips an unparseable nfm_reply (%s)', async (_label, responseJson) => {
    const mocks = makeMocks();
    await runJob(createInteractiveJob(responseJson), mocks);
    expect(mocks.mediaMetaDataService.createTextMedia).not.toHaveBeenCalled();
    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'skipped');
  });
});

describe('processWabotInboundJob — reading-speed stids', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  function calledStids(mocks: ReturnType<typeof makeMocks>): string[] {
    return mocks.mediaMetaDataService.findMediaByStateTransitionId.mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
  }

  // Completed level-8+ reading with two result1 stids and a fresh-lesson
  // result2 — the reading-speed stid must land exactly between them.
  function readingMocks(opts: {
    wordCount?: number;
    durationMs?: number;
  }): ReturnType<typeof makeMocks> {
    const mocks = makeMocks();
    mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
      id: 'audio-entity-1',
      media_details:
        opts.durationMs === undefined ? {} : { duration_ms: opts.durationMs },
    });
    mocks.literacyLessonService.processAnswer
      .mockReset()
      .mockResolvedValueOnce({
        stateTransitionIds: ['r1-a', 'r1-b'],
        isComplete: true,
        ...(opts.wordCount !== undefined && {
          completedReading: { wordCount: opts.wordCount, level: 9 },
        }),
      })
      .mockResolvedValueOnce({
        stateTransitionIds: ['r2-a'],
        isComplete: false,
      });
    return mocks;
  }

  it.each([
    [63, 60_000, '63-wpm-reading-speed'], // mid-range
    [200, 60_000, '200-wpm-reading-speed'], // exactly 200 stays numeric
    [201, 60_000, '200plus-wpm-reading-speed'], // just past the cap
    [1, 300_000, '0-wpm-reading-speed'], // raw 0.2 → 0 (corrupt-long signal)
    [2, 300_000, '0-wpm-reading-speed'], // raw 0.4 → 0
    [1, 120_000, '1-wpm-reading-speed'], // raw 0.5 rounds up to 1
    [1002, 300_000, '200-wpm-reading-speed'], // raw 200.4 → 200
    [1003, 300_000, '200plus-wpm-reading-speed'], // raw 200.6 → 201 → cap
  ])(
    '%d words in %d ms → %s spliced between result1 and result2 stids',
    async (wordCount, durationMs, expected) => {
      const mocks = readingMocks({ wordCount, durationMs });
      await runJob(createAudioJob(), mocks);
      expect(calledStids(mocks)).toEqual(['r1-a', 'r1-b', expected, 'r2-a']);
    },
  );

  it('level 11+ flow-mode turn: flowPassageText rides inside the passage-variant flow, no plain passage text', async () => {
    const prev = {
      flow: process.env.WHATSAPP_COMPREHENSION_FLOW_ID,
      passage: process.env.WHATSAPP_COMPREHENSION_PASSAGE_FLOW_ID,
    };
    process.env.WHATSAPP_COMPREHENSION_FLOW_ID = 'flow-123';
    process.env.WHATSAPP_COMPREHENSION_PASSAGE_FLOW_ID = 'flow-passage-9';
    try {
      const mocks = makeMocks();
      mocks.mediaMetaDataService.createWhatsappAudioMedia.mockResolvedValue({
        id: 'audio-entity-1',
        media_details: { duration_ms: 60_000 },
      });
      mocks.literacyLessonService.processAnswer
        .mockReset()
        .mockResolvedValueOnce({
          stateTransitionIds: ['p1-passage-comprehension-initial'],
          isComplete: false,
          flowPassageText: 'राम के घर एक गाय है। गाय हरी घास खाती है।',
        });
      const flowPayload = JSON.stringify({
        question_text: 'गाय क्या खाती है?',
        options: [
          { id: 'o1', text: 'घास', correct: true },
          { id: 'o2', text: 'रोटी', correct: false },
        ],
      });
      mocks.mediaMetaDataService.findMediaByStateTransitionId.mockImplementation(
        async (stid: string) =>
          stid === 'p1-passage-comprehension-initial'
            ? { flow: { id: 'f-1', text: flowPayload } }
            : {},
      );

      await runJob(createAudioJob(), mocks);

      const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0]
        .media as Array<{
        type: string;
        flow?: { flow_id: string; data: { passage_text?: string } };
      }>;
      expect(media.map((m) => m.type)).toEqual(['flow']);
      expect(media[0].flow!.flow_id).toBe('flow-passage-9');
      expect(media[0].flow!.data.passage_text).toBe(
        'राम के घर एक गाय है। गाय हरी घास खाती है।',
      );
    } finally {
      for (const [k, v] of [
        ['WHATSAPP_COMPREHENSION_FLOW_ID', prev.flow],
        ['WHATSAPP_COMPREHENSION_PASSAGE_FLOW_ID', prev.passage],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('the comprehension flow is sent after EVERY other item of the turn, including the later reading-speed video', async () => {
    const prevFlowId = process.env.WHATSAPP_COMPREHENSION_FLOW_ID;
    process.env.WHATSAPP_COMPREHENSION_FLOW_ID = 'flow-123';
    try {
      const mocks = readingMocks({ wordCount: 63, durationMs: 60_000 });
      const flowPayload = JSON.stringify({
        question_text: 'क्या?',
        options: [
          { id: 'o1', text: 'हाँ', correct: true },
          { id: 'o2', text: 'नहीं', correct: false },
        ],
      });
      mocks.mediaMetaDataService.findMediaByStateTransitionId.mockImplementation(
        async (stid: string) => {
          if (stid === 'r1-a')
            return {
              audio: {
                id: 'a-1',
                wa_media_url: 'https://wa/a1',
                media_details: null,
              },
              flow: { id: 'f-1', text: flowPayload },
            };
          if (stid === '63-wpm-reading-speed')
            return {
              video: {
                id: 'v-1',
                wa_media_url: 'https://wa/v1',
                media_details: null,
              },
              text: { id: 't-1', text: 'speed!' },
            };
          if (stid === 'r2-a') return { text: { id: 't-2', text: 'next' } };
          return {};
        },
      );

      await runJob(createAudioJob(), mocks);

      const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0]
        .media as Array<{ type: string }>;
      // Bundle order is otherwise untouched; only the flow moves to the tail.
      expect(media.map((m) => m.type)).toEqual([
        'audio',
        'video',
        'text',
        'text',
        'flow',
      ]);
    } finally {
      if (prevFlowId === undefined)
        delete process.env.WHATSAPP_COMPREHENSION_FLOW_ID;
      else process.env.WHATSAPP_COMPREHENSION_FLOW_ID = prevFlowId;
    }
  });

  it('hands the voice note length to processAnswer as audio_duration_ms (the reading-speed gate); null when the entity has none', async () => {
    const withDuration = readingMocks({ wordCount: 10, durationMs: 15_000 });
    await runJob(createAudioJob(), withDuration);
    expect(
      withDuration.literacyLessonService.processAnswer.mock.calls[0][0],
    ).toEqual(
      expect.objectContaining({
        user_message_id: 'audio-entity-1',
        audio_duration_ms: 15_000,
      }),
    );
    const without = readingMocks({ wordCount: 10 });
    await runJob(createAudioJob(), without);
    expect(
      without.literacyLessonService.processAnswer.mock.calls[0][0],
    ).toEqual(expect.objectContaining({ audio_duration_ms: null }));
  });

  it('emits no stid when duration_ms is missing on the audio entity', async () => {
    const mocks = readingMocks({ wordCount: 63 });
    await runJob(createAudioJob(), mocks);
    expect(calledStids(mocks)).toEqual(['r1-a', 'r1-b', 'r2-a']);
  });

  it('emits no stid when duration_ms is 0 (guard requires > 0)', async () => {
    const mocks = readingMocks({ wordCount: 63, durationMs: 0 });
    await runJob(createAudioJob(), mocks);
    expect(calledStids(mocks)).toEqual(['r1-a', 'r1-b', 'r2-a']);
  });

  it('emits no stid when completedReading is absent (word-band or unfinished)', async () => {
    const mocks = readingMocks({ durationMs: 60_000 });
    await runJob(createAudioJob(), mocks);
    expect(calledStids(mocks)).toEqual(['r1-a', 'r1-b', 'r2-a']);
  });
});

// ─── parent onboarding gate (2026-09) ────────────────────────────────────────

describe('processWabotInboundJob — parent onboarding gate', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllMocks();
    warnSpy.mockRestore();
  });

  function unOnboarded(opts: { attemptsMade?: number } = {}) {
    const mocks = makeMocks();
    mocks.userService.isOnboarded.mockReturnValue(false);
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue({
      video: {
        id: 'prompt-video',
        wa_media_url: 'https://wa/prompt.mp4',
        media_details: null,
      },
    });
    return { mocks, job: createAudioJob(opts) };
  }

  it('onboarded users (grandfathered / non-student role / completed — decided by userService.isOnboarded) take the lesson path', async () => {
    const mocks = makeMocks();
    mocks.userService.isOnboarded.mockReturnValue(true);
    await runJob(createAudioJob(), mocks);
    expect(mocks.userService.isOnboarded).toHaveBeenCalledWith({
      id: 'user-1',
      external_id: '+910000000001',
    });
    expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.path', 'audio-reply');
  });

  it('routes an un-onboarded audio turn to handleTurn and sends its stid media with trigger onboarding', async () => {
    const { mocks, job } = unOnboarded();
    mocks.onboardingService.handleTurn.mockResolvedValue({
      stateTransitionIds: ['onboarding-ask-consent'],
      texts: [],
    });
    await runJob(job, mocks);

    expect(mocks.onboardingService.handleTurn).toHaveBeenCalledWith({
      user: { id: 'user-1', external_id: '+910000000001' },
      transcripts: [{ text: 'ओम' }],
      user_message_id: 'audio-entity-1',
    });
    expect(mocks.literacyLessonService.processAnswer).not.toHaveBeenCalled();
    expect(
      mocks.literacyLessonService.cleanupPartialState,
    ).not.toHaveBeenCalled();
    expect(mocks.userActivityService.getTodayActiveTime).not.toHaveBeenCalled();
    expect(
      mocks.mediaMetaDataService.findMediaByStateTransitionId,
    ).toHaveBeenCalledWith('onboarding-ask-consent');
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [
          {
            type: 'video',
            url: 'https://wa/prompt.mp4',
            mime_type: undefined,
            media_metadata_id: 'prompt-video',
            state_transition_id: 'onboarding-ask-consent',
          },
        ],
      }),
    );
    expect(mocks.outboundMessages.recordSent).toHaveBeenCalledWith({
      user_id: 'user-1',
      user_message_id: 'audio-entity-1',
      trigger: 'onboarding',
      items: [
        {
          media_metadata_id: 'prompt-video',
          state_transition_id: 'onboarding-ask-consent',
        },
      ],
    });
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.path', 'onboarding');
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'success');
  });

  it('appends handleTurn texts after the stid media (done turn: referral + lesson passage)', async () => {
    const { mocks, job } = unOnboarded();
    mocks.onboardingService.handleTurn.mockResolvedValue({
      stateTransitionIds: ['onboarding-complete'],
      texts: ['referral link', 'राम घर जाता है।'],
    });
    await runJob(job, mocks);
    const media = mocks.wabotOutbound.sendMessage.mock.calls[0][0].media;
    expect(media).toEqual([
      {
        type: 'video',
        url: 'https://wa/prompt.mp4',
        mime_type: undefined,
        media_metadata_id: 'prompt-video',
        state_transition_id: 'onboarding-complete',
      },
      { type: 'text', body: 'referral link' },
      { type: 'text', body: 'राम घर जाता है।' },
    ]);
  });

  it('warns (and sends nothing for it) when an onboarding stid has no media', async () => {
    const { mocks, job } = unOnboarded();
    mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
      {},
    );
    await runJob(job, mocks);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /No media seeded for onboarding-ask-guardian/,
    );
    expect(mocks.wabotOutbound.sendMessage.mock.calls[0][0].media).toEqual([]);
  });

  it('redirects a non-audio message from an un-onboarded user to the audio-only prompt', async () => {
    const { mocks } = unOnboarded();
    await runJob(makeTextJob('haan'), mocks);
    expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    expect(mocks.mediaMetaDataService.createTextMedia).not.toHaveBeenCalled();
    expect(
      mocks.mediaMetaDataService.findMediaByStateTransitionId,
    ).toHaveBeenCalledWith('audio-only-request');
    expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [{ type: 'video', url: 'https://wa/prompt.mp4' }],
      }),
    );
    // The non-audio redirect now sits ahead of the onboarding gate
    // (2026-12 reorder), so the path label is the shared one.
    expect(mockSpanSetAttribute).toHaveBeenCalledWith(
      'pp.path',
      'non-audio-redirect',
    );
    expect(mocks.userService.isOnboarded).not.toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'success');
  });

  it('a flow tap (interactive) from an un-onboarded user takes the comprehension path, where it is ignored', async () => {
    const { mocks } = unOnboarded();
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'tap-entity-1',
    });
    mocks.literacyLessonService.processAnswer.mockResolvedValue({
      stateTransitionIds: [],
      isComplete: false,
      ignored: true,
    });
    await runJob(createInteractiveJob('{"answer_id":"opt-9"}'), mocks);
    expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    expect(mocks.userService.isOnboarded).not.toHaveBeenCalled();
    expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ comprehension_answer_id: 'opt-9' }),
    );
    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalledWith(
      'tap-entity-1',
    );
    expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith(
      'pp.path',
      'comprehension-answer',
    );
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'skipped');
  });

  it("on a BullMQ retry rolls back the previous attempt's row before handleTurn", async () => {
    const { mocks, job } = unOnboarded({ attemptsMade: 1 });
    await runJob(job, mocks);
    expect(mocks.onboardingService.rollback).toHaveBeenCalledTimes(1);
    expect(mocks.onboardingService.rollback).toHaveBeenCalledWith(
      'audio-entity-1',
    );
    expect(
      mocks.onboardingService.rollback.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.onboardingService.handleTurn.mock.invocationCallOrder[0],
    );
    expect(
      mocks.literacyLessonService.cleanupPartialState,
    ).not.toHaveBeenCalled();
  });

  it('does not roll back on the first attempt', async () => {
    const { mocks, job } = unOnboarded({ attemptsMade: 0 });
    await runJob(job, mocks);
    expect(mocks.onboardingService.rollback).not.toHaveBeenCalled();
  });

  it('on delivered:false rolls back the onboarding row beside markRolledBack', async () => {
    const { mocks, job } = unOnboarded();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 200,
      body: { delivered: false, reason: 'inflight-expired' },
    });
    await runJob(job, mocks);
    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalledWith(
      'audio-entity-1',
    );
    expect(mocks.onboardingService.rollback).toHaveBeenCalledWith(
      'audio-entity-1',
    );
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'success');
  });

  it('the lesson path never calls onboardingService.rollback on delivered:false', async () => {
    const mocks = makeMocks();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 200,
      body: { delivered: false, reason: 'inflight-expired' },
    });
    await runJob(createAudioJob(), mocks);
    expect(mocks.mediaMetaDataService.markRolledBack).toHaveBeenCalled();
    expect(mocks.onboardingService.rollback).not.toHaveBeenCalled();
  });

  it('a 5XX send fails the job without rolling back (BullMQ retry will)', async () => {
    const { mocks, job } = unOnboarded();
    mocks.wabotOutbound.sendMessage.mockResolvedValue({
      status: 503,
      body: {},
    });
    await expect(runJob(job, mocks)).rejects.toThrow('sendMessage 5XX');
    expect(mocks.onboardingService.rollback).not.toHaveBeenCalled();
  });

  it('still enforces the 20 s staleness guard before the gate', async () => {
    const { mocks } = unOnboarded();
    const stale = createAudioJob();
    stale.data.message.timestamp = String(Math.floor(Date.now() / 1000) - 60);
    await runJob(stale, mocks);
    expect(mocks.userService.isOnboarded).not.toHaveBeenCalled();
    expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.path', 'stale-skip');
  });
});

// ─── field-device trigger phrases + mute (2026-12) ───────────────────────────

describe('processWabotInboundJob — field-device triggers', () => {
  const rearmHailMary = jest.requireMock(
    '../../../notifier/hail-mary.processor',
  ).rearmHailMary as jest.Mock;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    mockGetMuteState.mockResolvedValue('none');
    mockClearMute.mockResolvedValue(true);
    mockSetMute.mockResolvedValue({
      from: 1_800_000_300_000,
      until: 1_800_002_100_000,
    });
  });
  afterEach(() => {
    jest.clearAllMocks();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  const DEVICE = {
    id: 'device-1',
    external_id: '+910000000001',
    role: 'field_device',
  };

  function fieldDevice() {
    const mocks = makeMocks();
    mocks.userService.find.mockResolvedValue(DEVICE);
    mocks.mediaMetaDataService.createTextMedia.mockResolvedValue({
      id: 'trigger-entity-1',
    });
    return mocks;
  }

  const AUDIO_ONLY_VIDEO = {
    video: {
      id: 'prompt-video',
      wa_media_url: 'https://wa/prompt.mp4',
      media_details: null,
    },
  };

  describe('gating', () => {
    it.each(['student', 'admin', 'dev', null, undefined])(
      'role %s texting a trigger phrase just gets the audio-only redirect',
      async (role) => {
        const mocks = makeMocks();
        mocks.userService.find.mockResolvedValue({ ...DEVICE, role });
        mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
          AUDIO_ONLY_VIDEO,
        );
        for (const phrase of ['level5', 'timer5']) {
          await runJob(makeTextJob(phrase), mocks);
        }
        expect(mockSetMute).not.toHaveBeenCalled();
        expect(mockGetMuteState).not.toHaveBeenCalled();
        expect(
          mocks.mediaMetaDataService.deleteUserInboundMedia,
        ).not.toHaveBeenCalled();
        expect(
          mocks.literacyLessonService.processAnswer,
        ).not.toHaveBeenCalled();
        expect(mockTriggerCounter).not.toHaveBeenCalled();
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.path',
          'non-audio-redirect',
        );
        expect(mockSpanSetAttribute).not.toHaveBeenCalledWith(
          'pp.trigger.kind',
          expect.anything(),
        );
      },
    );

    describe('staff (education_official) accounts use triggers too', () => {
      function teacher() {
        const mocks = fieldDevice();
        mocks.userService.find.mockResolvedValue({
          ...DEVICE,
          role: 'education_official',
        });
        return mocks;
      }

      it('timerN sets the mute', async () => {
        const mocks = teacher();
        await runJob(makeTextJob('timer10'), mocks);
        expect(mockSetMute).toHaveBeenCalledWith({
          userId: 'device-1',
          delayMinutes: 10,
          durationMinutes: 30,
        });
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.trigger.role',
          'education_official',
        );
        expect(mockTriggerCounter).toHaveBeenCalledWith(1, {
          kind: 'timer',
          outcome: 'ok',
        });
      });

      it('levelN wipes the account and starts a lesson at that level', async () => {
        const mocks = teacher();
        await runJob(makeTextJob('level6'), mocks);
        expect(
          mocks.mediaMetaDataService.deleteUserInboundMedia,
        ).toHaveBeenCalledWith('device-1');
        expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledWith(
          expect.objectContaining({ forced_level: 6 }),
        );
        expect(mockClearMute).toHaveBeenCalledWith('device-1');
      });

      it('while muted, a voice note gets mute-active', async () => {
        const mocks = teacher();
        mockGetMuteState.mockResolvedValue('muted');
        await runJob(createAudioJob(), mocks);
        expect(mockGetMuteState).toHaveBeenCalledWith('device-1');
        expect(
          mocks.literacyLessonService.processAnswer,
        ).not.toHaveBeenCalled();
        expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.path', 'muted');
      });

      it('a non-trigger text still gets the audio-only redirect', async () => {
        const mocks = teacher();
        mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
          AUDIO_ONLY_VIDEO,
        );
        await runJob(makeTextJob('Level5'), mocks);
        expect(mockSetMute).not.toHaveBeenCalled();
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.path',
          'non-audio-redirect',
        );
      });
    });

    it.each(['Level5', 'level 5', 'level13', 'timer7', 'hello'])(
      'a field device texting %j (not an exact trigger) gets the audio-only redirect',
      async (body) => {
        const mocks = fieldDevice();
        mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
          AUDIO_ONLY_VIDEO,
        );
        await runJob(makeTextJob(body), mocks);
        expect(mockSetMute).not.toHaveBeenCalled();
        expect(
          mocks.mediaMetaDataService.deleteUserInboundMedia,
        ).not.toHaveBeenCalled();
        expect(
          mocks.mediaMetaDataService.findMediaByStateTransitionId,
        ).toHaveBeenCalledWith('audio-only-request');
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.path',
          'non-audio-redirect',
        );
      },
    );

    it('a voice note saying a trigger phrase is an ordinary lesson answer', async () => {
      const mocks = fieldDevice();
      mocks.mediaMetaDataService.findTranscripts.mockResolvedValue([
        { text: 'level5' },
      ]);
      await runJob(createAudioJob(), mocks);
      expect(
        mocks.mediaMetaDataService.deleteUserInboundMedia,
      ).not.toHaveBeenCalled();
      expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledWith(
        expect.not.objectContaining({ forced_level: expect.anything() }),
      );
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.path',
        'audio-reply',
      );
    });

    it('a stale trigger is dropped by the 20 s guard before it is parsed', async () => {
      const mocks = fieldDevice();
      const stale = makeTextJob('level5');
      stale.data.message.timestamp = String(Math.floor(Date.now() / 1000) - 60);
      await runJob(stale, mocks);
      expect(
        mocks.mediaMetaDataService.deleteUserInboundMedia,
      ).not.toHaveBeenCalled();
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.path',
        'stale-skip',
      );
    });
  });

  describe('timerN', () => {
    it.each([5, 10, 15, 20, 30])(
      'timer%i sets a mute starting in N minutes and lasting 30',
      async (minutes) => {
        const mocks = fieldDevice();
        await runJob(makeTextJob(`timer${String(minutes)}`), mocks);
        expect(mockSetMute).toHaveBeenCalledTimes(1);
        expect(mockSetMute).toHaveBeenCalledWith({
          userId: 'device-1',
          delayMinutes: minutes,
          durationMinutes: 30,
        });
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.trigger.kind',
          'timer',
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.trigger.minutes',
          minutes,
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.path',
          'trigger-timer',
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.outcome',
          'success',
        );
        expect(mockTriggerCounter).toHaveBeenCalledWith(1, {
          kind: 'timer',
          outcome: 'ok',
        });
      },
    );

    it('with timer-set unseeded, replies with the fallback text (never silence) and records no audit row', async () => {
      const mocks = fieldDevice();
      await runJob(makeTextJob('timer10'), mocks);
      expect(
        mocks.mediaMetaDataService.findMediaByStateTransitionId,
      ).toHaveBeenCalledWith('timer-set');
      expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledTimes(1);
      expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith({
        user_external_id: '+910000000001',
        wamid: 'wamid-text-1',
        media: [
          {
            type: 'text',
            body: 'Timer set: the bot goes quiet in 10 min, for 30 min.',
          },
        ],
        otel_carrier: { from: 'ctx' },
      });
      expect(mocks.outboundMessages.recordSent).not.toHaveBeenCalled();
    });

    it('with timer-set seeded, sends that media instead and audits it as field-device-trigger', async () => {
      const mocks = fieldDevice();
      mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
        {
          audio: {
            id: 'timer-audio',
            wa_media_url: 'https://wa/timer.ogg',
            media_details: { mime_type: 'audio/ogg' },
          },
        },
      );
      await runJob(makeTextJob('timer5'), mocks);
      expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          media: [
            {
              type: 'audio',
              url: 'https://wa/timer.ogg',
              mime_type: 'audio/ogg',
              media_metadata_id: 'timer-audio',
              state_transition_id: 'timer-set',
            },
          ],
        }),
      );
      expect(mocks.outboundMessages.recordSent).toHaveBeenCalledWith({
        user_id: 'device-1',
        user_message_id: null,
        trigger: 'field-device-trigger',
        items: [
          {
            media_metadata_id: 'timer-audio',
            state_transition_id: 'timer-set',
          },
        ],
      });
    });

    it('does not store the message, start a lesson, wipe anything or read the mute', async () => {
      const mocks = fieldDevice();
      await runJob(makeTextJob('timer5'), mocks);
      expect(mocks.mediaMetaDataService.createTextMedia).not.toHaveBeenCalled();
      expect(mocks.literacyLessonService.processAnswer).not.toHaveBeenCalled();
      expect(
        mocks.mediaMetaDataService.deleteUserInboundMedia,
      ).not.toHaveBeenCalled();
      expect(mockGetMuteState).not.toHaveBeenCalled();
      expect(mockClearMute).not.toHaveBeenCalled();
    });

    it('fails the job (BullMQ retries) when the mute cannot be written — no "timer set" reply', async () => {
      const mocks = fieldDevice();
      mockSetMute.mockRejectedValue(new Error('redis down'));
      await expect(runJob(makeTextJob('timer5'), mocks)).rejects.toThrow(
        'redis down',
      );
      expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
      expect(mockTriggerCounter).toHaveBeenCalledWith(1, {
        kind: 'timer',
        outcome: 'error',
      });
      expect(mockTriggerCounter).toHaveBeenCalledTimes(1);
      expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.outcome', 'error');
    });
  });

  describe('mute check', () => {
    it.each([
      ['a voice note', () => createAudioJob(), 'wamid-test-1'],
      ['a text', () => makeTextJob('hello'), 'wamid-text-1'],
      [
        'a flow tap',
        () => createInteractiveJob('{"answer_id":"opt-9"}'),
        'wamid-tap-1',
      ],
    ])(
      'while muted, %s is answered with mute-active and otherwise dropped',
      async (_label, makeJob, wamid) => {
        const mocks = fieldDevice();
        mockGetMuteState.mockResolvedValue('muted');
        await runJob(makeJob(), mocks);

        expect(mockGetMuteState).toHaveBeenCalledWith('device-1');
        expect(
          mocks.mediaMetaDataService.findMediaByStateTransitionId,
        ).toHaveBeenCalledTimes(1);
        expect(
          mocks.mediaMetaDataService.findMediaByStateTransitionId,
        ).toHaveBeenCalledWith('mute-active');
        expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledTimes(1);
        expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            wamid,
            media: [{ type: 'text', body: 'समय पूरा हुआ। Time is up.' }],
          }),
        );
        // not stored, not transcribed, not graded, no hail-mary re-arm
        expect(
          mocks.mediaMetaDataService.createWhatsappAudioMedia,
        ).not.toHaveBeenCalled();
        expect(
          mocks.mediaMetaDataService.createTextMedia,
        ).not.toHaveBeenCalled();
        expect(
          mocks.literacyLessonService.processAnswer,
        ).not.toHaveBeenCalled();
        expect(rearmHailMary).not.toHaveBeenCalled();
        expect(mockMutedReplyCounter).toHaveBeenCalledWith(1);
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.mute.state',
          'muted',
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.path', 'muted');
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.outcome',
          'success',
        );
      },
    );

    it.each(['none', 'pending'])(
      'mute state %s: the voice note is a normal lesson turn',
      async (state) => {
        const mocks = fieldDevice();
        mockGetMuteState.mockResolvedValue(state);
        await runJob(createAudioJob(), mocks);
        expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalled();
        expect(mockMutedReplyCounter).not.toHaveBeenCalled();
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.mute.state',
          state,
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.path',
          'audio-reply',
        );
      },
    );

    it('is never read for other roles — a student cannot be muted', async () => {
      const mocks = makeMocks();
      mockGetMuteState.mockResolvedValue('muted');
      await runJob(createAudioJob(), mocks);
      expect(mockGetMuteState).not.toHaveBeenCalled();
      expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalled();
    });

    it.each(['level4', 'timer15'])(
      'a trigger sent mid-mute still runs (%s) — the mute is not consulted',
      async (phrase) => {
        const mocks = fieldDevice();
        mockGetMuteState.mockResolvedValue('muted');
        await runJob(makeTextJob(phrase), mocks);
        expect(mockGetMuteState).not.toHaveBeenCalled();
        expect(mockMutedReplyCounter).not.toHaveBeenCalled();
        expect(mockTriggerCounter).toHaveBeenCalledWith(
          1,
          expect.objectContaining({ outcome: 'ok' }),
        );
      },
    );
  });

  describe('levelN', () => {
    it.each([2, 7, 12])(
      'level%i wipes the previous child, starts a fresh lesson at that level and sends its prompt',
      async (level) => {
        const mocks = fieldDevice();
        mocks.literacyLessonService.processAnswer.mockResolvedValue({
          stateTransitionIds: ['word-initial'],
          isComplete: false,
        });
        mocks.mediaMetaDataService.findMediaByStateTransitionId.mockResolvedValue(
          PROMPT_TEXT_MEDIA,
        );
        await runJob(makeTextJob(`level${String(level)}`), mocks);

        expect(
          mocks.mediaMetaDataService.deleteUserInboundMedia,
        ).toHaveBeenCalledWith('device-1');
        expect(mocks.mediaMetaDataService.createTextMedia).toHaveBeenCalledWith(
          {
            text: `level${String(level)}`,
            user: DEVICE,
            media_details: { field_device_trigger: true },
          },
        );
        expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledTimes(
          1,
        );
        expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledWith({
          user: DEVICE,
          user_message_id: 'trigger-entity-1',
          forced_level: level,
        });
        expect(mockClearMute).toHaveBeenCalledWith('device-1');
        expect(rearmHailMary).toHaveBeenCalledWith(
          expect.objectContaining({
            user_id: 'device-1',
            user_message_id: 'trigger-entity-1',
          }),
        );

        // Wipe FIRST (or it would delete the trigger row), then the row, the
        // lesson, the mute clear, the send.
        const order = [
          mocks.mediaMetaDataService.deleteUserInboundMedia,
          mocks.mediaMetaDataService.createTextMedia,
          mocks.literacyLessonService.processAnswer,
          mockClearMute,
          mocks.wabotOutbound.sendMessage,
        ].map((m) => m.mock.invocationCallOrder[0]);
        expect(order).toEqual([...order].sort((a, b) => a - b));

        expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            wamid: 'wamid-text-1',
            media: [{ type: 'text', body: 'नमस्ते!' }],
          }),
        );
        expect(mocks.outboundMessages.recordSent).toHaveBeenCalledWith(
          expect.objectContaining({
            user_id: 'device-1',
            user_message_id: 'trigger-entity-1',
            trigger: 'field-device-trigger',
          }),
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.trigger.kind',
          'level',
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.trigger.level',
          level,
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.path',
          'trigger-level',
        );
        expect(mockSpanSetAttribute).toHaveBeenCalledWith(
          'pp.outcome',
          'success',
        );
        expect(mockTriggerCounter).toHaveBeenCalledWith(1, {
          kind: 'level',
          outcome: 'ok',
        });
      },
    );

    it('reports the wipe on the span, the counter and one log line', async () => {
      const mocks = fieldDevice();
      await runJob(makeTextJob('level5'), mocks);
      expect(mockWipeCounter).toHaveBeenCalledWith(1, { outcome: 'ok' });
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.wipe.outcome',
        'ok',
      );
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.wipe.rows_deleted',
        4,
      );
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.wipe.s3_objects',
        2,
      );
      expect(mockSpanSetAttribute).toHaveBeenCalledWith('pp.wipe.s3_failed', 0);
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.mute.cleared',
        true,
      );
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /^field-device wipe: user \S+ outcome=ok rows_deleted=4 s3_objects=2 s3_failed=0$/,
        ),
      );
    });

    it('a passage lesson (level 8+) sends its sentence text like any fresh lesson', async () => {
      const mocks = fieldDevice();
      mocks.literacyLessonService.processAnswer.mockResolvedValue({
        stateTransitionIds: ['sentence-initial'],
        isComplete: false,
        sentenceText: 'राम घर गया।',
      });
      await runJob(makeTextJob('level9'), mocks);
      expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          media: [{ type: 'text', body: 'राम घर गया।' }],
        }),
      );
    });

    it('skips usage milestones — a trigger is not a lesson turn', async () => {
      const mocks = fieldDevice();
      await runJob(makeTextJob('level5'), mocks);
      expect(
        mocks.userActivityService.getTodayActiveTime,
      ).not.toHaveBeenCalled();
    });

    it('a wipe whose bucket deletes failed (rows kept) does not block the new lesson, and is counted', async () => {
      const mocks = fieldDevice();
      mocks.mediaMetaDataService.deleteUserInboundMedia.mockResolvedValue({
        outcome: 's3_failed',
        rows_deleted: 0,
        s3_objects: 1,
        s3_failed: 2,
      });
      await runJob(makeTextJob('level5'), mocks);
      expect(mockWipeCounter).toHaveBeenCalledWith(1, { outcome: 's3_failed' });
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.wipe.outcome',
        's3_failed',
      );
      expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ forced_level: 5 }),
      );
      expect(mocks.wabotOutbound.sendMessage).toHaveBeenCalled();
      expect(mockTriggerCounter).toHaveBeenCalledWith(1, {
        kind: 'level',
        outcome: 'ok',
      });
    });

    it('a wipe that throws is logged as an error and counted, and the lesson still starts', async () => {
      const mocks = fieldDevice();
      mocks.mediaMetaDataService.deleteUserInboundMedia.mockRejectedValue(
        new Error('db down'),
      );
      await runJob(makeTextJob('level5'), mocks);
      expect(mockWipeCounter).toHaveBeenCalledWith(1, { outcome: 'error' });
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.wipe.outcome',
        'error',
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('field-device wipe FAILED'),
      );
      expect(mocks.literacyLessonService.processAnswer).toHaveBeenCalled();
      expect(mockSpanSetAttribute).toHaveBeenCalledWith(
        'pp.outcome',
        'success',
      );
    });

    it('fails the job when the lesson cannot start; the mute is left alone and nothing is sent', async () => {
      const mocks = fieldDevice();
      mocks.literacyLessonService.processAnswer.mockRejectedValue(
        new Error('no words'),
      );
      await expect(runJob(makeTextJob('level5'), mocks)).rejects.toThrow(
        'no words',
      );
      expect(mockClearMute).not.toHaveBeenCalled();
      expect(mocks.wabotOutbound.sendMessage).not.toHaveBeenCalled();
      expect(mockTriggerCounter).toHaveBeenCalledWith(1, {
        kind: 'level',
        outcome: 'error',
      });
      expect(mockTriggerCounter).toHaveBeenCalledTimes(1);
    });

    it('a BullMQ retry simply runs again: the wipe removes the failed attempt (no cleanupPartialState)', async () => {
      const mocks = fieldDevice();
      const retry = makeTextJob('level5');
      (retry as { attemptsMade: number }).attemptsMade = 1;
      await runJob(retry, mocks);
      expect(
        mocks.mediaMetaDataService.deleteUserInboundMedia,
      ).toHaveBeenCalledTimes(1);
      expect(
        mocks.literacyLessonService.cleanupPartialState,
      ).not.toHaveBeenCalled();
    });

    it('never consults onboarding — a field device has no consent or birth year', async () => {
      const mocks = fieldDevice();
      mocks.userService.isOnboarded.mockReturnValue(false);
      await runJob(makeTextJob('level5'), mocks);
      expect(mocks.userService.isOnboarded).not.toHaveBeenCalled();
      expect(mocks.onboardingService.handleTurn).not.toHaveBeenCalled();
    });
  });
});
