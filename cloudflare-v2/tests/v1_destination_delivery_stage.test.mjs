import test from 'node:test';
import assert from 'node:assert/strict';

import { runV1DestinationDeliveryStage, createV1DestinationDeliveryStore } from '../src/destinations/v1_destination_delivery_stage.js';

const event = {
  workspace_hint: 'ws-1',
  text: 'BUY XAUUSD NOW\nsource footer',
};
const interpretation = {
  status: 'READY',
  intent: {
    side: 'BUY',
    symbol: { canonical: 'XAUUSD' },
    orderType: 'MARKET',
    entry: { kind: 'MARKET' },
    stopLoss: 2500,
    takeProfits: [2520, 2530],
  },
};

function routedTelegram(overrides = {}) {
  return {
    id: 'dest-1',
    workspace_id: 'ws-1',
    destination_type: 'telegram',
    destination_ref: '-100123',
    credential_ciphertext: 'ciphertext-only',
    is_active: true,
    template: {
      formatting_mode: 'template',
      parse_mode: 'HTML',
      brand_name: 'Mkety Signals',
      cleanup_rules: {},
    },
    ...overrides,
  };
}

test('routes a trusted source event to its active Telegram destination without exposing credentials', async () => {
  let sent;
  const stage = await runV1DestinationDeliveryStage({
    workspaceId: 'ws-1',
    sourceId: 'src-1',
    event,
    interpretation,
    env: { TRADING_MASTER_KEY: 'master-key-placeholder', BROKER_EXECUTION_ENABLED: 'false' },
  }, {
    destinationStore: {
      listRoutedDestinations: async (workspaceId, sourceId) => {
        assert.equal(workspaceId, 'ws-1');
        assert.equal(sourceId, 'src-1');
        return [routedTelegram()];
      },
      recordDestinationOutcome: async () => {},
    },
    decryptCredentials: async (ciphertext, masterKey) => {
      assert.equal(ciphertext, 'ciphertext-only');
      assert.equal(masterKey, 'master-key-placeholder');
      return JSON.stringify({ version: 1, kind: 'destination', data: { botToken: 'synthetic-bot-token' } });
    },
    sendTelegram: async (input) => {
      sent = input;
      return { ok: true, messageId: 77, status: 200 };
    },
  });

  assert.equal(stage.status, 'DELIVERED');
  assert.equal(stage.succeeded, 1);
  assert.equal(stage.failed, 0);
  assert.equal(sent.chatId, '-100123');
  assert.equal(sent.botToken, 'synthetic-bot-token');
  assert.match(sent.text, /Mkety Signals/);
  assert.match(sent.text, /XAUUSD/);
  assert.equal(sent.parseMode, 'HTML');
  assert.equal(JSON.stringify(stage).includes('synthetic-bot-token'), false);
  assert.equal(JSON.stringify(stage).includes('ciphertext-only'), false);
});

test('does not dispatch destinations outside the trusted workspace and only routes broker destinations for the authoritative execution stage', async () => {
  let telegramCalls = 0;
  const stage = await runV1DestinationDeliveryStage({
    workspaceId: 'ws-1',
    sourceId: 'src-1',
    event,
    interpretation,
    env: { TRADING_MASTER_KEY: 'master-key-placeholder', BROKER_EXECUTION_ENABLED: 'false' },
  }, {
    destinationStore: {
      listRoutedDestinations: async () => [
        routedTelegram({ id: 'cross-tenant', workspace_id: 'ws-2' }),
        {
          id: 'broker-1', workspace_id: 'ws-1', destination_type: 'broker_account',
          destination_ref: 'acct-1', is_active: true,
        },
      ],
      recordDestinationOutcome: async () => {},
    },
    decryptCredentials: async () => { throw new Error('must not decrypt rejected destination'); },
    sendTelegram: async () => { telegramCalls += 1; return { ok: true }; },
  });

  assert.equal(telegramCalls, 0);
  assert.equal(stage.succeeded, 0);
  assert.equal(stage.routed, 1);
  assert.equal(stage.failed, 0);
  assert.equal(stage.rejected, 1);
  assert.equal(stage.blocked, 0);
  assert.equal(stage.status, 'PARTIAL_FAILURE');
  assert.deepEqual(stage.outcomes.map((item) => [item.destinationId, item.status]), [
    ['cross-tenant', 'REJECTED'],
    ['broker-1', 'ROUTED'],
  ]);
});

test('one destination failure is isolated and cannot stop a sibling destination', async () => {
  const stage = await runV1DestinationDeliveryStage({
    workspaceId: 'ws-1', sourceId: 'src-1', event, interpretation,
    env: { TRADING_MASTER_KEY: 'master-key-placeholder', BROKER_EXECUTION_ENABLED: 'false' },
  }, {
    destinationStore: {
      listRoutedDestinations: async () => [
        routedTelegram({ id: 'bad', destination_ref: '-1001' }),
        routedTelegram({ id: 'good', destination_ref: '-1002' }),
      ],
      recordDestinationOutcome: async () => {},
    },
    decryptCredentials: async () => JSON.stringify({ version: 1, kind: 'destination', data: { botToken: 'synthetic-bot-token' } }),
    sendTelegram: async ({ chatId }) => chatId === '-1001'
      ? { ok: false, status: 503, errorCode: 'TELEGRAM_TRANSPORT_FAILED' }
      : { ok: true, status: 200, messageId: 88 },
  });

  assert.equal(stage.status, 'PARTIAL_FAILURE');
  assert.equal(stage.succeeded, 1);
  assert.equal(stage.failed, 1);
  assert.deepEqual(stage.outcomes.map((item) => [item.destinationId, item.status]), [
    ['bad', 'FAILED'],
    ['good', 'SUCCEEDED'],
  ]);
});
const updatesOnlyTemplate = {
  formatting_mode: 'clean',
  parse_mode: 'plain',
  header: 'FROM VIP',
  layout: {
    deliveryPolicy: {
      mode: 'updates_only',
      allowedEvents: ['TP_HIT', 'SL_HIT', 'WEEKLY_ROUNDUP'],
      prependHeader: true,
    },
  },
};

test('updates-only Telegram destination delivers TP confirmation with heading even if endpoint asks for verbatim mode', async () => {
  let sent;
  const stage = await runV1DestinationDeliveryStage({
    workspaceId: 'ws-1',
    sourceId: 'src-1',
    event: {
      workspace_hint: 'ws-1',
      text: 'Broker take-profit fill detected',
      metadata: { broker_fill: { kind: 'TAKE_PROFIT' } },
    },
    interpretation: {
      status: 'MANAGEMENT',
      management: { type: 'TARGET_HIT', targetIndex: 1 },
    },
    env: { TRADING_MASTER_KEY: 'master-key-placeholder', BROKER_EXECUTION_ENABLED: 'false' },
  }, {
    destinationStore: {
      listRoutedDestinations: async () => [routedTelegram({
        template: updatesOnlyTemplate,
        settings: { formattingMode: 'none' },
      })],
      recordDestinationOutcome: async () => {},
    },
    decryptCredentials: async () => JSON.stringify({ version: 1, kind: 'destination', data: { botToken: 'synthetic-bot-token' } }),
    sendTelegram: async (input) => { sent = input; return { ok: true, status: 200, messageId: 101 }; },
  });

  assert.equal(stage.status, 'DELIVERED');
  assert.equal(stage.succeeded, 1);
  assert.equal(sent.text, 'FROM VIP\n\nBroker take-profit fill detected');
  assert.equal(sent.parseMode, 'plain');
});

test('updates-only Telegram destination blocks a new trade signal before sending', async () => {
  let telegramCalls = 0;
  const stage = await runV1DestinationDeliveryStage({
    workspaceId: 'ws-1',
    sourceId: 'src-1',
    event,
    interpretation,
    env: { TRADING_MASTER_KEY: 'master-key-placeholder', BROKER_EXECUTION_ENABLED: 'false' },
  }, {
    destinationStore: {
      listRoutedDestinations: async () => [routedTelegram({ template: updatesOnlyTemplate })],
      recordDestinationOutcome: async () => {},
    },
    decryptCredentials: async () => JSON.stringify({ version: 1, kind: 'destination', data: { botToken: 'synthetic-bot-token' } }),
    sendTelegram: async () => { telegramCalls += 1; return { ok: true, status: 200 }; },
  });

  assert.equal(telegramCalls, 0);
  assert.equal(stage.succeeded, 0);
  assert.equal(stage.routed, 0);
});

test('authoritative delivery routing uses narrow queries without losing template or shared credential resolution', async () => {
  const never = async () => { throw new Error('unexpected workspace-wide read'); };
  const store = createV1DestinationDeliveryStore(null, { persistenceRuntime: {
    routes: { list: never, async listActiveBySource(w,s) {
      assert.deepEqual([w,s],['ws-1','src-1']);
      return [{id:'route',source_connection_id:s,destination_id:'dest-1',source_feed_id:'feed-1',is_active:true,filters:{allowedCanonicalSymbols:['XAUUSD']}}];
    }},
    sourceFeeds: { async findActiveFeed(w,s,f) { assert.deepEqual([w,s,f],['ws-1','src-1','native-feed']); return {id:'feed-1'}; } },
    destinations: {
      listDestinations:never,listTemplates:never,listConnections:never,
      async listDestinationsByIds(w,ids,opts) { assert.deepEqual([w,ids,opts],['ws-1',['dest-1'],{activeOnly:true}]); return [routedTelegram({template_id:'template-1',credential_connection_id:'conn-1'})]; },
      async listTemplatesByIds(w,ids) { assert.deepEqual([w,ids],['ws-1',['template-1']]); return [{id:'template-1',formatting_mode:'template',parse_mode:'HTML'}]; },
      async listConnectionsByIds(w,ids) { assert.deepEqual([w,ids],['ws-1',['conn-1']]); return [{id:'conn-1',is_active:true,credential_ciphertext:'shared-cipher',provider_type:'telegram_bot_api'}]; },
    },
  }});
  const rows = await store.listRoutedDestinations('ws-1','src-1',{providerFeedId:'native-feed'});
  assert.equal(rows.length,1);
  assert.equal(rows[0].template.id,'template-1');
  assert.equal(rows[0].shared_credential_ciphertext,'shared-cipher');
  assert.equal(rows[0].source_feed_id,'feed-1');
  assert.deepEqual(rows[0].route_filters,{allowedCanonicalSymbols:['XAUUSD']});
});

test('strict updates reject misclassified entries and clean source branding before sending portal identity', async()=>{
 const template={...updatesOnlyTemplate,brand_name:'My Brand',footer:'Risk responsibly.',layout:{deliveryPolicy:{mode:'updates_only',allowedEvents:['TP_HIT','SL_HIT','ANALYSIS','DAILY_ROUNDUP','WEEKLY_ROUNDUP','MONTHLY_ROUNDUP'],prependHeader:true}}};
 const sent=[];
 const deps={destinationStore:{listRoutedDestinations:async()=>[routedTelegram({template,settings:{formattingMode:'none'}})],recordDestinationOutcome:async()=>{}},decryptCredentials:async()=>JSON.stringify({version:1,kind:'destination',data:{botToken:'synthetic-bot-token'}}),sendTelegram:async(input)=>{sent.push(input);return{ok:true,status:200,messageId:1}}};
 const run=(text,interpretation={status:'NO_ACTION'})=>runV1DestinationDeliveryStage({workspaceId:'ws-1',sourceId:'src-1',event:{text},interpretation,env:{}},deps);
 for(const raw of ['BUY XAUUSD NOW','V75(1s) BUY NOW','WEEKLY ROUNDUP\\nBUY XAUUSD NOW'.replace('\\n','\n'),'Join our VIP @other https://example.com','Hello everyone','TP1: 2640'])await run(raw);
 assert.equal(sent.length,0);
 await run('Starpips Indices VIP 💯\nTP1 HIT ✅\n+50 pips\n~~~\nStarpips Forex\n@other https://example.com');
 assert.equal(sent.length,1);assert.equal(sent[0].text,'FROM VIP\n\nMy Brand\n\nTP1 HIT ✅\n+50 pips\n\nRisk responsibly.');
 for(const raw of ['SL HIT ❌','Market analysis: resistance is holding','Daily roundup\n2 wins','Weekly roundup\n3 wins','Monthly roundup\n4 wins'])await run(raw);
 assert.equal(sent.length,6);
 assert.ok(sent.every(x=>x.text.startsWith('FROM VIP\n\nMy Brand')));
 const failed=await runV1DestinationDeliveryStage({workspaceId:'ws-1',sourceId:'src-1',event:{text:'TP1 HIT'},interpretation:{status:'NO_ACTION'},env:{}},{...deps,formatTelegram:()=>{throw Error('format failed')}});
 assert.equal(failed.failed,1);assert.equal(sent.length,6);
 const missing=await runV1DestinationDeliveryStage({workspaceId:'ws-1',sourceId:'src-1',event:{text:'BUY XAUUSD NOW'},interpretation:{status:'READY',intent:{side:'BUY'}},env:{}},{...deps,destinationStore:{listRoutedDestinations:async()=>[routedTelegram({template_id:'missing',template:null})]}});
 assert.equal(missing.succeeded,0);assert.equal(sent.length,6);
});
