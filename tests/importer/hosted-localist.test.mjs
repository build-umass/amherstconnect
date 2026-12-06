import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {hostedTransport,sourceFetch,resolveHostedMappings,runHostedSync,runHostedSyncUnlessDisabled,localistSyncEnabled,SYNC_DISABLED_MESSAGE,TARGET} from '../../scripts/importer/hosted-localist.mjs';
const approved=JSON.parse(readFileSync('scripts/importer/localist-local-catalog.json'));
const key=`x.${Buffer.from(JSON.stringify({role:'service_role',ref:'qcoqrutsrjfxcwhplrhi'})).toString('base64url')}.x`;
test('target and privileged project identity enforced',()=>{
 for(const u of ['http://localhost',TARGET+'/', 'https://other.supabase.co'])assert.throws(()=>hostedTransport(u,key));
 for(const k of ['', 'sb_publishable_invalid'])assert.throws(()=>hostedTransport(TARGET,k));
});
test('required categories fail, absent optional catalogs do not fail preflight',async()=>{
 const t=async p=>p.startsWith('categories?')?approved.catalog.categories.filter(c=>p.includes(c.slug)):[];
 const m=await resolveHostedMappings(approved,t);assert.equal(Object.keys(m.categories).length,8);assert.equal(Object.keys(m.venues).length,0);assert.equal(m.review.length,0);
 await assert.rejects(resolveHostedMappings(approved,async()=>[]));
});
test('deadline aborts in-flight reads and source requests without retries',async()=>{
 for(const mode of ['source','database']){
  let calls=0;const fetchImpl=(_u,o)=>{calls++;return new Promise((_,reject)=>o.signal.addEventListener('abort',()=>reject(Error('abort')),{once:true}));};
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),30);
  const call=mode==='source'?sourceFetch(fetchImpl,{signal:controller.signal})('https://events.umass.edu'):hostedTransport(TARGET,key,fetchImpl,{signal:controller.signal})('categories');
  await assert.rejects(call);clearTimeout(timer);assert.equal(calls,1);
 }
});
test('cleanup failure retains original source failure and previous freshness',async()=>{
 const transport=async(p,o)=>{
  if(p.startsWith('localist_sync_runs'))return[{finished_at:'2026-01-01T00:00:00Z'}];
  if(p==='rpc/begin_localist_sync')return 'fake-run';
  if(p==='rpc/finish_localist_sync')throw Error('cleanup');
  if(p.startsWith('import_runs'))return [];
  return approved.catalog.categories.filter(c=>p.includes(c.slug));
 };
 const r=await runHostedSync({approved,transport,range:{start:'2026-11-03',end:'2026-11-04'},fetchImpl:async()=>({ok:false,status:400})});
 assert.equal(r.failurePhase,'source');assert.equal(r.cleanupFailed,true);assert.equal(r.lastSuccessfulSync,'2026-01-01T00:00:00Z');
});
test('read retries bounded, ordinary writes never retried, finalization replay safe',async()=>{
 let n=0;const t=hostedTransport(TARGET,key,async()=>{n++;return{ok:false,status:503};});await assert.rejects(t('categories'));assert.equal(n,3);
 n=0;await assert.rejects(t('rpc/begin_localist_sync',{method:'POST',body:{}}));assert.equal(n,1);
 n=0;const finish=hostedTransport(TARGET,key,async()=>{n++;if(n===1)throw Error('lost');return{ok:true,status:200,json:async()=>true};});assert.equal(await finish('rpc/finish_localist_sync',{method:'POST',body:{}}),true);assert.equal(n,2);
});

test('nonempty source with no accepted events fails without advancing freshness', async () => {
 const lastSuccessfulSync = '2026-01-01T00:00:00Z';
 const writes = [];
 const transport = async (path, options) => {
  if (path.startsWith('localist_sync_runs')) return [{ finished_at: lastSuccessfulSync }];
  if (path.startsWith('categories?')) return approved.catalog.categories.filter(c => path.includes(c.slug));
  if (path.startsWith('import_runs?')) return [];
  writes.push([path, options]);
  if (path === 'rpc/begin_localist_sync') return 'test-run';
  if (path === 'rpc/finish_localist_sync') return true;
  throw Error('Unexpected write');
 };
 const options = {
  approved, transport, range: { start: '2026-11-03', end: '2026-11-04' },
  fetchImpl: async () => ({
   ok: true, status: 200,
   json: async () => ({ page: { current: 1, total: 1 }, events: [{ event: { id: 123 } }] }),
  }),
 };
 const preflight = await runHostedSync({ ...options, checkOnly: true });
 assert.equal(preflight.classification, 'complete-all-rejected');
 assert.deepEqual(writes, []);
 const result = await runHostedSync(options);
 assert.equal(result.status, 'failed');
 assert.equal(result.failurePhase, 'mapping');
 assert.equal(result.lastSuccessfulSync, lastSuccessfulSync);
 assert.equal(result.counts.rejected, 1);
 assert.ok(Object.values(result.rejectionCounts).every(count => count === 1));
 assert.equal(writes.length, 2);
 assert.equal(writes[1][1].body.p_status, 'failed');
});

test('the sync reads app_config through the hosted allowlist and nothing else new', async () => {
 const seen = [];
 const t = hostedTransport(TARGET, key, async url => { seen.push(url); return { ok: true, status: 200, json: async () => [{ value: false }] }; });
 assert.equal(await localistSyncEnabled(t), false);
 assert.match(seen[0], /\/rest\/v1\/app_config\?select=value&key=eq\.localist_sync_enabled$/);
 await assert.rejects(t('profiles?select=id'), /Unexpected hosted operation/);
});

test('missing, true and non-boolean switch values mean the sync is enabled', async () => {
 for (const rows of [[], [{ value: true }], [{ value: 'no' }], [{ value: null }]]) {
  assert.equal(await localistSyncEnabled(async () => rows), true, JSON.stringify(rows));
 }
 assert.equal(await localistSyncEnabled(async () => [{ value: false }]), false);
});

test('a sync disabled by app_config is skipped without creating a run', async () => {
 const calls = [];
 const transport = async (path, options) => {
  calls.push(path);
  if (path.startsWith('app_config')) return [{ value: false }];
  throw Error('Nothing else may be called while the sync is disabled');
 };
 for (const checkOnly of [false, true]) {
  calls.length = 0;
  const result = await runHostedSyncUnlessDisabled({
   approved, transport, range: { start: '2026-11-03', end: '2026-11-04' }, checkOnly,
   fetchImpl: async () => { throw Error('The source must not be fetched'); },
  });
  assert.deepEqual(result, { status: 'skipped', reason: 'sync disabled by app_config', message: SYNC_DISABLED_MESSAGE });
  assert.match(SYNC_DISABLED_MESSAGE, /disabled by app_config/);
  assert.equal(calls.length, 1);
  assert.ok(!calls.includes('rpc/begin_localist_sync'));
 }
});

test('an enabled sync runs as before', async () => {
 const calls = [];
 const transport = async (path, options) => {
  calls.push(path);
  if (path.startsWith('app_config')) return [{ value: true }];
  if (path.startsWith('localist_sync_runs')) return [{ finished_at: '2026-01-01T00:00:00Z' }];
  if (path === 'rpc/begin_localist_sync') return 'fake-run';
  if (path === 'rpc/finish_localist_sync') return true;
  if (path.startsWith('import_runs')) return [];
  return approved.catalog.categories.filter(c => path.includes(c.slug));
 };
 const result = await runHostedSyncUnlessDisabled({
  approved, transport, range: { start: '2026-11-03', end: '2026-11-04' }, fetchImpl: async () => ({ ok: false, status: 400 }),
 });
 assert.equal(result.status, 'failed');
 assert.equal(result.failurePhase, 'source');
 assert.ok(calls.includes('rpc/begin_localist_sync'), 'the run began');
 assert.equal(calls[0].startsWith('app_config'), true, 'the switch is read first');
});
