import { legacyUpdatesOnlyTemplate, updateTemplatePolicy, isUpdatesOnlyTemplate } from '../destinations/route_filters.js';
import { hasTradingPermission } from '../security/trading_permissions.js';
import { encryptSecret } from '../security/secret_box.js';

const DESTINATION_SELECT = [
  'id', 'workspace_id', 'destination_type', 'display_name', 'destination_ref', 'template_id',
  'credential_ciphertext', 'credential_connection_id', 'settings', 'is_active', 'health_status', 'last_delivery_at', 'last_error_code',
  'created_at', 'updated_at',
].join(',');

const TEMPLATE_SELECT = [
  'id', 'workspace_id', 'template_name', 'formatting_mode', 'parse_mode', 'brand_name', 'header',
  'footer', 'disclaimer', 'emoji_style', 'cleanup_rules', 'layout', 'is_default', 'created_at', 'updated_at',
].join(',');

const ROUTE_SELECT = [
  'id', 'workspace_id', 'source_connection_id', 'source_feed_id', 'destination_id', 'route_name', 'priority', 'is_active',
  'filters', 'created_at', 'updated_at',
].join(',');

const DESTINATION_TYPES = new Set(['telegram', 'broker_account', 'internal_webhook', 'audit_only']);
const FORMAT_MODES = new Set(['none', 'clean', 'template', 'ai_then_fallback', 'clean_ai_fallback']);
const PARSE_MODES = new Set(['HTML', 'Markdown', 'MarkdownV2', 'plain']);
const UPDATE_TEMPLATE_EVENTS = new Set(['TP_HIT', 'SL_HIT', 'ANALYSIS', 'DAILY_ROUNDUP', 'WEEKLY_ROUNDUP', 'MONTHLY_ROUNDUP']);

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch {
    return null;
  }
}

function can(authorization, permission) {
  return hasTradingPermission(authorization?.membership?.role, permission);
}

function text(value) {
  const result = String(value ?? '').trim();
  return result || null;
}

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function publicDestination(row = {}) {
  const credentialConnectionId = row.credential_connection_id ?? row.credentialConnectionId ?? null;
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? row.workspaceId,
    destinationType: row.destination_type ?? row.destinationType,
    displayName: row.display_name ?? row.displayName,
    destinationRef: row.destination_ref ?? row.destinationRef ?? null,
    templateId: row.template_id ?? row.templateId ?? null,
    credentialConnectionId,
    settings: safeObject(row.settings),
    enabled: Boolean(row.is_active ?? row.enabled),
    healthStatus: row.health_status ?? row.healthStatus ?? null,
    lastDeliveryAt: row.last_delivery_at ?? row.lastDeliveryAt ?? null,
    lastErrorCode: row.last_error_code ?? row.lastErrorCode ?? null,
    credentialConfigured: Boolean(row.credential_ciphertext ?? row.credentialCiphertext ?? credentialConnectionId ?? row.credentialConfigured),
    createdAt: row.created_at ?? row.createdAt ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

function publicTemplate(row = {}) {
  const recovered = legacyUpdatesOnlyTemplate(row);
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? row.workspaceId,
    templateName: row.template_name ?? row.templateName,
    formattingMode: recovered ? 'clean' : row.formatting_mode ?? row.formattingMode,
    parseMode: recovered ? 'plain' : row.parse_mode ?? row.parseMode,
    brandName: row.brand_name ?? row.brandName ?? null,
    header: row.header ?? null,
    footer: row.footer ?? null,
    disclaimer: row.disclaimer ?? null,
    emojiStyle: row.emoji_style ?? row.emojiStyle ?? null,
    cleanupRules: safeObject(row.cleanup_rules ?? row.cleanupRules),
    layout: recovered ? { ...safeObject(row.layout), deliveryPolicy: updateTemplatePolicy(row) } : safeObject(row.layout),
    ...(recovered ? { recoveredUpdatesOnlyPolicy: true } : {}),
    isDefault: Boolean(row.is_default ?? row.isDefault),
    createdAt: row.created_at ?? row.createdAt ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

function publicRoute(row = {}) {
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? row.workspaceId,
    sourceConnectionId: row.source_connection_id ?? row.sourceConnectionId,
    sourceFeedId: row.source_feed_id ?? row.sourceFeedId ?? null,
    destinationId: row.destination_id ?? row.destinationId,
    routeName: row.route_name ?? row.routeName ?? null,
    priority: Number(row.priority ?? 100),
    enabled: Boolean(row.is_active ?? row.enabled),
    filters: safeObject(row.filters),
    createdAt: row.created_at ?? row.createdAt ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

function parseDestinationInput(body = {}) {
  const destinationType = text(body.destinationType ?? body.destination_type);
  const displayName = text(body.displayName ?? body.display_name);
  const credentialConnectionId = text(body.credentialConnectionId ?? body.credential_connection_id);
  if (!destinationType || !DESTINATION_TYPES.has(destinationType)) return { ok: false, reason: 'DESTINATION_TYPE_UNSUPPORTED' };
  if (!displayName) return { ok: false, reason: 'DESTINATION_NAME_REQUIRED' };
  if (destinationType !== 'audit_only' && !text(body.destinationRef ?? body.destination_ref)) return { ok: false, reason: 'DESTINATION_REF_REQUIRED' };
  if (credentialConnectionId && destinationType !== 'telegram') return { ok: false, reason: 'DESTINATION_CONNECTION_PROVIDER_MISMATCH' };
  if (credentialConnectionId && body.credentials != null) return { ok: false, reason: 'DESTINATION_CREDENTIAL_AUTHORITY_AMBIGUOUS' };
  return {
    ok: true,
    input: {
      destinationType,
      displayName,
      destinationRef: text(body.destinationRef ?? body.destination_ref),
      templateId: text(body.templateId ?? body.template_id),
      credentialConnectionId,
      settings: safeObject(body.settings),
    },
    credentials: body.credentials,
  };
}

function parseDestinationUpdateInput(body = {}) {
  const displayName = text(body.displayName ?? body.display_name);
  if (!displayName) return { ok: false, reason: 'DESTINATION_NAME_REQUIRED' };
  const input = {
    displayName,
    destinationRef: text(body.destinationRef ?? body.destination_ref),
    templateId: text(body.templateId ?? body.template_id),
    settings: safeObject(body.settings),
  };
  if (hasOwn(body, 'credentialConnectionId') || hasOwn(body, 'credential_connection_id')) {
    input.credentialConnectionId = text(body.credentialConnectionId ?? body.credential_connection_id);
  }
  return { ok: true, input };
}

function parseTemplateInput(body = {}) {
  const templateName = text(body.templateName ?? body.template_name);
  const formattingMode = text(body.formattingMode ?? body.formatting_mode) || 'template';
  const parseMode = text(body.parseMode ?? body.parse_mode) || 'HTML';
  if (!templateName) return { ok: false, reason: 'TEMPLATE_NAME_REQUIRED' };
  if (!FORMAT_MODES.has(formattingMode)) return { ok: false, reason: 'FORMAT_MODE_UNSUPPORTED' };
  if (!PARSE_MODES.has(parseMode)) return { ok: false, reason: 'PARSE_MODE_UNSUPPORTED' };
  const layout = { ...safeObject(body.layout) };
  const hasDeliveryPolicy = Object.prototype.hasOwnProperty.call(layout, 'deliveryPolicy')
    || Object.prototype.hasOwnProperty.call(layout, 'delivery_policy');
  const rawPolicyValue = layout.deliveryPolicy ?? layout.delivery_policy;
  if (hasDeliveryPolicy && (!rawPolicyValue || typeof rawPolicyValue !== 'object' || Array.isArray(rawPolicyValue))) {
    return { ok: false, reason: 'TEMPLATE_DELIVERY_POLICY_INVALID' };
  }
  const rawPolicy = safeObject(rawPolicyValue);
  if (Object.keys(rawPolicy).length) {
    const policyMode = text(rawPolicy.mode ?? rawPolicy.type).toLowerCase();
    if (policyMode !== 'updates_only') return { ok: false, reason: 'TEMPLATE_DELIVERY_POLICY_UNSUPPORTED' };
    const allowedEvents = normalizeCanonicalSymbolList(rawPolicy.allowedEvents ?? rawPolicy.allowed_events);
    if (!allowedEvents.ok || !Array.isArray(allowedEvents.value) || allowedEvents.value.length === 0
      || allowedEvents.value.some((item) => !UPDATE_TEMPLATE_EVENTS.has(item))) {
      return { ok: false, reason: 'TEMPLATE_UPDATE_EVENTS_INVALID' };
    }
    if (formattingMode !== 'clean' || parseMode !== 'plain') {
      return { ok: false, reason: 'TEMPLATE_UPDATE_FORMAT_MODE_REQUIRED' };
    }
    delete layout.delivery_policy;
    layout.deliveryPolicy = {
      mode: 'updates_only',
      allowedEvents: allowedEvents.value,
      prependHeader: rawPolicy.prependHeader !== false,
    };
  }
  return {
    ok: true,
    input: {
      templateName,
      formattingMode,
      parseMode,
      brandName: text(body.brandName ?? body.brand_name),
      header: text(body.header),
      footer: text(body.footer),
      disclaimer: text(body.disclaimer),
      emojiStyle: text(body.emojiStyle ?? body.emoji_style) || 'standard',
      cleanupRules: safeObject(body.cleanupRules ?? body.cleanup_rules),
      layout,
      isDefault: Boolean(body.isDefault ?? body.is_default),
    },
  };
}

function templateIsUpdatesOnly(template = {}) {
  return isUpdatesOnlyTemplate(template);
}

function normalizeCanonicalSymbolList(value) {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (!Array.isArray(value)) return { ok: false };
  return {
    ok: true,
    value: [...new Set(value.map((item) => String(item ?? '').trim().toUpperCase()).filter(Boolean))],
  };
}

function parseRouteFilters(value) {
  if (value === undefined || value === null) return { ok: true, filters: {} };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'ROUTE_FILTERS_INVALID' };
  const filters = { ...value };
  const allowed = normalizeCanonicalSymbolList(value.allowedCanonicalSymbols ?? value.allowed_canonical_symbols);
  const blocked = normalizeCanonicalSymbolList(value.blockedCanonicalSymbols ?? value.blocked_canonical_symbols);
  if (!allowed.ok || !blocked.ok) return { ok: false, reason: 'ROUTE_FILTERS_INVALID' };
  if (allowed.value !== undefined) {
    filters.allowedCanonicalSymbols = allowed.value;
    delete filters.allowed_canonical_symbols;
  }
  if (blocked.value !== undefined) {
    filters.blockedCanonicalSymbols = blocked.value;
    delete filters.blocked_canonical_symbols;
  }
  return { ok: true, filters };
}

function parseRouteInput(body = {}) {
  const sourceConnectionId = text(body.sourceConnectionId ?? body.source_connection_id);
  const sourceFeedId = text(body.sourceFeedId ?? body.source_feed_id);
  const destinationId = text(body.destinationId ?? body.destination_id);
  const priority = Number(body.priority ?? 100);
  if (!sourceConnectionId) return { ok: false, reason: 'SOURCE_CONNECTION_REQUIRED' };
  if (!destinationId) return { ok: false, reason: 'DESTINATION_REQUIRED' };
  if (!Number.isFinite(priority)) return { ok: false, reason: 'ROUTE_PRIORITY_INVALID' };
  const parsedFilters = parseRouteFilters(body.filters);
  if (!parsedFilters.ok) return parsedFilters;
  return {
    ok: true,
    input: {
      sourceConnectionId,
      sourceFeedId,
      destinationId,
      routeName: text(body.routeName ?? body.route_name),
      priority,
      filters: parsedFilters.filters,
    },
  };
}

async function encryptCredentialPayload(credentials, masterKey, encryptCredentials) {
  if (credentials == null || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new Error('DESTINATION_CREDENTIALS_INVALID');
  }
  if (!masterKey) throw new Error('DESTINATION_ENCRYPTION_NOT_CONFIGURED');
  return encryptCredentials(JSON.stringify({ version: 1, kind: 'destination', data: credentials }), masterKey);
}

function destinationItemMatch(pathname) {
  return pathname.match(/^\/api\/v1\/admin\/destinations\/([^/]+)$/);
}

function destinationActionMatch(pathname) {
  return pathname.match(/^\/api\/v1\/admin\/destinations\/([^/]+)\/(enable|disable|credentials)$/);
}

function templateItemMatch(pathname) {
  return pathname.match(/^\/api\/v1\/admin\/templates\/([^/]+)$/);
}

function routeItemMatch(pathname) {
  return pathname.match(/^\/api\/v1\/admin\/routes\/([^/]+)$/);
}

function routeActionMatch(pathname) {
  return pathname.match(/^\/api\/v1\/admin\/routes\/([^/]+)\/(enable|disable)$/);
}

export function createAdminDestinationStore(supabase) {
  if (supabase?.destinations && supabase?.routes) {
    const { destinations, routes } = supabase;
    return {
      listDestinations: (workspaceId) => destinations.listDestinations(workspaceId),
      createDestination: (workspaceId, input, cipher) => destinations.createDestination(workspaceId, input, cipher),
      updateDestination: (workspaceId, id, input) => destinations.updateDestination(workspaceId, id, input),
      setDestinationEnabled: (workspaceId, id, enabled) => destinations.setDestinationEnabled(workspaceId, id, enabled),
      replaceDestinationCredentials: (workspaceId, id, cipher) => destinations.replaceDestinationCredentials(workspaceId, id, cipher),
      removeDestination: (workspaceId, id) => destinations.removeDestination(workspaceId, id),
      listTemplates: (workspaceId) => destinations.listTemplates(workspaceId),
      createTemplate: (workspaceId, input) => destinations.createTemplate(workspaceId, input),
      updateTemplate: (workspaceId, id, input) => destinations.updateTemplate(workspaceId, id, input),
      listRoutes: (workspaceId) => routes.list(workspaceId),
      async createRoute(workspaceId, input) {
        const authority = await routes.validateAuthority(workspaceId, input.sourceConnectionId, input.destinationId, input.sourceFeedId ? [input.sourceFeedId] : []);
        if (!authority.ok) throw new Error(authority.reason || 'ROUTE_AUTHORITY_INVALID');
        return routes.insert({
          workspace_id: String(workspaceId),
          source_connection_id: input.sourceConnectionId,
          source_feed_id: input.sourceFeedId || null,
          destination_id: input.destinationId,
          route_name: input.routeName,
          priority: input.priority ?? 100,
          is_active: true,
          filters: input.filters || {},
        });
      },
      setRouteEnabled: (workspaceId, id, enabled) => routes.update(workspaceId, id, { is_active: Boolean(enabled) }),
      async removeRoute(workspaceId, id) {
        if (!(await routes.list(workspaceId)).some((route) => String(route.id) === String(id))) return false;
        await routes.delete(workspaceId, id);
        return true;
      },
    };
  }
  if (!supabase?.from) throw new TypeError('Supabase client is required');
  return {
    async listDestinations(workspaceId) {
      const { data, error } = await supabase.from('trading_destinations').select(DESTINATION_SELECT).eq('workspace_id', String(workspaceId)).order('created_at', { ascending: true });
      if (error) throw new Error('DESTINATION_LIST_FAILED');
      return data || [];
    },
    async createDestination(workspaceId, input, credentialCiphertext = null) {
      const row = {
        workspace_id: String(workspaceId),
        destination_type: input.destinationType,
        display_name: input.displayName,
        destination_ref: input.destinationRef,
        template_id: input.templateId || null,
        credential_ciphertext: credentialCiphertext,
        credential_connection_id: input.credentialConnectionId || null,
        settings: input.settings || {},
        is_active: false,
        health_status: 'DISABLED',
      };
      const { data, error } = await supabase.from('trading_destinations').insert(row).select(DESTINATION_SELECT).maybeSingle();
      if (error || !data) throw new Error('DESTINATION_CREATE_FAILED');
      return data;
    },
    async updateDestination(workspaceId, id, input) {
      const patch = {
        display_name: input.displayName,
        destination_ref: input.destinationRef,
        template_id: input.templateId || null,
        settings: input.settings || {},
      };
      if (hasOwn(input, 'credentialConnectionId')) patch.credential_connection_id = input.credentialConnectionId || null;
      const { data, error } = await supabase.from('trading_destinations').update(patch).eq('workspace_id', String(workspaceId)).eq('id', String(id)).select(DESTINATION_SELECT).maybeSingle();
      if (error) throw new Error('DESTINATION_UPDATE_FAILED');
      return data || null;
    },
    async setDestinationEnabled(workspaceId, id, enabled) {
      const patch = { is_active: Boolean(enabled), health_status: enabled ? 'PENDING' : 'DISABLED' };
      const { data, error } = await supabase.from('trading_destinations').update(patch).eq('workspace_id', String(workspaceId)).eq('id', String(id)).select(DESTINATION_SELECT).maybeSingle();
      if (error) throw new Error('DESTINATION_UPDATE_FAILED');
      return data || null;
    },
    async replaceDestinationCredentials(workspaceId, id, credentialCiphertext) {
      const patch = { credential_ciphertext: credentialCiphertext, credential_connection_id: null, health_status: 'PENDING' };
      const { data, error } = await supabase.from('trading_destinations').update(patch).eq('workspace_id', String(workspaceId)).eq('id', String(id)).select(DESTINATION_SELECT).maybeSingle();
      if (error) throw new Error('DESTINATION_CREDENTIALS_UPDATE_FAILED');
      return data || null;
    },
    async removeDestination(workspaceId, id) {
      const { data, error } = await supabase.from('trading_destinations').delete().eq('workspace_id', String(workspaceId)).eq('id', String(id)).select('id').maybeSingle();
      if (error) throw new Error('DESTINATION_DELETE_FAILED');
      return Boolean(data);
    },
    async listTemplates(workspaceId) {
      const { data, error } = await supabase.from('trading_destination_templates').select(TEMPLATE_SELECT).eq('workspace_id', String(workspaceId)).order('created_at', { ascending: true });
      if (error) throw new Error('TEMPLATE_LIST_FAILED');
      return data || [];
    },
    async createTemplate(workspaceId, input) {
      const row = {
        workspace_id: String(workspaceId),
        template_name: input.templateName,
        formatting_mode: input.formattingMode,
        parse_mode: input.parseMode,
        brand_name: input.brandName,
        header: input.header,
        footer: input.footer,
        disclaimer: input.disclaimer,
        emoji_style: input.emojiStyle,
        cleanup_rules: input.cleanupRules || {},
        layout: input.layout || {},
        is_default: Boolean(input.isDefault),
      };
      const { data, error } = await supabase.from('trading_destination_templates').insert(row).select(TEMPLATE_SELECT).maybeSingle();
      if (error || !data) throw new Error('TEMPLATE_CREATE_FAILED');
      return data;
    },
    async updateTemplate(workspaceId, id, input) {
      const patch = {
        template_name: input.templateName,
        formatting_mode: input.formattingMode,
        parse_mode: input.parseMode,
        brand_name: input.brandName,
        header: input.header,
        footer: input.footer,
        disclaimer: input.disclaimer,
        emoji_style: input.emojiStyle,
        cleanup_rules: input.cleanupRules || {},
        layout: input.layout || {},
        is_default: Boolean(input.isDefault),
      };
      const { data, error } = await supabase.from('trading_destination_templates').update(patch).eq('workspace_id', String(workspaceId)).eq('id', String(id)).select(TEMPLATE_SELECT).maybeSingle();
      if (error) throw new Error('TEMPLATE_UPDATE_FAILED');
      return data || null;
    },
    async listRoutes(workspaceId) {
      const { data, error } = await supabase.from('source_destination_routes').select(ROUTE_SELECT).eq('workspace_id', String(workspaceId)).order('priority', { ascending: true });
      if (error) throw new Error('ROUTE_LIST_FAILED');
      return data || [];
    },
    async createRoute(workspaceId, input) {
      const row = {
        workspace_id: String(workspaceId),
        source_connection_id: input.sourceConnectionId,
        source_feed_id: input.sourceFeedId || null,
        destination_id: input.destinationId,
        route_name: input.routeName,
        priority: input.priority ?? 100,
        is_active: true,
        filters: input.filters || {},
      };
      const { data, error } = await supabase.from('source_destination_routes').insert(row).select(ROUTE_SELECT).maybeSingle();
      if (error || !data) throw new Error('ROUTE_CREATE_FAILED');
      return data;
    },
    async setRouteEnabled(workspaceId, id, enabled) {
      const { data, error } = await supabase.from('source_destination_routes').update({ is_active: Boolean(enabled) }).eq('workspace_id', String(workspaceId)).eq('id', String(id)).select(ROUTE_SELECT).maybeSingle();
      if (error) throw new Error('ROUTE_UPDATE_FAILED');
      return data || null;
    },
    async removeRoute(workspaceId, id) {
      const { data, error } = await supabase.from('source_destination_routes').delete().eq('workspace_id', String(workspaceId)).eq('id', String(id)).select('id').maybeSingle();
      if (error) throw new Error('ROUTE_DELETE_FAILED');
      return Boolean(data);
    },
  };
}

export async function handleAuthorizedV1AdminDestinationsRequest(request, authorization, {
  destinationStore,
  env = {},
  encryptCredentials = encryptSecret,
} = {}) {
  const workspaceId = String(authorization?.workspace?.id ?? '').trim();
  if (!workspaceId) return json({ ok: false, reason: 'ADMIN_WORKSPACE_AUTHORITY_MISSING' }, 403);
  if (!destinationStore) return json({ ok: false, reason: 'DESTINATION_STORE_UNAVAILABLE' }, 503);
  const url = new URL(request.url);

  if (url.pathname === '/api/v1/admin/destinations') {
    if (request.method === 'GET') {
      if (!can(authorization, 'sources.read')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      try {
        const rows = await destinationStore.listDestinations(workspaceId);
        return json({ ok: true, workspaceId, destinations: rows.map(publicDestination) });
      } catch {
        return json({ ok: false, reason: 'DESTINATION_LIST_FAILED' }, 503);
      }
    }
    if (request.method === 'POST') {
      if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      const body = await readJson(request);
      if (body === null) return json({ ok: false, reason: 'INVALID_JSON' }, 400);
      const parsed = parseDestinationInput(body);
      if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400);
      if (parsed.input.templateId && parsed.input.destinationType !== 'telegram') {
        try {
          const templates = await destinationStore.listTemplates(workspaceId);
          const selected = (templates || []).find((item) => text(item.id) === parsed.input.templateId);
          if (selected && templateIsUpdatesOnly(selected)) {
            return json({ ok: false, reason: 'UPDATES_ONLY_TEMPLATE_TELEGRAM_ONLY' }, 400);
          }
        } catch {
          return json({ ok: false, reason: 'TEMPLATE_LOOKUP_FAILED' }, 503);
        }
      }
      let cipher = null;
      if (parsed.credentials != null) {
        try { cipher = await encryptCredentialPayload(parsed.credentials, env.TRADING_MASTER_KEY, encryptCredentials); } catch { return json({ ok: false, reason: 'DESTINATION_CREDENTIALS_INVALID' }, 400); }
      }
      try {
        const row = await destinationStore.createDestination(workspaceId, parsed.input, cipher);
        return json({ ok: true, workspaceId, destination: publicDestination(row) }, 201);
      } catch {
        return json({ ok: false, reason: 'DESTINATION_CREATE_FAILED' }, 503);
      }
    }
    return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, POST' });
  }

  const destinationItem = destinationItemMatch(url.pathname);
  if (destinationItem) {
    const id = decodeURIComponent(destinationItem[1]);
    if (request.method === 'DELETE') {
      if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      try {
        const removed = await destinationStore.removeDestination(workspaceId, id);
        if (!removed) return json({ ok: false, reason: 'DESTINATION_NOT_FOUND' }, 404);
        return json({ ok: true, workspaceId, deleted: true, destinationId: id });
      } catch {
        return json({ ok: false, reason: 'DESTINATION_DELETE_FAILED' }, 503);
      }
    }
    if (request.method !== 'PUT') return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'PUT, DELETE' });
    if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    const body = await readJson(request);
    if (body === null) return json({ ok: false, reason: 'INVALID_JSON' }, 400);
    const parsed = parseDestinationUpdateInput(body);
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400);
    if (parsed.input.templateId && typeof destinationStore.listDestinations === 'function' && typeof destinationStore.listTemplates === 'function') {
      try {
        const [destinations, templates] = await Promise.all([
          destinationStore.listDestinations(workspaceId),
          destinationStore.listTemplates(workspaceId),
        ]);
        const current = (destinations || []).find((item) => text(item.id) === id);
        const selected = (templates || []).find((item) => text(item.id) === parsed.input.templateId);
        const currentType = text(current?.destination_type ?? current?.destinationType).toLowerCase();
        if (current && selected && templateIsUpdatesOnly(selected) && currentType !== 'telegram') {
          return json({ ok: false, reason: 'UPDATES_ONLY_TEMPLATE_TELEGRAM_ONLY' }, 400);
        }
      } catch {
        return json({ ok: false, reason: 'TEMPLATE_LOOKUP_FAILED' }, 503);
      }
    }
    try {
      const row = await destinationStore.updateDestination(workspaceId, id, parsed.input);
      if (!row) return json({ ok: false, reason: 'DESTINATION_NOT_FOUND' }, 404);
      return json({ ok: true, workspaceId, destination: publicDestination(row) });
    } catch {
      return json({ ok: false, reason: 'DESTINATION_UPDATE_FAILED' }, 503);
    }
  }

  const destinationAction = destinationActionMatch(url.pathname);
  if (destinationAction) {
    const id = decodeURIComponent(destinationAction[1]);
    const action = destinationAction[2];
    if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    if (action === 'credentials') {
      if (request.method !== 'PUT') return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'PUT' });
      const body = await readJson(request);
      if (body === null) return json({ ok: false, reason: 'INVALID_JSON' }, 400);
      let cipher;
      try { cipher = await encryptCredentialPayload(body.credentials, env.TRADING_MASTER_KEY, encryptCredentials); } catch { return json({ ok: false, reason: 'DESTINATION_CREDENTIALS_INVALID' }, 400); }
      try {
        const row = await destinationStore.replaceDestinationCredentials(workspaceId, id, cipher);
        if (!row) return json({ ok: false, reason: 'DESTINATION_NOT_FOUND' }, 404);
        return json({ ok: true, workspaceId, destination: publicDestination(row) });
      } catch {
        return json({ ok: false, reason: 'DESTINATION_CREDENTIALS_UPDATE_FAILED' }, 503);
      }
    }
    if (request.method !== 'POST') return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    try {
      const row = await destinationStore.setDestinationEnabled(workspaceId, id, action === 'enable');
      if (!row) return json({ ok: false, reason: 'DESTINATION_NOT_FOUND' }, 404);
      return json({ ok: true, workspaceId, destination: publicDestination(row) });
    } catch {
      return json({ ok: false, reason: 'DESTINATION_UPDATE_FAILED' }, 503);
    }
  }

  if (url.pathname === '/api/v1/admin/templates') {
    if (request.method === 'GET') {
      if (!can(authorization, 'sources.read')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      try {
        const rows = await destinationStore.listTemplates(workspaceId);
        return json({ ok: true, workspaceId, templates: rows.map(publicTemplate) });
      } catch {
        return json({ ok: false, reason: 'TEMPLATE_LIST_FAILED' }, 503);
      }
    }
    if (request.method === 'POST') {
      if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      const body = await readJson(request);
      if (body === null) return json({ ok: false, reason: 'INVALID_JSON' }, 400);
      const parsed = parseTemplateInput(body);
      if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400);
      try {
        const row = await destinationStore.createTemplate(workspaceId, parsed.input);
        return json({ ok: true, workspaceId, template: publicTemplate(row) }, 201);
      } catch {
        return json({ ok: false, reason: 'TEMPLATE_CREATE_FAILED' }, 503);
      }
    }
    return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, POST' });
  }

  const templateItem = templateItemMatch(url.pathname);
  if (templateItem) {
    if (request.method !== 'PUT') return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'PUT' });
    if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    const body = await readJson(request);
    if (body === null) return json({ ok: false, reason: 'INVALID_JSON' }, 400);
    const parsed = parseTemplateInput(body);
    if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400);
    const templateId = decodeURIComponent(templateItem[1]);
    if (templateIsUpdatesOnly({ layout: parsed.input.layout })) {
      try {
        const destinations = await destinationStore.listDestinations(workspaceId);
        const conflicts = (destinations || []).filter((item) => {
          const assigned = text(item.template_id ?? item.templateId);
          const type = text(item.destination_type ?? item.destinationType).toLowerCase();
          return assigned === templateId && type !== 'telegram';
        });
        if (conflicts.length) return json({ ok: false, reason: 'UPDATES_ONLY_TEMPLATE_HAS_NON_TELEGRAM_DESTINATIONS' }, 409);
      } catch {
        return json({ ok: false, reason: 'DESTINATION_LIST_FAILED' }, 503);
      }
    }
    try {
      const row = await destinationStore.updateTemplate(workspaceId, templateId, parsed.input);
      if (!row) return json({ ok: false, reason: 'TEMPLATE_NOT_FOUND' }, 404);
      return json({ ok: true, workspaceId, template: publicTemplate(row) });
    } catch {
      return json({ ok: false, reason: 'TEMPLATE_UPDATE_FAILED' }, 503);
    }
  }

  if (url.pathname === '/api/v1/admin/routes') {
    if (request.method === 'GET') {
      if (!can(authorization, 'sources.read')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      try {
        const rows = await destinationStore.listRoutes(workspaceId);
        return json({ ok: true, workspaceId, routes: rows.map(publicRoute) });
      } catch {
        return json({ ok: false, reason: 'ROUTE_LIST_FAILED' }, 503);
      }
    }
    if (request.method === 'POST') {
      if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
      const body = await readJson(request);
      if (body === null) return json({ ok: false, reason: 'INVALID_JSON' }, 400);
      const parsed = parseRouteInput(body);
      if (!parsed.ok) return json({ ok: false, reason: parsed.reason }, 400);
      try {
        const row = await destinationStore.createRoute(workspaceId, parsed.input);
        return json({ ok: true, workspaceId, route: publicRoute(row) }, 201);
      } catch {
        return json({ ok: false, reason: 'ROUTE_CREATE_FAILED' }, 503);
      }
    }
    return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, POST' });
  }

  const routeItem = routeItemMatch(url.pathname);
  if (routeItem) {
    if (request.method !== 'DELETE') return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'DELETE' });
    if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    const id = decodeURIComponent(routeItem[1]);
    try {
      const removed = await destinationStore.removeRoute(workspaceId, id);
      if (!removed) return json({ ok: false, reason: 'ROUTE_NOT_FOUND' }, 404);
      return json({ ok: true, workspaceId, deleted: true, routeId: id });
    } catch {
      return json({ ok: false, reason: 'ROUTE_DELETE_FAILED' }, 503);
    }
  }

  const routeAction = routeActionMatch(url.pathname);
  if (routeAction) {
    if (request.method !== 'POST') return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    if (!can(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    try {
      const row = await destinationStore.setRouteEnabled(workspaceId, decodeURIComponent(routeAction[1]), routeAction[2] === 'enable');
      if (!row) return json({ ok: false, reason: 'ROUTE_NOT_FOUND' }, 404);
      return json({ ok: true, workspaceId, route: publicRoute(row) });
    } catch {
      return json({ ok: false, reason: 'ROUTE_UPDATE_FAILED' }, 503);
    }
  }

  return json({ ok: false, reason: 'ADMIN_DESTINATION_ROUTE_NOT_FOUND' }, 404);
}
