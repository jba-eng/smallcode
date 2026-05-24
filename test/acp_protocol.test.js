// ACP Protocol Test — verifies nanobot-compatible JSON-RPC 2.0 handshake
// Usage: node test/acp_protocol.test.js
// Requires a configured model in smallcode.toml for the full prompt test.

const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

const SMALLCODE_BIN = path.join(__dirname, '..', 'bin', 'smallcode.js');

let proc = null;
let requestId = 1;
let buffer = '';
let pendingResolve = null;

function startServer() {
    return new Promise((resolve, reject) => {
        proc = spawn('node', [SMALLCODE_BIN, '--acp'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: process.cwd(),
        });

        let started = false;
        proc.stderr.on('data', (data) => {
            const text = data.toString();
            if (!started && text.includes('ACP server started')) {
                started = true;
                resolve();
            }
        });

        proc.stdout.on('data', (data) => {
            buffer += data.toString();
            processLines();
        });

        proc.on('error', reject);
        setTimeout(() => {
            if (!started) reject(new Error('Server did not start'));
        }, 5000);
    });
}

function processLines() {
    while (buffer.includes('\n')) {
        const idx = buffer.indexOf('\n');
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line && pendingResolve) {
            try {
                const msg = JSON.parse(line);
                const resolve = pendingResolve;
                pendingResolve = null;
                resolve(msg);
            } catch (e) {
                console.error('Parse error:', line);
            }
        }
    }
}

function sendRequest(method, params = {}) {
    return new Promise((resolve, reject) => {
        const id = requestId++;
        const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        pendingResolve = (res) => {
            if (res.error) reject(new Error(res.error.message));
            else resolve(res);
        };
        proc.stdin.write(msg);
        setTimeout(() => reject(new Error(`Timeout: ${method}`)), 10000);
    });
}

function sendNotification(method, params = {}) {
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    proc.stdin.write(msg);
}

async function runTests() {
    let passed = 0;
    let failed = 0;

    function test(name, fn) {
        return async () => {
            try {
                await fn();
                console.log(`  ✓ ${name}`);
                passed++;
            } catch (e) {
                console.log(`  ✗ ${name}: ${e.message}`);
                failed++;
            }
        };
    }

    console.log('\nACP Protocol Test Suite\n');

    await startServer();
    console.log('  Server started\n');

    const tests = [
        test('initialize returns protocolVersion and agentInfo', async () => {
            const res = await sendRequest('initialize', { clientCapabilities: {} });
            assert.equal(res.jsonrpc, '2.0');
            assert.equal(res.result.protocolVersion, 1);
            assert.equal(res.result.agentInfo.name, 'smallcode');
            assert.ok(Array.isArray(res.result.modes.availableModes));
            assert.ok(res.result.agentCapabilities.loadSession);
        }),

        test('authenticate returns null', async () => {
            const res = await sendRequest('authenticate', {});
            assert.equal(res.result, null);
        }),

        test('session/new creates session with sessionId', async () => {
            const res = await sendRequest('session/new', { cwd: process.cwd() });
            assert.ok(res.result.sessionId);
            assert.ok(res.result.models.currentModelId);
            assert.ok(Array.isArray(res.result.models.availableModels));
            return res.result.sessionId;
        }),

        test('session/list returns session list', async () => {
            // First create a session so there's at least one
            await sendRequest('session/new', { cwd: process.cwd() });
            const res = await sendRequest('session/list', { cwd: process.cwd(), cursor: 0, size: 20 });
            assert.ok(Array.isArray(res.result.items));
            assert.ok(res.result.items.length >= 1);
            assert.ok(res.result.items[0].sessionId);
            assert.ok(typeof res.result.hasMore === 'boolean');
        }),

        test('session/load loads existing session', async () => {
            const created = await sendRequest('session/new', { cwd: process.cwd() });
            const sessionId = created.result.sessionId;
            const res = await sendRequest('session/load', { sessionId, cwd: process.cwd() });
            assert.equal(res.result, null);
        }),

        test('session/load rejects nonexistent session', async () => {
            try {
                await sendRequest('session/load', { sessionId: 'nonexistent', cwd: process.cwd() });
                assert.fail('Should have thrown');
            } catch (e) {
                assert.ok(e.message.includes('Session not found'));
            }
        }),

        test('session/set_mode changes mode', async () => {
            const created = await sendRequest('session/new', { cwd: process.cwd() });
            const sessionId = created.result.sessionId;
            const res = await sendRequest('session/set_mode', { sessionId, modeId: 'yolo' });
            assert.equal(res.result.modeId, 'yolo');
        }),

        test('session/set_mode rejects invalid mode', async () => {
            const created = await sendRequest('session/new', { cwd: process.cwd() });
            const sessionId = created.result.sessionId;
            try {
                await sendRequest('session/set_mode', { sessionId, modeId: 'invalid' });
                assert.fail('Should have thrown');
            } catch (e) {
                assert.ok(e.message.includes('Invalid mode'));
            }
        }),

        test('session/set_model changes model', async () => {
            const created = await sendRequest('session/new', { cwd: process.cwd() });
            const sessionId = created.result.sessionId;
            const res = await sendRequest('session/set_model', { sessionId, modelId: 'gpt-4' });
            assert.equal(res.result.modelId, 'gpt-4');
        }),

        test('session/cancel notification is handled', async () => {
            const created = await sendRequest('session/new', { cwd: process.cwd() });
            const sessionId = created.result.sessionId;
            sendNotification('session/cancel', { sessionId });
            // Wait briefly to ensure no crash
            await new Promise(r => setTimeout(r, 200));
        }),

        test('unknown method returns error', async () => {
            try {
                await sendRequest('nonexistent_method', {});
                assert.fail('Should have thrown');
            } catch (e) {
                assert.ok(e.message.includes('Unknown method'));
            }
        }),

        test('malformed JSON returns parse error', async () => {
            await new Promise((resolve, reject) => {
                const id = requestId++;
                pendingResolve = (msg) => {
                    try {
                        assert.equal(msg.error.code, -32700);
                        resolve();
                    } catch (e) { reject(e); }
                };
                proc.stdin.write('not json\n');
                setTimeout(() => reject(new Error('No parse error response')), 3000);
            });
        }),
    ];

    for (const t of tests) {
        await t();
    }

    console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);

    proc.kill();
    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
    console.error('Test error:', err);
    if (proc) proc.kill();
    process.exit(1);
});
