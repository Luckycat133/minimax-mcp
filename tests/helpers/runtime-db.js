'use strict';

const { DatabaseSync } = require('node:sqlite');
const { closeSync, openSync } = require('node:fs');
const path = require('node:path');

/** Seed a new database inside a caller-owned temporary directory. */
function createRuntimeFixture(folder) {
  const dbPath = path.join(folder, 'runtime-fixture.sqlite');
  closeSync(openSync(dbPath, 'wx', 0o600));
  const db = new DatabaseSync(dbPath);
  const sessionId = 'mvs_fixture_history';
  const otherId = 'mvs_fixture_question';
  const questionId = 'ask_fixture_color';
  try {
    db.exec(`
      CREATE TABLE local_runtime_sessions (
        session_id TEXT PRIMARY KEY, title TEXT, status TEXT, error_message TEXT, updated_at_ms INTEGER, archived INTEGER
      );
      CREATE TABLE local_runtime_message_rows (
        id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, created_at_ms INTEGER, data_json TEXT, turn_id TEXT
      );
      CREATE TABLE questionnaire_requests (
        request_id TEXT PRIMARY KEY, session_id TEXT, agent_name TEXT, status TEXT, created_at INTEGER,
        request_json TEXT, reply_payload TEXT
      );
      CREATE TABLE local_runtime_queue_items (session_id TEXT, status TEXT);
      CREATE TABLE local_runtime_queue_pauses (session_id TEXT, cause TEXT);
      CREATE TABLE local_runtime_background_tasks (
        task_id TEXT, owner_session_id TEXT, kind TEXT, status TEXT, created_at_ms INTEGER, updated_at_ms INTEGER,
        ended_at_ms INTEGER, record_json TEXT
      );
    `);
    const insertSession = db.prepare("INSERT INTO local_runtime_sessions VALUES (?, ?, 'idle', NULL, ?, 0)");
    insertSession.run(sessionId, 'MiniMax fixture history', 6000);
    insertSession.run(otherId, 'Question fixture', 500);
    const message = db.prepare(
      'INSERT INTO local_runtime_message_rows (session_id, role, created_at_ms, data_json) VALUES (?, ?, ?, ?)',
    );
    message.run(otherId, 'user', 500, JSON.stringify({ msg_content: 'Select a color' }));
    for (let i = 1; i <= 6; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      message.run(sessionId, role, i * 1000, JSON.stringify({ msg_content: `MiniMax fixture ${role} ${i}` }));
    }
    const question = {
      title: 'Choose a fixture color',
      steps: [{ id: 'color', question: 'Which color?', selectionMode: 'single',
        options: [{ id: 'blue', label: 'Blue', recommended: true }] }],
    };
    db.prepare("INSERT INTO questionnaire_requests VALUES (?, ?, 'Fixture', 'pending', 500, ?, NULL)")
      .run(questionId, otherId, JSON.stringify(question));
    return { dbPath, sessionId, questionId };
  } finally {
    db.close();
  }
}

module.exports = { createRuntimeFixture };
