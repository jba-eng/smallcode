// SmallCode — Nanobot-compatible ACP (Agent Client Protocol) Server
// JSON-RPC 2.0 protocol matching nanobot's ACP implementation
// Start with: smallcode --acp

const readline = require('readline');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PROTOCOL_VERSION = 1;
const JSONRPC_VERSION = '2.0';
const API_TIMEOUT = 300000;

const CLIENT_METHODS = {
    session_update: 'session/update',
    session_request_permission: 'session/request_permission',
    fs_read_text_file: 'fs/read_text_file',
    fs_write_text_file: 'fs/write_text_file',
};

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

class SessionCatalog {
    constructor(filePath) {
        this.filePath = filePath;
        this.items = {};
        this._load();
    }

    _load() {
        try {
            const data = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
            for (const item of data.items || []) {
                this.items[item.session_id] = item;
            }
        } catch {}
    }

    save() {
        const dir = path.dirname(this.filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(this.filePath, JSON.stringify({ items: Object.values(this.items) }, null, 2));
    }

    get(sessionId) { return this.items[sessionId] || null; }

    set(sessionId, item) {
        this.items[sessionId] = item;
        this.save();
    }
}

class NanobotACPServer {
    constructor(opts = {}) {
        this.config = opts.config || {};
        this.cwd = opts.cwd || process.cwd();
        this._toolExecutor = opts.executeTool || null;
        this._getAllToolsFn = opts.getAllTools || (() => []);

        this._toolCtx = opts.toolContext || {
            _fullscreenRef: null,
            mcpCall: opts.mcpCall || (async () => null),
            memoryStore: opts.memoryStore || null,
            pluginLoader: null,
            mcpClient: null,
            flags: {},
            config: this.config,
            tui: { renderMarkdown: s => s, toolStart: () => '', renderDiff: () => null },
        };

        const sessionsDir = path.join(this.cwd, '.smallcode', 'sessions');
        if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });
        this._catalog = new SessionCatalog(opts.catalogPath || path.join(sessionsDir, 'acp_catalog.json'));

        this._sessions = {};
        this._clientCapabilities = null;

        this._nextRequestId = 10000;
        this._pendingRequests = {};
    }

    start() {
        const rl = readline.createInterface({ input: process.stdin });
        process.stderr.write('[nanobot-acp] ACP server started\n');

        rl.on('line', async (raw) => {
            const line = raw.trim();
            if (!line) return;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch {
                this._send({ jsonrpc: JSONRPC_VERSION, id: null, error: { code: PARSE_ERROR, message: 'Parse error' } });
                return;
            }
            try {
                if (msg.id != null && ('result' in msg || 'error' in msg)) {
                    await this._handleResponse(msg);
                    return;
                }
                if (msg.method && msg.id != null) {
                    await this._handleRequest(msg);
                    return;
                }
                if (msg.method) {
                    await this._handleNotification(msg);
                    return;
                }
                this._send({ jsonrpc: JSONRPC_VERSION, id: null, error: { code: INVALID_REQUEST, message: 'Invalid request' } });
            } catch (e) {
                process.stderr.write(`[nanobot-acp] Error handling message: ${e.message}\n`);
            }
        });

        rl.on('close', () => process.exit(0));
    }

    _send(msg) {
        process.stdout.write(JSON.stringify(msg) + '\n');
    }

    _sendUpdate(sessionId, update) {
        this._send({
            jsonrpc: JSONRPC_VERSION,
            method: CLIENT_METHODS.session_update,
            params: { sessionId, update },
        });
    }

    async _handleRequest(msg) {
        const { id, method, params = {} } = msg;
        try {
            const result = await this._dispatch(method, params);
            this._send({ jsonrpc: JSONRPC_VERSION, id, result });
        } catch (e) {
            let code = INTERNAL_ERROR;
            let message = e.message;
            if (e.message.includes('not found') || e.message.startsWith('Unknown method')) {
                code = METHOD_NOT_FOUND;
            } else if (e.message.startsWith('Missing') || e.message.startsWith('Invalid')) {
                code = INVALID_PARAMS;
            }
            this._send({ jsonrpc: JSONRPC_VERSION, id, error: { code, message } });
        }
    }

    async _handleNotification(msg) {
        const { method, params = {} } = msg;
        if (method === 'session/cancel') {
            const sessionId = params.sessionId;
            if (sessionId && this._sessions[sessionId]) {
                this._sessions[sessionId]._cancelled = true;
            }
        }
    }

    async _handleResponse(msg) {
        const id = msg.id;
        const pending = this._pendingRequests[id];
        if (pending) {
            delete this._pendingRequests[id];
            pending.resolve(msg);
        }
    }

    async _dispatch(method, params) {
        switch (method) {
            case 'initialize': return this._initialize(params);
            case 'authenticate': return null;
            case 'session/new': return this._newSession(params);
            case 'session/load': return this._loadSession(params);
            case 'session/list': return this._listSessions(params);
            case 'session/prompt': return this._prompt(params);
            case 'session/set_mode': return this._setMode(params);
            case 'session/set_model': return this._setModel(params);
            default: throw new Error(`Unknown method: ${method}`);
        }
    }

    _initialize(params) {
        this._clientCapabilities = params.clientCapabilities || {};
        return {
            protocolVersion: PROTOCOL_VERSION,
            agentInfo: {
                name: 'smallcode',
                title: 'SmallCode',
                version:                 require('../../package.json').version,
            },
            authMethods: [],
            modes: {
                currentModeId: 'default',
                availableModes: [
                    { id: 'plan', name: 'Plan', description: 'Plan only mode' },
                    { id: 'default', name: 'Default', description: 'Prompt for approvals' },
                    { id: 'auto-edit', name: 'Auto Edit', description: 'Auto-approve edits' },
                    { id: 'yolo', name: 'YOLO', description: 'Auto-approve all tools' },
                ],
            },
            agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: false, audio: false, embeddedContext: false },
            },
        };
    }

    _newSession(params) {
        const cwd = params.cwd || this.cwd;
        const sessionId = crypto.randomUUID();
        const now = new Date().toISOString();
        const modelId = this.config.model?.name || 'default';

        this._sessions[sessionId] = {
            messages: [],
            modeId: 'default',
            modelId,
            createdAt: now,
            updatedAt: now,
            _cancelled: false,
        };

        this._catalog.set(sessionId, {
            session_id: sessionId,
            key: `acp:${sessionId}`,
            cwd,
            mode_id: 'default',
            model_id: modelId,
            created_at: now,
            updated_at: now,
        });

        return {
            sessionId,
            models: {
                currentModelId: modelId,
                availableModels: [{ modelId, name: modelId, description: 'Configured default model', _meta: null }],
                _meta: null,
            },
        };
    }

    _loadSession(params) {
        const sessionId = params.sessionId;
        const cwd = params.cwd;
        const item = this._catalog.get(sessionId);
        if (!item) throw new Error(`Session not found: ${sessionId}`);
        if (cwd && item.cwd !== cwd) throw new Error(`Session cwd mismatch for id: ${sessionId}`);
        if (!this._sessions[sessionId]) {
            this._sessions[sessionId] = {
                messages: [],
                modeId: item.mode_id,
                modelId: item.model_id,
                createdAt: item.created_at,
                updatedAt: item.updated_at,
                _cancelled: false,
            };
        }
        return null;
    }

    _listSessions(params) {
        const cwd = params.cwd || this.cwd;
        const cursor = parseInt(params.cursor) || 0;
        const size = parseInt(params.size) || 20;

        const items = Object.values(this._catalog.items)
            .filter(i => i.cwd === cwd)
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at));

        const page = items.slice(cursor, cursor + size);
        const resultItems = page.map(item => {
            const session = this._sessions[item.session_id];
            const msgCount = session ? session.messages.length : 0;
            const firstUser = session ? session.messages.find(m => m.role === 'user') : null;
            const prompt = firstUser ? String(firstUser.content).slice(0, 200) : '';
            const mtime = session ? new Date(session.updatedAt).getTime() : Date.now();
            return {
                sessionId: item.session_id,
                cwd: item.cwd,
                startTime: item.created_at,
                mtime,
                prompt,
                gitBranch: '',
                filePath: '',
                messageCount: msgCount,
            };
        });

        const nextCursor = cursor + size < items.length ? cursor + size : null;
        return { items: resultItems, hasMore: nextCursor != null, nextCursor };
    }

    async _prompt(params) {
        const sessionId = params.sessionId;
        const session = this._sessions[sessionId];
        if (!session) throw new Error(`Session not found: ${sessionId}`);

        session._cancelled = false;

        const promptText = this._promptToText(params.prompt || []);
        if (!promptText) throw new Error('Prompt content is empty');

        session.messages.push({ role: 'user', content: promptText });
        const tools = this._getAllTools();
        let toolCallsThisTurn = 0;
        const MAX_TOOL_CALLS = 50;

        while (toolCallsThisTurn < MAX_TOOL_CALLS && !session._cancelled) {
            const response = await this._callModel(session.messages, tools);
            const choice = response.choices?.[0];
            const message = choice?.message;
            if (!message) break;

            if (message.tool_calls && message.tool_calls.length > 0) {
                session.messages.push({
                    role: 'assistant',
                    content: message.content || null,
                    tool_calls: message.tool_calls,
                });

                for (const tc of message.tool_calls) {
                    if (session._cancelled) break;
                    toolCallsThisTurn++;
                    const toolName = tc.function.name;
                    let toolArgs;
                    try { toolArgs = JSON.parse(tc.function.arguments); } catch { toolArgs = {}; }

                    this._sendUpdate(sessionId, {
                        sessionUpdate: 'tool_call',
                        toolCallId: tc.id,
                        title: `${toolName}(${JSON.stringify(toolArgs).slice(0, 160)})`,
                        kind: this._toolKind(toolName),
                        status: 'in_progress',
                        rawInput: toolArgs,
                    });

                    const result = await this._executeTool(toolName, toolArgs);

                    this._sendUpdate(sessionId, {
                        sessionUpdate: 'tool_call_update',
                        toolCallId: tc.id,
                        title: `${toolName}(${JSON.stringify(toolArgs).slice(0, 160)})`,
                        kind: this._toolKind(toolName),
                        status: result.error ? 'error' : 'completed',
                        rawInput: toolArgs,
                        rawOutput: result.result || result.error || '',
                    });

                    const content = (result.result || result.error || '').slice(0, 8000);
                    session.messages.push({ role: 'tool', tool_call_id: tc.id, content });
                }
                continue;
            }

            if (message.content) {
                session.messages.push({ role: 'assistant', content: message.content });
                this._sendUpdate(sessionId, {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: message.content },
                });
            }
            break;
        }

        const catalogItem = this._catalog.get(sessionId);
        if (catalogItem) {
            catalogItem.updated_at = new Date().toISOString();
            this._catalog.save();
        }
        session.updatedAt = new Date().toISOString();

        if (session._cancelled) return { stopReason: 'cancelled' };
        return { stopReason: 'end_turn' };
    }

    _setMode(params) {
        const sessionId = params.sessionId;
        const modeId = params.modeId;
        const validModes = ['plan', 'default', 'auto-edit', 'yolo'];
        if (!validModes.includes(modeId)) throw new Error(`Invalid mode: ${modeId}`);

        const item = this._catalog.get(sessionId);
        if (!item) throw new Error(`Session not found: ${sessionId}`);
        item.mode_id = modeId;
        item.updated_at = new Date().toISOString();
        this._catalog.save();

        const session = this._sessions[sessionId];
        if (session) session.modeId = modeId;

        return { modeId };
    }

    _setModel(params) {
        const sessionId = params.sessionId;
        const modelId = params.modelId;
        if (!modelId) throw new Error('modelId cannot be empty');

        const item = this._catalog.get(sessionId);
        if (!item) throw new Error(`Session not found: ${sessionId}`);
        item.model_id = modelId;
        item.updated_at = new Date().toISOString();
        this._catalog.save();

        const session = this._sessions[sessionId];
        if (session) session.modelId = modelId;

        return { modelId };
    }

    async _callModel(messages, tools) {
        const baseUrl = this.config.model?.baseUrl;
        const model = this.config.model?.name;
        if (!baseUrl || !model) throw new Error('Model not configured');

        const body = {
            model,
            temperature: 0.1,
            max_tokens: parseInt(process.env.SMALLCODE_MAX_OUTPUT_TOKENS) || 8192,
            messages: [this._systemMessage(), ...messages],
        };
        if (tools && tools.length > 0) body.tools = tools;

        const headers = { 'Content-Type': 'application/json' };
        const apiKey = process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY ||
            process.env.DEEPSEEK_API_KEY || this.config.model.apiKey;
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        if (baseUrl.includes('openrouter.ai')) {
            headers['HTTP-Referer'] = 'https://github.com/Doorman11991/smallcode';
            headers['X-Title'] = 'SmallCode';
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
        try {
            const response = await fetch(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!response.ok) {
                const err = await response.text();
                throw new Error(`API error ${response.status}: ${err.slice(0, 200)}`);
            }
            return response.json();
        } finally {
            clearTimeout(timer);
        }
    }

    _systemMessage() {
        return {
            role: 'system',
            content: `You are SmallCode, a coding assistant running in ACP (Agent Client Protocol) mode.
You have tools for reading, writing, and editing files, running shell commands, and searching code.
Working directory: ${process.cwd()}
Be concise. Use tools to complete the task.`,
        };
    }

    _getAllTools() {
        return typeof this._getAllToolsFn === 'function' ? this._getAllToolsFn() : [];
    }

    async _executeTool(name, args) {
        if (!this._toolExecutor) {
            const { executeTool } = require('../../../bin/executor');
            this._toolExecutor = (n, a) => executeTool(n, a, this._toolCtx);
        }
        const origLog = console.log;
        console.log = (...args) => process.stderr.write(args.join(' ') + '\n');
        try {
            return await this._toolExecutor(name, args);
        } finally {
            console.log = origLog;
        }
    }

    _toolKind(toolName) {
        if (['read_file', 'search', 'find_files', 'grep', 'list_dir', 'ls'].includes(toolName)) return 'read';
        if (['write_file', 'edit_file', 'patch', 'create_and_run'].includes(toolName)) return 'edit';
        if (['web_search'].includes(toolName)) return 'search';
        if (['web_fetch'].includes(toolName)) return 'fetch';
        if (['bash', 'run', 'exec'].includes(toolName)) return 'execute';
        return 'other';
    }

    _promptToText(blocks) {
        const parts = [];
        for (const block of blocks) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                parts.push(block.text);
            } else if (block.type === 'resource_link' && typeof block.uri === 'string' && block.uri.trim()) {
                parts.push(block.uri);
            }
        }
        return parts.join('\n').trim();
    }
}

module.exports = { NanobotACPServer };
