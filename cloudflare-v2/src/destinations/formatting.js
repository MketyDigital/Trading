import { classifyUpdateEvent, isUpdatesOnlyTemplate, hasNewTradeInstruction } from './route_filters.js';

function asText(value) {
  return value == null ? '' : String(value);
}

function normalizeComparable(value) {
  if (Array.isArray(value)) return value.map(normalizeComparable);
  if (value && typeof value === 'object') {
    if (value.canonical) return String(value.canonical).toUpperCase();
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeComparable(item);
    return out;
  }
  if (typeof value === 'number') return Number(value);
  return value == null ? null : String(value).toUpperCase();
}

function numbersEqual(left, right) {
  if (left == null && right == null) return true;
  const a = Number(left);
  const b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-9;
}

function symbolOf(intent = {}) {
  return String(intent.symbol?.canonical ?? intent.symbol ?? '').trim().toUpperCase();
}

function entryOf(intent = {}) {
  const entry = intent.entry || {};
  if (entry.kind === 'PRICE') return { kind: 'PRICE', value: Number(entry.value) };
  if (entry.kind === 'RANGE') return { kind: 'RANGE', min: Number(entry.min), max: Number(entry.max) };
  if (entry.kind === 'MARKET') return { kind: 'MARKET' };
  return normalizeComparable(entry);
}

export function assertSemanticsPreserved(before = {}, after = {}) {
  if (symbolOf(before) !== symbolOf(after)) return { ok: false, reason: 'SYMBOL_CHANGED' };
  if (String(before.side ?? '').toUpperCase() !== String(after.side ?? '').toUpperCase()) return { ok: false, reason: 'SIDE_CHANGED' };
  if (String(before.orderType ?? before.order_type ?? '').toUpperCase() !== String(after.orderType ?? after.order_type ?? '').toUpperCase()) return { ok: false, reason: 'ORDER_TYPE_CHANGED' };

  const beforeEntry = entryOf(before);
  const afterEntry = entryOf(after);
  if (JSON.stringify(beforeEntry) !== JSON.stringify(afterEntry)) return { ok: false, reason: 'ENTRY_CHANGED' };
  if (!numbersEqual(before.stopLoss ?? before.stop_loss, after.stopLoss ?? after.stop_loss)) return { ok: false, reason: 'STOP_LOSS_CHANGED' };

  const beforeTargets = Array.isArray(before.takeProfits ?? before.take_profits) ? before.takeProfits ?? before.take_profits : [];
  const afterTargets = Array.isArray(after.takeProfits ?? after.take_profits) ? after.takeProfits ?? after.take_profits : [];
  if (beforeTargets.length !== afterTargets.length) return { ok: false, reason: 'TAKE_PROFITS_CHANGED' };
  for (let i = 0; i < beforeTargets.length; i += 1) {
    if (!numbersEqual(beforeTargets[i], afterTargets[i])) return { ok: false, reason: 'TAKE_PROFITS_CHANGED' };
  }

  return { ok: true };
}

function cleanRawText(rawText, cleanupRules = {}) {
  let lines = asText(rawText).split(/\r?\n/);
  const blocked = Array.isArray(cleanupRules.removeLinesContaining) ? cleanupRules.removeLinesContaining.map(asText).filter(Boolean) : [];
  if (blocked.length) {
    lines = lines.filter((line) => !blocked.some((needle) => line.includes(needle)));
  }

  const patterns = Array.isArray(cleanupRules.removeLinePatterns) ? cleanupRules.removeLinePatterns.map(asText).filter(Boolean) : [];
  if (patterns.length) {
    const compiled = patterns.flatMap((pattern) => {
      try { return [new RegExp(pattern, 'i')]; } catch { return []; }
    });
    if (compiled.length) lines = lines.filter((line) => !compiled.some((pattern) => pattern.test(line)));
  }
  let text = lines.join('\n').trim();
  if (cleanupRules.removeLinks === true) {
    text = text.replace(/https?:\/\/\S+/gi, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  return text;
}

function htmlEscape(value) {
  return asText(value).replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
}

function renderEntry(entry = {}) {
  if (entry.kind === 'PRICE') return String(entry.value);
  if (entry.kind === 'RANGE') return `${entry.min} - ${entry.max}`;
  return 'Market';
}

function renderTemplate({ interpretation = {} }, template = {}) {
  const intent = interpretation.intent || {};
  const brand = asText(template.brandName ?? template.brand_name).trim();
  const header = asText(template.header).trim();
  const footer = asText(template.footer ?? template.disclaimer).trim();
  const targets = Array.isArray(intent.takeProfits) ? intent.takeProfits : [];
  const lines = [];
  if (brand) lines.push(`<b>${htmlEscape(brand)}</b>`);
  if (header) lines.push(htmlEscape(header));
  lines.push(`Pair: <b>${htmlEscape(symbolOf(intent))}</b>`);
  lines.push(`Action: <b>${htmlEscape(intent.side)}</b>`);
  lines.push(`Order: ${htmlEscape(intent.orderType || 'MARKET')}`);
  lines.push(`Entry: ${htmlEscape(renderEntry(intent.entry || { kind: 'MARKET' }))}`);
  if (intent.stopLoss != null) lines.push(`SL: ${htmlEscape(intent.stopLoss)}`);
  targets.forEach((target, index) => lines.push(`TP${index + 1}: ${htmlEscape(target)}`));
  if (footer) lines.push('', htmlEscape(footer));
  return lines.join('\n');
}

// Updates-only content is intentionally extractive: AI must not authorize a post,
// invent performance, or bypass cleanup. The selected portal identity is added
// after source content has been filtered. No raw fallback on this path.
export function formatStrictUpdate(input = {}, template = {}) {
  const raw = asText(input.rawText);
  const category = classifyUpdateEvent(input.interpretation || {}, { ...(input.event || {}), text: raw });
  if (!category || hasNewTradeInstruction(raw)) return { ok:false, reason:'ROUTE_UPDATE_EVENT_NOT_ALLOWED' };
  const rules = template.cleanupRules ?? template.cleanup_rules ?? {};
  const clean = cleanRawText(raw, rules)
    .replace(/https?:\/\/[^\s<>]+|(?:www\.|t\.me\/|telegram\.me\/)[^\s<>]+/gi,'')
    .replace(/(?:^|[\s(])@[\w]{2,}/g,' ')
    .replace(/(?:^|\s)#[\w]+/g,' ')
    .replace(/<[^>\n]+>/g,'');
  const lines = clean.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const result = [];
  for (const line of lines) {
    if (/^[\p{P}\p{S}\s]+$/u.test(line)) continue;
    if (/\b(?:join|subscribe|contact|dm|message|follow|sign\s*up|register|deposit|affiliate|promo|discount|membership|limited offer|link in bio|vip access)\b/i.test(line)) continue;
    // Retain only meaningful notification, market commentary or result lines.
    // Short bare source signatures are not meaningful update content.
    if (/^(?:[\p{L}\p{N}_. -]+\s+)?(?:forex|signals?|trading|vip|indices|academy|team|official)\s*[^\p{L}\p{N}]*$/iu.test(line)) continue;
    const meaningful = /\b(?:tp\s*\d*|sl|take\s*profit|stop\s*loss|target|hit|reached|secured|achieved|round[ -]?up|recap|summary|results|analysis|market|price|trend|support|resistance|bullish|bearish|breakout|momentum|volatility|consolidat|pips?|points?|trades?|wins?|losses?|profit|loss|risk|week|month|day|session|candle|liquidity|zone|level|closed|reversal)\b/i.test(line)
      || /\b\d+(?:\.\d+)?\s*(?:%|pips?|points?)\b/i.test(line)
      || ((category === 'ANALYSIS' || category.endsWith('_ROUNDUP')) && line.split(/\s+/).length >= 5 && /[.!?]$/.test(line));
    if (meaningful) result.push(line);
  }
  if (!result.length) return {ok:false,reason:'DESTINATION_FORMAT_EMPTY_AFTER_CLEANUP'};
  const policy = template.layout?.deliveryPolicy ?? template.layout?.delivery_policy ?? {};
  const heading = policy.prependHeader === false ? '' : asText(template.header).trim() || 'FROM VIP';
  const brand = asText(template.brandName ?? template.brand_name).trim();
  const footer = asText(template.footer).trim();
  const disclaimer = asText(template.disclaimer).trim();
  const body = result.filter(line=>![heading,brand,footer,disclaimer].some(x=>x&&x.toLowerCase()===line.toLowerCase())).join('\n');
  if (!body) return {ok:false,reason:'DESTINATION_FORMAT_EMPTY_AFTER_CLEANUP'};
  return {ok:true,text:[...new Set([heading,brand,body,footer,disclaimer].filter(Boolean))].join('\n\n'),parseMode:'plain'};
}

export function formatTelegramDestinationMessage(input = {}, template = {}) {
  const mode = String(input.mode ?? template.formattingMode ?? template.formatting_mode ?? 'template').trim() || 'template';
  const parseMode = String(template.parseMode ?? template.parse_mode ?? (mode === 'none' || mode === 'clean' ? 'plain' : 'HTML'));

  if (mode === 'none') {
    return { ok: true, text: asText(input.rawText), parseMode: 'plain' };
  }

  if (mode === 'clean' && isUpdatesOnlyTemplate(template)) return formatStrictUpdate(input, template);

  if (mode === 'clean') {
    const cleaned = cleanRawText(input.rawText, template.cleanupRules ?? template.cleanup_rules ?? {});
    const layout = template.layout && typeof template.layout === 'object' && !Array.isArray(template.layout)
      ? template.layout : {};
    const rawPolicy = layout.deliveryPolicy ?? layout.delivery_policy;
    const policy = rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy) ? rawPolicy : {};
    const shouldPrependHeading = String(policy.mode ?? policy.type ?? '').trim().toLowerCase() === 'updates_only'
      && policy.prependHeader === true;
    const heading = shouldPrependHeading ? asText(template.header).trim() : '';
    return {
      ok: Boolean(cleaned),
      text: cleaned ? (heading ? `${heading}\n\n${cleaned}` : cleaned) : '',
      parseMode: 'plain',
      ...(cleaned ? {} : { reason: 'DESTINATION_FORMAT_EMPTY_AFTER_CLEANUP' }),
    };
  }

  if (mode === 'template' || mode === 'ai_then_fallback') {
    if (!input.interpretation?.intent) return { ok: false, reason: 'CANONICAL_INTENT_REQUIRED' };
    return { ok: true, text: renderTemplate(input, template), parseMode };
  }

  return { ok: false, reason: 'FORMAT_MODE_UNSUPPORTED' };
}
