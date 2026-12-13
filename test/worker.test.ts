import { afterEach, expect, test } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorker, type Worker } from "../src/worker.ts";

const dirs: string[] = [];
const workers: Worker[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function setup(body: string, continues = false) {
  const dir = await mkdtemp(join(tmpdir(), "worker-process-"));
  dirs.push(dir);
  const session = join(dir, "session.jsonl");
  const cliPath = join(dir, "child.cjs");
  await writeFile(
    cliPath,
    `
const fs = require('node:fs');
const file = process.argv[process.argv.indexOf('--session') + 1];
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
const append = value => fs.appendFileSync(file, JSON.stringify(value) + '\\n');
if (!fs.existsSync(file)) append({type:'session',version:3,id:'session'});
const entry = (id,message) => ({type:'message',id,parentId:null,timestamp:new Date().toISOString(),message});
const user = {role:'user',content:[{type:'text',text:'hello'}],timestamp:Date.now()};
const assistant = {role:'assistant',content:[{type:'text',text:'reply'}],stopReason:'stop',timestamp:Date.now()};
` + body,
  );
  const worker = createWorker(
    {
      cwd: dir,
      sessionDir: dir,
      provider: "test",
      model: "fake",
      thinking: "off",
      name: "test",
      cliPath,
    },
    session,
    continues,
  );
  workers.push(worker);
  return { worker, session };
}

function nextEvent(worker: Worker, type: string) {
  return new Promise<void>((resolve) => {
    const off = worker.onEvent((event) => {
      if (event.type === type) {
        off();
        resolve();
      }
    });
  });
}

test("streamed input and output are not evidence of journaled work", async () => {
  const { worker } = await setup(`
emit({type:'message_end',message:user});
process.stdout.write('{broken}\\nnull\\n');
emit({type:'message_end',message:assistant});
process.stdout.write('{"type":"agent_st');
`);
  const events: string[] = [];
  worker.onEvent((event) => events.push(event.type));
  expect(await worker.run("hello")).toMatchObject({
    text: "",
    error: "No new assistant response",
    inputPersisted: false,
    saved: true,
  });
  expect(events).toEqual(["message_end", "message_end"]);
});

test("a continuation stopped during preflight does not start a child or return old work", async () => {
  const { worker, session } = await setup(
    `fs.writeFileSync(file + '.started', 'yes');`,
    true,
  );
  await writeFile(
    session,
    [
      { type: "session", version: 3, id: "session" },
      {
        type: "message",
        id: "old",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "old reply" }],
          stopReason: "stop",
        },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  const running = worker.run("new instruction");
  await worker.stop();
  expect(await running).toMatchObject({
    text: "",
    interrupted: true,
    inputPersisted: false,
    saved: true,
    sessionLost: false,
  });
  await expect(readFile(session + ".started")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("force stop kills an uncooperative child and reports the saved input", async () => {
  const { worker } = await setup(`
process.on('SIGTERM', () => {});
append(entry('u',user)); emit({type:'agent_start'});
setInterval(()=>{},1000);
`);
  const ready = nextEvent(worker, "agent_start");
  const running = worker.run("hello");
  await ready;
  await Promise.all([worker.stop(), worker.stop()]);
  expect(await running).toMatchObject({
    text: "",
    interrupted: true,
    inputPersisted: true,
    sessionLost: false,
  });
}, 10000);

test.each(["stop", "error"])(
  "stopping after a saved %s preserves the final outcome",
  async (stopReason) => {
    const { worker } = await setup(`
append(entry('u',user));
append(entry('a',{...assistant,stopReason:'${stopReason}',errorMessage:'provider failed'}));
emit({type:'agent_settled'}); setInterval(()=>{},1000);
`);
    const settled = nextEvent(worker, "agent_settled");
    const running = worker.run("hello");
    await settled;
    await worker.stop();
    const report = await running;
    expect(report).toMatchObject({ text: "reply", interrupted: false });
    expect(report.error).toBe(
      stopReason === "error" ? "provider failed" : undefined,
    );
  },
);

test.each([false, true])(
  "stopping at native retry backoff follows the journal (attempt omitted: %s)",
  async (omitted) => {
    const { worker } = await setup(`
append(entry('u',user));
append({...entry('a',{...assistant,stopReason:'error',errorMessage:'429 rate limit'}),parentId:'u'});
${omitted ? "append({type:'context_edit',id:'e',parentId:'a',timestamp:new Date().toISOString(),targetId:'a',replacement:null});" : ""}
emit({type:'auto_retry_start'}); setInterval(()=>{},1000);
`);
    const retry = nextEvent(worker, "auto_retry_start");
    const running = worker.run("hello");
    await retry;
    await worker.stop();
    const report = await running;
    expect(report).toMatchObject({
      interrupted: omitted,
      inputPersisted: true,
      saved: true,
    });
    expect(report.error).toBe(omitted ? undefined : "429 rate limit");
  },
);

test("a descendant holding pipes cannot keep an exited execution open or turn its reply into an interruption", async () => {
  const { worker } = await setup(`
append(entry('u',user)); append(entry('a',assistant));
require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},6000)'],{stdio:['ignore','inherit','inherit'],detached:true}).unref();
emit({type:'agent_settled',aborted:false}); process.exit(0);
`);
  const settled = nextEvent(worker, "agent_settled");
  const running = worker.run("hello");
  await settled;
  await new Promise((resolve) => setTimeout(resolve, 300));
  const start = Date.now();
  await worker.stop();
  expect(await running).toMatchObject({ text: "reply", interrupted: false });
  expect(Date.now() - start).toBeLessThan(3000);
}, 10000);
