/**
 * Ollama 本地模型翻译 Provider
 * 
 * 复用 OpenAI 兼容协议（Ollama 原生支持 /v1/chat/completions）。
 * 主要区别：
 * - 预设默认端点 http://localhost:11434
 * - 无需 API Key
 * - 支持从 Ollama 获取已安装模型列表
 */

import { requestUrl, type RequestUrlResponse } from "obsidian";
import { RegexItem, AstItem } from "../views/plugin_editor/types";
import { ThemeTranslationItem } from "../views/theme_editor/types";
import { useGlobalStoreInstance } from "~/utils";
import { resolveLocalModelEndpoints } from "../utils/ai/url-helper";
import { BaseProvider } from "./base-provider";

function getOllamaHttpError(response: RequestUrlResponse): Error {
    const status = `Ollama API 错误: HTTP ${response.status}`;
    try {
        const error = response.json?.error;
        const message = typeof error === 'string' ? error : error?.message;
        return new Error(typeof message === 'string' && message ? `${status}: ${message}` : status);
    } catch {
        // 读取非 JSON 错误页的 json 属性会抛错，保留原始 HTTP 状态。
        return new Error(status);
    }
}

export class OllamaTranslationService extends BaseProvider {

    constructor() {
        super();
    }

    /** 覆写：返回当前 Ollama 模型名 */
    protected override getModelName(): string {
        const activeProfile = this.getActiveProfile();
        return activeProfile?.model || 'qwen2.5';
    }

    private getChatCompletionsUrl(): string {
        return resolveLocalModelEndpoints(this.getActiveProfile()?.url).chatCompletionsUrl;
    }

    // ======================== 核心 API 调用 ========================

    /**
     * 调用 Ollama 的 OpenAI 兼容 API
     */
    private async callOllama(items: any[], systemPrompt: string, signal?: AbortSignal, maxRetries = 2): Promise<any[]> {
        const url = this.getChatCompletionsUrl();
        const model = this.getModelName();

        const requestBody = {
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: JSON.stringify(items) }
            ],
            temperature: 0.3,
            stream: false,
        };

        let attempt = 0;
        let lastError: any = null;

        while (attempt <= maxRetries) {
            const timeoutMs = this.getTimeout();
            const timeoutId = { id: null as any };

            try {
                if (signal?.aborted) throw new Error('翻译任务已取消');

                // Ollama 本地模型可能较慢，超时设高一些
                const effectiveTimeout = Math.max(timeoutMs, 120000);

                const responsePromise = requestUrl({
                    url,
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(requestBody),
                    throw: false
                });

                // 手动实现超时
                const timeoutPromise = new Promise<never>((_, reject) => {
                    timeoutId.id = setTimeout(() => reject(new Error(`请求超时 (${effectiveTimeout}ms)`)), effectiveTimeout);
                });

                const response = await Promise.race([responsePromise, timeoutPromise]);

                if (response.status !== 200) {
                    throw getOllamaHttpError(response);
                }

                const data = response.json;
                const content = data?.choices?.[0]?.message?.content;

                if (!content) throw new Error('Ollama 返回内容为空');

                return this.parseResponseContent(content);
            } catch (error: any) {
                const isManualAbort = signal?.aborted || error.message === '翻译任务已取消';
                if (isManualAbort) throw new Error('翻译任务已取消');

                lastError = error;
                attempt++;

                if (attempt <= maxRetries) {
                    console.warn(`[Ollama API] 调用失败，正在尝试第 ${attempt} 次重试...`, lastError.message);
                    await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
                }
            } finally {
                if (timeoutId.id) clearTimeout(timeoutId.id);
            }
        }

        throw new Error(lastError?.message || '未知错误');
    }

    // ======================== 翻译实现 ========================

    protected async callRegexTranslationAPI(items: RegexItem[], signal?: AbortSignal): Promise<RegexItem[]> {
        const systemPrompt = this.getRegexSystemPrompt();
        const simplifiedItems = items.map(item => {
            const simplified: any = { i: item.id, s: item.source };
            return simplified;
        });
        const results = await this.callOllama(simplifiedItems, systemPrompt, signal);
        return this.mapResultsBack(items, results);
    }

    protected async callAstTranslationAPI(items: AstItem[], signal?: AbortSignal): Promise<AstItem[]> {
        const systemPrompt = this.getAstSystemPrompt();
        const simplifiedItems = items.map(item => {
            const simplified: any = { i: item.id, s: item.source, y: item.type, n: item.name };
            return simplified;
        });
        const results = await this.callOllama(simplifiedItems, systemPrompt, signal);
        return this.mapResultsBack(items, results);
    }

    protected async callThemeTranslationAPI(items: ThemeTranslationItem[], signal?: AbortSignal): Promise<ThemeTranslationItem[]> {
        const systemPrompt = this.getThemeSystemPrompt();
        const simplifiedItems = items.map(item => ({ i: (item as any).id, s: item.source, y: item.type }));
        const results = await this.callOllama(simplifiedItems, systemPrompt, signal);
        return this.mapResultsBack(items as any[], results) as unknown as ThemeTranslationItem[];
    }

    // ======================== 公共工具方法 ========================

    private static modelsCache: Record<string, { models: string[], timestamp: number }> = {};

    /**
     * 探测本地运行时已安装的模型列表。
     *
     * 本通道同时服务于 Ollama 与 LM Studio，而两者协议不同：
     *   - Ollama 原生:      GET {url}/api/tags
     *   - OpenAI 兼容:      GET {url}/v1/models   ← Ollama(≥0.1.30) 与 LM Studio 均支持
     *
     * 原实现只打 /api/tags，导致指向 LM Studio（默认 http://127.0.0.1:1234）时
     * 永远拉不到模型。现改为先试覆盖面更广的 OpenAI 兼容协议，再退回 Ollama 原生。
     */
    public static async fetchModels(baseUrl?: string): Promise<string[]> {
        const { modelsUrl, nativeModelsUrl } = resolveLocalModelEndpoints(baseUrl);

        // 检查缓存
        const now = Date.now();
        const cached = this.modelsCache[modelsUrl];
        if (cached && now - cached.timestamp < 5 * 60 * 1000) {
            return cached.models;
        }

        const models =
            (await this.fetchViaOpenAICompat(modelsUrl)) ??
            (await this.fetchViaOllamaTags(nativeModelsUrl)) ??
            [];

        if (models.length > 0) {
            this.modelsCache[modelsUrl] = { models, timestamp: now };
        }
        return models;
    }

    /** OpenAI 兼容协议：GET /v1/models（LM Studio 与新版 Ollama 通用）。返回 null 表示该协议不可用。 */
    private static async fetchViaOpenAICompat(url: string): Promise<string[] | null> {
        try {
            const response = await requestUrl({
                url,
                method: 'GET',
                throw: false
            });

            if (response.status !== 200) return null;

            const raw = response.json?.data;
            if (!Array.isArray(raw)) return null;

            const models = raw
                .map((m: any) => (typeof m === 'string' ? m : m?.id))
                .filter((id: any): id is string => typeof id === 'string' && id.length > 0);

            return models;
        } catch {
            return null;
        }
    }

    /** Ollama 原生协议：GET /api/tags。返回 null 表示该协议不可用。 */
    private static async fetchViaOllamaTags(url: string): Promise<string[] | null> {
        try {
            const response = await requestUrl({
                url,
                method: 'GET',
                throw: false
            });

            if (response.status === 200 && Array.isArray(response.json?.models)) {
                return response.json.models
                    .map((m: any) => m.name || m.model)
                    .filter(Boolean);
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * Fix API — 修复单条翻译 (Ollama 实现)
     */
    protected override async callFixAPI(
        source: string,
        target: string,
        errorMessage: string,
        systemPrompt: string,
        signal?: AbortSignal
    ): Promise<string> {
        const url = this.getChatCompletionsUrl();
        const model = this.getModelName();

        const userContent = `Source: ${source}\nBroken Translation: ${target}\nError: ${errorMessage}\n\nPlease return ONLY the fixed translation string.`;

        const requestBody = {
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent }
            ],
            temperature: 0.2,
            stream: false,
        };

        const response = await requestUrl({
            url,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody),
            throw: false
        });

        if (response.status !== 200) {
            throw getOllamaHttpError(response);
        }

        const content = response.json?.choices?.[0]?.message?.content;
        if (!content || content.trim() === '') throw new Error('AI 返回的修复结果为空');

        let cleaned = content.trim();
        if (cleaned.startsWith('"') && cleaned.endsWith('"')) cleaned = cleaned.slice(1, -1);
        if (cleaned.startsWith("'") && cleaned.endsWith("'")) cleaned = cleaned.slice(1, -1);

        return cleaned;
    }
}
