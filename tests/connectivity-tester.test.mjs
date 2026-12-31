import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const silentConsole = { log() {}, warn() {} };

function loadModule(relativePath, imports = {}) {
    const filename = path.join(projectRoot, relativePath);
    const compiled = transformSync(fs.readFileSync(filename, 'utf8'), {
        loader: 'ts', format: 'cjs', target: 'node20'
    }).code;
    const module = { exports: {} };
    const requireSource = (id) => {
        assert.ok(Object.hasOwn(imports, id), `未预期的模块: ${id}`);
        return imports[id];
    };
    new Function('require', 'module', 'exports', 'console', compiled)(
        requireSource, module, module.exports, silentConsole
    );
    return module.exports;
}

const parser = loadModule('src/utils/ai/response-parser.ts');
const urlHelper = loadModule('src/utils/ai/url-helper.ts');

function response(status, json) {
    return { status, json, text: JSON.stringify(json), headers: {} };
}

function fixture(reject, {
    url = 'https://fixture.invalid/v1', key = 'fixture-key', model = 'fixture-model',
    engine = 'openai', reasoningEffort = 'none'
} = {}) {
    const requests = [];
    const requestUrl = async (options) => {
        const body = options.body ? JSON.parse(options.body) : undefined;
        const request = { ...options, body };
        requests.push(request);
        const rejected = reject?.(request);
        if (rejected) return rejected;
        if (options.method === 'GET') return response(200, { data: [{ id: 'fixture-model' }] });
        const prompt = body.messages[0].content;
        let content = 'OK';
        if (prompt.startsWith('You are a translator.')) {
            content = JSON.stringify([{ i: 1, t: '${filename} 的设置' }, { i: 2, t: '✨ 闪亮' }]);
        } else if (prompt.startsWith('You are a Translation Repair Specialist.')) {
            content = '保存更改';
        } else if (body.response_format) {
            content = '{"ok":true}';
        }
        return response(200, {
            choices: [{ message: { content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        });
    };
    const { ConnectivityTester } = loadModule('src/utils/ai/connectivity-tester.ts', {
        obsidian: { requestUrl },
        'src/locales': { t: (key) => key },
        './url-helper': urlHelper,
        './response-parser': parser
    });
    const tester = new ConnectivityTester(
        url, key, model, engine, 'text', 60000, '简体中文', 'Technical', reasoningEffort
    );
    return { tester, requests };
}

for (const status of [400, 422]) {
    test(`HTTP ${status} 明确拒绝推理参数时重试，同轮后续检测不再发送该参数`, async () => {
        const f = fixture(({ body }) => body?.reasoning_effort
            ? response(status, { error: { message: 'Unknown parameter: reasoning_effort' } })
            : undefined);
        const report = await f.tester.runDeepDiagnostic();
        assert.equal(report.overallStatus, 'healthy');
        assert.equal(report.translation.status, 'pass');
        assert.equal(report.translationFix.status, 'pass');
        const rejectedIndex = f.requests.findIndex(({ body }) => body?.reasoning_effort);
        assert.ok(rejectedIndex >= 0);
        const original = f.requests[rejectedIndex];
        const retry = f.requests[rejectedIndex + 1];
        const { reasoning_effort, ...expectedBody } = original.body;
        assert.equal(reasoning_effort, 'none');
        assert.equal(retry.url, original.url);
        assert.equal(retry.method, original.method);
        assert.deepEqual(retry.headers, original.headers);
        assert.deepEqual(retry.body, expectedBody);
        assert.ok(f.requests.slice(rejectedIndex + 1).every(({ body }) =>
            !body || !Object.hasOwn(body, 'reasoning_effort')));
    });
}

test('同一实例重新诊断时重新探测推理参数，拒绝状态不跨轮保留', async () => {
    const f = fixture(({ body }) => body?.reasoning_effort
        ? response(400, { error: { message: "Unsupported parameter: 'reasoning_effort'" } })
        : undefined);
    await f.tester.runDeepDiagnostic();
    const firstRunLength = f.requests.length;
    const report = await f.tester.runDeepDiagnostic();
    assert.equal(report.overallStatus, 'healthy');
    assert.equal(f.requests.slice(0, firstRunLength).filter(({ body }) => body?.reasoning_effort).length, 1);
    assert.equal(f.requests.slice(firstRunLength).filter(({ body }) => body?.reasoning_effort).length, 1);
});

test('自动推理配置不注入参数，也不因错误报文提及参数而重试', async () => {
    const f = fixture(({ body }) => body?.response_format
        ? response(400, { error: { message: 'Unknown parameter: reasoning_effort' } })
        : undefined, { reasoningEffort: 'auto' });
    const report = await f.tester.runDeepDiagnostic();
    assert.equal(report.translation.status, 'pass');
    assert.ok(f.requests.every(({ body }) => !body || !Object.hasOwn(body, 'reasoning_effort')));
    assert.equal(f.requests.filter(({ body }) => body?.response_format).length, 2);
});

for (const message of [
    'Unknown parameter: response_format; reasoning_effort is accepted.',
    'Invalid model. Unsupported reasoning_effort appears only in the documentation.'
]) {
    test(`不因无关错误中提及参数而降级: ${message}`, async () => {
        const f = fixture(() => response(400, { error: { message } }));
        const result = await f.tester.safeRequest('https://fixture.invalid/v1/chat/completions', 'POST', true, {
            model: 'fixture-model', reasoning_effort: 'none'
        });
        assert.equal(result.status, 400);
        assert.equal(f.requests.length, 1);
    });
}

test('非 400/422 错误保留，不重试不支持参数的报文', async () => {
    const f = fixture(() => response(500, { error: { message: 'Unknown parameter: reasoning_effort' } }));
    const result = await f.tester.safeRequest('https://fixture.invalid/v1/chat/completions', 'POST', true, {
        reasoning_effort: 'none'
    });
    assert.equal(result.status, 500);
    assert.equal(f.requests.length, 1);
});

test('移除参数后的请求仍失败时保留响应，最多回退一次', async () => {
    const f = fixture(() => response(422, { error: { message: 'Unknown parameter: reasoning_effort' } }));
    const result = await f.tester.safeRequest('https://fixture.invalid/v1/chat/completions', 'POST', true, {
        model: 'fixture-model', reasoning_effort: 'none'
    });
    assert.equal(result.status, 422);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].body.reasoning_effort, undefined);
});

test('结构化错误明确标识推理参数不受支持时允许回退', async () => {
    const f = fixture(({ body }) => body?.reasoning_effort
        ? response(400, { error: { code: 'unsupported_parameter', param: 'reasoning_effort', message: 'Unsupported option' } })
        : undefined);
    const report = await f.tester.runDeepDiagnostic();
    assert.equal(report.overallStatus, 'healthy');
    assert.equal(f.requests.filter(({ body }) => body?.reasoning_effort).length, 1);
});

for (const message of [
    "Unsupported parameter: 'reasoning_effort' is not supported with this model.",
    "Parameter 'reasoning_effort' is not supported.",
    'Unrecognized request argument supplied: reasoning_effort',
    'Invalid parameter: reasoning_effort'
]) {
    test(`明确指向推理参数的拒绝文字允许回退: ${message}`, async () => {
        const f = fixture(({ body }) => body?.reasoning_effort
            ? response(400, { error: { message } })
            : undefined);
        const report = await f.tester.runDeepDiagnostic();
        assert.equal(report.overallStatus, 'healthy');
        assert.equal(f.requests.filter(({ body }) => body?.reasoning_effort).length, 1);
    });
}

const plain404 = { status: 404, text: '404 page not found', headers: {} };

const localUrlCases = [
    ...['', '/', '/v1', '/v1/'].map(suffix => [`http://localhost:11434${suffix}`, 'http://localhost:11434/v1']),
    [' ', 'http://localhost:11434/v1'],
    ['https://fixture.invalid/gateway/chat', 'https://fixture.invalid/gateway/chat/v1'],
    ['https://fixture.invalid/gateway/chat/v1/chat/completions', 'https://fixture.invalid/gateway/chat/v1'],
    ['http://localhost:1234/v1/models', 'http://localhost:1234/v1']
];

for (const [url, api] of localUrlCases) {
    test(`本地诊断统一请求路径且无需鉴权（${url.trim() || '默认地址'}）`, async () => {
        const modelList = `${api}/models`;
        const chat = `${api}/chat/completions`;
        const f = fixture(request => {
            if ('Authorization' in request.headers) return response(403, {});
            const isExpected = request.method === 'GET' ? request.url === modelList : request.url === chat;
            return isExpected ? undefined : plain404;
        }, { url, engine: 'ollama', key: '' });

        const report = await f.tester.runDeepDiagnostic();
        assert.deepEqual(f.requests.filter(({ method }) => method === 'GET').map(({ url }) => url), [modelList]);
        const chatRequests = f.requests.filter(({ method }) => method === 'POST');
        assert.ok(chatRequests.length > 0);
        assert.ok(chatRequests.every(({ url }) => url === chat));
        assert.ok(f.requests.every(({ headers }) => !('Authorization' in headers)));
        assert.equal(report.overallStatus, 'healthy');
        assert.equal(report.translation.status, 'pass');
        assert.equal(report.translationFix.status, 'pass');
    });
}

for (const status of [404, 405, 401, 403, 429, 500]) {
    const canFallBack = status === 404 || status === 405;
    const action = canFallBack ? '回退原生模型端点' : '保留兼容端点的探测结果';
    test(`本地模型端点返回 HTTP ${status} 时${action}`, async () => {
        const base = 'https://fixture.invalid/gateway';
        const modelList = `${base}/v1/models`;
        const nativeList = `${base}/api/tags`;
        const f = fixture(({ url }) => {
            if (url === modelList) return response(status, {});
            if (url === nativeList) return response(200, { models: [{ name: 'fixture-model' }] });
            return undefined;
        }, { url: `${base}/v1/`, engine: 'ollama', key: '' });

        const report = await f.tester.runDeepDiagnostic();
        const expected = canFallBack ? [modelList, nativeList] : [modelList];
        assert.deepEqual(f.requests.filter(({ method }) => method === 'GET').map(({ url }) => url), expected);
        assert.match(report.endpoint.value, new RegExp(`\\b${canFallBack ? 200 : status}\\b`));
        if (canFallBack) assert.equal(report.overallStatus, 'healthy');
    });
}

test('本地未选择模型时只报告服务探测结果，不显示全项通过', async () => {
    const f = fixture(undefined, { engine: 'ollama', key: '', model: '' });
    const report = await f.tester.runDeepDiagnostic();
    assert.equal(report.endpoint.status, 'pass');
    assert.equal(report.model.status, 'warn');
    assert.notEqual(report.overallStatus, 'healthy');
    assert.ok(f.requests.every(({ method }) => method === 'GET'));
});

test('本地聊天接口的纯文本 404 保留 HTTP 状态并提示检查地址', async () => {
    const f = fixture(({ method }) => method === 'POST' ? plain404 : undefined, { engine: 'ollama', key: '' });
    const report = await f.tester.runDeepDiagnostic();
    assert.equal(report.overallStatus, 'failed');
    assert.equal(report.model.value, 'HTTP 404');
    assert.equal(report.model.rawResponse, '404 page not found');
    assert.match(report.model.tip, /地址|端点|接口/);
    assert.doesNotMatch(report.model.tip, /找不到模型/);
});

test('本地聊天接口返回模型错误时保留服务端详情', async () => {
    const error = response(404, { error: { code: 'model_not_found', message: 'fixture-model is unavailable' } });
    const f = fixture(({ method }) => method === 'POST' ? error : undefined, { engine: 'ollama', key: '' });

    const report = await f.tester.runDeepDiagnostic();
    assert.equal(report.overallStatus, 'failed');
    assert.equal(report.model.value, 'HTTP 404');
    assert.equal(report.model.rawResponse, error.text);
});

for (const [engine, api] of [
    ['openai', 'https://fixture.invalid/api/paas/v4'],
    ['gemini', 'https://fixture.invalid/v1beta/openai']
]) {
    test(`${engine} 诊断保留现有版本路径和鉴权`, async () => {
        const f = fixture(undefined, { url: `${api}/chat/completions`, engine });
        const report = await f.tester.runDeepDiagnostic();
        assert.equal(report.overallStatus, 'healthy');
        const modelRequests = f.requests.filter(({ method }) => method === 'GET');
        assert.equal(modelRequests.length, 2);
        assert.ok(modelRequests.every(({ url }) => url === `${api}/models`));
        assert.ok(f.requests.every(({ headers }) => headers.Authorization === 'Bearer fixture-key'));
        const chatRequests = f.requests.filter(({ method }) => method === 'POST');
        assert.ok(chatRequests.length > 0);
        assert.ok(chatRequests.every(({ url }) => url === `${api}/chat/completions`));
    });
}
