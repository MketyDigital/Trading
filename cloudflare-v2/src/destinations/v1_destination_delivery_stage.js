import { decryptSecret } from '../security/secret_box.js';
import { providerFeedIdFromEvent } from '../sources/source_feed_store.js';
import { selectAuthorizedRoutesForFeed } from '../routes/logical_route_scope.js';
import { formatTelegramDestinationMessage } from './formatting.js';
import { evaluateRouteFilters, isUpdatesOnlyTemplate } from './route_filters.js';
import { renderTelegramDestination, renderTelegramRawPreservingDestination } from './telegram_presentation.js';
import { sendTelegramDestination } from './telegram_destination.js';

const DESTINATION_SELECT = [
  'id', 'workspace_id', 'destination_type', 'display_name', 'destination_ref', 'template_id',
  'credential_ciphertext', 'credential_connection_id', 'settings', 'is_active', 'health_status',
].join(',');

const TEMPLATE_SELECT = [
  'id', 'workspace_id', 'template_name', 'formatting_mode', 'parse_mode', 'brand_name', 'header',
  'footer', 'disclaimer', 'emoji_style', 'cleanup_rules', 'layout', 'is_default',
].join(',');

const WEBHOOK_MODES = new Set(['mkety_signed', 'raw_text', 'raw_json']);
const TELEGRAM_FORMAT_MODES = new Set(['none', 'clean', 'template', 'ai_then_fallback', 'clean_ai_fallback']);

function text(value) {
  return String(value ?? '').trim();
}

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function telegramEntities(event = {}) {
  const entities = event?.metadata?.telegram_entities ?? event?.metadata?.telegramEntities;
  return Array.isArray(entities)
    ? entities.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).map((item) => ({ ...item }))
    : [];
}

function sanitizeErrorCode(value, fallback) {
  const code = text(value).toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 96);
  return code || fallback;
}

function normalizeCredentialEnvelope(plaintext) {
  let parsed;
  try {
    parsed = JSON.parse(String(plaintext ?? ''));
  } catch {
    throw new Error('DESTINATION_CREDENTIALS_INVALID');
  }
  if (parsed?.version !== 1 || parsed?.kind !== 'destination' || !parsed?.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    throw new Error('DESTINATION_CREDENTIALS_INVALID');
  }
  const data = { ...parsed.data };
  if (!data.signingSecret && !data.signing_secret && data.secret) {
    data.signingSecret = data.secret;
    delete data.secret;
  }
  return data;
}

function destinationId(row = {}) {
  return text(row.id ?? row.destinationId ?? row.destination_id);
}

function destinationWorkspace(row = {}) {
  return text(row.workspace_id ?? row.workspaceId);
}

function destinationType(row = {}) {
  return text(row.destination_type ?? row.destinationType ?? row.type).toLowerCase();
}

function active(row = {}) {
  return (row.is_active ?? row.enabled) === true;
}

function webhookMode(destination = {}) {
  const settings = safeObject(destination.settings);
  const mode = text(settings.webhookMode ?? settings.webhook_mode).toLowerCase() || 'mkety_signed';
  return WEBHOOK_MODES.has(mode) ? mode : null;
}

function publicOutcome(destination, status, extra = {}) {
  return {
    destinationId: destinationId(destination),
    destinationType: destinationType(destination),
    status,
    ...extra,
  };
}

function stageSummary(outcomes = []) {
  const succeeded = outcomes.filter((item) => item.status === 'SUCCEEDED').length;
  const routed = outcomes.filter((item) => item.status === 'ROUTED').length;
  const failed = outcomes.filter((item) => item.status === 'FAILED').length;
  const rejected = outcomes.filter((item) => item.status === 'REJECTED').length;
  const blocked = outcomes.filter((item) => item.status === 'BLOCKED').length;
  let status = 'NO_DESTINATIONS';
  if ((succeeded || routed) && !failed && !rejected && !blocked) status = succeeded ? 'DELIVERED' : 'ROUTED';
  else if (succeeded || routed) status = 'PARTIAL_FAILURE';
  else if (failed || rejected || blocked) status = failed ? 'FAILED' : 'BLOCKED';
  return { status, succeeded, routed, failed, rejected, blocked, outcomes };
}

function canonicalWebhookPayload({ workspaceId, sourceId, event, interpretation }) {
  return {
    version: 1,
    type: 'mkety.trading.signal',
    workspaceId: text(workspaceId),
    sourceId: text(sourceId),
    eventId: event?.external_event_id ?? event?.externalEventId ?? null,
    interpretationStatus: interpretation?.status ?? null,
    intent: interpretation?.intent ?? null,
  };
}

function isHttpsUrl(value) {
  try {
    return new URL(String(value)).protocol === 'https:';
  } catch {
    return false;
  }
}

async function hmacSha256Hex(secret, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(String(message)));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sendSignedWebhookDestination({
  url,
  workspaceId,
  sourceId,
  signingSecret,
  payload,
  fetchFn = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  if (!isHttpsUrl(url)) return { ok: false, status: 0, errorCode: 'WEBHOOK_HTTPS_REQUIRED' };
  if (!text(signingSecret)) return { ok: false, status: 0, errorCode: 'WEBHOOK_SIGNING_SECRET_MISSING' };
  if (typeof fetchFn !== 'function') return { ok: false, status: 0, errorCode: 'WEBHOOK_TRANSPORT_UNAVAILABLE' };

  const body = JSON.stringify(payload ?? {});
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await hmacSha256Hex(signingSecret, `${timestamp}.${body}`);
  const timeout = Math.max(250, Math.min(30000, Number(timeoutMs) || 8000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Mkety-Webhook-Version': '1',
        'X-Mkety-Timestamp': timestamp,
        'X-Mkety-Signature': `sha256=${signature}`,
        'X-Mkety-Workspace-Id': text(workspaceId),
        'X-Mkety-Source-Id': text(sourceId),
      },
      body,
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response?.ok) {
      return { ok: false, status: Number(response?.status) || 0, errorCode: 'WEBHOOK_HTTP_ERROR' };
    }
    return {
      ok: true,
      status: Number(response.status) || 200,
      deliveryRef: text(response.headers?.get?.('X-Mkety-Delivery-Id')) || null,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      errorCode: error?.name === 'AbortError' ? 'WEBHOOK_TIMEOUT' : 'WEBHOOK_TRANSPORT_FAILED',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendRawWebhookDestination({
  url,
  body,
  contentType = 'application/json',
  fetchFn = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  if (!isHttpsUrl(url)) return { ok: false, status: 0, errorCode: 'WEBHOOK_HTTPS_REQUIRED' };
  if (typeof fetchFn !== 'function') return { ok: false, status: 0, errorCode: 'WEBHOOK_TRANSPORT_UNAVAILABLE' };

  const timeout = Math.max(250, Math.min(30000, Number(timeoutMs) || 8000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: String(body ?? ''),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response?.ok) {
      return { ok: false, status: Number(response?.status) || 0, errorCode: 'WEBHOOK_HTTP_ERROR' };
    }
    return { ok: true, status: Number(response.status) || 200 };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      errorCode: error?.name === 'AbortError' ? 'WEBHOOK_TIMEOUT' : 'WEBHOOK_TRANSPORT_FAILED',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createV1DestinationDeliveryStore(supabase, { persistenceRuntime = null } = {}) {
  if (persistenceRuntime?.routes && persistenceRuntime?.sourceFeeds && persistenceRuntime?.destinations) {
    const { routes, sourceFeeds, destinations } = persistenceRuntime;
    return {
      async listRoutedDestinations(workspaceId, sourceId, { providerFeedId = null } = {}) {
        const workspace = text(workspaceId);
        const source = text(sourceId);
        let feedId = null;
        if (text(providerFeedId)) {
          const feed = await sourceFeeds.findActiveFeed(workspace, source, text(providerFeedId));
          feedId = text(feed?.id) || null;
        }
        const allRoutes = (await (routes.listActiveBySource ? routes.listActiveBySource(workspace, source) : routes.list(workspace))).filter(row => text(row.source_connection_id) === source && (row.is_active === true || Number(row.is_active) === 1));
        const selectedRoutes = selectAuthorizedRoutesForFeed(allRoutes, feedId);
        const orderedIds = selectedRoutes.map(row => text(row.destination_id)).filter(Boolean);
        if (!orderedIds.length) return [];
        const destinationRows = (await (destinations.listDestinationsByIds ? destinations.listDestinationsByIds(workspace, orderedIds, { activeOnly: true }) : destinations.listDestinations(workspace))).filter(row => (row.is_active === true || Number(row.is_active) === 1) && orderedIds.includes(text(row.id)));
        if (!destinationRows.length) return [];
        const templateIds = destinationRows.map(row => text(row.template_id)).filter(Boolean);
        const connectionIds = destinationRows.map(row => text(row.credential_connection_id)).filter(Boolean);
        const templates = destinations.listTemplatesByIds
          ? await destinations.listTemplatesByIds(workspace, templateIds) : await destinations.listTemplates(workspace);
        const connections = destinations.listConnectionsByIds
          ? await destinations.listConnectionsByIds(workspace, connectionIds) : await destinations.listConnections(workspace);
        const templateRows = new Map(templates.map(row => [text(row.id), row]));
        const connectionRows = new Map(connections.filter(row => row.is_active === true || Number(row.is_active) === 1).map(row => [text(row.id), row]));
        const routeRows = new Map(selectedRoutes.map(row => [text(row.destination_id), row]));
        const destinationRowsById = new Map(destinationRows.map(row => [text(row.id), row]));
        return orderedIds.map(id => destinationRowsById.get(id)).filter(Boolean).map(row => {
          const route = routeRows.get(text(row.id)) || {};
          const connection = connectionRows.get(text(row.credential_connection_id));
          return {
            ...row,
            template: templateRows.get(text(row.template_id)) || null,
            route_filters: safeObject(route.filters),
            source_feed_id: text(route.source_feed_id) || null,
            ...(connection ? { shared_credential_ciphertext: connection.credential_ciphertext, credential_connection_provider_type: connection.provider_type } : {}),
          };
        });
      },
      async recordDestinationOutcome(workspaceId, id, outcome = {}) {
        await destinations.recordDestinationOutcome(text(workspaceId), text(id), outcome);
      },
    };
  }
  if (!supabase?.from) throw new TypeError('Supabase client is required');

  return {
    async listRoutedDestinations(workspaceId, sourceId, { providerFeedId = null } = {}) {
      const workspace = text(workspaceId);
      const source = text(sourceId);
      const { data: allRoutes, error: routesError } = await supabase
        .from('source_destination_routes')
        .select('destination_id,priority,source_feed_id,filters')
        .eq('workspace_id', workspace)
        .eq('source_connection_id', source)
        .eq('is_active', true)
        .order('priority', { ascending: true });
      if (routesError) throw new Error('DESTINATION_ROUTE_LIST_FAILED');

      let feedId = null;
      const requestedFeed = text(providerFeedId);
      if (requestedFeed) {
        const { data: feed, error: feedError } = await supabase
          .from('source_feeds')
          .select('id')
          .eq('workspace_id', workspace)
          .eq('source_connection_id', source)
          .eq('provider_feed_id', requestedFeed)
          .eq('is_active', true)
          .maybeSingle();
        if (feedError) throw new Error('SOURCE_FEED_LOOKUP_FAILED');
        feedId = text(feed?.id) || null;
      }

      const routes = Array.isArray(allRoutes) ? allRoutes : [];
      const selectedRoutes = selectAuthorizedRoutesForFeed(routes, feedId);
      if (!selectedRoutes.length) return [];

      const orderedIds = selectedRoutes.map((row) => text(row.destination_id)).filter(Boolean);
      if (!orderedIds.length) return [];
      const { data: destinations, error: destinationError } = await supabase
        .from('trading_destinations')
        .select(DESTINATION_SELECT)
        .eq('workspace_id', workspace)
        .eq('is_active', true)
        .in('id', orderedIds);
      if (destinationError) throw new Error('DESTINATION_LIST_FAILED');

      const destinationRows = new Map((destinations || []).map((row) => [text(row.id), row]));
      const routeRows = new Map(selectedRoutes.map((row) => [text(row.destination_id), row]));
      const templateIds = [...new Set((destinations || []).map((row) => text(row.template_id)).filter(Boolean))];
      const credentialConnectionIds = [...new Set((destinations || []).map((row) => text(row.credential_connection_id)).filter(Boolean))];

      let templates = [];
      if (templateIds.length) {
        const { data, error } = await supabase
          .from('trading_destination_templates')
          .select(TEMPLATE_SELECT)
          .eq('workspace_id', workspace)
          .in('id', templateIds);
        if (error) throw new Error('DESTINATION_TEMPLATE_LIST_FAILED');
        templates = data || [];
      }
      const templateRows = new Map(templates.map((row) => [text(row.id), row]));

      let credentialConnections = [];
      if (credentialConnectionIds.length) {
        const { data, error } = await supabase
          .from('trading_destination_connections')
          .select('id,workspace_id,provider_type,credential_ciphertext,is_active')
          .eq('workspace_id', workspace)
          .eq('is_active', true)
          .in('id', credentialConnectionIds);
        if (error) throw new Error('DESTINATION_CONNECTION_LIST_FAILED');
        credentialConnections = data || [];
      }
      const credentialRows = new Map(credentialConnections.map((row) => [text(row.id), row]));

      return orderedIds
        .map((id) => destinationRows.get(id))
        .filter(Boolean)
        .map((row) => {
          const route = routeRows.get(text(row.id)) || {};
          const connection = credentialRows.get(text(row.credential_connection_id));
          return {
            ...row,
            template: templateRows.get(text(row.template_id)) || null,
            route_filters: safeObject(route.filters),
            source_feed_id: text(route.source_feed_id) || null,
            ...(connection ? {
              shared_credential_ciphertext: connection.credential_ciphertext,
              credential_connection_provider_type: connection.provider_type,
            } : {}),
          };
        });
    },

    async recordDestinationOutcome(workspaceId, id, outcome = {}) {
      const succeeded = outcome.status === 'SUCCEEDED' || outcome.status === 'ROUTED';
      const patch = {
        health_status: succeeded ? 'HEALTHY' : outcome.status === 'BLOCKED' ? 'BLOCKED' : 'DEGRADED',
        last_error_code: succeeded ? null : text(outcome.errorCode) || outcome.status,
      };
      if (succeeded) patch.last_delivery_at = new Date().toISOString();
      const { error } = await supabase
        .from('trading_destinations')
        .update(patch)
        .eq('workspace_id', text(workspaceId))
        .eq('id', text(id));
      if (error) throw new Error('DESTINATION_OUTCOME_UPDATE_FAILED');
    },
  };
}

async function safeRecord(destinationStore, workspaceId, destination, outcome) {
  try {
    await destinationStore?.recordDestinationOutcome?.(workspaceId, destinationId(destination), outcome);
  } catch {
  }
}

function credentialCiphertextForDestination(destination = {}) {
  return text(destination.shared_credential_ciphertext ?? destination.sharedCredentialCiphertext)
    || text(destination.credential_ciphertext ?? destination.credentialCiphertext)
    || null;
}

async function credentialsForDestination(destination, env, deps) {
  const ciphertext = credentialCiphertextForDestination(destination);
  if (!ciphertext) throw new Error('DESTINATION_CREDENTIALS_MISSING');
  const plaintext = await deps.decryptCredentials(ciphertext, env.TRADING_MASTER_KEY);
  return normalizeCredentialEnvelope(plaintext);
}

function templatePresentation(template = {}) {
  const layout = safeObject(template.layout);
  const prefix = [text(template.brand_name ?? template.brandName), text(template.header)].filter(Boolean).join('\n');
  const suffix = [text(template.footer), text(template.disclaimer)].filter(Boolean).join('\n');
  return {
    useAi: true,
    brandName: text(template.brand_name ?? template.brandName) || null,
    prefix,
    suffix,
    header: text(template.header) || null,
    labels: safeObject(layout.labels),
    fieldOrder: Array.isArray(layout.fieldOrder) ? layout.fieldOrder : undefined,
    emojiStyle: template.emoji_style ?? null,
    aiInstructions: text(layout.aiInstructions ?? layout.ai_instructions) || null,
    aiTimeoutMs: Number(layout.aiTimeoutMs ?? layout.ai_timeout_ms ?? 500),
    preserveAllContent: layout.preserveAllContent === true || layout.preserve_all_content === true,
  };
}

function cleanRawFallback(event, template, deps) {
  const cleaned = deps.formatTelegram({
    mode: 'clean',
    rawText: event?.text ?? '',
    interpretation: null,
  }, template);
  if (cleaned?.ok && text(cleaned.text)) return { text: cleaned.text, parseMode: 'plain' };
  return { text: String(event?.text ?? ''), parseMode: 'plain' };
}

async function formatTelegramForDelivery({ destination, event, interpretation }, deps) {
  const template = safeObject(destination.template);
  const settings = safeObject(destination.settings);
  const requestedMode = text(settings.formattingMode ?? settings.formatting_mode).toLowerCase();
  const templateLayout = safeObject(template.layout);
  const deliveryPolicy = safeObject(templateLayout.deliveryPolicy ?? templateLayout.delivery_policy);
  const updatesOnly = isUpdatesOnlyTemplate(template);
  // Update-only templates own their deterministic notification presentation;
  // a destination-level "forward as-is" override must not remove their heading.
  const mode = updatesOnly
    ? 'clean'
    : TELEGRAM_FORMAT_MODES.has(requestedMode)
      ? requestedMode
      : (text(template.formatting_mode ?? template.formattingMode) || 'template');

  if (mode === 'clean_ai_fallback') {
    const raw = cleanRawFallback(event, template, deps);
    if (!text(raw.text)) return { ok: false, reason: 'DESTINATION_FORMAT_EMPTY_AFTER_CLEANUP' };

    let aiFormatter = null;
    if (typeof deps.aiFormatterFactory === 'function') {
      try {
        aiFormatter = await deps.aiFormatterFactory({ destination, template, interpretation });
      } catch {
        aiFormatter = null;
      }
    }

    const presentation = { ...templatePresentation(template), preserveAllContent: true };
    const rendered = await deps.renderRawTelegram({
      canonicalEvent: interpretation || {},
      rawText: raw.text,
      destination: { ...destination, presentation },
      aiFormatter,
      timeoutMs: presentation.aiTimeoutMs,
      workspaceId: destinationWorkspace(destination),
      circuitBreaker: deps.aiCircuitBreaker,
    });
    return {
      ok: Boolean(text(rendered?.text)),
      text: text(rendered?.text) || raw.text,
      parseMode: 'plain',
      presentationMode: rendered?.mode ?? 'DETERMINISTIC',
      fallbackReason: rendered?.fallbackReason ?? null,
    };
  }

  if (mode !== 'ai_then_fallback') {
    const formatted = deps.formatTelegram({ mode, rawText: event?.text ?? '', interpretation, event }, template);
    if ((mode === 'none' || mode === 'verbatim') && formatted?.ok) {
      return { ...formatted, entities: telegramEntities(event) };
    }
    return formatted;
  }

  if (!interpretation?.intent && interpretation?.status !== 'MANAGEMENT' && !interpretation?.management) {
    const raw = cleanRawFallback(event, template, deps);
    return { ok: Boolean(text(raw.text)), ...raw, fallbackReason: 'CANONICAL_INTENT_UNAVAILABLE' };
  }

  let aiFormatter = null;
  if (typeof deps.aiFormatterFactory === 'function') {
    try {
      aiFormatter = await deps.aiFormatterFactory({ destination, template, interpretation });
    } catch {
      aiFormatter = null;
    }
  }

  const presentation = templatePresentation(template);
  const rendered = await deps.renderTelegram({
    canonicalEvent: interpretation,
    destination: { ...destination, presentation },
    aiFormatter,
    timeoutMs: presentation.aiTimeoutMs,
    workspaceId: destinationWorkspace(destination),
    circuitBreaker: deps.aiCircuitBreaker,
  });

  if (text(rendered?.text)) {
    return {
      ok: true,
      text: rendered.text,
      parseMode: text(template.parse_mode ?? template.parseMode) || 'HTML',
      presentationMode: rendered.mode,
      fallbackReason: rendered.fallbackReason ?? null,
    };
  }

  const raw = cleanRawFallback(event, template, deps);
  return { ok: Boolean(text(raw.text)), ...raw, fallbackReason: rendered?.fallbackReason ?? 'AI_AND_TEMPLATE_EMPTY' };
}

async function deliverTelegram({ destination, event, interpretation, env }, deps) {
  if (!credentialCiphertextForDestination(destination)) {
    return publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_CREDENTIALS_MISSING' });
  }
  if (!text(destination.destination_ref)) {
    return publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_REF_MISSING' });
  }
  if (text(destination.credential_connection_id) && text(destination.credential_connection_provider_type) !== 'telegram_bot_api') {
    return publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_CONNECTION_PROVIDER_MISMATCH' });
  }

  let credentials;
  try {
    credentials = await credentialsForDestination(destination, env, deps);
  } catch {
    return publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_CREDENTIALS_INVALID' });
  }
  const botToken = text(credentials.botToken ?? credentials.bot_token);
  if (!botToken) return publicOutcome(destination, 'FAILED', { errorCode: 'TELEGRAM_BOT_TOKEN_MISSING' });

  let formatted;
  try {
    formatted = await formatTelegramForDelivery({ destination, event, interpretation }, deps);
  } catch {
    if (isUpdatesOnlyTemplate(destination.template)) return publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_UPDATE_FORMAT_FAILED' });
    formatted = cleanRawFallback(event, safeObject(destination.template), deps);
    formatted.ok = Boolean(text(formatted.text));
    formatted.fallbackReason = 'DESTINATION_FORMAT_EXCEPTION';
  }
  if (!formatted?.ok || !text(formatted.text)) {
    return publicOutcome(destination, 'FAILED', { errorCode: sanitizeErrorCode(formatted?.reason, 'DESTINATION_FORMAT_FAILED') });
  }

  const result = await deps.sendTelegram({
    botToken,
    chatId: destination.destination_ref,
    text: formatted.text,
    parseMode: formatted.parseMode,
    entities: formatted.entities,
    fetchFn: deps.fetchFn,
    timeoutMs: destination?.settings?.timeoutMs,
  });
  if (!result?.ok) {
    return publicOutcome(destination, 'FAILED', {
      errorCode: sanitizeErrorCode(result?.errorCode, 'TELEGRAM_DELIVERY_FAILED'),
      statusCode: Number(result?.status) || 0,
    });
  }
  return publicOutcome(destination, 'SUCCEEDED', {
    statusCode: Number(result.status) || 200,
    ...(result.messageId != null ? { deliveryRef: String(result.messageId) } : {}),
    ...(formatted.presentationMode ? { presentationMode: formatted.presentationMode } : {}),
    ...(formatted.fallbackReason ? { fallbackReason: formatted.fallbackReason } : {}),
  });
}

async function deliverInternalWebhook({ workspaceId, sourceId, destination, event, interpretation, env }, deps) {
  const url = text(destination.destination_ref);
  if (!isHttpsUrl(url)) return publicOutcome(destination, 'FAILED', { errorCode: 'WEBHOOK_HTTPS_REQUIRED' });

  const mode = webhookMode(destination);
  if (!mode) return publicOutcome(destination, 'FAILED', { errorCode: 'WEBHOOK_MODE_INVALID' });

  if (mode === 'raw_text' || mode === 'raw_json') {
    const result = await deps.sendRawWebhook({
      url,
      body: mode === 'raw_text' ? String(event?.text ?? '') : JSON.stringify(event ?? {}),
      contentType: mode === 'raw_text' ? 'text/plain; charset=utf-8' : 'application/json',
      fetchFn: deps.fetchFn,
      timeoutMs: destination?.settings?.timeoutMs,
    });
    if (!result?.ok) {
      return publicOutcome(destination, 'FAILED', {
        errorCode: sanitizeErrorCode(result?.errorCode, 'WEBHOOK_DELIVERY_FAILED'),
        statusCode: Number(result?.status) || 0,
      });
    }
    return publicOutcome(destination, 'SUCCEEDED', { statusCode: Number(result.status) || 200 });
  }

  let credentials;
  try {
    credentials = await credentialsForDestination(destination, env, deps);
  } catch {
    return publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_CREDENTIALS_INVALID' });
  }
  const signingSecret = text(credentials.signingSecret ?? credentials.signing_secret ?? credentials.secret);
  if (!signingSecret) return publicOutcome(destination, 'FAILED', { errorCode: 'WEBHOOK_SIGNING_SECRET_MISSING' });

  const result = await deps.sendWebhook({
    url,
    workspaceId,
    sourceId,
    signingSecret,
    payload: canonicalWebhookPayload({ workspaceId, sourceId, event, interpretation }),
    fetchFn: deps.fetchFn,
    timeoutMs: destination?.settings?.timeoutMs,
  });
  if (!result?.ok) {
    return publicOutcome(destination, 'FAILED', {
      errorCode: sanitizeErrorCode(result?.errorCode, 'WEBHOOK_DELIVERY_FAILED'),
      statusCode: Number(result?.status) || 0,
    });
  }
  return publicOutcome(destination, 'SUCCEEDED', {
    statusCode: Number(result.status) || 200,
    ...(result.deliveryRef ? { deliveryRef: text(result.deliveryRef) } : {}),
  });
}

async function deliverOne(input, deps) {
  const { workspaceId, destination } = input;
  if (!destinationId(destination)) return publicOutcome(destination, 'REJECTED', { errorCode: 'DESTINATION_ID_REQUIRED' });
  if (destinationWorkspace(destination) !== text(workspaceId)) {
    return publicOutcome(destination, 'REJECTED', { errorCode: 'DESTINATION_WORKSPACE_MISMATCH' });
  }
  if (!active(destination)) return publicOutcome(destination, 'REJECTED', { errorCode: 'DESTINATION_DISABLED' });

  const type = destinationType(destination);
  if (type === 'telegram') return deliverTelegram(input, deps);
  if (type === 'internal_webhook') return deliverInternalWebhook(input, deps);
  if (type === 'audit_only') return publicOutcome(destination, 'SUCCEEDED', { deliveryRef: 'audit-only' });
  if (type === 'broker_account') {
    return publicOutcome(destination, 'ROUTED', { deliveryRef: text(destination.destination_ref) });
  }
  return publicOutcome(destination, 'REJECTED', { errorCode: 'DESTINATION_TYPE_UNSUPPORTED' });
}

export async function runV1DestinationDeliveryStage({
  workspaceId,
  sourceId,
  event,
  interpretation,
  env = {},
} = {}, {
  destinationStore,
  decryptCredentials = decryptSecret,
  sendTelegram = sendTelegramDestination,
  sendWebhook = sendSignedWebhookDestination,
  sendRawWebhook = sendRawWebhookDestination,
  formatTelegram = formatTelegramDestinationMessage,
  renderTelegram = renderTelegramDestination,
  renderRawTelegram = renderTelegramRawPreservingDestination,
  aiFormatterFactory = null,
  aiCircuitBreaker = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const trustedWorkspaceId = text(workspaceId);
  const trustedSourceId = text(sourceId);
  if (!trustedWorkspaceId || !trustedSourceId) {
    return { status: 'BLOCKED', succeeded: 0, routed: 0, failed: 0, rejected: 0, blocked: 0, outcomes: [], errorCode: 'DESTINATION_AUTHORITY_MISSING' };
  }
  if (!destinationStore?.listRoutedDestinations) {
    return { status: 'BLOCKED', succeeded: 0, routed: 0, failed: 0, rejected: 0, blocked: 0, outcomes: [], errorCode: 'DESTINATION_STORE_UNAVAILABLE' };
  }

  let destinations;
  try {
    destinations = await destinationStore.listRoutedDestinations(trustedWorkspaceId, trustedSourceId, {
      providerFeedId: providerFeedIdFromEvent(event),
    });
  } catch {
    return { status: 'BLOCKED', succeeded: 0, routed: 0, failed: 0, rejected: 0, blocked: 0, outcomes: [], errorCode: 'DESTINATION_ROUTE_LIST_FAILED' };
  }
  if (!Array.isArray(destinations) || destinations.length === 0) return stageSummary([]);

  const outcomes = [];
  for (const destination of destinations) {
    const filterDecision = evaluateRouteFilters(destination.route_filters ?? destination.routeFilters ?? {}, interpretation, destination, event);
    if (!filterDecision.allowed) continue;

    let outcome;
    try {
      outcome = await deliverOne({
        workspaceId: trustedWorkspaceId,
        sourceId: trustedSourceId,
        destination,
        event,
        interpretation,
        env,
      }, {
        decryptCredentials,
        sendTelegram,
        sendWebhook,
        sendRawWebhook,
        formatTelegram,
        renderTelegram,
        renderRawTelegram,
        aiFormatterFactory,
        aiCircuitBreaker,
        fetchFn,
      });
    } catch {
      outcome = publicOutcome(destination, 'FAILED', { errorCode: 'DESTINATION_DELIVERY_FAILED' });
    }
    outcomes.push(outcome);
    await safeRecord(destinationStore, trustedWorkspaceId, destination, outcome);
  }
  return stageSummary(outcomes);
}
