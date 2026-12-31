import { Setting, Notice } from "obsidian";
import BaseSetting from "../base-setting";
import { t } from "src/locales";
import { ConnectivityTester } from "src/utils/ai/connectivity-tester";
import { DiagnosticModal } from "./diagnostic-modal";
import { LLM_PROVIDERS, LLMProviderConfig } from "../../ai/constants";
import { I18nSettings, LLMProfile } from "../data";
import { OllamaTranslationService } from "src/ai/ollama-translation-service";
import { fetchOpenAICompatibleModels, clearModelCache } from "src/utils/ai/model-fetcher";

export default class I18nLLMGeneric extends BaseSetting {
    private config: LLMProviderConfig;

    main(): void {
        const providerId = this.settings.llmApi;
        this.config = LLM_PROVIDERS[providerId];

        if (!this.config) return;

        this.profileUI();
        this.configUI();

        // 允许所有模型显式或者兜底式自选返回格式
        this.openaiSpecialUI();

        this.priceUI();
        this.testUI();
        this.promptUI();
    }

    private get activeProfile(): LLMProfile | undefined {
        const profilesField = `llm${this.config.labelKey}Profiles` as keyof I18nSettings;
        const activeIdField = `llm${this.config.labelKey}ActiveProfileId` as keyof I18nSettings;
        const profiles = this.settings[profilesField] as LLMProfile[];
        const activeId = this.settings[activeIdField] as string;
        return profiles?.find(p => p.id === activeId) || profiles?.[0];
    }

    private profileUI(): void {
        const profilesField = `llm${this.config.labelKey}Profiles` as keyof I18nSettings;
        const activeIdField = `llm${this.config.labelKey}ActiveProfileId` as keyof I18nSettings;
        let profiles = this.settings[profilesField] as LLMProfile[];
        let activeId = this.settings[activeIdField] as string;

        // 确保至少有一个默认方案
        if (!profiles || profiles.length === 0) {
            profiles = [{
                id: 'default',
                name: 'Default',
                url: this.config.baseUrl || '',
                key: '',
                model: this.config.defaultModel,
                useCustomPrice: false,
                priceInput: 0,
                priceOutput: 0
            }];
            (this.settings as any)[profilesField] = profiles;
            (this.settings as any)[activeIdField] = 'default';
        }

        const container = this.containerEl;

        // 方案选择下拉框
        const profileSetting = new Setting(container)
            .setName(t('Settings.Ai.ProfileSelectTitle'))
            .setDesc(t('Settings.Ai.ProfileSelectDesc'))
            .addDropdown(dropdown => {
                profiles.forEach(p => dropdown.addOption(p.id, p.name));
                dropdown.setValue(activeId);
                dropdown.onChange(async (value) => {
                    (this.settings as any)[activeIdField] = value;
                    await this.i18n.saveSettings();
                    this.settingTab.llmDisplay();
                });
            });

        // 管理按钮
        profileSetting.addExtraButton(btn => {
            btn.setIcon('plus')
                .setTooltip(t('Settings.Ai.ProfileAddBtn'))
                .onClick(async () => {
                    const newId = Date.now().toString();
                    profiles.push({
                        id: newId,
                        name: `${t('Settings.Ai.ProfileNamePlaceholder')} ${profiles.length + 1}`,
                        url: this.config.baseUrl || '',
                        key: '',
                        model: this.config.defaultModel,
                        useCustomPrice: false,
                        priceInput: 0,
                        priceOutput: 0
                    });
                    (this.settings as any)[activeIdField] = newId;
                    await this.i18n.saveSettings();
                    this.settingTab.llmDisplay();
                });
        });

        const activeProfile = this.activeProfile;
        if (activeProfile) {
            // Removed rename button logic as requested (now permanent in configUI)

            if (profiles.length > 1) {
                profileSetting.addExtraButton(btn => {
                    btn.setIcon('trash')
                        .setTooltip(t('Settings.Ai.ProfileDelBtn'))
                        .onClick(async () => {
                            if (confirm(t('Settings.Ai.ProfileDelConfirm'))) {
                                const index = profiles.findIndex(p => p.id === activeProfile.id);
                                profiles.splice(index, 1);
                                (this.settings as any)[activeIdField] = profiles[0].id;
                                await this.i18n.saveSettings();
                                this.settingTab.llmDisplay();
                            }
                        });
                });
            }
        }
    }

    private configUI(): void {
        const activeProfile = this.activeProfile;
        if (!activeProfile) return;

        const { labelKey, models, defaultModel, id: providerId } = this.config;

        // Profile Name (方案名称) - 常驻显示
        new Setting(this.containerEl)
            .setName(t('Settings.Ai.ProfileNameTitle'))
            .setDesc(t('Settings.Ai.ProfileNameDesc'))
            .addText(text => {
                text.setValue(activeProfile.name)
                    .setPlaceholder(t('Settings.Ai.ProfileNamePlaceholder'))
                    .onChange(async (val) => {
                        activeProfile.name = val.trim();
                        await this.i18n.saveSettings();
                    });
                // 失去焦点或按回车时刷新 UI 以同步下拉框名称
                text.inputEl.addEventListener('blur', () => this.settingTab.llmDisplay());
                text.inputEl.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        (e.target as HTMLInputElement).blur();
                    }
                });
            });

        // Base URL
        new Setting(this.containerEl)
            .setName(providerId === 'ollama' ? t('Settings.Ai.OllamaUrlTitle') : t('Settings.Ai.OpenaiUrlTitle'))
            .setDesc(providerId === 'ollama' ? t('Settings.Ai.OllamaUrlDesc') : t('Settings.Ai.OpenaiUrlDesc'))
            .addText(text => {
                text.setValue(activeProfile.url || this.config.baseUrl || '')
                    .setPlaceholder(this.config.baseUrl || 'https://...')
                    .onChange(async (val) => {
                        activeProfile.url = val.trim();
                        await this.i18n.saveSettings();
                    });
            });

        // API Key (Ollama 通常不需要 Key)
        if (providerId !== 'ollama') {
            new Setting(this.containerEl)
                .setName(t(`Settings.Ai.${labelKey}KeyTitle` as any) || `${this.config.name} API Key`)
                .setDesc(t('Settings.Ai.OpenaiKeyDescTip'))
                .addText(text => {
                    text.setValue(activeProfile.key || '')
                        .setPlaceholder('sk-...')
                        .onChange(async (value) => {
                            activeProfile.key = value.trim();
                            await this.i18n.saveSettings();
                        });
                    text.inputEl.setAttribute('type', 'password');
                });
        }

        // 官网链接
        if (this.config.homepage) {
            new Setting(this.containerEl)
                .setName(t('Settings.Ai.HomepageBtn'))
                .setDesc(this.config.homepage)
                .addButton(btn => {
                    btn.setButtonText(t('Settings.Ai.HomepageBtn'))
                        .onClick(() => window.open(this.config.homepage));
                });
        }

        // Model
        const modelSetting = new Setting(this.containerEl)
            .setName(t('Settings.Ai.ModelTitle'))
            .setDesc(providerId === 'ollama' ? t('Settings.Ai.OllamaModelDesc') : (t(`Settings.Ai.${labelKey}ModelDesc` as any) || t('Settings.Ai.ModelDesc')));

        // 刷新模型列表
        // - 本地通道 (ollama / LM Studio)：走双协议探测
        // - 云端 OpenAI 兼容通道：走 {baseUrl}/models 实时拉取
        // Gemini 走自家 engine，其 OpenAI 兼容路径不提供 /models，故不显示该按钮。
        const canRefreshModels = providerId === 'ollama' || this.config.engine === 'openai';
        if (canRefreshModels) {
            modelSetting.addButton(btn => {
                btn.setIcon('refresh-cw')
                    .setTooltip(t('Settings.Ai.ModelFetchBtn'))
                    .onClick(async () => {
                        btn.setDisabled(true);
                        try {
                            clearModelCache();

                            let fetchedModels: string[];
                            if (providerId === 'ollama') {
                                fetchedModels = await OllamaTranslationService.fetchModels(activeProfile.url);
                            } else {
                                fetchedModels = await fetchOpenAICompatibleModels(
                                    activeProfile.url || this.config.baseUrl,
                                    activeProfile.key
                                );
                            }

                            if (fetchedModels.length === 0) {
                                new Notice(t('Settings.Ai.ModelFetchNoResult'));
                            } else {
                                new Notice(t('Settings.Ai.ModelFetchLoaded', { count: fetchedModels.length }));
                                this.settingTab.llmDisplay();
                            }
                        } catch {
                            new Notice(t('Settings.Ai.ModelFetchFailed'));
                        } finally {
                            btn.setDisabled(false);
                        }
                    });
            });
        }

        let textComp: any = null;

        modelSetting.addText(text => {
            textComp = text;
            text.setValue(activeProfile.model || defaultModel)
                .setPlaceholder(providerId === 'ollama' ? t('Settings.Ai.OllamaModelPlaceholder') : t('Settings.Ai.ModelInputPlaceholder'))
                .onChange(async (value) => {
                    activeProfile.model = value.trim();
                    await this.i18n.saveSettings();
                });
        });

        modelSetting.addDropdown(async dropdown => {
            dropdown.addOption('', t('Settings.Ai.ModelSelectPlaceholder'));

            // 优先取服务商实时列表，拉不到再退回内置预设。
            // 内置预设必然随服务商迭代而腐烂，只应作为兜底而非主数据源。
            let finalModels = models;
            if (providerId === 'ollama') {
                const local = await OllamaTranslationService.fetchModels(activeProfile.url);
                if (local.length > 0) finalModels = local;
            } else if (this.config.engine === 'openai') {
                const live = await fetchOpenAICompatibleModels(
                    activeProfile.url || this.config.baseUrl,
                    activeProfile.key
                );
                if (live.length > 0) finalModels = live;
            }

            finalModels.forEach(m => dropdown.addOption(m, m));

            if (finalModels.includes(activeProfile.model)) {
                dropdown.setValue(activeProfile.model);
            }

            dropdown.onChange(async (value) => {
                if (value) {
                    activeProfile.model = value;
                    if (textComp) {
                        textComp.setValue(value);
                    }
                    await this.i18n.saveSettings();
                }
            });
        });

    }

    private openaiSpecialUI(): void {
        new Setting(this.containerEl)
            .setName(t('Settings.Ai.ResponseFormatTitle'))
            .setDesc(t('Settings.Ai.ResponseFormatDesc'))
            .addDropdown(dropdown => {
                dropdown
                    .addOption('text', t('Settings.Ai.ResponseFormatText'))
                    .addOption('json_object', t('Settings.Ai.ResponseFormatJsonObject'))
                    .addOption('json_schema', t('Settings.Ai.ResponseFormatJsonSchema'))
                    .setValue(this.settings.llmResponseFormat)
                    .onChange(async (value) => {
                        this.settings.llmResponseFormat = value;
                        await this.i18n.saveSettings();
                    });
            });

        // 推理强度：新版模型（deepseek-v4 系列等）默认会先吐一大段思维链，
        // 翻译用不上，反而会挤占输出额度、拖慢速度、抬高账单。
        new Setting(this.containerEl)
            .setName(t('Settings.Ai.ReasoningEffortTitle'))
            .setDesc(t('Settings.Ai.ReasoningEffortDesc'))
            .addDropdown(dropdown => {
                dropdown
                    .addOption('none', t('Settings.Ai.ReasoningEffortNone'))
                    .addOption('low', t('Settings.Ai.ReasoningEffortLow'))
                    .addOption('medium', t('Settings.Ai.ReasoningEffortMedium'))
                    .addOption('high', t('Settings.Ai.ReasoningEffortHigh'))
                    .addOption('auto', t('Settings.Ai.ReasoningEffortAuto'))
                    .setValue(this.settings.llmReasoningEffort || 'none')
                    .onChange(async (value) => {
                        this.settings.llmReasoningEffort = value;
                        await this.i18n.saveSettings();
                    });
            });
    }

    private priceUI(): void {
        const activeProfile = this.activeProfile;
        if (!activeProfile) return;

        new Setting(this.containerEl).setName(t('Settings.Ai.PriceHeader')).setHeading();

        new Setting(this.containerEl)
            .setName(t('Settings.Ai.CustomPriceTitle'))
            .setDesc(t('Settings.Ai.CustomPriceDesc'))
            .addToggle(toggle => {
                toggle.setValue(activeProfile.useCustomPrice)
                    .onChange(async (val) => {
                        activeProfile.useCustomPrice = val;
                        await this.i18n.saveSettings();
                        this.settingTab.llmDisplay();
                    });
            });

        if (activeProfile.useCustomPrice) {
            new Setting(this.containerEl)
                .setName(t('Settings.Ai.PriceInputTitle'))
                .setDesc(t('Settings.Ai.PriceInputDesc'))
                .addText(text => {
                    text.setValue(activeProfile.priceInput?.toString() || '0')
                        .onChange(async (val) => {
                            activeProfile.priceInput = parseFloat(val) || 0;
                            await this.i18n.saveSettings();
                        });
                });

            new Setting(this.containerEl)
                .setName(t('Settings.Ai.PriceOutputTitle'))
                .setDesc(t('Settings.Ai.PriceOutputDesc'))
                .addText(text => {
                    text.setValue(activeProfile.priceOutput?.toString() || '0')
                        .onChange(async (val) => {
                            activeProfile.priceOutput = parseFloat(val) || 0;
                            await this.i18n.saveSettings();
                        });
                });
        }
    }

    private testUI(): void {
        new Setting(this.containerEl).setName(t('Settings.Ai.TestHeader')).setHeading();

        new Setting(this.containerEl)
            .setName(t('Settings.Ai.TestTitle'))
            .setDesc(t('Settings.Ai.TestDesc'))
            .addButton(btn => {
                btn.setButtonText(t('Settings.Ai.TestBtn'))
                    .setCta()
                    .onClick(async () => {
                        const activeProfile = this.activeProfile;
                        if (!activeProfile) return;

                        const isOllama = this.config.id === 'ollama';
                        if (!isOllama && !activeProfile.key) {
                            new Notice(t('Settings.Ai.TestNoticeMissing'));
                            return;
                        }

                        try {
                            btn.setDisabled(true).setButtonText(t('Settings.Ai.TestLoading'));
                            
                            const tester = new ConnectivityTester(
                                activeProfile.url || this.config.baseUrl || '',
                                activeProfile.key,
                                activeProfile.model || this.config.defaultModel,
                                this.config.engine,
                                this.settings.llmResponseFormat,
                                this.settings.llmTimeout,
                                this.settings.llmLanguage,
                                this.settings.llmStyle,
                                this.settings.llmReasoningEffort
                            );

                            // 1. 立即开启诊断弹窗，显示等待状态
                            const modal = new DiagnosticModal(this.app, tester.getInitialReport());
                            modal.open();

                            // 2. 启动深度测试，回调实时更新 Modal
                            const report = await tester.runDeepDiagnostic((currentReport) => {
                                modal.updateReport(currentReport);
                            });

                            btn.setButtonText(report.overallStatus === 'healthy' ? t('Settings.Ai.TestSuccessBtn') : t('Settings.Ai.TestFail'));
                            setTimeout(() => btn.setButtonText(t('Settings.Ai.TestBtn')), 3000);
                        } catch (error: any) {
                            new Notice(`${t('Settings.Ai.TestFail')}: ${error.message}`);
                            btn.setButtonText(t('Settings.Ai.TestFail'));
                        } finally {
                            btn.setDisabled(false);
                        }
                    });
            });
    }

    private promptUI(): void {
        new Setting(this.containerEl).setName(t('Settings.Ai.PromptHeader')).setHeading();

        const prompts = [
            { id: 'llmRegexPrompt', name: t('Settings.Ai.RegexPromptTitle'), desc: t('Settings.Ai.RegexPromptDesc'), placeholder: t('Settings.Ai.RegexPromptPlaceholder') },
            { id: 'llmAstPrompt', name: t('Settings.Ai.AstPromptTitle'), desc: t('Settings.Ai.AstPromptDesc'), placeholder: t('Settings.Ai.AstPromptPlaceholder') },
            { id: 'llmThemePrompt', name: t('Settings.Ai.ThemePromptTitle'), desc: t('Settings.Ai.ThemePromptDesc'), placeholder: t('Settings.Ai.ThemePromptPlaceholder') }
        ];

        prompts.forEach(p => {
            new Setting(this.containerEl)
                .setName(p.name)
                .setDesc(p.desc)
                .addTextArea(text => {
                    text.setValue((this.settings as any)[p.id] || '')
                        .setPlaceholder(p.placeholder)
                        .onChange(async (val) => {
                            (this.settings as any)[p.id] = val;
                            await this.i18n.saveSettings();
                        });
                    text.inputEl.rows = 8;
                    text.inputEl.style.width = '100%';
                });
        });
    }
}
