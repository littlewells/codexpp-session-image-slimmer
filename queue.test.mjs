import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import backend, {checkWriterLock,writerLockStates} from "./backend/main.mjs";
import { createJobs } from "./backend/jobs.mjs";
import before from "./launch/before.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import { createRequire } from "node:module";

const home = await fs.mkdtemp(path.join(os.tmpdir(), "sis-fixture-"));
process.env.CODEX_HOME = home;
const dir = path.join(home, "session-image-slimmer");
await fs.mkdir(dir);
const queue = path.join(dir, "deferred-job.json");
const threadId = randomUUID();
const file = path.join(home, "sample.jsonl");
await fs.writeFile(file, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
db.exec("create table threads(id text, rollout_path text)");
db.prepare("insert into threads values (?,?)").run(threadId, file);
db.close();
for (const action of ["cancel", "run", "startup"]) {
  const id = randomUUID();
  await fs.writeFile(queue, JSON.stringify({id,threadId,status:"queued",options:{},startedAt:new Date().toISOString()}));
  if (action === "startup") {
    await before({codexHome:home,log:console.error});
    assert.equal(JSON.parse(await fs.readFile(queue)).status,"noop");
    continue;
  }
  const {promise,resolve} = Promise.withResolvers();
  const api = backend({dataDir:home,emit:(_,job)=>{if(job.status!=="running")resolve(job)}});
  const restored = await api.startJob({mode:"scan",threadId});
  assert.equal(restored.id,id);
  assert.equal(restored.status,"waiting");
  await assert.rejects(api.deleteHistory({id}));
  await assert.rejects(api.cancelDeferred({id:randomUUID()}));
  if(action==="cancel") await api.cancelDeferred({id});
  else {
    assert.equal((await api.runDeferred({id})).status,"running");
    await assert.rejects(api.runDeferred({id}));
  }
  const result = await promise;
  assert.equal(result.status,action==="cancel"?"cancelled":"noop",result.message);
  assert.deepEqual((await api.deleteHistory({id})).deletedIds,[id]);
  assert.equal((await api.listJobs()).history.length,0);
  await assert.rejects(fs.stat(queue),{code:"ENOENT"});
}
console.log("queue restore, cancellation, deletion, immediate execution, duplicate protection and startup passed");
const other = randomUUID();
const sample = path.join(home,"other.jsonl");
const content = JSON.stringify({type:"response_item",payload:{type:"function_call_output",output:[{type:"input_image",image_url:"data:image/png;base64,AQID"}]}})+"\n";
await fs.writeFile(sample,content);
const index = new DatabaseSync(path.join(home,"state_5.sqlite"));
index.prepare("insert into threads values (?,?)").run(other,sample);
index.close();
const projection = new DatabaseSync(path.join(home,"thread_history_1.sqlite"));
for (const table of ["thread_turns","thread_items","thread_realtime_items","thread_history_projection_state"]) {
  projection.exec(`CREATE TABLE ${table} (thread_id TEXT)`);
}
projection.close();
const legacy = randomUUID();
await fs.writeFile(queue,JSON.stringify({id:legacy,threadId,status:"queued",startedAt:new Date().toISOString()}));
let signal;
const phases=[];
const env = {dataDir:home,log:assert.fail,emit:(name,job)=>{
  if(name!=="jobChanged") return;
  if(job.status==="running") phases.push(job.phase);
  else signal.resolve(job);
}};
let jobs = backend(env);
const start = async (mode,params={})=>{
  signal=Promise.withResolvers();
  const job=await jobs.startJob({mode,threadId:other,options:{keepToolImages:0},...params});
  assert.equal(job.threadId,other);
  assert.equal(job.status,"running");
  return signal.promise;
};
await fs.mkdir(path.join(home,"thread-writer-locks"));
await checkWriterLock(threadId,async held=>{
  assert.equal(held(),true);
  await assert.rejects(checkWriterLock(threadId),{code:"THREAD_LOCKED"});
});
await checkWriterLock(threadId);
await assert.rejects(checkWriterLock(threadId,async()=>{throw Error("test commit failure")}),/test commit failure/);
await checkWriterLock(threadId);
console.log("commit lock excludes concurrent writers and releases on error");
const locker=spawn("powershell.exe",["-NoProfile","-Command",`$f=[IO.File]::Open("$env:CODEX_HOME\\thread-writer-locks\\${other}.lock",'OpenOrCreate','ReadWrite','ReadWrite');try{$f.Lock(0,1);'ready';[Console]::ReadLine()}finally{$f.Dispose()}`],{windowsHide:true});
let waiting;
try {
  await once(locker.stdout,"data");
  assert.deepEqual(await writerLockStates([other,threadId,randomUUID()]),["busy","free","free"]);
  await assert.rejects(checkWriterLock(other,async()=>assert.fail("locked commit")),{code:"THREAD_LOCKED"});
  const preview=await start("scan");
  assert.equal(preview.status,"preview",preview.message);
  assert.equal(preview.result.canDefer,true);
  assert.equal(preview.result.toolImagesToOmit,1);
  const frozen=await start("run",{expectedVersion:preview.result.version,waitForWrite:true});
  assert.equal(frozen.status,"waiting",frozen.message);
  assert.equal(frozen.preparedCount,1);
  await fs.appendFile(sample,content);
  signal=Promise.withResolvers();
  await jobs.runDeferred({id:frozen.id});
  const stale=await signal.promise;
  assert.equal(stale.status,"failed");
  assert.match(stale.message,/重新扫描/);
  assert.equal(await fs.readFile(sample,"utf8"),content+content);
  await fs.writeFile(sample,content);
  console.log("locked immediate preview preserves version and rejects stale approval");
  waiting=await start("defer");
  assert.equal(waiting.status,"waiting");
  assert.equal(waiting.retryOnUnlock,true);
  if (!process.env.SIS_REAL_TIMER) jobs=backend(env);
  assert.equal((await jobs.listJobs()).history.filter(x=>x.status==="waiting").length,2);
  assert.equal((await jobs.startJob({mode:"scan",threadId:other})).id,waiting.id);
  signal=Promise.withResolvers();
  await jobs.runDeferred({id:waiting.id});
  const prepared=await signal.promise;
  assert.equal(prepared.status,"waiting",prepared.message);
  assert.equal(prepared.preparedCount,1);
  assert.ok(prepared.checkedAt);
  assert.ok(phases.includes("preparing"));
  phases.length=0;
  assert.equal(await fs.readFile(sample,"utf8"),content);
  await jobs.cancelDeferred({id:legacy});
  assert.equal((await jobs.listJobs()).history.filter(x=>x.status==="waiting").length,1);
  if (process.env.SIS_REAL_TIMER) {
    await delay(302_000);
    assert.equal(await fs.readFile(sample,"utf8"),content);
    const last=(await jobs.listJobs()).history.find(row=>row.id===waiting.id);
    assert.equal(last.status,"waiting");
    assert.ok(last.checkedAt>prepared.checkedAt);
    console.log("first interval: still locked, no write");
  } else {
    await fs.appendFile(sample,content);
  }
} finally {
  locker.stdin.end("\r\n");
  await once(locker,"exit");
}
signal=Promise.withResolvers();
if (!process.env.SIS_REAL_TIMER) await jobs.wakeQueue({threadId:other});
const deadline=setTimeout(()=>signal.reject(Error("automatic run timed out")),process.env.SIS_REAL_TIMER?310_000:23_000);
const done=await signal.promise.finally(()=>clearTimeout(deadline));
assert.equal(done.background,true);
assert.equal(done.status,"done",done.message);
assert.equal(done.result.toolImagesOmitted,process.env.SIS_REAL_TIMER?1:2);
assert.equal(phases.includes("preparing"),!process.env.SIS_REAL_TIMER);
assert.notEqual(await fs.readFile(sample,"utf8"),content);
console.log("locked preview, two queues, restore, locked retry, independent cancellation, unlocked write passed");
await fs.writeFile(queue,JSON.stringify({id:randomUUID(),threadId,status:"queued",startedAt:new Date().toISOString()}));
await start("defer");
await before({codexHome:home,log:assert.fail,event:"after"});
assert.equal(JSON.parse(await fs.readFile(queue)).status,"queued");
assert.equal(JSON.parse(await fs.readFile(path.join(dir,`deferred-job-${other}.json`))).status,"noop");
await before({codexHome:home,log:assert.fail});
for (const name of ["deferred-job.json",`deferred-job-${other}.json`]) {
  assert.equal(JSON.parse(await fs.readFile(path.join(dir,name))).status,"noop");
}
console.log("multi-queue startup passed");

const pendingProbe = Promise.withResolvers();
const startedProbe = Promise.withResolvers();
const cancelId = randomUUID();
await fs.writeFile(queue,JSON.stringify({id:cancelId,threadId,status:"queued",retryOnUnlock:true}));
const events=[];
const race = createJobs({
  dataDir:home, deferredPath:queue,
  writerLockStates:async()=>{startedProbe.resolve();await pendingProbe.promise;return ["free"]},
  emit:(name,job)=>events.push(job.status),
  log:assert.fail,
});
const originalTimer=globalThis.setTimeout;
let tick;
try {
  globalThis.setTimeout=(fn,ms,...args)=>{
    if(ms!==0) return originalTimer(fn,ms,...args);
    tick=fn;
    return {unref(){}};
  };
  await race.listJobs();
} finally {
  globalThis.setTimeout=originalTimer;
}
const checking=tick();
await startedProbe.promise;
await race.cancelDeferred({id:cancelId});
pendingProbe.resolve();
await checking;
assert.deepEqual(events,["cancelled"]);
assert.equal((await race.listJobs()).active,null);
console.log("cancellation during readiness check passed");

const blocked = [randomUUID(),randomUUID()];
const toRun = [threadId,other,...blocked].map(threadId=>({
  threadId,id:randomUUID(),status:"queued",retryOnUnlock:true,startedAt:new Date().toISOString()
}));
for(const job of toRun) await fs.writeFile(path.join(dir,`deferred-job-${job.threadId}.json`),JSON.stringify(job));
const batches=[];
const updates=[];
const timers=[];
const batch=createJobs({
  dataDir:home, deferredPath:queue,
  writerLockStates:async ids=>{
    batches.push(ids);
    return ids.map(id=>blocked.includes(id)?"busy":"free");
  },
  emit:(name,event)=>{if(name==="lockChecked") updates.push(event.ids)},
  log:assert.fail,
});
try {
  globalThis.setTimeout=(fn,ms,...args)=>{
    if(ms!==0 && ms!==300_000) return originalTimer(fn,ms,...args);
    timers.push({fn,ms});
    return {unref(){}};
  };
  await batch.listJobs();
  assert.equal(timers[0].ms,0);
  await timers.shift().fn();
  assert.equal(batches.length,1);
  assert.equal(batches[0].length,4);
  assert.equal(updates.length,1);
  assert.equal(updates[0].length,2);
  assert.deepEqual(timers.map(t=>t.ms),[300_000]);
  const snapshot=await batch.listJobs();
  for(const job of toRun) {
    assert.equal(snapshot.history.find(r=>r.id===job.id).status,blocked.includes(job.threadId)?"waiting":"noop");
  }
  await batch.wakeQueue({threadId:blocked[0]});
  await batch.wakeQueue({threadId:blocked[1]});
  assert.deepEqual(timers.map(t=>t.ms),[300_000,0]);
  await timers.pop().fn();
  assert.equal(batches[1].length,2);
  for(const job of toRun.slice(2)) await batch.cancelDeferred({id:job.id});
  await timers.pop().fn();
  assert.equal(batches.length,2);
} finally {
  globalThis.setTimeout=originalTimer;
}
console.log("one batch, two sequential jobs, one UI update, five-minute interval, wake throttle and idle stop passed");

const sharp=createRequire(import.meta.url)(path.join(os.homedir(),".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/sharp"));
const png=await sharp({create:{width:640,height:480,channels:3,background:"#276541"}}).png({compressionLevel:0}).toBuffer();
const image="data:image/png;base64,"+png.toString("base64");
const record=JSON.parse(content);
record.payload.output[0].image_url=image;
const text=JSON.stringify(record)+"\n";
await fs.writeFile(sample,text);
jobs=backend(env);
let approved;
await checkWriterLock(other,async()=>{
  const options={maxDimension:128};
  const scan=await start("scan",{options});
  assert.equal(scan.result.imagesToCompress,1);
  approved=await start("run",{options,expectedVersion:scan.result.version,waitForWrite:true});
  assert.equal(approved.preparedCount,1);
  for(const file of [path.join(dir,`deferred-job-${other}.json`),path.join(home,"image-slimming-history.json")]) {
    const data=await fs.readFile(file,"utf8");
    assert.doesNotMatch(data,/base64|encoded|Buffer/);
    assert.ok(data.length<text.length);
  }
  assert.equal(await fs.readFile(sample,"utf8"),text);
});
phases.length=0;
signal=Promise.withResolvers();
await jobs.runDeferred({id:approved.id});
const compressed=await signal.promise;
assert.equal(compressed.status,"done",compressed.message);
assert.equal(phases.includes("preparing"),false);
assert.equal(compressed.result.toolImagesCompressed,1);
const url=JSON.parse(await fs.readFile(sample,"utf8")).payload.output[0].image_url;
assert.match(url,/^data:image\/jpeg;base64,/);
assert.equal((await sharp(Buffer.from(url.split(",")[1],"base64")).metadata()).width,128);
console.log("prepared JPEG reused after unlock without persisting image data");
