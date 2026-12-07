'use strict';

const assert = require('node:assert/strict');

function createSuite() {
  const tasks = [];
  function check(name, fn) {
    tasks.push({ name, fn });
  }
  async function run() {
    let failed = 0;
    for (const { name, fn } of tasks) {
      try {
        await fn();
        console.log(`[OK]   ${name}`);
      } catch (err) {
        failed += 1;
        console.log(`[FAIL] ${name} — ${err.message}`);
      }
    }
    console.log(`\n${tasks.length - failed}/${tasks.length} 通过`);
    if (failed > 0) process.exitCode = 1;
  }
  return { check, run };
}

function parsePayload(res) {
  return JSON.parse(res.content[0].text);
}

function createCaller(client, fixedTool = null) {
  if (fixedTool) {
    return async (args, expectedError = null) => {
      const result = await client.call(fixedTool, args);
      const data = parsePayload(result);
      assert.equal(result.isError, Boolean(expectedError), data.error);
      if (expectedError) assert.match(data.error, expectedError);
      return data;
    };
  }
  return async (name, args, expectedError = null) => {
    const result = await client.call(name, args);
    const data = parsePayload(result);
    assert.equal(result.isError, Boolean(expectedError), data.error);
    if (expectedError) assert.match(data.error, expectedError);
    return data;
  };
}

async function listenLoopback(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

module.exports = {
  createSuite,
  parsePayload,
  createCaller,
  listenLoopback,
  closeServer,
};
