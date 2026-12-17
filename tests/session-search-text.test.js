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
