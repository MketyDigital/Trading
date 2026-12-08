import test from 'node:test';
import assert from 'node:assert/strict';

import { renderEnterpriseTradingPortal } from '../src/dashboard_enterprise_portal.js';

test('enterprise portal exposes a reusable updates-only Telegram template builder', () => {
  const html = renderEnterpriseTradingPortal({});
  assert.match(html, /templatePurpose/);
  assert.match(html, /Updates only — no trade signals/);
  assert.match(html, /templateAllowTpHit/);
  assert.match(html, /templateAllowSlHit/);
  assert.match(html, /templateAllowWeeklyRoundup/);
  assert.match(html, /Header \/ heading/);
  assert.match(html, /FROM VIP/);
  assert.match(html, /deliveryPolicy:\{mode:'updates_only',allowedEvents:allowedEvents,prependHeader:true\}/);
});

test('enterprise portal labels update-only templates in template lists and destination assignment', () => {
  const html = renderEnterpriseTradingPortal({});
  assert.match(html, /destinationTemplate/);
  assert.match(html, /Updates only/);
  assert.match(html, /Updates only: /);
  assert.match(html, /Updates-only templates can only be assigned to Telegram channel destinations/);
});

test('enterprise portal template controls keep inline JavaScript parseable', () => {
  const html = renderEnterpriseTradingPortal({});
  const scriptPattern = /<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi;
  const scripts = [...html.matchAll(scriptPattern)];
  assert.ok(scripts.length > 0);
  for (const match of scripts) assert.doesNotThrow(() => new Function(match[1]));
  const unusualClosingTag = '<script>globalThis.safe = true;</script' + '\t\n' + ' data-x="1">';
  assert.equal([...unusualClosingTag.matchAll(scriptPattern)].length, 1);
});

test('workspace template labels explain strict updates, all six categories and no-AI behavior',()=>{
 const html=renderEnterpriseTradingPortal({});
 for(const id of ['templateAllowTpHit','templateAllowSlHit','templateAllowAnalysis','templateAllowDailyRoundup','templateAllowWeeklyRoundup','templateAllowMonthlyRoundup']) assert.ok(html.includes(id),id);
 assert.match(html,/New BUY\/SELL signals, pending orders, management instructions/);
 assert.match(html,/Strict filtering works without AI and does not change broker trading routes/);
 assert.match(html,/Source links, usernames and recognizable branding are removed/);
});
test('AI portal replacement save handler retains updates-only settings instead of creating a standard template',async()=>{
 const {withRoutingAiCompletion}=await import('../src/dashboard_routing_ai_completion.js');
 const html=withRoutingAiCompletion('<html><body></body></html>');
 const source=html.match(/function replaceTemplateCreate\(\)\{[^\n]+/)[0];
 let handler,payload;
 const clone={dataset:{},addEventListener:(_,fn)=>{handler=fn}};
 const values={templateName:{value:'VIP updates'},templatePurpose:{value:'updates_only'},formattingMode:{value:'clean'},templateBrand:{value:'My Brand'},templateHeader:{value:'FROM VIP'},templateFooter:{value:'Footer'},templateAllowTpHit:{checked:true},templateAllowSlHit:{checked:true},templateAllowAnalysis:{checked:true},templateAllowDailyRoundup:{checked:true},templateAllowWeeklyRoundup:{checked:true},templateAllowMonthlyRoundup:{checked:true},createTemplateBtn:{dataset:{},cloneNode:()=>clone,replaceWith:()=>{}}};
 const q=id=>values[id]||null;
 new Function('q','note','admin','scheduleLifecycleRefresh',source+';replaceTemplateCreate();')(q,()=>{},async(path,options)=>{assert.equal(path,'/api/v1/admin/templates');payload=JSON.parse(options.body)},()=>{});
 await handler({preventDefault(){}});
 assert.equal(payload.formattingMode,'clean');assert.equal(payload.parseMode,'plain');assert.equal(payload.brandName,'My Brand');assert.equal(payload.header,'FROM VIP');
 assert.equal(payload.layout.deliveryPolicy.mode,'updates_only');assert.equal(payload.layout.deliveryPolicy.allowedEvents.length,6);assert.equal(payload.cleanupRules.removeLinks,true);
});
