'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {connect}=require('../scripts/stdio-client');
test('read-only stdio search only allocates slots to textual messages',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mm-text-'));
 const file=path.join(root,'fixture.sqlite');
 const sqlite=process.env.MINIMAX_SQLITE_BIN||'sqlite3';
 let client;
 t.after(()=>{client?.close();fs.rmSync(root,{recursive:true,force:true});});
 execFileSync(sqlite,[file],{input:`
  create table local_runtime_sessions(session_id text,title text,status text,updated_at_ms integer,archived integer);
  create table local_runtime_message_rows(id integer primary key,session_id text,role text,created_at_ms integer,data_json text);
  insert into local_runtime_sessions values ('real','Topic 1234','idle',1000,0);
  insert into local_runtime_message_rows values
   (1,'real','assistant',1000,'{"msg_content":"reference 1234"}'),
   (2,'real','assistant',1001,'{"msg_content":["1234"]}'),
   (3,'real','assistant',1002,'{"msg_content":{"label":"1234"}}'),
   (4,'real','assistant',1003,'{"msg_content":1234}');
 `});
 const before=fs.readFileSync(file);
 client=await connect({env:{PATH:process.env.PATH,TMPDIR:os.tmpdir(),HOME:root,MINIMAX_DB_PATH:file,MINIMAX_MCP_HOME:root,MINIMAX_SQLITE_BIN:sqlite}});
 const search=async limit=>{
  const reply=await client.call('minimax_session',{query:'1234',limit});
  assert.equal(reply.isError,false,reply.content[0].text);
  return JSON.parse(reply.content[0].text).hits.map(({kind,snippet})=>[kind,snippet]);
 };
 for (const limit of [2,10]) assert.deepEqual(await search(limit),[['session','Topic 1234'],['message','reference 1234']]);
 assert.deepEqual(fs.readFileSync(file),before);
});

test('read-only stdio session lists, search and brief tolerate malformed stored message rows', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-stored-rows-'));
  const file = path.join(root, 'fixture.sqlite');
  const sqlite = process.env.MINIMAX_SQLITE_BIN || 'sqlite3';
  let client;
  t.after(() => { client?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const now = Date.now();
  execFileSync(sqlite, [file], { input: `
    create table local_runtime_sessions(session_id text,title text,status text,updated_at_ms integer,archived integer,error_message text);
    create table local_runtime_message_rows(id integer primary key,session_id text,role text,created_at_ms integer,data_json text);
    create table local_runtime_queue_pauses(session_id text,cause text);
    create table local_runtime_queue_items(session_id text,status text);
    create table questionnaire_requests(request_id text,session_id text,agent_name text,status text,created_at integer,request_json text);
    create table local_runtime_background_tasks(owner_session_id text,ended_at_ms integer,record_json text,status text);
    insert into local_runtime_sessions values
      ('first','Review 1234','started',${now},0,null),('other','Other','started',${now-20},0,null);
    insert into local_runtime_message_rows values
      (1,'first','user',${now-4},'{'),
      (2,'first','user',${now-3},'{"msg_content":["not a text row"]}'),
      (3,'first','user',${now-2},'{"msg_content":"Actual request 1234"}'),
      (4,'first','assistant',${now-1},'{'),
      (5,'other','user',${now-50},'{"msg_content":"Independent request"}'),
      (6,'other','assistant',${now-40},'{"msg_content":"Normal reply"}');
  ` });
  const before = fs.readFileSync(file);
  client = await connect({ env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: root,
    MINIMAX_DB_PATH: file, MINIMAX_MCP_HOME: root, MINIMAX_SQLITE_BIN: sqlite } });
  const call = async (name, args) => {
    const reply = await client.call(name, args);
    assert.equal(reply.isError, false, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const list = await call('minimax_session', { action: 'list', limit: 2 });
  assert.deepEqual(list.sessions.map(s => [s.sessionId, s.firstUserMessage, s.messages]),
    [['first', 'Actual request 1234', 4], ['other', 'Independent request', 2]]);
  const search = await call('minimax_session', { query: '1234', limit: 2 });
  assert.deepEqual(search.hits.map(r => [r.kind, r.snippet]),
    [['session', 'Review 1234'], ['message', 'Actual request 1234']]);
  const brief = await call('minimax_brief', { limit: 2 });
  assert.equal(brief.scannedSessions, 2);
  const previewById = new Map(brief.items.map(r => [r.sessionId, r.lastText]));
  assert.equal(previewById.get('first'), '');
  assert.equal(previewById.get('other'), 'Normal reply');
  assert.deepEqual(fs.readFileSync(file), before);
});
