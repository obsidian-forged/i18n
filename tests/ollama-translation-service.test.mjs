import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const { outputFiles: [provider] } = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/ai/ollama-translation-service.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['obsidian', '~/utils']
});
const evaluateProvider = new Function('require', 'module', 'exports', 'console', 'setTimeout', provider.text);

const defaultUrl = 'http://localhost:11434';
const proxyUrl = 'https://fixture.invalid/gateway/chat';
const model = 'fixture-model';
const item = { id: 1, source: 'Settings', target: '' };
const silentConsole = { error() {}, warn() {} };

function response(status, text, contentType = 'text/plain; charset=utf-8') {
    return {
        status,
        text,
        headers: { 'content-type': contentType },
        get json() { return JSON.parse(text); }
    };
}

function jsonResponse(status, body) {
    return response(status, JSON.stringify(body), 'application/json');
}

function fixture(profileUrl, respond) {
    const requests = [];
    const errors = [];
    const modules = {
        obsidian: {
            requestUrl: async (request) => {
                requests.push(request);
                return respond(request);
            }
        },
        '~/utils': {
            useGlobalStoreInstance: {
                getState: () => ({
                    i18n: {
                        settings: {
                            llmApi: 'ollama',
                            llmOllamaProfiles: [{ id: 'fixture', url: profileUrl, model }],
                            llmOllamaActiveProfileId: 'fixture',
                            llmLanguage: '简体中文',
                            llmStyle: 'Technical'
                        },
                        notice: { error: (message) => errors.push(message) }
                    }
                })
            }
        }
    };
    const module = { exports: {} };
    const requireSource = (id) => {
        assert.ok(Object.hasOwn(modules, id), `未预期的模块: ${id}`);
        return modules[id];
    };

    // 保留真实重试流程，缩短测试中的等待时间。
    const setTestTimeout = (callback, delay) => setTimeout(callback, Math.min(delay, 10));
    evaluateProvider(requireSource, module, module.exports, silentConsole, setTestTimeout);
    const { OllamaTranslationService } = module.exports;
    return {
        service: new OllamaTranslationService(),
        fetchModels: () => OllamaTranslationService.fetchModels(profileUrl),
        requests,
        errors
    };
}

const addressCases = [
    ['根地址', defaultUrl, defaultUrl],
    ['根地址带尾斜杠', `${defaultUrl}/`, defaultUrl],
    ['地址带 /v1', `${defaultUrl}/v1`, defaultUrl],
    ['地址带 /v1/', `${defaultUrl}/v1/`, defaultUrl],
    ['空白地址', '  ', defaultUrl],
    ['完整聊天端点及反向代理前缀', `  ${proxyUrl}/v1/chat/completions/  `, proxyUrl],
    ['完整模型端点及反向代理前缀', `${proxyUrl}/v1/models`, proxyUrl],
    ['反向代理根地址', proxyUrl, proxyUrl],
    ['主机名为 v1', 'http://v1', 'http://v1'],
    ['主机名为 v1 且带版本路径', 'http://v1/v1/', 'http://v1'],
    ['代理地址带查询参数', `${proxyUrl}/v1/?mode=local`, proxyUrl, '?mode=local'],
    ['LM Studio 兼容端点', 'http://127.0.0.1:1234/v1/', 'http://127.0.0.1:1234']
];

for (const [label, profileUrl, baseUrl, suffix = ''] of addressCases) {
    test(`配置为「${label}」时可读取模型列表、翻译及修复译文`, async () => {
        const modelsUrl = `${baseUrl}/v1/models${suffix}`;
        const chatUrl = `${baseUrl}/v1/chat/completions${suffix}`;
        const f = fixture(profileUrl, ({ method, url, body }) => {
            if (method === 'GET' && url === modelsUrl) {
                return jsonResponse(200, { data: [{ id: model }] });
            }
            if (method === 'POST' && url === chatUrl) {
                const { messages } = JSON.parse(body);
                const content = messages[1].content.startsWith('[') ? '[{"i":1,"t":"设置"}]' : '修复后的译文';
                return jsonResponse(200, { choices: [{ message: { content } }] });
            }
            return response(404, '404 page not found');
        });

        const models = await f.fetchModels();
        const translated = await f.service.regexTranslate([item], () => {});
        const repaired = await f.service.fixTranslation(item.source, '错误的译文', '校验失败');

        assert.deepEqual(f.requests.map(({ method, url }) => [method, url]), [
            ['GET', modelsUrl], ['POST', chatUrl], ['POST', chatUrl]
        ]);
        assert.ok(f.requests.every(({ headers }) => !Object.hasOwn(headers ?? {}, 'Authorization')));
        assert.deepEqual(models, [model]);
        assert.deepEqual(translated, [{ ...item, target: '设置' }]);
        assert.equal(repaired, '修复后的译文');
        assert.deepEqual(f.errors, []);
    });
}

test('兼容模型端点不可用时请求同一反向代理下的 Ollama 原生列表', async () => {
    const tagsUrl = `${proxyUrl}/api/tags`;
    const f = fixture(`${proxyUrl}/v1/`, ({ url }) => url === tagsUrl
        ? jsonResponse(200, { models: [{ name: model }] })
        : response(404, '404 page not found'));

    assert.deepEqual(await f.fetchModels(), [model]);
    assert.deepEqual(f.requests.map(({ url }) => url), [`${proxyUrl}/v1/models`, tagsUrl]);
});

for (const [label, upstream, expected] of [
    ['纯文本 404', response(404, '404 page not found'), /HTTP 404/],
    ['结构化模型错误', jsonResponse(404, { error: { message: 'fixture-model not found' } }), /HTTP 404.*fixture-model not found/]
]) {
    test(`批次翻译和单条修复遇到「${label}」时保留 HTTP 状态`, async () => {
        const f = fixture(defaultUrl, () => upstream);

        assert.deepEqual(await f.service.regexTranslate([item], () => {}), [{ ...item, target: item.source }]);
        assert.equal(f.errors.length, 1);
        assert.match(f.errors[0], expected);
        await assert.rejects(f.service.fixTranslation(item.source, '错误的译文', '校验失败'), expected);
    });
}
