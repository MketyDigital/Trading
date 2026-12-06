import { verifySignedSourcePayload } from '../security/source_auth.js';
import { normalizeTradingEvent } from '../events/trading_event.js';
import { buildSourceRevisionKey } from '../events/source_revision.js';
import { interpretTradingEvent } from '../ai/trading_interpreter.js';
import { buildCanonicalSourceEventId } from '../sources/canonical_event_id.js';
import { authorizeMtprotoEvent } from '../sources/mtproto/external_policy.js';
import { authorizeTelegramBotEvent } from '../sources/telegram_bot_policy.js';

function deriveCanonicalEventId(source, input) {
  if (!source?.source_family || !source?.external_identity) return null;
  const nativeIdentity = input?.metadata?.native_identity;
  if (!nativeIdentity || typeof nativeIdentity !== 'object') return null;

  try {
    return buildCanonicalSourceEventId({
      sourceFamily: source.source_family,
      accountScope: source.external_identity,
      nativeIdentity,
    });
  } catch {
    return null;
  }
}

function recoverPersistedEvent(source, persisted = {}) {
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return null;
  const normalized = normalizeTradingEvent({
    version: persisted.version,
    workspace_hint: source.workspace_id,
    source: {
      type: persisted.source_type || persisted.source?.type || source.source_type,
      instance_id: source.source_instance_id,
      external_id: persisted.source_external_id ?? persisted.source?.external_id ?? null,
    },
    external_event_id: persisted.external_event_id,
    occurred_at: persisted.occurred_at,
    received_at: persisted.received_at,
    text: persisted.text,
    structured_payload: persisted.structured_payload,
    thread: persisted.thread,
    metadata: persisted.metadata,
  }, { requireIdentity: true });
  return normalized.ok ? normalized.event : null;
}

async function interpretAndPersist({
  source,
  event,
  eventId,
  eventStore,
  aiRouter,
  aiRouterFactory,
  interpretationTimeoutMs,
}) {
  const interpretation = await interpretTradingEvent(event, {
    aiRouter,
    aiRouterFactory: aiRouterFactory
      ? () => aiRouterFactory({ source, event })
      : undefined,
    timeoutMs: interpretationTimeoutMs,
  });

  if (eventStore.updateInterpretation) {
    await eventStore.updateInterpretation(eventId, interpretation);
  }
  return interpretation;
}

async function interpretRevisionAndPersist({
  source,
  event,
  revisionId,
  eventStore,
  aiRouter,
  aiRouterFactory,
  interpretationTimeoutMs,
}) {
  const interpretation = await interpretTradingEvent(event, {
    aiRouter,
    aiRouterFactory: aiRouterFactory
      ? () => aiRouterFactory({ source, event })
      : undefined,
    timeoutMs: interpretationTimeoutMs,
  });

  if (eventStore.updateRevisionInterpretation) {
    await eventStore.updateRevisionInterpretation(revisionId, interpretation);
  }
  return interpretation;
}

function revisionReservationRow({ source, event, eventId, revisionKey }) {
  return {
    trading_event_id: eventId,
    workspace_id: source.workspace_id,
    revision_key: revisionKey,
    event_version: event.version,
    source_type: event.source.type,
    source_external_id: event.source.external_id,
    external_event_id: event.external_event_id,
    occurred_at: event.occurred_at,
    raw_text: event.text,
    structured_payload: event.structured_payload,
    thread: event.thread,
    metadata: event.metadata,
  };
}

export async function ingestTradingEvent({
  rawBody,
  sourceId,
  timestamp,
  signature,
  nowMs = Date.now(),
} = {}, {
  sourceStore,
  eventStore,
  aiRouter,
  aiRouterFactory,
  interpretationTimeoutMs = 12000,
} = {}) {
  if (!sourceStore?.getActiveSource || !eventStore?.reserve) {
    throw new TypeError('sourceStore and eventStore are required');
  }

  const source = await sourceStore.getActiveSource(String(sourceId ?? ''));
  if (!source?.id || !source?.secret) {
    return { ok: false, status: 401, reason: 'UNKNOWN_OR_INACTIVE_SOURCE' };
  }

  const auth = await verifySignedSourcePayload({
    rawBody,
    sourceId,
    timestamp,
    signature,
    secret: source.secret,
    nowMs,
  });
  if (!auth.ok) return { ok: false, status: 401, reason: auth.reason };

  let input;
  try {
    input = JSON.parse(String(rawBody ?? ''));
  } catch {
    return { ok: false, status: 400, reason: 'INVALID_JSON' };
  }

  const mtprotoPolicy = authorizeMtprotoEvent({ source, input });
  if (!mtprotoPolicy.ok) return mtprotoPolicy;
  const telegramBotPolicy = authorizeTelegramBotEvent({ source, input });
  if (!telegramBotPolicy.ok) return telegramBotPolicy;

  const normalizedInput = {
    ...input,
    workspace_hint: source.workspace_id,
    source: {
      type: source.source_type,
      instance_id: source.source_instance_id,
      external_id: input?.source?.external_id ?? input?.source_external_id ?? null,
    },
  };
  const normalized = normalizeTradingEvent(normalizedInput, { requireIdentity: true });
  if (!normalized.ok) {
    return { ok: false, status: 400, reason: 'INVALID_TRADING_EVENT', errors: normalized.errors };
  }

  const event = normalized.event;
  const revisionKey = await buildSourceRevisionKey(event);
  const canonicalEventId = deriveCanonicalEventId(source, input);
  const reservationRow = {
    workspace_id: source.workspace_id,
    source_connection_id: source.id,
    external_event_id: event.external_event_id,
    event_version: event.version,
    source_type: event.source.type,
    source_external_id: event.source.external_id,
    occurred_at: event.occurred_at,
    raw_text: event.text,
    structured_payload: event.structured_payload,
    thread: event.thread,
    metadata: event.metadata,
  };
  if (canonicalEventId) reservationRow.canonical_event_id = canonicalEventId;

  const reservation = await eventStore.reserve(reservationRow);

  if (reservation?.duplicate) {
    // A retained identity for expired history must never initiate revision,
    // interpretation, or duplicate recovery execution.
    if (reservation.retired === true) return {ok:true,duplicate:true,retired:true,recoveryReady:false,eventId:reservation.eventId??null};
    if (revisionKey && typeof eventStore.reserveRevision === 'function' && reservation.eventId) {
      const revisionReservation = await eventStore.reserveRevision(revisionReservationRow({
        source,
        event,
        eventId: reservation.eventId,
        revisionKey,
      }));

      if (!revisionReservation?.ok) {
        return { ok: false, status: 503, reason: 'EVENT_REVISION_RESERVATION_FAILED' };
      }

      if (revisionReservation.duplicate) {
        return {
          ok: true,
          duplicate: true,
          revision: true,
          recoveryReady: true,
          eventId: reservation.eventId,
          revisionId: revisionReservation.revisionId ?? null,
          event: revisionReservation.event ?? event,
          ...(revisionReservation.interpretation ? { interpretation: revisionReservation.interpretation } : {}),
        };
      }

      const revisionEvent = {
        ...event,
        metadata: {
          ...(event.metadata || {}),
          source_revision_key: revisionKey,
        },
      };
      const interpretation = await interpretRevisionAndPersist({
        source,
        event: revisionEvent,
        revisionId: revisionReservation.revisionId,
        eventStore,
        aiRouter,
        aiRouterFactory,
        interpretationTimeoutMs,
      });
      return {
        ok: true,
        duplicate: false,
        revision: true,
        eventId: reservation.eventId,
        revisionId: revisionReservation.revisionId ?? null,
        event: revisionEvent,
        interpretation,
      };
    }

    const persistedEvent = recoverPersistedEvent(source, reservation.event);
    if (!persistedEvent) {
      return {
        ok: true,
        duplicate: true,
        recoveryReady: false,
        eventId: reservation.eventId ?? null,
        ...(reservation.interpretation ? { interpretation: reservation.interpretation } : {}),
      };
    }

    const needsInterpretation = reservation.needsInterpretation === true;
    const interpretation = !needsInterpretation && reservation.interpretation
      ? reservation.interpretation
      : await interpretAndPersist({
          source,
          event: persistedEvent,
          eventId: reservation.eventId,
          eventStore,
          aiRouter,
          aiRouterFactory,
          interpretationTimeoutMs,
        });
    return {
      ok: true,
      duplicate: true,
      recoveryReady: true,
      eventId: reservation.eventId ?? null,
      event: persistedEvent,
      interpretation,
    };
  }
  if (!reservation?.ok) {
    return { ok: false, status: 503, reason: 'EVENT_RESERVATION_FAILED' };
  }

  const interpretation = await interpretAndPersist({
    source,
    event,
    eventId: reservation.eventId,
    eventStore,
    aiRouter,
    aiRouterFactory,
    interpretationTimeoutMs,
  });

  return {
    ok: true,
    duplicate: false,
    eventId: reservation.eventId,
    event,
    interpretation,
  };
}
