import { authorizeV1AdminRequest } from './v1_admin.js';
import { hasTradingPermission } from '../security/trading_permissions.js';
import { canUseDestinationType, isAccessCodeProvisionedWorkspace } from '../security/trading_entitlements.js';
import { groupLogicalRoutes, inspectLogicalRouteEdit, planLogicalRouteReconcile } from '../routes/logical_route_admin.js';

function text(value) {
  return String(value ?? '').trim();
}

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

async function defaultSupabaseFactory() {
  throw new Error('TRADING_STORAGE_RUNTIME_REQUIRED');
}

function normalizeSymbols(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('ROUTE_FILTERS_INVALID');
  return [...new Set(value.map((item) => text(item).toUpperCase()).filter(Boolean))];
}

function normalizeFilters(value) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ROUTE_FILTERS_INVALID');
  const out = { ...value };
  const allowed = normalizeSymbols(value.allowedCanonicalSymbols ?? value.allowed_canonical_symbols);
  const blocked = normalizeSymbols(value.blockedCanonicalSymbols ?? value.blocked_canonical_symbols);
  delete out.allowed_canonical_symbols;
  delete out.blocked_canonical_symbols;
  if (allowed.length) out.allowedCanonicalSymbols = allowed;
  else delete out.allowedCanonicalSymbols;
  if (blocked.length) out.blockedCanonicalSymbols = blocked;
  else delete out.blockedCanonicalSymbols;
  return out;
}

function permission(authorization, name) {
  return hasTradingPermission(authorization?.membership?.role, name);
}

function arrayOfIds(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(text).filter(Boolean))];
}

function sameStringSet(left = [], right = []) {
  const a = [...new Set(left.map(text).filter(Boolean))].sort();
  const b = [...new Set(right.map(text).filter(Boolean))].sort();
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameFilters(left, right) {
  return JSON.stringify(normalizeFilters(left)) === JSON.stringify(normalizeFilters(right));
}

async function listLogicalRoutes(supabase, workspaceId, persistenceRuntime = null) {
  if (persistenceRuntime) return groupLogicalRoutes(await persistenceRuntime.routes.list(String(workspaceId)));
  const { data, error } = await supabase.from('source_destination_routes').select('id,workspace_id,source_connection_id,source_feed_id,destination_id,route_name,priority,is_active,filters').eq('workspace_id', workspaceId).order('priority', { ascending: true });
  if (error) throw new Error('LOGICAL_ROUTE_LIST_FAILED');
  return groupLogicalRoutes(data || []);
}

async function validateAuthorityObjects(supabase, authorization, sourceConnectionId, destinationId, selectedFeedIds, persistenceRuntime = null, retainedFeedIds = []) {
  const workspaceId = String(authorization.workspace.id);
  if (persistenceRuntime) {
    const result = await persistenceRuntime.routes.validateAuthority(workspaceId, sourceConnectionId, destinationId, selectedFeedIds, retainedFeedIds);
    if (!result.ok) return { ok: false, status: result.reason === 'SOURCE_NOT_FOUND' || result.reason === 'DESTINATION_NOT_FOUND' ? 404 : 400, reason: result.reason };
    if (isAccessCodeProvisionedWorkspace(authorization) && !canUseDestinationType(authorization, result.destinationType)) return { ok: false, status: 403, reason: 'TRADING_ENTITLEMENT_REQUIRED' };
    return { ok: true };
  }
  const [{ data: source, error: sourceError }, { data: destination, error: destinationError }] = await Promise.all([
    supabase.from('source_connections').select('id').eq('workspace_id', workspaceId).eq('id', sourceConnectionId).maybeSingle(),
    supabase.from('trading_destinations').select('id,destination_type').eq('workspace_id', workspaceId).eq('id', destinationId).maybeSingle(),
  ]);
  if (sourceError || destinationError) throw new Error('LOGICAL_ROUTE_AUTHORITY_LOOKUP_FAILED');
  if (!source) return { ok: false, status: 404, reason: 'SOURCE_NOT_FOUND' };
  if (!destination) return { ok: false, status: 404, reason: 'DESTINATION_NOT_FOUND' };
  if (isAccessCodeProvisionedWorkspace(authorization)
    && !canUseDestinationType(authorization, destination.destination_type)) {
    return { ok: false, status: 403, reason: 'TRADING_ENTITLEMENT_REQUIRED' };
  }

  if (selectedFeedIds.length) {
    const { data: feeds, error } = await supabase.from('source_feeds')
      .select('id,is_active')
      .eq('workspace_id', workspaceId)
      .eq('source_connection_id', sourceConnectionId)
      .in('id', selectedFeedIds);
    if (error) throw new Error('SOURCE_FEED_LOOKUP_FAILED');
    const found = new Set((feeds || []).filter(row => row.is_active === true || retainedFeedIds.includes(text(row.id))).map((row) => text(row.id)));
    if (selectedFeedIds.some((id) => !found.has(id))) {
      return { ok: false, status: 400, reason: 'SOURCE_FEED_SELECTION_INVALID' };
    }
  }
  return { ok: true };
}

async function readRoutePair(supabase, workspaceId, sourceConnectionId, destinationId, persistenceRuntime = null) {
  if (persistenceRuntime) return persistenceRuntime.routes.listPair(String(workspaceId), String(sourceConnectionId), String(destinationId));
  const { data, error } = await supabase.from('source_destination_routes')
    .select('id,workspace_id,source_connection_id,source_feed_id,destination_id,route_name,priority,is_active,filters')
    .eq('workspace_id', workspaceId)
    .eq('source_connection_id', sourceConnectionId)
    .eq('destination_id', destinationId)
    .order('priority', { ascending: true });
  if (error) throw new Error('LOGICAL_ROUTE_READ_FAILED');
  return data || [];
}

async function reconcileLogicalRoute(request, authorization, supabase, persistenceRuntime = null) {
  const workspaceId = String(authorization.workspace.id);
  const body = await readJson(request);
  if (!body) return json({ ok: false, reason: 'INVALID_JSON' }, 400);

  const sourceConnectionId = text(body.sourceConnectionId ?? body.source_connection_id);
  const destinationId = text(body.destinationId ?? body.destination_id);
  const previousSourceConnectionId = text(body.previousSourceConnectionId ?? body.previous_source_connection_id) || sourceConnectionId;
  const previousDestinationId = text(body.previousDestinationId ?? body.previous_destination_id) || destinationId;
  const previousRouteIds = arrayOfIds(body.previousRouteIds ?? body.previous_route_ids);
  const moving = previousSourceConnectionId !== sourceConnectionId || previousDestinationId !== destinationId;
  const mode = text(body.mode).toLowerCase();
  if (!sourceConnectionId) return json({ ok: false, reason: 'SOURCE_CONNECTION_REQUIRED' }, 400);
  if (!destinationId) return json({ ok: false, reason: 'DESTINATION_REQUIRED' }, 400);
  if (!['all', 'selective'].includes(mode)) return json({ ok: false, reason: 'ROUTE_MODE_INVALID' }, 400);

  const selectedFeedIds = arrayOfIds(body.selectedFeedIds);
  if (mode === 'selective' && selectedFeedIds.length === 0) {
    return json({ ok: false, reason: 'ROUTE_FEEDS_REQUIRED' }, 400);
  }
  if (mode === 'all' && selectedFeedIds.length) {
    return json({ ok: false, reason: 'ROUTE_ALL_CHANNELS_AMBIGUOUS' }, 400);
  }

  let filters;
  try { filters = normalizeFilters(body.filters); }
  catch { return json({ ok: false, reason: 'ROUTE_FILTERS_INVALID' }, 400); }
  const priority = Number(body.priority ?? 100);
  if (!Number.isFinite(priority)) return json({ ok: false, reason: 'ROUTE_PRIORITY_INVALID' }, 400);

  let previousPairRows;
  try { previousPairRows = await readRoutePair(supabase, workspaceId, previousSourceConnectionId, previousDestinationId, persistenceRuntime); }
  catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_READ_FAILED' }, 503); }

  const scope = inspectLogicalRouteEdit({
    pairRows: previousPairRows,
    previousRouteIds,
    selectedFeedIds,
    mode,
  });

  if (previousRouteIds.length && scope.missingPreviousRouteIds.length) {
    return json({ ok: false, reason: 'LOGICAL_ROUTE_STALE_EDIT', missingRouteIds: scope.missingPreviousRouteIds }, 409);
  }
  if (previousRouteIds.length && !scope.editingRows.length) {
    return json({ ok: false, reason: 'LOGICAL_ROUTE_NOT_FOUND' }, 404);
  }

  // A disabled feed may remain on the exact same route only. It cannot be newly
  // selected or moved to a different source/destination. Derive this exception
  // exclusively from workspace-scoped existing rows, never from client input.
  const retainedFeedIds = moving ? [] : scope.editingRows.map(row => text(row.source_feed_id ?? row.sourceFeedId)).filter(Boolean);
  let authority;
  try { authority = await validateAuthorityObjects(supabase, authorization, sourceConnectionId, destinationId, selectedFeedIds, persistenceRuntime, retainedFeedIds); }
  catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_AUTHORITY_LOOKUP_FAILED' }, 503); }
  if (!authority.ok) return json({ ok: false, reason: authority.reason }, authority.status);

  if (!previousRouteIds.length && !moving) {
    if (mode === 'all' && previousPairRows.length) {
      return json({ ok: false, reason: 'LOGICAL_ROUTE_TARGET_EXISTS_EDIT_INSTEAD' }, 409);
    }
    if (mode === 'selective' && scope.siblingDefaultRouteIds.length) {
      return json({ ok: false, reason: 'LOGICAL_ROUTE_DEFAULT_EXISTS_EDIT_INSTEAD' }, 409);
    }
  }

  if (mode === 'selective' && scope.overlappingFeedRouteIds.length) {
    return json({ ok: false, reason: 'LOGICAL_ROUTE_FEED_CONFLICT', conflictingRouteIds: scope.overlappingFeedRouteIds }, 409);
  }
  if (mode === 'all' && scope.activeSiblingSelectiveRouteIds.length) {
    return json({ ok: false, reason: 'LOGICAL_ROUTE_ALL_CHANNELS_CONFLICT', conflictingRouteIds: scope.activeSiblingSelectiveRouteIds }, 409);
  }

  if (moving) {
    if (!scope.editingRows.length) return json({ ok: false, reason: 'LOGICAL_ROUTE_NOT_FOUND' }, 404);
    let targetRows;
    try { targetRows = await readRoutePair(supabase, workspaceId, sourceConnectionId, destinationId, persistenceRuntime); }
    catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_READ_FAILED' }, 503); }
    if (targetRows.length) {
      return json({ ok: false, reason: 'LOGICAL_ROUTE_TARGET_EXISTS' }, 409);
    }
  }

  let plan;
  try {
    plan = planLogicalRouteReconcile({
      existingRows: scope.editingRows,
      sourceConnectionId,
      destinationId,
      mode,
      selectedFeedIds,
      settings: {
        routeName: text(body.routeName ?? body.route_name) || null,
        priority,
        filters,
        enabled: body.enabled !== false,
      },
    });
  } catch (error) {
    return json({ ok: false, reason: text(error?.message) || 'LOGICAL_ROUTE_INVALID' }, 400);
  }

  // Fail-closed ordering: remove stale/broad rows from THIS logical group first,
  // then update reusable rows, then add new selected rows. Sibling logical groups
  // are never included in the change set. A partial failure can narrow authority
  // but cannot silently broaden it; retrying the same request is idempotent.
  if (persistenceRuntime?.routes?.reconcileSelection) {
    try { await persistenceRuntime.routes.reconcileSelection(workspaceId, plan, scope.editingRows); }
    catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_RECONCILE_FAILED' }, 409); }
  } else {
  if (plan.deleteIds.length) {
    try { if (persistenceRuntime) { for (const id of plan.deleteIds) await persistenceRuntime.routes.delete(workspaceId, id); } else { const { error } = await supabase.from('source_destination_routes').delete().eq('workspace_id', workspaceId).in('id', plan.deleteIds); if (error) throw error; } }
    catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_RECONCILE_FAILED' }, 503); }
  }

  for (const item of plan.updates) {
    const before = scope.editingRows.find(row => text(row.id) === item.id);
    if (before && text(before.source_connection_id) === text(item.patch.source_connection_id)
      && text(before.destination_id) === text(item.patch.destination_id)
      && text(before.source_feed_id) === text(item.patch.source_feed_id)
      && text(before.route_name) === text(item.patch.route_name)
      && Number(before.priority ?? 100) === item.patch.priority
      && (before.is_active !== false) === item.patch.is_active
      && sameFilters(before.filters, item.patch.filters)) continue;
    try { if (persistenceRuntime) await persistenceRuntime.routes.update(workspaceId, item.id, item.patch); else { const { error } = await supabase.from('source_destination_routes').update({ ...item.patch, updated_at: new Date().toISOString() }).eq('workspace_id', workspaceId).eq('id', item.id); if (error) throw error; } }
    catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_RECONCILE_FAILED' }, 503); }
  }

  for (const item of plan.inserts) {
    const route = { workspace_id: workspaceId, source_connection_id: item.source_connection_id || sourceConnectionId, destination_id: item.destination_id || destinationId, source_feed_id: item.source_feed_id, route_name: item.route_name, priority: item.priority, filters: safeObject(item.filters), is_active: item.is_active };
    try { if (persistenceRuntime) await persistenceRuntime.routes.insert(route); else { const { error } = await supabase.from('source_destination_routes').insert(route); if (error) throw error; } }
    catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_RECONCILE_FAILED' }, 503); }
  }

  }
  let logicalRoutes;
  try { logicalRoutes = await listLogicalRoutes(supabase, workspaceId, persistenceRuntime); }
  catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_LIST_FAILED' }, 503); }
  const logicalRoute = logicalRoutes.find((item) =>
    item.sourceConnectionId === sourceConnectionId
    && item.destinationId === destinationId
    && item.mode === mode
    && item.routeName === (text(body.routeName ?? body.route_name) || null)
    && Number(item.priority) === priority
    && item.enabled === (body.enabled !== false)
    && sameFilters(item.filters, filters)
    && (mode === 'all' || sameStringSet(item.selectedFeedIds, selectedFeedIds))) || null;
  if (!logicalRoute) return json({ ok: false, reason: 'LOGICAL_ROUTE_READBACK_MISMATCH' }, 409);
  return json({ ok: true, workspaceId, logicalRoute });
}

async function deleteLogicalRoute(request, authorization, supabase, persistenceRuntime = null) {
  const workspaceId = String(authorization.workspace.id);
  const body = await readJson(request);
  if (!body) return json({ ok: false, reason: 'INVALID_JSON' }, 400);

  const sourceConnectionId = text(body.sourceConnectionId ?? body.source_connection_id);
  const destinationId = text(body.destinationId ?? body.destination_id);
  const previousRouteIds = arrayOfIds(body.previousRouteIds ?? body.previous_route_ids);
  if (!sourceConnectionId) return json({ ok: false, reason: 'SOURCE_CONNECTION_REQUIRED' }, 400);
  if (!destinationId) return json({ ok: false, reason: 'DESTINATION_REQUIRED' }, 400);
  if (!previousRouteIds.length) return json({ ok: false, reason: 'LOGICAL_ROUTE_NOT_FOUND' }, 404);

  let pairRows;
  try { pairRows = await readRoutePair(supabase, workspaceId, sourceConnectionId, destinationId, persistenceRuntime); }
  catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_READ_FAILED' }, 503); }

  const found = new Set(pairRows.map((row) => text(row.id)).filter(Boolean));
  const missing = previousRouteIds.filter((id) => !found.has(id));
  if (missing.length) return json({ ok: false, reason: 'LOGICAL_ROUTE_STALE_EDIT', missingRouteIds: missing }, 409);

  try { if (persistenceRuntime?.routes?.reconcileSelection) { const selected = new Set(previousRouteIds); await persistenceRuntime.routes.reconcileSelection(workspaceId, { deleteIds: previousRouteIds, updates: [], inserts: [] }, pairRows.filter(row => selected.has(text(row.id)))); } else if (persistenceRuntime) { for (const id of previousRouteIds) await persistenceRuntime.routes.delete(workspaceId, id); } else { const { error } = await supabase.from('source_destination_routes').delete().eq('workspace_id', workspaceId).eq('source_connection_id', sourceConnectionId).eq('destination_id', destinationId).in('id', previousRouteIds); if (error) throw error; } }
  catch { return json({ ok: false, reason: 'LOGICAL_ROUTE_RECONCILE_FAILED' }, 503); }

  return json({ ok: true, workspaceId, deleted: true, routeIds: previousRouteIds });
}

export function isLogicalRouteAdminRequest(request) {
  const url = new URL(request.url);
  return url.pathname === '/api/v1/admin/logical-routes'
    || url.pathname === '/api/v1/admin/logical-routes/reconcile';
}

export async function handleV1AdminLogicalRoutesRequest(request, env = {}, {
  supabaseFactory = defaultSupabaseFactory,
  authorizeFn = authorizeV1AdminRequest,
  persistenceRuntime = null,
} = {}) {
  if (!isLogicalRouteAdminRequest(request)) return null;
  let supabase = null;
  if (!persistenceRuntime) { try { supabase = await supabaseFactory(env); } catch { return json({ ok: false, reason: 'ADMIN_DATABASE_UNAVAILABLE' }, 503); } }
  const authorization = await authorizeFn(request, env, { supabase, ...(persistenceRuntime ? { workspaceAccess: persistenceRuntime.workspaceAccess, accessCodeStore: persistenceRuntime.accessCodes, membershipStore: persistenceRuntime.workspaceAccess, hostnameStore: persistenceRuntime.hostnames } : {}) });
  if (!authorization?.ok) return json({ ok: false, reason: authorization?.reason || 'ADMIN_FORBIDDEN' }, authorization?.status || 403);

  const url = new URL(request.url);
  if (url.pathname === '/api/v1/admin/logical-routes' && request.method === 'GET') {
    if (!permission(authorization, 'sources.read')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    try {
      return json({ ok: true, workspaceId: String(authorization.workspace.id), logicalRoutes: await listLogicalRoutes(supabase, String(authorization.workspace.id), persistenceRuntime) });
    } catch {
      return json({ ok: false, reason: 'LOGICAL_ROUTE_LIST_FAILED' }, 503);
    }
  }

  if (url.pathname === '/api/v1/admin/logical-routes/reconcile' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    if (!permission(authorization, 'sources.write')) return json({ ok: false, reason: 'TRADING_PERMISSION_DENIED' }, 403);
    if (request.method === 'DELETE') return deleteLogicalRoute(request, authorization, supabase, persistenceRuntime);
    return reconcileLogicalRoute(request, authorization, supabase, persistenceRuntime);
  }

  return json({ ok: false, reason: 'METHOD_NOT_ALLOWED' }, 405);
}
