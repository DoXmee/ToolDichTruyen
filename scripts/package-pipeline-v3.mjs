// Preserve the installed API UI/adapters. Add the shared V3 controller and
// only the explicit bootstrap, IPC, legacy-memory and batch/provenance seams.
import fs from 'node:fs/promises';import path from 'node:path';import {createHash} from 'node:crypto';import {createRequire} from 'node:module';
import esbuild from '../node_modules/.pnpm/node_modules/esbuild/lib/main.js';
const require=createRequire(import.meta.url),asar=require('../node_modules/.pnpm/node_modules/@electron/asar/lib/asar.js'),parser=require('../node_modules/.pnpm/node_modules/@babel/parser'),traverse=require('../node_modules/.pnpm/node_modules/@babel/traverse').default;
const root=path.resolve('scratch/pipeline-v3-20261111'),stage=path.join(root,'app'),baseline=path.join(root,'baseline.asar'),info=JSON.parse(await fs.readFile(path.join(root,'baseline.json'),'utf8')),hash=b=>createHash('sha256').update(b).digest('hex');
if(hash(await fs.readFile(baseline))!==info.archiveHash)throw Error('Baseline changed');asar.extractAll(baseline,stage);
await esbuild.build({entryPoints:['src/main/translation/TranslationPipelineV3.ts'],outfile:path.join(stage,'out/main/translation-v3.cjs'),bundle:true,platform:'node',format:'cjs',target:'node22'});
await esbuild.build({entryPoints:['src/main/storySources/StorySourceService.ts'],outfile:path.join(stage,'out/main/story-source-step1.cjs'),bundle:true,platform:'node',format:'cjs',target:'node22',external:['playwright-core']});
const parse=s=>parser.parse(s,{sourceType:'module'}),mainFile=path.join(stage,'out/main/index.js');let main=await fs.readFile(mainFile,'utf8');const edits=[];
const replace=(source,a,b)=>{if(source.split(a).length!==2)throw Error('Expected unique anchor '+a.slice(0,90));return source.replace(a,()=>b);};

// 1. IPC CHANNELS
main=replace(main,'geminiApiTestKey: "story-tool:gemini-api:test-key",','geminiApiTestKey: "story-tool:gemini-api:test-key",\n  deepseekApiGetConfig: "story-tool:deepseek-api:get-config",\n  deepseekApiSetConfig: "story-tool:deepseek-api:set-config",\n  deepseekApiTestKey: "story-tool:deepseek-api:test-key",\n  deepseekApiCheckBalance: "story-tool:deepseek-api:check-balance",');

// 2. PERSISTENCE METHODS
main=replace(main,'async getGeminiApiConfiguration() {',`async getDeepSeekApiConfiguration() {
    const settings = await this.settingsStore.read(EMPTY_SETTINGS);
    const keys = (settings.deepseekApiKeysPlain || []).map((k) => k.trim()).filter((k) => k.length > 5);
    return {
      apiKeys: keys,
      model: settings.deepseekApiModel || "deepseek-chat",
      executionMode: settings.executionMode || "web"
    };
  }
  async updateDeepSeekApiConfiguration(input) {
    const settings = { ...await this.settingsStore.read(EMPTY_SETTINGS) };
    if (Array.isArray(input.apiKeys)) {
      settings.deepseekApiKeysPlain = input.apiKeys.map((k) => k.trim()).filter((k) => k.length > 5);
    }
    if (typeof input.model === "string" && input.model.trim()) {
      settings.deepseekApiModel = input.model.trim();
    }
    if (input.executionMode === "api" || input.executionMode === "web") {
      settings.executionMode = input.executionMode;
    }
    await this.settingsStore.write(settings);
    return this.getDeepSeekApiConfiguration();
  }
  async getGeminiApiConfiguration() {`);

// 3. IPC HANDLERS
main=replace(main,'handle(IPC_CHANNELS.geminiApiTestKey,',`handle(IPC_CHANNELS.deepseekApiGetConfig, async () => {
    return dependencies.persistence.getDeepSeekApiConfiguration();
  });
  handle(IPC_CHANNELS.deepseekApiSetConfig, async (_event, rawPayload) => {
    const payload = objectPayload(rawPayload, "Cấu hình DeepSeek API");
    const updated = await dependencies.persistence.updateDeepSeekApiConfiguration({
      apiKeys: Array.isArray(payload.apiKeys) ? payload.apiKeys : void 0,
      model: typeof payload.model === "string" ? payload.model : void 0,
      executionMode: payload.executionMode === "api" || payload.executionMode === "web" ? payload.executionMode : void 0
    });
    if (dependencies.deepseekApi) {
      if (updated.apiKeys) dependencies.deepseekApi.setKeys(updated.apiKeys);
      if (updated.model) dependencies.deepseekApi.setModel(updated.model);
    }
    if (updated.executionMode === "api") {
      await dependencies.chatGpt.close().catch(() => void 0);
    }
    return updated;
  });
  handle(IPC_CHANNELS.deepseekApiTestKey, async (_event, rawPayload) => {
    const payload = objectPayload(rawPayload, "Kiểm tra DeepSeek API Key");
    const apiKey = stringField(payload, "apiKey", { required: true });
    if (dependencies.deepseekApi) {
      return dependencies.deepseekApi.testKey(apiKey);
    }
    const tempAdapter = new pipelineV3.DeepSeekApiAdapter();
    return tempAdapter.testKey(apiKey);
  });
  handle(IPC_CHANNELS.deepseekApiCheckBalance, async (_event, rawPayload) => {
    const payload = objectPayload(rawPayload, "Kiểm tra số dư DeepSeek");
    const apiKey = stringField(payload, "apiKey", { required: true });
    if (dependencies.deepseekApi) {
      return dependencies.deepseekApi.fetchBalance(apiKey);
    }
    const tempAdapter = new pipelineV3.DeepSeekApiAdapter();
    return tempAdapter.fetchBalance(apiKey);
  });
  handle(IPC_CHANNELS.geminiApiTestKey,`);

// 4. RUNNER BOOTSTRAP
main=replace(main,'translator = new TranslationJobRunner({ chatGpt, geminiApi, persistence });',`const deepseekApiConfig = await persistence.getDeepSeekApiConfiguration().catch(() => void 0);
  const deepseekApi = new pipelineV3.DeepSeekApiAdapter({
    apiKeys: deepseekApiConfig?.apiKeys || [],
    model: deepseekApiConfig?.model || "deepseek-chat"
  });
  translator = new TranslationJobRunner({ chatGpt, geminiApi, deepseekApi, persistence });`);
main=replace(main,'geminiApi\n      });','geminiApi,\n        deepseekApi\n      });');

// 5. GET AI ADAPTER
main=replace(main,'getAiAdapter(job) {\n    if (job?.executionMode === "api" && this.dependencies.geminiApi) {\n      return this.dependencies.geminiApi;\n    }\n    return this.dependencies.chatGpt;\n  }','getAiAdapter(job) {\n    if (job?.executionMode === "api") {\n      if (job.aiProvider === "deepseek" && this.dependencies.deepseekApi) {\n        return this.dependencies.deepseekApi;\n      }\n      if (this.dependencies.geminiApi) {\n        return this.dependencies.geminiApi;\n      }\n    }\n    return this.dependencies.chatGpt;\n  }');

// 6. SEPARATION OF API PROVIDERS (GEMINI vs DEEPSEEK) IN TRANSLATION RUNNER
main=replace(
  main,
  'const requestedProvider = executionMode === "api" ? "gemini" : normalizeAiProvider(request.aiProvider);',
  'const requestedProvider = executionMode === "api" ? (request.aiProvider === "deepseek" ? "deepseek" : "gemini") : normalizeAiProvider(request.aiProvider);'
);
main=replace(
  main,
  'const allowedAiProviders = executionMode === "api" ? ["gemini"] : normalizeAllowedAiProviders(request.allowedAiProviders, requestedProvider);',
  'const allowedAiProviders = executionMode === "api" ? [requestedProvider] : normalizeAllowedAiProviders(request.allowedAiProviders, requestedProvider);'
);
main=replace(
  main,
  'const initialProvider = executionMode === "api" ? "gemini" : allowedAiProviders.includes(requestedProvider) ? requestedProvider : allowedAiProviders[0];',
  'const initialProvider = executionMode === "api" ? requestedProvider : allowedAiProviders.includes(requestedProvider) ? requestedProvider : allowedAiProviders[0];'
);
main=replace(
  main,
  'if (job.executionMode === "api") {\n      job.aiProvider = "gemini";\n      job.allowedAiProviders = ["gemini"];\n      delete job.manualProviderRescue;\n      job.providerFailover = initialProviderFailover("gemini");',
  'if (job.executionMode === "api") {\n      const apiProv = (aiProvider === "deepseek" || job.aiProvider === "deepseek") ? "deepseek" : "gemini";\n      job.aiProvider = apiProv;\n      job.allowedAiProviders = [apiProv];\n      delete job.manualProviderRescue;\n      job.providerFailover = initialProviderFailover(apiProv);'
);
main=replace(
  main,
  'this.logActivity(job, `Đang kiểm tra phiên ${job.executionMode === "api" ? "Gemini API" : providerLabel2} trước khi dịch tiếp.`);',
  'this.logActivity(job, `Đang kiểm tra phiên ${job.executionMode === "api" ? (job.aiProvider === "deepseek" ? "DeepSeek API" : "Gemini API") : providerLabel2} trước khi dịch tiếp.`);'
);
main=replace(
  main,
  'model: settings.geminiModel || "gemini-3.5-flash-lite",',
  'model: (settings.geminiModel && settings.geminiModel !== "deepseek-chat") ? settings.geminiModel : "gemini-3.5-flash-lite",'
);
main=replace(
  main,
  'if (typeof input.model === "string" && input.model.trim()) {\n      settings.geminiModel = input.model.trim();\n    }',
  'if (typeof input.model === "string" && input.model.trim() && input.model.trim() !== "deepseek-chat") {\n      settings.geminiModel = input.model.trim();\n    }'
);

main=replace(main,'  const gemini = new GeminiTitleService({','  pipelineV3.installTranslationPipelineV3(translator, { refetchRaw: (chapter, signal) => storySources.refetchRawChapter(chapter, signal) });\n  const gemini = new GeminiTitleService({');
main=replace(main,'return dependencies.translator.start({','return dependencies.translator.start({\n      ...pipelineV3.readPipelineOptions(payload),');
main=replace(main,'const keys = (settings.geminiApiKeysPlain || []).filter((k) => !k.startsWith("AQ.Ab8"));','let keys = (settings.geminiApiKeysPlain || []).map((k) => k.trim()).filter((k) => k.length > 5);\n    if (keys.length === 0 && settings.geminiApiKeyEncrypted && this.safeStorage.isEncryptionAvailable()) {\n      try {\n        const decrypted = this.safeStorage.decryptString(Buffer.from(settings.geminiApiKeyEncrypted, "base64")).trim();\n        if (decrypted.length > 5) keys = [decrypted];\n      } catch {}\n    }');
main=replace(main,'const terminalPunctuationPattern = /[.!?。！？…»”"’\'」』)\\]}⟧:：—–~～]\\s*$/u;','const terminalPunctuationPattern = /[.!?。！？…»”"’\'」』)\\]}⟧】〗〕》〉）］｝›>＞:：—–~～]\\s*$/u;');
main=replace(main,'/^[“"「『（(]$/u.test(sourceTrimmed.slice(-1)) && /^[“"「『（(]$/u.test(trimmedTranslation.slice(-1)))','/^[“"「『（(]$/u.test(sourceTrimmed.slice(-1)) && /^[“"「『（(]$/u.test(trimmedTranslation.slice(-1)) || /^[】〗〕》〉）］｝\\])}⟧]$/u.test(sourceTrimmed.slice(-1)) && /^[】〗〕》〉）］｝\\])}⟧]$/u.test(trimmedTranslation.slice(-1)))');

// 6b. ChatGPT Safety Refusal & User-Turn DOM Isolation (do not scan prompt/user bubble)
main=replace(
  main,
  'class ChatGptNonRetryableSafetyError extends Error {',
  `class ChatGptSafetyRefusalError extends Error {
  isSafetyRefusal = true;
  constructor(message, options) {
    super(message, options);
    this.name = "ChatGptSafetyRefusalError";
  }
}
class ChatGptNonRetryableSafetyError extends Error {`
);
main=replace(
  main,
  `  async checkChatGptContextLimit(page) {
    if (this.provider !== "chatgpt") return null;
    return await page.evaluate(() => {
      const elements = document.querySelectorAll(
        '[role="alert"], [role="alertdialog"], [data-testid*="error"], .text-red-500, div[class*="toast"], div[class*="banner"], [data-testid*="banner"]'
      );
      const limitPattern = /(?:cửa sổ ngữ cảnh (?:này )?đã đầy|ngữ cảnh đã đầy|context window is full|cuộc trò chuyện (?:này )?quá dài|conversation is too long|this conversation is too long|đã đạt giới hạn cuộc trò chuyện|reached the (?:message|conversation) limit|please start a new chat|bắt đầu một cuộc trò chuyện mới để tiếp tục)/iu;
      for (const el of elements) {
        if (el.closest('nav, [data-testid*="sidebar"], [aria-label*="sidebar" i], header')) continue;
        const text = el.textContent?.trim() || "";
        if (limitPattern.test(text)) {
          return text;
        }
      }
      return null;
    }).catch(() => null);
  }`,
  `  async checkChatGptContextLimit(page) {
    if (this.provider !== "chatgpt") return null;
    return await page.evaluate(() => {
      const extractNonUserText = (root) => {
        const clone = root.cloneNode(true);
        for (const node of clone.querySelectorAll('[data-message-author-role="user"], #prompt-textarea, [contenteditable="true"], textarea')) {
          node.remove();
        }
        return (clone.textContent?.trim() || "").replace(/^(?:Bạn đã nói:|You said:)\\s*(?:Bạn\\b)?\\s*/iu, "").trim();
      };
      const elements = document.querySelectorAll(
        '[role="alert"], [role="alertdialog"], [data-testid*="error"], .text-red-500, div[class*="toast"], div[class*="banner"], [data-testid*="banner"]'
      );
      const limitPattern = /(?:cửa sổ ngữ cảnh (?:này )?đã đầy|ngữ cảnh đã đầy|context window is full|cuộc trò chuyện (?:này )?quá dài|conversation is too long|this conversation is too long|đã đạt giới hạn cuộc trò chuyện|reached the (?:message|conversation) limit|please start a new chat|bắt đầu một cuộc trò chuyện mới để tiếp tục)/iu;
      for (const el of elements) {
        if (el.closest('nav, [data-testid*="sidebar"], [aria-label*="sidebar" i], header, [data-message-author-role="user"], #prompt-textarea, [contenteditable="true"]')) continue;
        const text = extractNonUserText(el);
        if (text && limitPattern.test(text)) {
          return text;
        }
      }
      return null;
    }).catch(() => null);
  }
  async checkChatGptSafetyRefusal(page) {
    if (this.provider !== "chatgpt") return null;
    return await page.evaluate(() => {
      const extractRefusalText = (root, pattern) => {
        const clone = root.cloneNode(true);
        for (const node of clone.querySelectorAll('[data-message-author-role="user"], #prompt-textarea, [contenteditable="true"], textarea')) {
          node.remove();
        }
        const clean = (value) => value.replace(/^(?:Bạn đã nói:|You said:)\\s*(?:Bạn\\b)?\\s*/iu, "").trim();
        const fullText = clean(clone.textContent || "");
        if (!fullText || !pattern.test(fullText)) return null;
        let bestMatch = fullText;
        for (const child of clone.querySelectorAll("*")) {
          const childText = clean(child.textContent || "");
          if (childText && childText.length < bestMatch.length && pattern.test(childText)) {
            bestMatch = childText;
          }
        }
        return bestMatch;
      };
      const elements = document.querySelectorAll(
        '[role="alert"], [role="alertdialog"], [data-testid*="error"], .text-red-500, div[class*="toast"], div[class*="banner"], [data-testid*="banner"], div[class*="bg-red"], div[class*="border-red"]'
      );
      const safetyPattern = /(?:lý do an toàn|cuộc trò chuyện nhạy cảm|cuộc hội thoại nhạy cảm|safety reasons|sensitive conversations|violate our usage policies|content policy|không thể hiển thị nội dung này)/iu;
      for (const el of elements) {
        if (el.closest('nav, [data-testid*="sidebar"], [aria-label*="sidebar" i], header, [data-message-author-role="user"], #prompt-textarea, [contenteditable="true"]')) continue;
        const matched = extractRefusalText(el, safetyPattern);
        if (matched) return matched;
      }
      return null;
    }).catch(() => null);
  }`
);
main=replace(
  main,
  `          const contextLimit = await this.checkChatGptContextLimit(responsePage);
          if (contextLimit) {
            throw new ChatGptFreshChatRecoveryError(
              \`ChatGPT hiển thị thông báo: "\${contextLimit.slice(0, 200)}"\`
            );
          }`,
  `          const contextLimit = await this.checkChatGptContextLimit(responsePage);
          if (contextLimit) {
            throw new ChatGptFreshChatRecoveryError(
              \`ChatGPT hiển thị thông báo: "\${contextLimit.slice(0, 200)}"\`
            );
          }
          const safetyRefusal = await this.checkChatGptSafetyRefusal(responsePage);
          if (safetyRefusal) {
            throw new ChatGptSafetyRefusalError(
              \`ChatGPT từ chối vì lý do an toàn: "\${safetyRefusal.slice(0, 200)}"\`
            );
          }`
);
main=replace(
  main,
  `        if (hasExplicitGenerationError && (!responseLocator || (await responseLocator.innerText().catch(() => "")).trim().length === 0)) {
          throw new Error("ChatGPT Web báo lỗi khi tạo phản hồi.");
        }`,
  `        if (hasExplicitGenerationError && (!responseLocator || (await responseLocator.innerText().catch(() => "")).trim().length === 0)) {
          const safetyRefusal = await this.checkChatGptSafetyRefusal(responsePage);
          if (safetyRefusal) {
            throw new ChatGptSafetyRefusalError(
              \`ChatGPT từ chối vì lý do an toàn: "\${safetyRefusal.slice(0, 200)}"\`
            );
          }
          throw new Error("ChatGPT Web báo lỗi khi tạo phản hồi.");
        }`
);

// 6c. Edge Optimization (keep existing Edge logins + light GPU + single-tab + 512MB V8 heap + close idle Web AI browser on API mode)
main=replace(
  main,
  `      if (updated.batchChaptersCount) dependencies.geminiApi.setBatchChaptersCount(updated.batchChaptersCount);
    }
    return updated;
  });`,
  `      if (updated.batchChaptersCount) dependencies.geminiApi.setBatchChaptersCount(updated.batchChaptersCount);
    }
    if (updated.executionMode === "api") {
      await dependencies.chatGpt.close().catch(() => void 0);
    }
    return updated;
  });`
);
main=replace(
  main,
  `    this.assertNoOtherActiveJob();
    const settings = normalizedSettings(request.settings);
    const executionMode = request.executionMode ?? "web";`,
  `    this.assertNoOtherActiveJob();
    const settings = normalizedSettings(request.settings);
    const executionMode = request.executionMode ?? "web";
    if (executionMode === "api" && typeof this.dependencies.chatGpt?.close === "function") {
      await this.dependencies.chatGpt.close().catch(() => void 0);
    }`
);
main=replace(
  main,
  `async function defaultBrowserFactory(options) {
  const { chromium } = await import("playwright-core");
  const commonOptions = {
    headless: options.headless,
    acceptDownloads: false,
    viewport: null,
    // Google rejects OAuth sign-in when Chromium exposes Playwright's default
    // automation flag. Manual sign-in uses a normal Edge process below; this
    // also keeps the controlled phase from advertising navigator.webdriver.
    ignoreDefaultArgs: ["--enable-automation", "--no-sandbox", "--disable-setuid-sandbox"],
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-default-apps",
      "--disable-sync",
      "--disable-save-password-bubble",
      "--disable-features=PasswordManagerOnboarding,PasswordLeakDetection,AutofillServerCommunication,EdgeShopping,EdgeEntityExtraction,EdgeWallet,Translate,OptimizationHints,MediaRouter",
      "--no-default-browser-check",
      "--no-first-run",
      "--disable-extensions",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-breakpad",
      "--disk-cache-size=104857600",
      "--disable-background-timer-throttling",
      "--memory-model=low",
      "--enable-features=MemorySaver"
    ]
  };
  if (options.executablePath) {
    return chromium.launchPersistentContext(options.profileDirectory, {
      ...commonOptions,
      executablePath: options.executablePath
    });
  }
  const openBrowser = async () => {
    try {
      return await chromium.launchPersistentContext(options.profileDirectory, {
        ...commonOptions,
        channel: "msedge"
      });
    } catch (edgeError) {
      const executablePath = await findSystemBrowserExecutable();
      if (!executablePath) {
        throw new Error(
          "Không tìm thấy Microsoft Edge hoặc Google Chrome. Hãy cài Edge, hoặc đặt CHATGPT_BROWSER_EXECUTABLE.",
          { cause: edgeError }
        );
      }
      try {
        return await chromium.launchPersistentContext(options.profileDirectory, {
          ...commonOptions,
          executablePath
        });
      } catch (fallbackError) {
        throw new Error(
          \`Không thể mở trình duyệt hệ thống tại \${executablePath}.\`,
          { cause: fallbackError }
        );
      }
    }
  };`,
  `const EDGE_OPT_DISABLED_FEATURES = "AvoidUnnecessaryBeforeUnloadCheckSync,BoundaryEventDispatchTracksNodeRemoval,DestroyProfileOnBrowserClose,DialMediaRouteProvider,GlobalMediaControls,HttpsUpgrades,LensOverlay,PaintHolding,ThirdPartyStoragePartitioning,BlockOriginHeaderModificationOnRedirect,AutoDeElevate,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion,PasswordManagerOnboarding,PasswordLeakDetection,AutofillServerCommunication,EdgeShopping,EdgeEntityExtraction,EdgeWallet,EdgeSidebar,EdgeWorkspaces,msEdgeAccountConsistency,Translate,OptimizationHints,MediaRouter,CalculateNativeWinOcclusion";
const EDGE_OPT_TELEMETRY_PATTERNS = [
  /(?:^|\\.)sentry\\.io$/iu,
  /(?:^|\\.)browser-intake-datadoghq\\.com$/iu,
  /(?:^|\\.)statsigapi\\.net$/iu,
  /(?:^|\\.)google-analytics\\.com$/iu,
  /(?:^|\\.)googletagmanager\\.com$/iu,
  /(?:^|\\.)doubleclick\\.net$/iu,
  /(?:^|\\.)connect\\.facebook\\.net$/iu,
  /(?:^|\\.)clarity\\.ms$/iu
];
async function normalizeEdgeProfilePreferences(profileDirectory) {
  if (!profileDirectory) return;
  const preferencesPath = path.join(profileDirectory, "Default", "Preferences");
  try {
    const raw = await readFile(preferencesPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    parsed.profile = { ...(parsed.profile || {}), exit_type: "Normal", exited_cleanly: true };
    parsed.session = { ...(parsed.session || {}), restore_on_startup: 5 };
    parsed.background_mode = { ...(parsed.background_mode || {}), enabled: false };
    parsed.hardware_acceleration_mode = { ...(parsed.hardware_acceleration_mode || {}), enabled: true };
    await writeFile(preferencesPath, JSON.stringify(parsed), "utf-8");
  } catch {}
}
function shouldBlockAiWebResource(resourceType, rawUrl) {
  if (resourceType === "media" || resourceType === "font" || resourceType === "ping" || resourceType === "cspviolationreport") return true;
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return EDGE_OPT_TELEMETRY_PATTERNS.some((pattern) => pattern.test(hostname));
  } catch {
    return false;
  }
}
async function closeSurplusContextPages(context, keepPage) {
  const pages = context.pages().filter((candidate) => !candidate.isClosed());
  if (pages.length <= 1) return;
  const primary = keepPage && !keepPage.isClosed() ? keepPage : pages.find((candidate) => candidate.url() !== "about:blank" && !candidate.url().startsWith("edge://")) ?? pages[0];
  for (const candidate of pages) {
    if (candidate === primary || candidate === context.__exemptObserverPage) continue;
    await candidate.close().catch(() => void 0);
  }
}
async function configureOptimizedBrowserContext(context, options = {}) {
  await closeSurplusContextPages(context);
  if (typeof context.on === "function") {
    context.on("page", (newPage) => {
      if (context.__creatingObserverPage || newPage === context.__exemptObserverPage) return;
      const openPages = context.pages().filter((candidate) => !candidate.isClosed() && candidate !== context.__exemptObserverPage);
      if (openPages.length > 1) void newPage.close().catch(() => void 0);
    });
  }
  if (options.blockHeavyAiAssets && typeof context.route === "function") {
    await context.route("**/*", (route) => {
      const req = route.request();
      if (shouldBlockAiWebResource(req.resourceType(), req.url())) return route.abort().catch(() => void 0);
      return route.continue().catch(() => void 0);
    }).catch(() => void 0);
  }
}
async function defaultBrowserFactory(options) {
  const { chromium } = await import("playwright-core");
  await normalizeEdgeProfilePreferences(options.profileDirectory);
  const commonOptions = {
    headless: options.headless,
    acceptDownloads: false,
    viewport: null,
    ignoreDefaultArgs: ["--enable-automation", "--no-sandbox", "--disable-setuid-sandbox"],
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-default-apps",
      "--disable-sync",
      "--disable-save-password-bubble",
      \`--disable-features=\${EDGE_OPT_DISABLED_FEATURES}\`,
      "--no-default-browser-check",
      "--no-first-run",
      "--disable-session-crashed-bubble",
      "--hide-crash-restore-bubble",
      "--disable-extensions",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-background-mode",
      "--disable-component-extensions-with-background-pages",
      "--disable-breakpad",
      "--disable-domain-reliability",
      "--disable-client-side-phishing-detection",
      "--disable-speech-api",
      "--disable-notifications",
      "--mute-audio",
      "--no-pings",
      "--disable-gpu-shader-disk-cache",
      "--disk-cache-size=16777216",
      "--media-cache-size=1",
      "--renderer-process-limit=2",
      "--process-per-site",
      "--js-flags=--max-old-space-size=1536",
      "--disable-background-timer-throttling",
      "--enable-features=MemorySaver"
    ]
  };
  const launchAndConfigure = async (overrides) => {
    const context = await chromium.launchPersistentContext(options.profileDirectory, {
      ...commonOptions,
      ...overrides
    });
    await configureOptimizedBrowserContext(context, { blockHeavyAiAssets: true });
    return context;
  };
  if (options.executablePath) {
    return launchAndConfigure({ executablePath: options.executablePath });
  }
  const openBrowser = async () => {
    try {
      return await launchAndConfigure({ channel: "msedge" });
    } catch (edgeError) {
      const executablePath = await findSystemBrowserExecutable();
      if (!executablePath) {
        throw new Error(
          "Không tìm thấy Microsoft Edge hoặc Google Chrome. Hãy cài Edge, hoặc đặt CHATGPT_BROWSER_EXECUTABLE.",
          { cause: edgeError }
        );
      }
      try {
        return await launchAndConfigure({ executablePath });
      } catch (fallbackError) {
        throw new Error(
          \`Không thể mở trình duyệt hệ thống tại \${executablePath}.\`,
          { cause: fallbackError }
        );
      }
    }
  };`
);
main=replace(
  main,
  `  const child = spawn(
    executablePath,
    [
      \`--user-data-dir=\${options.profileDirectory}\`,
      "--new-window",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-default-apps",
      // Edge may otherwise keep the profile process alive after its last
      // visible login window closes. The adapter used to mistake that
      // background process for an unfinished login forever.
      "--disable-background-mode",
      "--disable-extensions",
      "--disable-features=EdgeShopping,EdgeEntityExtraction,EdgeWallet,Translate,OptimizationHints",
      options.url
    ],`,
  `  await normalizeEdgeProfilePreferences(options.profileDirectory);
  const child = spawn(
    executablePath,
    [
      \`--user-data-dir=\${options.profileDirectory}\`,
      "--new-window",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-default-apps",
      "--disable-session-crashed-bubble",
      "--hide-crash-restore-bubble",
      "--disable-background-mode",
      "--disable-extensions",
      "--disable-sync",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-breakpad",
      "--mute-audio",
      "--no-pings",
      "--disable-gpu-shader-disk-cache",
      "--disk-cache-size=16777216",
      "--media-cache-size=1",
      "--js-flags=--max-old-space-size=1024",
      \`--disable-features=\${EDGE_OPT_DISABLED_FEATURES}\`,
      options.url
    ],`
);
main=replace(
  main,
  `  operationInProgress = false;
  freshConversationRecoveryArmed = false;`,
  `  operationInProgress = false;
  pageCrashed = false;
  freshConversationRecoveryArmed = false;`
);
main=replace(
  main,
  `  async refreshStatus(waitMs = 0) {
    if (!this.context || !this.page || this.page.isClosed()) {
      this.setStatus("closed");
      return this.status();
    }
    const page = this.page;`,
  `  async refreshStatus(waitMs = 0) {
    if (!this.context || !this.page || this.page.isClosed()) {
      this.setStatus("closed");
      return this.status();
    }
    const page = this.page;
    if (this.pageCrashed || page.url().startsWith("chrome-error://")) {
      this.setStatus(
        "error",
        providerStatusMessage(this.provider, "Tab ChatGPT vừa gặp sự cố bộ nhớ (Out of Memory). Đang khởi động lại phiên...")
      );
      return this.status();
    }`
);
main=replace(
  main,
  `  async ensureReady() {
    if (!this.context || !this.page || this.page.isClosed()) {
      await this.openLogin({ allowManualFallback: false });
    }`,
  `  async ensureReady() {
    if (this.pageCrashed || (this.page && !this.page.isClosed() && this.page.url().startsWith("chrome-error://"))) {
      await this.closeAutomationContext();
    }
    if (!this.context || !this.page || this.page.isClosed()) {
      await this.openLogin({ allowManualFallback: false });
    }`
);
main=replace(
  main,
  `  async closeAutomationContext(options = {}) {
    const context = this.context;
    this.freshConversationRecoveryArmed = false;`,
  `  async closeAutomationContext(options = {}) {
    const context = this.context;
    this.freshConversationRecoveryArmed = false;
    this.pageCrashed = false;`
);
main=replace(
  main,
  `      while (Date.now() < deadline) {
        if (signal?.aborted) throw signal.reason ?? new Error("Đã hủy thao tác.");`,
  `      while (Date.now() < deadline) {
        if (signal?.aborted) throw signal.reason ?? new Error("Đã hủy thao tác.");
        if (this.pageCrashed || page.isClosed() || page.url().startsWith("chrome-error://")) {
          this.pageCrashed = false;
          await this.closeAutomationContext().catch(() => void 0);
          await this.clearActiveToolConversationPointer().catch(() => void 0);
          throw new ChatGptFreshChatRecoveryError(
            providerStatusMessage(this.provider, "Tab ChatGPT vừa gặp sự cố bộ nhớ (Out of Memory / Crash). Tool đã đóng và sẽ khôi phục ngay trong phiên mới.")
          );
        }`
);
main=replace(
  main,
  `    const page = existing ?? await this.context.newPage();
    page.on("close", () => {
      if (this.page === page) this.page = void 0;
    });
    return page;`,
  `    const page = existing ?? await this.context.newPage();
    this.pageCrashed = false;
    if (typeof this.context.route === "function") {
      await closeSurplusContextPages(this.context, page);
      if (typeof page.on === "function") {
        page.on("crash", () => {
          if (this.page !== page) return;
          this.pageCrashed = true;
          this.setStatus("error", providerStatusMessage(this.provider, "Tab ChatGPT vừa bị sập (Out of Memory). Tool sẽ tự khởi động lại..."));
        });
      }
    }
    page.on("close", () => {
      if (this.page === page) this.page = void 0;
    });
    return page;`
);
main=replace(
  main,
  `  async startNewConversation() {
    this.freshConversationRecoveryArmed = false;
    await this.ensureReady();
    const page = this.requirePage();
    const previousConversation = await this.loadVerifiedToolConversation();
    if (previousConversation) {
      await this.cleanupPreviousToolConversation(page, previousConversation);
    }
    await this.resetToFreshConversationRoot(page, {`,
  `  async startNewConversation() {
    this.freshConversationRecoveryArmed = false;
    await this.ensureReady();
    let page = this.requirePage();
    const previousConversation = await this.loadVerifiedToolConversation();
    if (previousConversation) {
      await this.cleanupPreviousToolConversation(page, previousConversation);
    }
    const isRealContext = Boolean(this.context && typeof this.context.route === "function");
    if (previousConversation && isRealContext && this.context && !this.pageCrashed) {
      const oldPage = page;
      const optCtx = this.context;
      optCtx.__creatingObserverPage = true;
      try {
        const freshPage = await this.context.newPage();
        this.page = freshPage;
        this.pageCrashed = false;
        if (typeof freshPage.on === "function") {
          freshPage.on("crash", () => {
            if (this.page !== freshPage) return;
            this.pageCrashed = true;
            this.setStatus("error", providerStatusMessage(this.provider, "Tab ChatGPT vừa bị sập (Out of Memory). Tool sẽ tự khởi động lại..."));
          });
        }
        freshPage.on("close", () => {
          if (this.page === freshPage) this.page = void 0;
        });
        page = freshPage;
      } finally {
        optCtx.__creatingObserverPage = false;
      }
      await oldPage.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5e3 }).catch(() => void 0);
      await oldPage.close().catch(() => void 0);
    }
    await this.resetToFreshConversationRoot(page, {`
);
main=replace(
  main,
  `        if (job.executionMode !== "api") {
          await this.dependencies.chatGpt.selectProvider?.(job.aiProvider);
        }`,
  `        if (job.executionMode !== "api") {
          await this.dependencies.chatGpt.selectProvider?.(job.aiProvider);
          if (job.browserRecyclePending) {
            job.browserRecyclePending = false;
            job.browserRecycleSegmentCount = 0;
            this.logActivity(job, \`Đang khởi động lại sạch trình duyệt \${providerLabel2} để giải phóng RAM tích lũy...\`);
            if (this.dependencies.chatGpt.restartForRecovery) {
              await this.dependencies.chatGpt.restartForRecovery();
            } else if (typeof this.dependencies.chatGpt.close === "function") {
              await this.dependencies.chatGpt.close().catch(() => void 0);
            }
            await this.checkpoint(job);
          }
        }`
);
main=replace(
  main,
  `    if (hasMoreSegments && job.aiProvider !== "gemini" && (job.conversationAccumulatedCharacters >= CONVERSATION_ROTATION_CHARACTER_THRESHOLD || job.conversationSegmentCount >= CONVERSATION_ROTATION_SEGMENT_CEILING)) {
      this.logActivity(
        job,
        \`Đã hoàn thành \${job.conversationSegmentCount} đoạn (\${job.conversationAccumulatedCharacters.toLocaleString("vi-VN")} ký tự). Tự động tạo chat mới trong trình duyệt hiện tại để duy trì tốc độ và tránh lag.\`,
        "info",
        segment
      );
      job.conversationInitialized = false;
      job.conversationHasBasePrompt = false;
      job.conversationRecoveryPending = true;
      job.conversationAccumulatedCharacters = 0;
      job.conversationSegmentCount = 0;
      await this.checkpoint(job);
    }`,
  `    const shouldRecycleBrowser = job.executionMode !== "api" && (job.browserRecycleSegmentCount ?? 0) >= 20;
    if (hasMoreSegments && job.aiProvider !== "gemini" && (shouldRecycleBrowser || job.conversationAccumulatedCharacters >= CONVERSATION_ROTATION_CHARACTER_THRESHOLD || job.conversationSegmentCount >= CONVERSATION_ROTATION_SEGMENT_CEILING)) {
      if (shouldRecycleBrowser) {
        job.browserRecyclePending = true;
        job.browserRecycleSegmentCount = 0;
        this.logActivity(
          job,
          \`Đã dịch 20 đoạn liên tiếp. Sẽ tự khởi động lại sạch trình duyệt ở lượt kế tiếp để giải phóng RAM (giữ nguyên phiên đăng nhập).\`,
          "info",
          segment
        );
      } else {
        this.logActivity(
          job,
          \`Đã hoàn thành \${job.conversationSegmentCount} đoạn (\${job.conversationAccumulatedCharacters.toLocaleString("vi-VN")} ký tự). Tự động thay tab chat mới sạch để duy trì tốc độ và tránh lag.\`,
          "info",
          segment
        );
      }
      job.conversationInitialized = false;
      job.conversationHasBasePrompt = false;
      job.conversationRecoveryPending = true;
      job.conversationAccumulatedCharacters = 0;
      job.conversationSegmentCount = 0;
      await this.checkpoint(job);
    }`
);
main=replace(
  main,
  `    this.emit(job.id, "job-completed", {
      translatedText: job.translatedText,
      job: this.publicJob(job)
    });
  }`,
  `    this.emit(job.id, "job-completed", {
      translatedText: job.translatedText,
      job: this.publicJob(job)
    });
    if (job.executionMode !== "api" && typeof this.dependencies.chatGpt?.close === "function") {
      await this.dependencies.chatGpt.close().catch(() => void 0);
    }
  }`
);
main=replace(
  main,
  `        if (this.provider === "kimi" && submittedConversation && submittedOwnershipHash && Date.now() >= nextObserverRefreshAt) {
          observerPage ??= await page.context().newPage();`,
  `        if (this.provider === "kimi" && submittedConversation && submittedOwnershipHash && Date.now() >= nextObserverRefreshAt) {
          const optCtx = page.context();
          if (!observerPage) {
            optCtx.__creatingObserverPage = true;
            try {
              observerPage = await page.context().newPage();
              optCtx.__exemptObserverPage = observerPage;
            } finally {
              optCtx.__creatingObserverPage = false;
            }
          }`
);
main=replace(
  main,
  `    } finally {
      await observerPage?.close().catch(() => void 0);
    }`,
  `    } finally {
      const optCtx = typeof page.context === "function" ? page.context() : void 0;
      if (optCtx && optCtx.__exemptObserverPage === observerPage) optCtx.__exemptObserverPage = void 0;
      await observerPage?.close().catch(() => void 0);
    }`
);
main=replace(
  main,
  `createPlaywrightStoryPageClient = async (options) => {
  const { chromium } = await import("playwright-core");
  const launchOptions = {
    headless: options.headless,
    acceptDownloads: false,
    serviceWorkers: "block",
    viewport: { width: 1280, height: 900 },
    args: [
      "--disable-extensions",
      "--disable-features=PasswordManagerOnboarding,PasswordLeakDetection,AutofillServerCommunication,EdgeShopping,EdgeEntityExtraction,EdgeWallet,Translate,OptimizationHints,MediaRouter",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-breakpad",
      "--renderer-process-limit=4",
      "--js-flags=--max-old-space-size=1024"
    ],
    ...options.executablePath ? { executablePath: options.executablePath } : { channel: "msedge" }
  };
  const context = await chromium.launchPersistentContext(options.profileDirectory, launchOptions);
  const networkGuard = new StoryNetworkGuard();`,
  `createPlaywrightStoryPageClient = async (options) => {
  const { chromium } = await import("playwright-core");
  await normalizeEdgeProfilePreferences(options.profileDirectory);
  const launchOptions = {
    headless: options.headless,
    acceptDownloads: false,
    serviceWorkers: "block",
    viewport: { width: 1280, height: 900 },
    args: [
      "--disable-default-apps",
      "--disable-sync",
      "--disable-save-password-bubble",
      \`--disable-features=\${EDGE_OPT_DISABLED_FEATURES}\`,
      "--no-default-browser-check",
      "--no-first-run",
      "--disable-session-crashed-bubble",
      "--hide-crash-restore-bubble",
      "--disable-extensions",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-background-mode",
      "--disable-component-extensions-with-background-pages",
      "--disable-breakpad",
      "--disable-domain-reliability",
      "--disable-client-side-phishing-detection",
      "--disable-speech-api",
      "--disable-notifications",
      "--mute-audio",
      "--no-pings",
      "--disable-gpu-shader-disk-cache",
      "--disk-cache-size=16777216",
      "--media-cache-size=1",
      "--renderer-process-limit=2",
      "--process-per-site",
      "--js-flags=--max-old-space-size=1024",
      "--enable-features=MemorySaver"
    ],
    ...options.executablePath ? { executablePath: options.executablePath } : { channel: "msedge" }
  };
  const context = await chromium.launchPersistentContext(options.profileDirectory, launchOptions);
  await configureOptimizedBrowserContext(context);
  const networkGuard = new StoryNetworkGuard();`
);
main=main.replace(
  /async expandIxdzsCatalog\(page, requestedUrl, signal\) \{[\s\S]*?\n  \}/u,
  `async expandIxdzsCatalog(page, requestedUrl, signal) {
    let parsed;
    try {
      parsed = parseStoryUrl(requestedUrl);
    } catch {
      return;
    }
    if (parsed.site !== "xszj" || parsed.kind !== "book" || !/^https:\\/\\/ixdzs8\\.com\\/read\\//u.test(parsed.normalizedUrl)) return;
    const trigger = page.locator("h2.catalog-toggle, .catalog-toggle, .catalog-all a, li.catalog-all a, li.catalog-all");
    if (await trigger.count() === 0) return;
    const before = await page.locator(".u-chapter a[href*='/p']").count();
    try {
      await raceStoryOperationWithAbort(trigger.first().click({ timeout: 8e3 }), signal, () => this.discardPage(page));
      await raceStoryOperationWithAbort(page.waitForFunction((count) => document.querySelectorAll(".u-chapter a[href*='/p']").length > count, before, { timeout: 12e3 }), signal, () => this.discardPage(page));
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }`
);
let ast=parse(main);const runner=ast.program.body.find(n=>n.type==='ClassDeclaration'&&n.id?.name==='TranslationJobRunner'),complete=runner.body.body.find(n=>n.key?.name==='completeSegment');
traverse(ast,{VariableDeclarator(p){if(p.node.start<complete.start||p.node.end>complete.end||p.node.id?.name!=='extracted')return;edits.push({start:p.node.init.start,end:p.node.init.end,text:'job.pipelineV3 ? {entities:[], relations:[], recentDialogues:[]} : '+main.slice(p.node.init.start,p.node.init.end)});}});
traverse(ast,{AssignmentExpression(p){if(p.node.start<complete.start||p.node.end>complete.end||p.node.left?.object?.name!=='job'||p.node.left?.property?.name!=='memory'||p.node.right?.callee?.name!=='mergeStoryMemory'||p.node.right.arguments[1]?.name!=='safeExtracted')return;edits.push({start:p.node.right.start,end:p.node.right.end,text:'job.pipelineV3 ? job.memory : '+main.slice(p.node.right.start,p.node.right.end)});}});
const restart=runner.body.body.find(n=>n.key?.name==='restart');
traverse(ast,{CallExpression(p){if(p.node.start<restart.start||p.node.end>restart.end||p.node.callee?.object?.type!=='ThisExpression'||p.node.callee?.property?.name!=='start'||p.node.arguments[0]?.type!=='ObjectExpression')return;const position=p.node.arguments[0].start+1;edits.push({start:position,end:position,text:'\n      ...pipelineV3.pipelineRestartOptions(job),'});}});
const api=ast.program.body.find(n=>n.type==='ClassDeclaration'&&n.id?.name==='GeminiApiAdapter'),send=api.body.body.find(n=>n.key?.name==='sendAndWait'),call=api.body.body.find(n=>n.key?.name==='callGeminiApi');
const newSendAndWait = `async sendAndWait(message, options = {}) {
    await this.ensureReady();
    if (!message || message.trim().length === 0) {
      throw new TypeError("Nội dung gửi Gemini API không được để trống.");
    }
    this.updateStatus("busy", \`Đang gửi bản dịch qua Gemini API (\${this.currentModel})...\`);
    this.abortController = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, this.abortController.signal]) : this.abortController.signal;
    const maxAttempts = Math.max(this.keys.length * 4, 8);
    let attempts = 0;
    let highDemandAttempts = 0;
    let lastError = null;
    while (attempts < maxAttempts) {
      if (signal.aborted) {
        throw new Error("Tác vụ dịch đã bị hủy.");
      }
      const currentKey = this.keys[this.activeKeyIndex] || this.keys[0];
      if (!currentKey) {
        throw new Error("Không có API key nào khả dụng.");
      }
      attempts += 1;
      try {
        const result = await this.callGeminiApi(currentKey, this.currentModel, message, signal);
        this.recordKeySuccess(currentKey);
        this.updateStatus("ready", \`Dịch xong lượt với key \${maskKey(currentKey)} (\${this.currentModel})\`);
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const errMessage = lastError.message || "";
        const isQuotaOrRateLimit = /429|quota|RESOURCE_EXHAUSTED|rateLimitExceeded/iu.test(errMessage);
        const isHighDemand = /503|high demand|overloaded|spikes in demand|timeout|fetch failed|ECONNRESET/iu.test(errMessage);
        const isProjectDisabled = /403|free tier is not available|PERMISSION_DENIED/iu.test(errMessage);
        const errorDetails = lastError.details;
        const violations = errorDetails?.find((d) => d["@type"]?.includes("QuotaFailure"))?.violations;
        const violation = violations?.[0];
        const retryInfo = errorDetails?.find((d) => d["@type"]?.includes("RetryInfo"));
        const retryDelayStr = retryInfo?.retryDelay || "";
        const retrySec = parseInt(retryDelayStr, 10) || 0;
        const isMinuteLimit = violation?.quotaMetric?.includes("minute") || /per minute/i.test(violation?.description || "") || /per minute/i.test(errMessage) || (retrySec > 0 && retrySec <= 60);
        if (isQuotaOrRateLimit) {
          const quotaLimit = Number(violation?.quotaValue) || (this.currentModel.includes("2.5-flash") && !this.currentModel.includes("lite") ? 20 : 500);
          this.recordKeyError(currentKey, "quota_exceeded", isMinuteLimit ? "Chạm hạn mức phút (15 RPM)" : \`Hết hạn mức ngày (\${quotaLimit} RPD)\`);
        } else if (isProjectDisabled) {
          this.recordKeyError(currentKey, "blocked", "Chưa bật Free Tier (403)");
        }
        if (isMinuteLimit && isQuotaOrRateLimit && this.keys.length > 1) {
          const prevKeyMasked = maskKey(currentKey);
          this.activeKeyIndex = (this.activeKeyIndex + 1) % this.keys.length;
          const nextKeyMasked = maskKey(this.keys[this.activeKeyIndex]);
          this.updateStatus(
            "busy",
            \`Key \${prevKeyMasked} chạm 15 RPM. Tự động đổi sang key \${nextKeyMasked} và tiếp tục...\`
          );
          await new Promise((resolve) => setTimeout(resolve, 600));
          continue;
        }
        if (isMinuteLimit && attempts < maxAttempts) {
          const waitTime = Math.min(Math.max(retrySec, 15), 30);
          this.updateStatus("busy", \`Chạm hạn mức 15 RPM. Tự động tạm nghỉ \${waitTime}s để hạ nhiệt rồi dịch tiếp...\`);
          await new Promise((resolve) => setTimeout(resolve, waitTime * 1e3));
          continue;
        }
        if (isQuotaOrRateLimit && !isMinuteLimit) {
          if (this.currentModel === "gemini-3.5-flash-lite") {
            this.currentModel = "gemini-3.1-flash-lite";
            this.updateStatus(
              "busy",
              \`Key \${maskKey(currentKey)} hết 500 lượt của 3.5. Tự động chuyển sang Gemini 3.1 Flash-Lite (thêm 500 lượt) trên cùng key...\`
            );
            await new Promise((resolve) => setTimeout(resolve, 800));
            continue;
          }
          if (this.currentModel === "gemini-3.1-flash-lite" && this.keys.length > 1) {
            const prevKeyMasked = maskKey(currentKey);
            this.activeKeyIndex = (this.activeKeyIndex + 1) % this.keys.length;
            this.currentModel = "gemini-3.5-flash-lite";
            const nextKeyMasked = maskKey(this.keys[this.activeKeyIndex]);
            this.updateStatus(
              "busy",
              \`Key \${prevKeyMasked} đã dùng hết cả 1,000 lượt (3.5 & 3.1). Tự động xoay sang key \${nextKeyMasked} với Gemini 3.5 Flash-Lite...\`
            );
            await new Promise((resolve) => setTimeout(resolve, 800));
            continue;
          }
          if (this.currentModel !== "gemini-2.5-flash" && this.keys.length === 1) {
            this.currentModel = "gemini-2.5-flash";
            this.updateStatus("busy", \`Hết 1,000 lượt 3.5/3.1. Chuyển sang Gemini 2.5 Flash và gửi lại...\`);
            await new Promise((resolve) => setTimeout(resolve, 800));
            continue;
          }
        }
        if (isHighDemand) {
          highDemandAttempts += 1;
          const waitSec = Math.min(2 + highDemandAttempts * 2, 12);
          const prevKeyMasked = maskKey(currentKey);
          if (this.currentModel === "gemini-3.5-flash-lite" && (highDemandAttempts >= 2 || this.keys.length <= 1)) {
            this.currentModel = "gemini-3.1-flash-lite";
            this.updateStatus(
              "busy",
              \`Cụm máy chủ 3.5 Flash-Lite quá tải (503). Tự động chuyển sang Gemini 3.1 Flash-Lite (nghỉ \${waitSec}s) và gửi lại...\`
            );
            await new Promise((resolve) => setTimeout(resolve, waitSec * 1e3));
            continue;
          }
          if (this.currentModel === "gemini-3.1-flash-lite" && highDemandAttempts >= 4) {
            this.currentModel = "gemini-2.5-flash";
            this.updateStatus(
              "busy",
              \`Cụm máy chủ Flash-Lite quá tải (503). Tự động chuyển sang Gemini 2.5 Flash (nghỉ \${waitSec}s) và gửi lại...\`
            );
            await new Promise((resolve) => setTimeout(resolve, waitSec * 1e3));
            continue;
          }
          if (this.keys.length > 1) {
            this.activeKeyIndex = (this.activeKeyIndex + 1) % this.keys.length;
            const nextKeyMasked = maskKey(this.keys[this.activeKeyIndex]);
            this.updateStatus(
              "busy",
              \`Máy chủ Google quá tải (503) với key \${prevKeyMasked}. Đổi sang key \${nextKeyMasked}, tạm nghỉ \${waitSec}s rồi gửi lại...\`
            );
            await new Promise((resolve) => setTimeout(resolve, waitSec * 1e3));
            continue;
          } else {
            this.updateStatus(
              "busy",
              \`Máy chủ Google tạm thời quá tải (503). Tạm nghỉ \${waitSec}s để hạ nhiệt rồi gửi lại (lần \${attempts}/\${maxAttempts})...\`
            );
            await new Promise((resolve) => setTimeout(resolve, waitSec * 1e3));
            continue;
          }
        }
        if (isProjectDisabled && this.keys.length > 1) {
          const prevKeyMasked = maskKey(currentKey);
          this.activeKeyIndex = (this.activeKeyIndex + 1) % this.keys.length;
          const nextKeyMasked = maskKey(this.keys[this.activeKeyIndex]);
          this.updateStatus(
            "busy",
            \`Key \${prevKeyMasked} chưa mở free tier (403). Tự động đổi sang key \${nextKeyMasked} và gửi lại...\`
          );
          await new Promise((resolve) => setTimeout(resolve, 800));
          continue;
        }
        this.updateStatus("error", \`Lỗi Gemini API: \${errMessage}\`);
        throw lastError;
      }
    }
    this.updateStatus("error", \`Đã thử tất cả API key nhưng đều báo bận/hết hạn mức.\`);
    throw lastError || new Error("Không thể hoàn tất lượt dịch qua Gemini API.");
  }`;
const newCallGeminiApi = `async callGeminiApi(key, model, prompt, signal) {
    const url = \`https://generativelanguage.googleapis.com/v1beta/models/\${encodeURIComponent(model)}:generateContent?key=\${encodeURIComponent(key)}\`;
    const isAnalysisOrScout = /^\[TDT_(?:SCOUT|V3_ANALYSIS)\]/u.test(prompt) || prompt.startsWith("[TDT_V3_ANALYSIS]");
    const isLocalizedRepair = prompt.includes("<CAU_CAN_SUA>") || prompt.includes("SỬA CỤC BỘ");

    let systemText = PURE_VIETNAMESE_SYSTEM_INSTRUCTION;
    if (isAnalysisOrScout) {
      systemText = "Bạn là chuyên gia phân tích và trinh sát nội dung truyện. Tuân thủ tuyệt đối cấu trúc JSON trong prompt. CHỈ trả về duy nhất 1 khối JSON hợp lệ theo định dạng yêu cầu, tuyệt đối KHÔNG dịch văn bản, KHÔNG xuất thẻ HTML và KHÔNG thêm lời chào.";
    } else if (isLocalizedRepair) {
      systemText = "Bạn là chuyên gia dịch thuật và biên tập văn học Trung - Việt. Nhiệm vụ của bạn là sửa chữa các câu tiếng Việt có sót chữ Hán sang tiếng Việt thuần túy, tự nhiên, chuẩn văn cảnh truyện. Tuyệt đối KHÔNG để sót bất kỳ chữ Hán nào. Chỉ trả về các thẻ <CAU_DA_SUA id=\\\"...\\\">câu tiếng Việt đã sửa</CAU_DA_SUA>, không thêm lời chào, giải thích hoặc lời bình.";
    }

    const requestBody = {
      systemInstruction: {
        parts: [{ text: systemText }]
      },
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ],
      generationConfig: {
        temperature: isAnalysisOrScout ? 0.1 : isLocalizedRepair ? 0.2 : 0.3,
        topP: 0.95,
        maxOutputTokens: 65536
      }
    };
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestBody),
      signal
    });
    let data;
    const responseText = await response.text();
    try {
      data = JSON.parse(responseText);
    } catch {
    }
    if (!response.ok || data?.error) {
      const code = data?.error?.code ?? response.status;
      const msg = data?.error?.message ?? (responseText.slice(0, 300) || response.statusText);
      const err = new Error(\`Gemini API HTTP \${code}: \${msg}\`);
      err.details = data?.error?.details;
      err.code = code;
      throw err;
    }
    return readGeminiTextResponse(data);
  }`;
edits.push({start:send.start,end:send.end,text:newSendAndWait});
edits.push({start:call.start,end:call.end,text:newCallGeminiApi});
if(edits.length!==5)throw Error('Expected exactly memory, restart and upgraded API send/call patches, got '+edits.length);
for(const e of edits.sort((a,b)=>b.start-a.start))main=main.slice(0,e.start)+e.text+main.slice(e.end);

// 14. QWEN AI WEB + 5-PROVIDER ORDER + RPM COOLDOWN
main = replace(
  main,
  "\"SELECT host_key, name FROM cookies WHERE host_key LIKE '%chatgpt%' OR host_key LIKE '%openai%' OR host_key LIKE '%google%' OR host_key LIKE '%deepseek%' OR host_key LIKE '%kimi%' OR host_key LIKE '%moonshot%'\"",
  "\"SELECT host_key, name FROM cookies WHERE host_key LIKE '%chatgpt%' OR host_key LIKE '%openai%' OR host_key LIKE '%google%' OR host_key LIKE '%deepseek%' OR host_key LIKE '%kimi%' OR host_key LIKE '%moonshot%' OR host_key LIKE '%qwen%'\""
);
main = replace(
  main,
  '} else if (provider === "gemini") {\n        if (hasCookieForHost("google.com", ["SID", "__Secure-1PSID", "SSID", "__Secure-3PSID"])) {\n          result.hasEvidence = true;\n        }\n      }',
  '} else if (provider === "gemini") {\n        if (hasCookieForHost("google.com", ["SID", "__Secure-1PSID", "SSID", "__Secure-3PSID"])) {\n          result.hasEvidence = true;\n        }\n      } else if (provider === "qwen") {\n        if (hasCookieForHost("qwen.ai", ["token", "access_token", "refresh_token", "auth_token", "session", "ticket", "login_aliyunid_ticket"])) {\n          result.hasEvidence = true;\n        }\n      }'
);
main = replace(
  main,
  'class AiAccountRotatedError extends Error {',
  `function isQwenMaxFlagshipLabel(label) {
  return /\\bqwen\\s*\\d+(?:\\.\\d+)?(?:\\.\\d+)?[-\\s]*max\\b/iu.test((label ?? "").trim());
}
function qwenModelVersion(label) {
  const match = /\\bqwen\\s*(\\d+(?:\\.\\d+)?)/iu.exec((label ?? "").trim());
  if (!match?.[1]) return 0;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) ? parsed : 0;
}
function chooseNewestQwenFlagshipModel(labels) {
  let bestMaxIndex;
  let bestMaxVersion = -1;
  let bestPlusIndex;
  let bestPlusVersion = -1;
  for (let index = 0; index < labels.length; index += 1) {
    const label = (labels[index] ?? "").trim();
    if (!label) continue;
    const version = qwenModelVersion(label);
    if (isQwenMaxFlagshipLabel(label)) {
      if (version > bestMaxVersion) {
        bestMaxVersion = version;
        bestMaxIndex = index;
      }
    } else if (/\\bqwen\\s*\\d+(?:\\.\\d+)?[-\\s]*plus\\b/iu.test(label) && !/omni/iu.test(label)) {
      if (version > bestPlusVersion) {
        bestPlusVersion = version;
        bestPlusIndex = index;
      }
    }
  }
  return bestMaxIndex ?? bestPlusIndex;
}
async function ensureNewestQwenFlagshipModel(driver) {
  const current = (await driver.currentLabel()).trim();
  if (isQwenMaxFlagshipLabel(current) && qwenModelVersion(current) >= 4) {
    return { switched: false, label: current };
  }
  await driver.openMenu();
  try {
    let entries = await driver.options();
    let targetIndex = chooseNewestQwenFlagshipModel(entries.map((entry) => entry.label));
    const currentIsLower = !isQwenMaxFlagshipLabel(current) || targetIndex !== void 0 && qwenModelVersion(entries[targetIndex]?.label ?? "") > qwenModelVersion(current);
    if ((targetIndex === void 0 || !isQwenMaxFlagshipLabel(entries[targetIndex]?.label ?? "")) && driver.expandMoreModels) {
      const expanded = await driver.expandMoreModels().catch(() => false);
      if (expanded) {
        entries = await driver.options();
        targetIndex = chooseNewestQwenFlagshipModel(entries.map((entry) => entry.label));
      }
    }
    if (targetIndex === void 0) {
      if (current) return { switched: false, label: current };
      throw new Error("Không tìm thấy danh sách chọn model của Qwen AI.");
    }
    const chosen = entries[targetIndex];
    if (chosen.disabled) {
      throw new Error(\`Model \${chosen.label} của Qwen AI hiện đang tạm khóa hoặc hết hạn mức.\`);
    }
    if (!current || chosen.label.toLowerCase() !== current.toLowerCase() || currentIsLower) {
      if (chosen.label.toLowerCase() !== current.toLowerCase()) {
        await chosen.select();
        return { switched: true, label: chosen.label };
      }
    }
    return { switched: false, label: chosen.label };
  } finally {
    await driver.closeMenu();
  }
}
class QwenQuotaExceededError extends Error {
  constructor(notice, options) {
    super(notice, options);
    this.name = "QwenQuotaExceededError";
    this.notice = notice;
  }
  notice;
}
class QwenRateLimitError extends Error {
  constructor(message, retryAfterMs = 15e3, options) {
    super(message, options);
    this.name = "QwenRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
  retryAfterMs;
}
const QWEN_DAILY_QUOTA_PATTERNS = [
  /you['’]?ve\\s+reached\\s+today['’]?s\\s+chat\\s+limit/iu,
  /reached\\s+today['’]?s\\s+chat\\s+limit/iu,
  /daily\\s+(?:chat\\s+)?limit\\s+(?:reached|exceeded)/iu,
  /quota\\s+(?:exceeded|exhausted|used\\s+up)/iu,
  /đã\\s+(?:hết|đạt)\\s+giới\\s+hạn\\s+(?:trò\\s+chuyện|hôm\\s+nay|hạn\\s+mức)/iu,
  /今日.*?(?:对话|聊天|次数|额度).*?(?:上限|用完|耗尽)/u
];
const QWEN_RPM_LIMIT_PATTERNS = [
  /chat\\s+limited[:\\s-]*too\\s+many\\s+requests\\s+per\\s+minute/iu,
  /too\\s+many\\s+requests(?:\\s+per\\s+minute)?/iu,
  /operation\\s+is\\s+too\\s+frequent/iu,
  /requests?\\s+(?:are\\s+)?too\\s+frequent/iu,
  /please\\s+try\\s+again\\s+later/iu,
  /quá\\s+nhiều\\s+yêu\\s+cầu|thao\\s+tác\\s+quá\\s+nhanh|vui\\s+lòng\\s+thử\\s+lại\\s+sau/iu,
  /请求过于频繁|操作过于频繁|请稍后再试/u
];
function classifyQwenLimitText(text) {
  const normalized = (text ?? "").replace(/\\s+/gu, " ").trim();
  if (!normalized) return void 0;
  if (QWEN_DAILY_QUOTA_PATTERNS.some((pattern) => pattern.test(normalized))) return "daily_quota";
  if (QWEN_RPM_LIMIT_PATTERNS.some((pattern) => pattern.test(normalized))) return "rpm_limit";
  return void 0;
}
class AiAccountRotatedError extends Error {`
);
main = replace(
  main,
  'if (current instanceof GeminiQuotaExceededError) return current.notice;',
  'if (current instanceof GeminiQuotaExceededError || current instanceof QwenQuotaExceededError) return current.notice;'
);
main = replace(
  main,
  'function normalizeProvider(provider) {\n  if (provider !== "chatgpt" && provider !== "kimi" && provider !== "deepseek" && provider !== "gemini") {',
  'function normalizeProvider(provider) {\n  if (provider !== "chatgpt" && provider !== "qwen" && provider !== "kimi" && provider !== "deepseek" && provider !== "gemini") {'
);
main = replace(
  main,
  'function providerDefaultAccountLabel$1(provider) {\n  if (provider === "kimi") return "Kimi AI";\n  if (provider === "deepseek") return "DeepSeek AI";\n  if (provider === "gemini") return "Tài khoản Google";\n  return "ChatGPT";\n}\nfunction providerMessage(provider, message) {\n  if (!message || provider === "chatgpt") return message;\n  const label = provider === "kimi" ? "Kimi AI" : provider === "deepseek" ? "DeepSeek AI" : "Gemini AI";\n  return message.replaceAll("ChatGPT Web", label).replaceAll("ChatGPT", label);\n}\nfunction providerLabel(provider) {\n  if (provider === "kimi") return "Kimi AI";\n  if (provider === "deepseek") return "DeepSeek AI";\n  if (provider === "gemini") return "Gemini AI";\n  return "ChatGPT";\n}',
  `function providerDefaultAccountLabel$1(provider) {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Tài khoản Google";
  return "ChatGPT";
}
function providerMessage(provider, message) {
  if (!message || provider === "chatgpt") return message;
  const label = provider === "qwen" ? "Qwen AI" : provider === "kimi" ? "Kimi AI" : provider === "deepseek" ? "DeepSeek AI" : "Gemini AI";
  return message.replaceAll("ChatGPT Web", label).replaceAll("ChatGPT", label);
}
function providerLabel(provider) {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Gemini AI";
  return "ChatGPT";
}`
);
main = replace(
  main,
  '    this.adapters = {\n      chatgpt: options.chatgpt,\n      kimi: options.kimi,\n      deepseek: options.deepseek,\n      gemini: options.gemini\n    };\n    for (const provider of ["chatgpt", "kimi", "deepseek", "gemini"]) {\n      this.adapters[provider].onStatus((snapshot2) => {',
  `    this.adapters = {
      chatgpt: options.chatgpt,
      ...options.qwen ? { qwen: options.qwen } : {},
      kimi: options.kimi,
      deepseek: options.deepseek,
      gemini: options.gemini
    };
    for (const provider of ["chatgpt", "qwen", "deepseek", "kimi", "gemini"]) {
      const adapter = this.adapters[provider];
      if (!adapter) continue;
      adapter.onStatus((snapshot2) => {`
);
main = replace(
  main,
  '      this.adapters[provider].setManualLoginClosedHandler(async () => {',
  '      adapter.setManualLoginClosedHandler(async () => {'
);
main = replace(
  main,
  'Object.values(this.adapters).map((adapter) => adapter.currentProfileDirectory())',
  'Object.values(this.adapters).filter(Boolean).map((adapter) => adapter.currentProfileDirectory())'
);
main = replace(
  main,
  '  async close(options) {\n    await Promise.all([\n      this.adapters.chatgpt.close(options),\n      this.adapters.kimi.close(options),\n      this.adapters.deepseek.close(options),\n      this.adapters.gemini.close(options)\n    ]);\n  }',
  '  async close(options) {\n    await Promise.all(Object.values(this.adapters).filter(Boolean).map((adapter) => adapter.close(options)));\n  }'
);
main = replace(
  main,
  '  conversationIdInUrl: false\n});\nclass ChatGptGenerationStopError',
  `  conversationIdInUrl: false
});
const QWEN_SELECTORS = Object.freeze({
  composer: [
    'textarea.message-input-textarea[placeholder="Ask Qwen"]',
    "textarea.message-input-textarea",
    'textarea[placeholder*="Ask Qwen" i]'
  ],
  sendButton: [
    'div.chat-prompt-send-button > button.send-button[aria-label="Send"]',
    'button.send-button[aria-label="Send"]',
    'button[aria-label="Send"]'
  ],
  stopButton: [
    'button.stop-button[aria-label="Stop"]',
    "button.stop-button",
    'button[aria-label="Stop"]'
  ],
  assistantMessages: [
    "div.qwen-chat-message-assistant div.response-message-content.t2t.phase-answer",
    "div.response-message-content.phase-answer div.custom-qwen-markdown > div.qwen-markdown",
    "div.qwen-chat-message-assistant div.response-message-content.phase-answer",
    "div.response-message-content.phase-answer"
  ],
  assistantTurnContainerFromMessage: [
    'xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " qwen-chat-message-assistant ")][1]',
    'xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " qwen-chat-message ")][1]'
  ],
  assistantTurnCompletionAction: [
    'div.response-message-footer-actions button[aria-label="Copy"].qwen-chat-package-comp-new-action-control-container-copy',
    'button[aria-label="Copy"].qwen-chat-package-comp-new-action-control-container-copy',
    'div.response-message-footer-actions button[aria-label="Copy"]'
  ],
  toolConversationUserMessages: [
    "div.qwen-chat-message.qwen-chat-message-user div.chat-user-message-container p.user-message-content",
    "div.qwen-chat-message.qwen-chat-message-user p.user-message-content",
    "div.chat-user-message-container"
  ],
  newChat: [
    'div.new-chat[role="button"][aria-label="New Chat"]',
    'button[aria-label="New Chat"]',
    '[role="button"][aria-label="New Chat"]'
  ],
  currentConversationMenu: [
    'header button[aria-label="More"]',
    'button[aria-label="More"]'
  ],
  deleteCurrentConversation: [
    'div[role="menuitem"].qwen-chat-v2-dropdown-menu-item-danger',
    '[role="menuitem"]:has-text("Delete")'
  ],
  confirmDeleteConversation: [
    "div.chat-item-delete-confirm button.qwen-chat-v2-btn-danger",
    '[role="dialog"] button:has-text("Delete")'
  ],
  retryButton: [
    'div.response-message-footer-actions button[aria-label="Regenerate"]',
    'button[aria-label="Regenerate"]'
  ],
  loginLink: [
    'a[href*="/auth"]',
    'button:has-text("Sign in")',
    'button:has-text("Log in")',
    'button:has-text("Đăng nhập")'
  ],
  signedInMarkers: [
    ".user-menu-container > button.user-menu-btn",
    'img.user-img[alt="User profile"]',
    "div.user-menu-btn-text",
    "span.member-tier-badge"
  ],
  modelPicker: {
    trigger: [
      'div.wms-trigger[role="button"][aria-label="Select Model"]',
      'div.wms-trigger[aria-label="Select Model"]'
    ],
    currentLabel: [
      'div.wms-trigger[role="button"][aria-label="Select Model"] .wms-trigger__text',
      "div.wms-trigger .wms-trigger__text"
    ],
    options: [
      'div.wms-list[role="listbox"][aria-label="Models"] div.wms-list__item[role="option"]',
      'div.wms-list[role="listbox"] div.wms-list__item[role="option"]'
    ]
  },
  conversationIdInUrl: true
});
class ChatGptGenerationStopError`
);
main = replace(
  main,
  'const CHATGPT_INITIAL_RESPONSE_TIMEOUT_MS = 18e4;\nconst CHATGPT_RESPONSE_IDLE_TIMEOUT_MS = 9e4;',
  'const CHATGPT_INITIAL_RESPONSE_TIMEOUT_MS = 18e4;\nconst CHATGPT_RESPONSE_IDLE_TIMEOUT_MS = 9e4;\nconst QWEN_INITIAL_RESPONSE_TIMEOUT_MS = 18e4;\nconst QWEN_RESPONSE_IDLE_TIMEOUT_MS = 12e4;'
);
main = replace(
  main,
  'function maximumResponseTimeoutMs(provider) {\n  if (provider === "deepseek") return 30 * 6e4;\n  if (provider === "gemini") return 25 * 6e4;\n  if (provider === "kimi") return 20 * 6e4;\n  return 10 * 6e4;\n}\nfunction providerStateFile(provider) {\n  if (provider === "kimi") return "kimi-tool-conversation.json";\n  if (provider === "deepseek") return "deepseek-tool-conversation.json";\n  if (provider === "gemini") return "gemini-tool-conversation.json";\n  return "chatgpt-tool-conversation.json";\n}\nfunction providerDefaultAccountLabel(provider) {\n  if (provider === "kimi") return "Kimi AI";\n  if (provider === "deepseek") return "DeepSeek AI";\n  if (provider === "gemini") return "Tài khoản Google";\n  return "ChatGPT";\n}\nfunction providerStatusMessage(provider, message) {\n  if (provider === "chatgpt") return message;\n  const label = provider === "kimi" ? "Kimi AI" : provider === "deepseek" ? "DeepSeek AI" : "Gemini AI";\n  return message.replaceAll("ChatGPT Web", label).replaceAll("ChatGPT", label);\n}',
  `function maximumResponseTimeoutMs(provider) {
  if (provider === "deepseek") return 30 * 6e4;
  if (provider === "gemini") return 25 * 6e4;
  if (provider === "kimi") return 20 * 6e4;
  if (provider === "qwen") return 15 * 6e4;
  return 10 * 6e4;
}
function providerStateFile(provider) {
  if (provider === "qwen") return "qwen-tool-conversation.json";
  if (provider === "kimi") return "kimi-tool-conversation.json";
  if (provider === "deepseek") return "deepseek-tool-conversation.json";
  if (provider === "gemini") return "gemini-tool-conversation.json";
  return "chatgpt-tool-conversation.json";
}
function providerDefaultAccountLabel(provider) {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Tài khoản Google";
  return "ChatGPT";
}
function providerStatusMessage(provider, message) {
  if (provider === "chatgpt") return message;
  const label = provider === "qwen" ? "Qwen AI" : provider === "kimi" ? "Kimi AI" : provider === "deepseek" ? "DeepSeek AI" : "Gemini AI";
  return message.replaceAll("ChatGPT Web", label).replaceAll("ChatGPT", label);
}`
);
main = replace(
  main,
  '    this.provider = options.provider === "kimi" || options.provider === "deepseek" || options.provider === "gemini" ? options.provider : "chatgpt";\n    this.selectors = this.provider === "kimi" ? KIMI_SELECTORS : this.provider === "deepseek" ? DEEPSEEK_SELECTORS : this.provider === "gemini" ? GEMINI_SELECTORS : CHATGPT_SELECTORS;',
  '    this.provider = options.provider === "qwen" || options.provider === "kimi" || options.provider === "deepseek" || options.provider === "gemini" ? options.provider : "chatgpt";\n    this.selectors = this.provider === "qwen" ? QWEN_SELECTORS : this.provider === "kimi" ? KIMI_SELECTORS : this.provider === "deepseek" ? DEEPSEEK_SELECTORS : this.provider === "gemini" ? GEMINI_SELECTORS : CHATGPT_SELECTORS;'
);
main = replace(
  main,
  '  async readAccountIdentityFromPage(page) {\n    if (this.provider === "chatgpt") return this.readChatGptAccountIdentity(page);',
  `  async readAccountIdentityFromPage(page) {
    if (this.provider === "chatgpt") return this.readChatGptAccountIdentity(page);
    if (this.provider === "qwen") return this.readQwenAccountIdentity(page);`
);
main = replace(
  main,
  '  async readKimiAccountIdentity(page) {',
  `  async readQwenAccountIdentity(page) {
    const apiIdentity = await page.evaluate(async () => {
      try {
        const [authRes, creditRes] = await Promise.all([
          fetch("https://auth.qwen.ai/api/v2/auths/", { credentials: "include" }).catch(() => null),
          fetch("/api/v2/credits/pricing", { credentials: "include" }).catch(() => null)
        ]);
        const authJson = authRes && authRes.ok ? await authRes.json().catch(() => null) : null;
        const creditJson = creditRes && creditRes.ok ? await creditRes.json().catch(() => null) : null;
        const user = authJson?.data;
        const creditUser = creditJson?.data?.user;
        const name = typeof user?.name === "string" ? user.name.trim() : "";
        const email = typeof user?.email === "string" ? user.email.trim() : "";
        const rawPlan = typeof creditUser?.member_type === "string" ? creditUser.member_type.trim() : "";
        const plan = rawPlan ? rawPlan[0].toUpperCase() + rawPlan.slice(1).toLowerCase() : void 0;
        if (name || email) {
          return {
            label: name || email,
            ...email ? { email } : {},
            ...plan ? { plan } : {}
          };
        }
      } catch {
      }
      return void 0;
    }).catch(() => void 0);
    if (apiIdentity) return apiIdentity;
    const readDomIdentity = async () => page.evaluate(() => {
      const nameNode = document.querySelector(".user-menu-container .user-menu-btn-text");
      const tierNode = document.querySelector(".user-menu-container span.member-tier-badge");
      const emailNode = document.querySelector("div.user-menu-dropdown span.setting-panel-email");
      const rawName = (nameNode?.innerText ?? nameNode?.textContent ?? "").replace(/\\s+/gu, " ").trim();
      const rawTier = (tierNode?.innerText ?? tierNode?.textContent ?? "").replace(/\\s+/gu, " ").trim();
      const rawEmail = (emailNode?.innerText ?? emailNode?.textContent ?? "").replace(/\\s+/gu, " ").trim();
      const email = /[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+/u.exec(rawEmail)?.[0];
      const nameOnly = rawTier && rawName.endsWith(rawTier) ? rawName.slice(0, -rawTier.length).trim() : rawName;
      if (!nameOnly && !email) return void 0;
      return {
        label: nameOnly || email || "Qwen AI",
        ...email ? { email } : {},
        ...rawTier ? { plan: rawTier } : {}
      };
    }).catch(() => void 0);
    const domDirect = await readDomIdentity();
    if (domDirect?.email) return domDirect;
    const profileBtn = await firstVisible(page, [
      ".user-menu-container > button.user-menu-btn",
      "div.user-menu-btn-text"
    ]);
    if (profileBtn) {
      await profileBtn.click({ timeout: 3e3 }).catch(() => void 0);
      await delay(350);
      const fromMenu = await readDomIdentity();
      await page.keyboard.press("Escape").catch(() => void 0);
      if (fromMenu) return fromMenu;
    }
    return domDirect;
  }
  async readKimiAccountIdentity(page) {`
);
main = replace(
  main,
  '      if (await firstVisible(page, this.selectors.composer)) {\n        if (this.provider === "kimi") {',
  `      if (await firstVisible(page, this.selectors.composer)) {
        if (this.provider === "qwen") {
          const hasSignedInProfile = Boolean(await firstVisible(page, this.selectors.signedInMarkers ?? []));
          if (!hasSignedInProfile) {
            if (Date.now() < deadline) {
              await delay(300);
              continue;
            }
            this.setStatus("login-required", "Hãy đăng nhập Qwen AI trong cửa sổ trình duyệt vừa mở.");
            return this.status();
          }
        }
        if (this.provider === "kimi") {`
);
main = replace(
  main,
  '    await this.ensurePreferredModel(page);\n    const activeConversation = await this.prepareToolConversationForSend(page);\n    if (this.provider === "kimi") await this.ensureKimiStandardThinkingEffort(page);\n    if (this.provider === "chatgpt" && options.reasoning !== void 0) {\n      await this.setReasoning(options.reasoning).catch(() => false);\n    }',
  `    if (this.provider !== "qwen") {
      await this.ensurePreferredModel(page);
    }
    const activeConversation = await this.prepareToolConversationForSend(page);
    if (this.provider === "qwen") {
      await this.ensurePreferredModel(page);
      await this.setReasoning(options.reasoning ?? false).catch(() => false);
    }
    if (this.provider === "kimi") await this.ensureKimiStandardThinkingEffort(page);
    if (this.provider === "chatgpt" && options.reasoning !== void 0) {
      await this.setReasoning(options.reasoning).catch(() => false);
    }`
);
main = replace(
  main,
  'const expectedHosts = this.provider === "kimi" ? ["kimi.com", "kimi.ai"] : this.provider === "gemini" ? ["gemini.google.com"] : ["deepseek.com"];',
  'const expectedHosts = this.provider === "qwen" ? ["qwen.ai", "qwen.com"] : this.provider === "kimi" ? ["kimi.com", "kimi.ai"] : this.provider === "gemini" ? ["gemini.google.com"] : ["deepseek.com"];'
);
main = replace(
  main,
  '          fastInserted = await composer.evaluate((el, text) => {\n            el.focus();',
  '          fastInserted = await composer.evaluate((el, text) => {\n            if (!el.isContentEditable) return false;\n            el.focus();'
);
main = replace(
  main,
  '      if (messageSubmitted && this.provider === "chatgpt") {\n        await delay(300, options.signal);\n        const composerText = (await composer.innerText().catch(() => "")).trim();',
  '      if (messageSubmitted && (this.provider === "chatgpt" || this.provider === "qwen")) {\n        await delay(300, options.signal);\n        const composerText = (this.provider === "qwen" ? await composer.inputValue?.().catch(() => "") ?? "" : await composer.innerText().catch(() => "") ?? "").trim();'
);
main = replace(
  main,
  'let deadline = this.provider === "deepseek" ? Math.min(hardDeadline, startedAt + DEEPSEEK_INITIAL_RESPONSE_TIMEOUT_MS) : this.provider === "chatgpt" ? Math.min(hardDeadline, startedAt + Math.min(timeoutMs, CHATGPT_INITIAL_RESPONSE_TIMEOUT_MS)) : hardDeadline;',
  'let deadline = this.provider === "deepseek" ? Math.min(hardDeadline, startedAt + DEEPSEEK_INITIAL_RESPONSE_TIMEOUT_MS) : this.provider === "chatgpt" ? Math.min(hardDeadline, startedAt + Math.min(timeoutMs, CHATGPT_INITIAL_RESPONSE_TIMEOUT_MS)) : this.provider === "qwen" ? Math.min(hardDeadline, startedAt + Math.min(timeoutMs, QWEN_INITIAL_RESPONSE_TIMEOUT_MS)) : hardDeadline;'
);
main = replace(
  main,
  '        const stopButtonVisible = Boolean(await firstVisible(responsePage, this.selectors.stopButton));\n        const stillStreaming = await this.responseStillStreaming(responsePage);\n        const isActivelyGenerating = stopButtonVisible || stillStreaming;\n        if (this.provider === "chatgpt") {',
  `        const stopButtonVisible = Boolean(await firstVisible(responsePage, this.selectors.stopButton));
        const qwenThinkingActive = this.provider === "qwen" && Boolean(await firstVisible(responsePage, ["div.qwen-chat-status-card-title-animate", ".qwen-chat-status-card-title"]));
        const stillStreaming = await this.responseStillStreaming(responsePage) || qwenThinkingActive;
        const isActivelyGenerating = stopButtonVisible || stillStreaming;
        if (this.provider === "qwen" && !previousText) {
          if (!stopButtonVisible && !qwenThinkingActive && failedProviderResponses.some((entry) => entry.startsWith("429"))) {
            throw new QwenRateLimitError(
              "Qwen AI báo giới hạn tần suất (HTTP 429 / quá nhiều yêu cầu mỗi phút). Tool sẽ chờ hạ nhiệt rồi thử lại.",
              15e3
            );
          }
          const qwenNotice = await responsePage.evaluate(() => {
            const candidates = document.querySelectorAll(
              '[role="alert"], .ant-message-notice, div[class*="toast"], div[class*="banner"], .qwen-chat-message-assistant'
            );
            const collected = [];
            for (const el of candidates) {
              if (el.closest("nav, aside")) continue;
              const txt = (el.textContent ?? "").replace(/\\s+/gu, " ").trim();
              if (txt) collected.push(txt);
            }
            return collected.join(" | ").slice(0, 1200);
          }).catch(() => "");
          if (qwenNotice) {
            const limitKind = classifyQwenLimitText(qwenNotice);
            if (limitKind === "daily_quota") {
              throw new QwenQuotaExceededError(
                "Qwen AI đã hết hạn mức sử dụng hiện tại hôm nay. Hãy đổi tài khoản hoặc AI khác."
              );
            }
            if (limitKind === "rpm_limit" && !isActivelyGenerating) {
              throw new QwenRateLimitError(
                \`Qwen AI tạm giới hạn tốc độ gửi (\${qwenNotice.slice(0, 120)}). Tool sẽ chờ hạ nhiệt rồi thử lại.\`,
                15e3
              );
            }
            if (!isActivelyGenerating && /the current content is empty,\\s*please regenerate/iu.test(qwenNotice)) {
              throw new Error("Qwen AI trả về nội dung trống (yêu cầu tạo lại).");
            }
          }
        }
        if (this.provider === "chatgpt") {`
);
main = replace(
  main,
  '          if (this.provider === "deepseek" && text && text !== previousText) {\n            deadline = Math.min(hardDeadline, Date.now() + DEEPSEEK_RESPONSE_IDLE_TIMEOUT_MS);\n          }',
  '          if (this.provider === "qwen" && (qwenThinkingActive || text && text !== previousText || isActivelyGenerating)) {\n            deadline = Math.min(hardDeadline, Date.now() + QWEN_RESPONSE_IDLE_TIMEOUT_MS);\n          }\n          if (this.provider === "deepseek" && text && text !== previousText) {\n            deadline = Math.min(hardDeadline, Date.now() + DEEPSEEK_RESPONSE_IDLE_TIMEOUT_MS);\n          }'
);
main = replace(
  main,
  '    const providerDiagnostic = this.provider === "kimi" || this.provider === "deepseek" || this.provider === "gemini" ? await this.kimiResponseDomDiagnostic(page) : "";\n    const failedNetwork = [...new Set(failedProviderResponses)].slice(0, 8).join(", ");\n    const providerLabel2 = this.provider === "kimi" ? "Kimi AI" : this.provider === "deepseek" ? "DeepSeek AI" : this.provider === "gemini" ? "Gemini AI" : "ChatGPT";\n    const diagnosticLabel = this.provider === "kimi" ? "Kimi" : this.provider === "gemini" ? "Gemini" : "DeepSeek";',
  '    const providerDiagnostic = this.provider === "kimi" || this.provider === "deepseek" || this.provider === "gemini" || this.provider === "qwen" ? await this.kimiResponseDomDiagnostic(page) : "";\n    const failedNetwork = [...new Set(failedProviderResponses)].slice(0, 8).join(", ");\n    const providerLabel2 = this.provider === "qwen" ? "Qwen AI" : this.provider === "kimi" ? "Kimi AI" : this.provider === "deepseek" ? "DeepSeek AI" : this.provider === "gemini" ? "Gemini AI" : "ChatGPT";\n    const diagnosticLabel = this.provider === "qwen" ? "Qwen" : this.provider === "kimi" ? "Kimi" : this.provider === "gemini" ? "Gemini" : "DeepSeek";'
);
main = replace(
  main,
  '  async ensurePreferredModel(page) {\n    const picker = this.selectors.modelPicker;',
  `  async ensureQwenModelAndToolsDisabled(page) {
    const picker = this.selectors.modelPicker;
    if (!picker) return;
    const closeMenu = async () => {
      await page.keyboard.press("Escape").catch(() => void 0);
    };
    const qwenDriver = {
      currentLabel: async () => {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const text = await this.readModelLabel(page, picker);
          if (text) return text;
          await delay(300);
        }
        return "";
      },
      openMenu: async () => {
        const trigger = await firstVisible(page, picker.trigger);
        if (!trigger) return;
        await trigger.click({ timeout: 8e3 });
        await delay(250);
      },
      options: async () => {
        const nodes = page.locator(picker.options[0]);
        const count = await nodes.count().catch(() => 0);
        const entries = [];
        for (let index = 0; index < count; index += 1) {
          const locator = nodes.nth(index);
          if (!await locator.isVisible().catch(() => false)) continue;
          const nameNode = locator.locator(".wms-list__name-text").first();
          const label = (await nameNode.innerText().catch(() => "") || await locator.innerText().catch(() => "")).trim().replace(/\\s+/gu, " ");
          const disabled = await locator.getAttribute("aria-disabled").catch(() => null) === "true";
          if (label) {
            entries.push({
              label,
              disabled,
              select: async () => {
                await locator.click({ timeout: 8e3 });
                await delay(350);
              }
            });
          }
        }
        return entries;
      },
      expandMoreModels: async () => {
        const moreEntry = await firstVisible(page, ["div.wms-more-entry"]);
        if (!moreEntry) return false;
        await moreEntry.click({ timeout: 5e3 }).catch(() => void 0);
        await delay(250);
        return true;
      },
      closeMenu
    };
    try {
      await ensureNewestQwenFlagshipModel(qwenDriver);
    } finally {
      await closeMenu();
    }
    try {
      const selectModeBtn = typeof page.getByRole === "function" ? page.getByRole("button", { name: "Select Mode", exact: true }).first() : void 0;
      const modeButton = selectModeBtn && await selectModeBtn.isVisible().catch(() => false) ? selectModeBtn : await firstVisible(page, [
        '[aria-label="Select Mode"]',
        'button[aria-label="Select Mode"]',
        'div[role="button"][aria-label="Select Mode"]',
        'main button:has-text("Select Mode")',
        'main [role="button"]:has-text("Select Mode")'
      ]);
      if (modeButton) {
        await modeButton.click({ timeout: 5e3 });
        await delay(250);
        const toolsSwitch = await firstVisible(page, [
          '.mode-select-dropdown-menu [role="switch"]',
          'div[role="menu"] [role="switch"]',
          '[role="switch"]'
        ]);
        if (toolsSwitch) {
          const checked = await toolsSwitch.getAttribute("aria-checked").catch(() => null);
          if (checked === "true") {
            await toolsSwitch.click({ timeout: 3e3 });
            await delay(200);
          }
        }
        await page.keyboard.press("Escape").catch(() => void 0);
        await delay(150);
      }
    } catch {
      await page.keyboard.press("Escape").catch(() => void 0);
    }
  }
  async setQwenReasoningMode(page, enabled) {
    const targetMode = enabled ? "Thinking" : "Fast";
    const labelLocator = await firstVisible(page, [
      ".qwen-thinking-selector .qwen-chat-v2-dropdown-menu-select-label",
      ".qwen-thinking-selector .qwen-chat-v2-dropdown-menu-select"
    ]);
    if (!labelLocator) return false;
    const currentText = (await labelLocator.innerText().catch(() => "")).trim();
    if (new RegExp("^" + targetMode + "$", "iu").test(currentText)) return true;
    await labelLocator.click({ timeout: 5e3 }).catch(() => void 0);
    await delay(250);
    const items = page.locator('div.qwen-chat-v2-dropdown-menu-popup[role="menu"] div[role="menuitem"].qwen-chat-v2-dropdown-menu-item');
    const count = await items.count().catch(() => 0);
    let clicked = false;
    for (let index = 0; index < count; index += 1) {
      const item = items.nth(index);
      const itemLabel = await item.locator("span.qwen-chat-v2-dropdown-menu-item-label").innerText().catch(() => "") || await item.innerText().catch(() => "");
      if (new RegExp(\`\\\\b\${targetMode}\\\\b\`, "iu").test(itemLabel.trim())) {
        await item.click({ timeout: 5e3 }).catch(() => void 0);
        await delay(250);
        clicked = true;
        break;
      }
    }
    await page.keyboard.press("Escape").catch(() => void 0);
    if (!clicked) return false;
    const afterText = (await labelLocator.innerText().catch(() => "")).trim();
    return new RegExp(targetMode, "iu").test(afterText);
  }
  async ensurePreferredModel(page) {
    if (this.provider === "qwen") {
      await this.ensureQwenModelAndToolsDisabled(page);
      return;
    }
    const picker = this.selectors.modelPicker;`
);
main = replace(
  main,
  '  async setReasoning(enabled) {\n    if (this.provider !== "chatgpt") return false;',
  `  async setReasoning(enabled) {
    if (this.provider === "qwen") {
      const page2 = this.page;
      if (!page2 || page2.isClosed()) return false;
      return this.setQwenReasoningMode(page2, enabled);
    }
    if (this.provider !== "chatgpt") return false;`
);
main = replace(
  main,
  'const ALL_AI_PROVIDERS$1 = ["chatgpt", "kimi", "deepseek", "gemini"];',
  'const ALL_AI_PROVIDERS$1 = ["chatgpt", "qwen", "deepseek", "kimi", "gemini"];'
);
main = replace(
  main,
  'const allowedAiProviders = Array.isArray(rawAllowedAiProviders) ? ALL_AI_PROVIDERS$1.filter((provider) => rawAllowedAiProviders.includes(provider)) : [...ALL_AI_PROVIDERS$1];',
  'const allowedAiProviders = Array.isArray(rawAllowedAiProviders) ? ALL_AI_PROVIDERS$1.filter((provider) => rawAllowedAiProviders.includes(provider)) : [aiProvider];'
);
main = replace(
  main,
  `                aiProvider: job.aiProvider === 'kimi' || job.aiProvider === 'deepseek' || job.aiProvider === 'gemini'`,
  `                aiProvider: job.aiProvider === 'qwen' || job.aiProvider === 'kimi' || job.aiProvider === 'deepseek' || job.aiProvider === 'gemini'`
);
main = replace(
  main,
  '  async getAiProvider() {\n    const provider = (await this.settingsStore.read(EMPTY_SETTINGS)).aiProvider;\n    return provider === "kimi" || provider === "deepseek" || provider === "gemini" ? provider : "chatgpt";\n  }\n  async setAiProvider(provider) {\n    if (provider !== "chatgpt" && provider !== "kimi" && provider !== "deepseek" && provider !== "gemini") {',
  '  async getAiProvider() {\n    const provider = (await this.settingsStore.read(EMPTY_SETTINGS)).aiProvider;\n    return provider === "qwen" || provider === "kimi" || provider === "deepseek" || provider === "gemini" ? provider : "chatgpt";\n  }\n  async setAiProvider(provider) {\n    if (provider !== "chatgpt" && provider !== "qwen" && provider !== "kimi" && provider !== "deepseek" && provider !== "gemini") {'
);
main = replace(
  main,
  'const KIMI_RESPONSE_TIMEOUT_MS = 15 * 6e4;',
  'const KIMI_RESPONSE_TIMEOUT_MS = 15 * 6e4;\nconst QWEN_RESPONSE_TIMEOUT_MS = 12 * 6e4;'
);
main = replace(
  main,
  'function normalizeAiProvider(provider) {\n  return provider === "kimi" || provider === "deepseek" || provider === "gemini" ? provider : "chatgpt";\n}\nconst ALL_AI_PROVIDERS = ["chatgpt", "kimi", "deepseek", "gemini"];\nfunction normalizeAllowedAiProviders(value, preferred) {\n  const requested = Array.isArray(value) ? value.filter((provider) => ALL_AI_PROVIDERS.includes(provider)) : ALL_AI_PROVIDERS;\n  const unique = ALL_AI_PROVIDERS.filter((provider) => requested.includes(provider));\n  return unique.length ? unique : preferred ? [preferred] : [...ALL_AI_PROVIDERS];\n}\nfunction aiProviderLabel(provider) {\n  if (provider === "kimi") return "Kimi AI";\n  if (provider === "deepseek") return "DeepSeek AI";\n  if (provider === "gemini") return "Gemini AI";\n  return "ChatGPT";\n}\nconst PRIMARY_FAILOVER_MODES = {\n  chatgpt: "primary-chatgpt",\n  kimi: "kimi-primary",\n  deepseek: "deepseek-primary",\n  gemini: "gemini-primary"\n};',
  `function normalizeAiProvider(provider) {
  return provider === "qwen" || provider === "kimi" || provider === "deepseek" || provider === "gemini" ? provider : "chatgpt";
}
const ALL_AI_PROVIDERS = ["chatgpt", "qwen", "deepseek", "kimi", "gemini"];
function normalizeAllowedAiProviders(value, preferred) {
  const requested = Array.isArray(value) ? value.filter((provider) => ALL_AI_PROVIDERS.includes(provider)) : ALL_AI_PROVIDERS;
  const unique = ALL_AI_PROVIDERS.filter((provider) => requested.includes(provider));
  return unique.length ? unique : preferred ? [preferred] : [...ALL_AI_PROVIDERS];
}
function aiProviderLabel(provider) {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Gemini AI";
  return "ChatGPT";
}
const PRIMARY_FAILOVER_MODES = {
  chatgpt: "primary-chatgpt",
  qwen: "qwen-primary",
  kimi: "kimi-primary",
  deepseek: "deepseek-primary",
  gemini: "gemini-primary"
};`
);
main = replace(
  main,
  '  const validModes = [\n    "primary-chatgpt",\n    "kimi-rescue",',
  '  const validModes = [\n    "primary-chatgpt",\n    "qwen-primary",\n    "kimi-rescue",'
);
main = replace(
  main,
  'function providerUsageExhaustedNotice(provider, error) {\n  for (const item of errorChain(error)) {\n    if (item instanceof GeminiQuotaExceededError) return item.notice;\n  }\n  if (provider === "kimi" && errorMessage(error).toLocaleLowerCase("vi-VN").includes("kimi ai đã hết hạn mức sử dụng hiện tại")) {\n    return "Kimi AI đã hết hạn mức sử dụng hiện tại. Hãy thử lại sau khi Kimi cho phép.";\n  }\n  return void 0;\n}',
  `function providerUsageExhaustedNotice(provider, error) {
  for (const item of errorChain(error)) {
    if (item instanceof GeminiQuotaExceededError || item instanceof QwenQuotaExceededError) return item.notice;
  }
  if (provider === "kimi" && errorMessage(error).toLocaleLowerCase("vi-VN").includes("kimi ai đã hết hạn mức sử dụng hiện tại")) {
    return "Kimi AI đã hết hạn mức sử dụng hiện tại. Hãy thử lại sau khi Kimi cho phép.";
  }
  if (provider === "qwen" && errorMessage(error).toLocaleLowerCase("vi-VN").includes("qwen ai đã hết hạn mức sử dụng hiện tại")) {
    return errorMessage(error);
  }
  return void 0;
}
function rateLimitBackoffMsForError(error, attempts) {
  for (const item of errorChain(error)) {
    if (item instanceof QwenRateLimitError) {
      return Math.min(3e4, Math.max(item.retryAfterMs, 1e4 * Math.max(1, attempts)));
    }
  }
  const msg = errorMessage(error);
  if (/(?:HTTP\\s*429|tạm giới hạn tần suất|tạm giới hạn tốc độ|too many requests|too frequent)/iu.test(msg)) {
    return Math.min(3e4, 1e4 * Math.max(1, attempts));
  }
  return void 0;
}`
);
main = replace(
  main,
  'function responseTimeoutForProvider(job) {\n  if (job.aiProvider === "kimi") {\n    return Math.max(job.settings.responseTimeoutMs, KIMI_RESPONSE_TIMEOUT_MS);\n  }',
  'function responseTimeoutForProvider(job) {\n  if (job.aiProvider === "qwen") {\n    return Math.max(job.settings.responseTimeoutMs, QWEN_RESPONSE_TIMEOUT_MS);\n  }\n  if (job.aiProvider === "kimi") {\n    return Math.max(job.settings.responseTimeoutMs, KIMI_RESPONSE_TIMEOUT_MS);\n  }'
);
main = replace(
  main,
  '      let accountRotatedTo;\n      try {',
  '      let accountRotatedTo;\n      let lastAttemptError;\n      try {'
);
main = replace(
  main,
  '      } catch (error) {\n        if (this.shouldStop(job, signal) || isAbortError(error)) return false;\n        adapterErrorOccurred = true;',
  '      } catch (error) {\n        if (this.shouldStop(job, signal) || isAbortError(error)) return false;\n        lastAttemptError = error;\n        adapterErrorOccurred = true;'
);
main = replace(
  main,
  '      if (job.executionMode !== "api" && (adapterErrorOccurred || pageRecoveryRequested)) {',
  '      const rateLimitCooldownMs = rateLimitBackoffMsForError(lastAttemptError, segment.attempts);\n      if (!rateLimitCooldownMs && job.executionMode !== "api" && (adapterErrorOccurred || pageRecoveryRequested)) {'
);
main = replace(
  main,
  '      this.logActivity(job, `Chờ ngắn trước khi thử lại đoạn ${segment.index + 1}.`, "warning", segment);\n      await this.checkpoint(job);\n      if (this.shouldStop(job, signal)) return false;\n      this.emit(job.id, "segment-retry", {\n        segment: publicSegment(segment),\n        nextAttempt: segment.attempts + 1,\n        maximumAttempts\n      });\n      await this.waitBeforeRetry(segment.attempts, signal);',
  '      this.logActivity(job, rateLimitCooldownMs ? `Chờ ${Math.round(rateLimitCooldownMs / 1e3)}s hạ nhiệt theo chu kỳ chống giới hạn RPM trước khi thử lại đoạn ${segment.index + 1}.` : `Chờ ngắn trước khi thử lại đoạn ${segment.index + 1}.`, "warning", segment);\n      await this.checkpoint(job);\n      if (this.shouldStop(job, signal)) return false;\n      this.emit(job.id, "segment-retry", {\n        segment: publicSegment(segment),\n        nextAttempt: segment.attempts + 1,\n        maximumAttempts\n      });\n      await this.waitBeforeRetry(segment.attempts, signal, lastAttemptError);'
);
main = replace(
  main,
  '    const preferredTargets = {\n      chatgpt: ["kimi", "deepseek", "gemini"],\n      kimi: ["chatgpt", "deepseek", "gemini"],\n      deepseek: ["chatgpt", "kimi", "gemini"],\n      gemini: ["chatgpt", "kimi", "deepseek"]\n    };',
  `    const preferredTargets = {
      chatgpt: ["qwen", "deepseek", "kimi", "gemini"],
      qwen: ["deepseek", "kimi", "gemini", "chatgpt"],
      deepseek: ["kimi", "gemini", "chatgpt", "qwen"],
      kimi: ["gemini", "chatgpt", "qwen", "deepseek"],
      gemini: ["chatgpt", "qwen", "deepseek", "kimi"]
    };`
);
main = replace(
  main,
  '  async waitBeforeRetry(attempts, signal) {\n    await new Promise((resolve, reject) => {\n      const onAbort = () => {\n        clearTimeout(timeout);\n        reject(signal.reason ?? new DOMException("Đã hủy tác vụ.", "AbortError"));\n      };\n      const timeout = setTimeout(() => {\n        signal.removeEventListener("abort", onAbort);\n        resolve();\n      }, Math.min(3e3, 500 * 2 ** (attempts - 1)));\n      signal.addEventListener("abort", onAbort, { once: true });\n    });\n  }',
  `  async waitBeforeRetry(attempts, signal, error) {
    const delayMs = rateLimitBackoffMsForError(error, attempts) ?? Math.min(3e3, 500 * 2 ** (attempts - 1));
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timeout);
        reject(signal.reason ?? new DOMException("Đã hủy tác vụ.", "AbortError"));
      };
      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }`
);
main = replace(
  main,
  '  const kimiAdapter = new ChatGptWebAdapter({\n    provider: "kimi",',
  `  const qwenAdapter = new ChatGptWebAdapter({
    provider: "qwen",
    profileDirectory: path.join(dataDirectory, "qwen-browser-profile"),
    baseUrl: process.env.QWEN_BASE_URL?.trim() || "https://chat.qwen.ai/",
    headless: false,
    executablePath: process.env.QWEN_BROWSER_EXECUTABLE?.trim() || process.env.CHATGPT_BROWSER_EXECUTABLE?.trim() || void 0
  });
  const kimiAdapter = new ChatGptWebAdapter({
    provider: "kimi",`
);
main = replace(
  main,
  '  chatGpt = new AiProviderManager({\n    initialProvider: await persistence.getAiProvider(),\n    chatgpt: chatGptAdapter,',
  '  chatGpt = new AiProviderManager({\n    initialProvider: await persistence.getAiProvider(),\n    chatgpt: chatGptAdapter,\n    qwen: qwenAdapter,'
);
main = replace(
  main,
  '  for (const [provider, label] of [\n    ["chatgpt", "Tài khoản 1"],\n    ["kimi", "Tài khoản 1"],',
  '  for (const [provider, label] of [\n    ["chatgpt", "Tài khoản 1"],\n    ["qwen", "Tài khoản 1"],\n    ["kimi", "Tài khoản 1"],'
);

main='const pipelineV3 = (await import("./translation-v3.cjs")).default;\n'+main;try{parse(main);}catch(err){const ls=main.split('\n');const ln=err.loc?.line||1;console.error('MAIN PARSE ERR LINE '+ln+':'+err.loc?.column);console.error(ls.slice(Math.max(0,ln-5),ln+5).map((x,i)=>(Math.max(1,ln-4)+i)+': '+x).join('\n'));throw err;}await fs.writeFile(mainFile,main);

// Patch preload
const preloadFile = path.join(stage, 'out/preload/index.cjs');
let preload = await fs.readFile(preloadFile, 'utf8');
preload = replace(
  preload,
  'geminiApiTestKey: "story-tool:gemini-api:test-key",',
  'geminiApiTestKey: "story-tool:gemini-api:test-key",\n  deepseekApiGetConfig: "story-tool:deepseek-api:get-config",\n  deepseekApiSetConfig: "story-tool:deepseek-api:set-config",\n  deepseekApiTestKey: "story-tool:deepseek-api:test-key",\n  deepseekApiCheckBalance: "story-tool:deepseek-api:check-balance",'
);
preload = replace(
  preload,
  'testGeminiApiKey: (request) => electron.ipcRenderer.invoke(IPC_CHANNELS.geminiApiTestKey, request),',
  'testGeminiApiKey: (request) => electron.ipcRenderer.invoke(IPC_CHANNELS.geminiApiTestKey, request),\n  getDeepSeekApiConfig: () => electron.ipcRenderer.invoke(IPC_CHANNELS.deepseekApiGetConfig),\n  configureDeepSeekApi: (request) => electron.ipcRenderer.invoke(IPC_CHANNELS.deepseekApiSetConfig, request),\n  testDeepSeekApiKey: (request) => electron.ipcRenderer.invoke(IPC_CHANNELS.deepseekApiTestKey, request),\n  checkDeepSeekBalance: (request) => electron.ipcRenderer.invoke(IPC_CHANNELS.deepseekApiCheckBalance, request),'
);
await fs.writeFile(preloadFile, preload);

// Patch renderer
const list=asar.listPackage(baseline),rendererKey=list.find(n=>/out[\\/]renderer[\\/]assets[\\/]index-[^\\/]+\.js$/u.test(n)).replace(/^[\\/]/u,''),rendererFile=path.join(stage,rendererKey);let renderer=await fs.readFile(rendererFile,'utf8');
renderer=replace(renderer,'const [geminiBatchChapters, setGeminiBatchChapters] = reactExports.useState(2);','const [geminiBatchChapters, setGeminiBatchChapters] = reactExports.useState(0);\n  const v3SourceRefs = reactExports.useRef({ source: "", chapters: [] });');
renderer=replace(renderer,'setGeminiBatchChapters(cfg.batchChaptersCount);','setGeminiBatchChapters(0);');
renderer=replace(renderer,'Đã cấu hình gộp ${count} chương / 1 lần gọi API.','Đã cấu hình gộp ${count} chương / 1 lần dịch.');
renderer=replace(renderer,'const result = await getStoryTool().startTranslation({','const result = await getStoryTool().startTranslation({\n        batchChaptersCount: 0,\n        sourceChapters: v3SourceRefs.current.source === sourceText ? v3SourceRefs.current.chapters : [],');
renderer=replace(renderer,'customPrompt: promptMode === "custom" && customPrompt.trim().length > 0 ? customPrompt.trim() : void 0,','customPrompt: customPrompt.trim().length > 0 ? customPrompt.trim().slice(0, 8000) : void 0,');
renderer=replace(renderer,'onChange: (event) => onCustomPromptChange(event.target.value),','onChange: (event) => onCustomPromptChange(event.target.value.slice(0, 8000)), maxLength: 8000,');
renderer=replace(renderer,'setSource(fetched.combinedSource);','v3SourceRefs.current = { source: fetched.combinedSource, chapters: fetched.chapters.map((c,i) => {const headers = [...fetched.combinedSource.matchAll(/(?:^|\\n)Chương\\s+(\\d+)/gu)];const number=Number(headers[i]?.[1] ?? i+1);return {id:"CH"+number,number,title:c.title,text:"",urls:c.sourceUrls};}) };\n      setSource(fetched.combinedSource);');

// 1. Title fixed to "Tài khoản" in all states
renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs("strong", { children: [\n                "Tài khoản ",\n                providerLabel\n              ] }),',
  '/* @__PURE__ */ jsxRuntimeExports.jsx("strong", { children: "Tài khoản" }),'
);

renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-panel__count", children: [\n                providerAccounts.length,\n                " tài khoản"\n              ] }),',
  '/* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-panel__count", children: [\n                executionMode === "api" ? (apiAccountTab === "deepseek" ? deepseekApiKeys.length : geminiApiKeys.length) : providerAccounts.length,\n                executionMode === "api" ? " key" : " tài khoản"\n              ] }),'
);

// 2. Account Header: Add toggle button in head
renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-panel__hint", children: "Xoay vòng theo thứ tự, không quay lại tài khoản đã lỗi" })',
  `/* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-panel__hint", children: executionMode === "api" ? (apiAccountTab === "deepseek" ? "API DeepSeek V3 - Hiển thị số dư theo thời gian thực" : "Xoay vòng theo thứ tự key Gemini") : "Xoay vòng theo thứ tự, không quay lại tài khoản đã lỗi" }),
              /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                "data-api-mode-switch": "true",
                className: \`button button--tiny \${executionMode === "api" ? "button--primary" : "button--secondary"}\`,
                style: { marginLeft: "auto", fontSize: "11px", padding: "3px 10px", borderRadius: "12px" },
                onClick: () => void toggleExecutionMode(),
                type: "button",
                title: "Chuyển giữa chế độ AI Web và Khóa API",
                children: executionMode === "api" ? "⚡ Khóa API" : "🌐 AI Web"
              })`
);

// 3. Toolbar: Add DeepSeek V3 in Model dropdown
renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsx("option", { value: "gemini-2.5-flash", children: "Gemini 2.5 Flash (Bản chất lượng cao - 20 lượt/ngày)" })',
  '/* @__PURE__ */ jsxRuntimeExports.jsx("option", { value: "gemini-2.5-flash", children: "Gemini 2.5 Flash (Bản chất lượng cao - 20 lượt/ngày)" }),\n                  /* @__PURE__ */ jsxRuntimeExports.jsx("option", { value: "deepseek-chat", children: "DeepSeek V3 (Khuyên dùng - Rẻ nhất)" })'
);

// 4. Toolbar: Remove manual Gộp dropdown completely
const batchAnchor = `/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "api-select-group", children: [
            /* @__PURE__ */ jsxRuntimeExports.jsx("label", { htmlFor: "api-batch-select", children: "Gộp:" }),
            /* @__PURE__ */ jsxRuntimeExports.jsxs(
              "select",
              {
                id: "api-batch-select",
                className: "api-dropdown",
                value: geminiBatchChapters,
                onChange: (e) => void handleBatchChaptersChange(Number(e.target.value)),
                children: [
                  /* @__PURE__ */ jsxRuntimeExports.jsx("option", { value: 2, children: "2 chương / lần" }),
                  /* @__PURE__ */ jsxRuntimeExports.jsx("option", { value: 1, children: "1 chương / lần" }),
                  /* @__PURE__ */ jsxRuntimeExports.jsx("option", { value: 3, children: "3 chương / lần" })
                ]
              }
            )
          ] }),`;
renderer = replace(renderer, batchAnchor, '');

// 5. Toolbar: Key manage button shows count for active model
renderer = replace(
  renderer,
  'geminiApiKeys.length,\n                    " Key"',
  '(geminiApiModel === "deepseek-chat" ? deepseekApiKeys.length : geminiApiKeys.length),\n                    " Key"'
);

// 6. State: Add deepseekApiKeys and deepseekBalances state
renderer = replace(
  renderer,
  'const [isApiKeyPanelOpen, setIsApiKeyPanelOpen] = reactExports.useState(false);',
  `const [isApiKeyPanelOpen, setIsApiKeyPanelOpen] = reactExports.useState(false);
  const [deepseekApiKeys, setDeepseekApiKeys] = reactExports.useState([]);
  const [deepseekBalances, setDeepseekBalances] = reactExports.useState({});
  const [apiAccountTab, setApiAccountTab] = reactExports.useState("deepseek");
  const [newDeepseekKeyInput, setNewDeepseekKeyInput] = reactExports.useState("");`
);

// 7. Account Panel: Tab switching between Gemini Key and DeepSeek Key when executionMode === "api"
renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "account-panel__bots", children: ALL_AI_PROVIDERS.map((provider) => /* @__PURE__ */ jsxRuntimeExports.jsxs(',
  `/* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "account-panel__bots", "data-api-bot-tabs": "true", children: executionMode === "api" ? [
              /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                "aria-current": apiAccountTab === "gemini",
                className: apiAccountTab === "gemini" ? "is-current" : "",
                onClick: () => setApiAccountTab("gemini"),
                type: "button",
                children: [
                  "Gemini Key",
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("b", { children: [geminiApiKeys.length] })
                ]
              }, "gemini-key-tab"),
              /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                "aria-current": apiAccountTab === "deepseek",
                className: apiAccountTab === "deepseek" ? "is-current" : "",
                onClick: () => setApiAccountTab("deepseek"),
                type: "button",
                children: [
                  "DeepSeek Key",
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("b", { children: [deepseekApiKeys.length] })
                ]
              }, "deepseek-key-tab")
            ] : ALL_AI_PROVIDERS.map((provider) => /* @__PURE__ */ jsxRuntimeExports.jsxs(`
);

// 8. DeepSeek Balance fetch & Key actions on mount
renderer = replace(
  renderer,
  'if (api.getGeminiApiConfig) {',
  `if (api.getDeepSeekApiConfig) {
      void api.getDeepSeekApiConfig().then(async (cfg) => {
        if (cfg?.apiKeys && cfg.apiKeys.length > 0) {
          setDeepseekApiKeys(cfg.apiKeys);
          for (const k of cfg.apiKeys) {
            if (api.checkDeepSeekBalance) {
              api.checkDeepSeekBalance({ apiKey: k }).then((bal) => {
                if (bal) setDeepseekBalances((prev) => ({ ...prev, [k]: bal }));
              }).catch(() => void 0);
            }
          }
        }
      }).catch(() => void 0);
    }
    if (api.getGeminiApiConfig) {`
);

// 9. DeepSeek helper functions: refresh balance, remove key, add key
renderer = replace(
  renderer,
  'const testSingleKey = async (key) => {',
  `const refreshDeepSeekBalance = async (key) => {
    if (!key || !hasStoryTool()) return;
    const api = getStoryTool();
    if (api.checkDeepSeekBalance) {
      setAppNotice("Đang kiểm tra số dư DeepSeek...");
      const bal = await api.checkDeepSeekBalance({ apiKey: key }).catch(() => "0.00 USD");
      setDeepseekBalances((prev) => ({ ...prev, [key]: bal }));
      setAppNotice(\`Số dư DeepSeek: \${bal}\`);
    }
  };
  const removeDeepSeekKey = async (keyToRemove) => {
    const updated = deepseekApiKeys.filter((k) => k !== keyToRemove);
    setDeepseekApiKeys(updated);
    if (hasStoryTool() && getStoryTool().configureDeepSeekApi) {
      await getStoryTool().configureDeepSeekApi({ apiKeys: updated }).catch(() => void 0);
    }
    setAppNotice(\`Đã xoá 1 DeepSeek API key. Còn lại \${updated.length} key.\`);
  };
  const handleAddNewDeepSeekKeys = async () => {
    const parsed = newDeepseekKeyInput.split(/[\\r\\n,;]+/g).map((k) => k.trim()).filter((k) => k.length > 5);
    if (parsed.length === 0) {
      setAppNotice("Vui lòng nhập ít nhất 1 DeepSeek API key hợp lệ.");
      return;
    }
    const combined = Array.from(new Set([...deepseekApiKeys, ...parsed]));
    setDeepseekApiKeys(combined);
    setNewDeepseekKeyInput("");
    if (hasStoryTool() && getStoryTool().configureDeepSeekApi) {
      await getStoryTool().configureDeepSeekApi({ apiKeys: combined }).catch(() => void 0);
    }
    for (const k of parsed) {
      void refreshDeepSeekBalance(k);
    }
    setAppNotice(\`Đã thêm \${parsed.length} DeepSeek API key mới.\`);
  };
  const testSingleKey = async (key) => {`
);

// 10. StartTranslation provider routing for DeepSeek API
renderer = replace(
  renderer,
  '...aiProvider === "chatgpt" ? {} : { aiProvider },',
  'aiProvider: executionMode === "api" ? (geminiApiModel === "deepseek-chat" ? "deepseek" : "gemini") : aiProvider,'
);

renderer = replace(
  renderer,
  'allowedAiProviders: [...allowedAiProviders],',
  'allowedAiProviders: executionMode === "api" ? (geminiApiModel === "deepseek-chat" ? ["deepseek"] : ["gemini"]) : [...allowedAiProviders],'
);

// Model change handler: route deepseek-chat to DeepSeek config, Gemini models to Gemini config
renderer = replace(
  renderer,
  'const handleModelChange = async (newModel) => {\n    setGeminiApiModel(newModel);\n    if (hasStoryTool() && getStoryTool().configureGeminiApi) {\n      await getStoryTool().configureGeminiApi({ model: newModel }).catch(() => void 0);\n    }\n    setAppNotice(`Đã chọn model: ${newModel}`);\n  };',
  'const handleModelChange = async (newModel) => {\n    setGeminiApiModel(newModel);\n    if (newModel === "deepseek-chat") {\n      if (hasStoryTool() && getStoryTool().configureDeepSeekApi) {\n        await getStoryTool().configureDeepSeekApi({ model: newModel }).catch(() => void 0);\n      }\n    } else {\n      if (hasStoryTool() && getStoryTool().configureGeminiApi) {\n        await getStoryTool().configureGeminiApi({ model: newModel }).catch(() => void 0);\n      }\n    }\n    setAppNotice(`Đã chọn model: ${newModel}`);\n  };'
);

// 11. Account Panel Rows when executionMode === "api"
renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__rows", children: [',
  `/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__rows", "data-api-rows-switch": "true", children: [
              executionMode === "api" && apiAccountTab === "deepseek" ? (
                deepseekApiKeys.length === 0 ? /* @__PURE__ */ jsxRuntimeExports.jsx("p", { className: "account-panel__empty", children: "Chưa có DeepSeek API key nào. Vui lòng nhập key ở bên dưới." }) : deepseekApiKeys.map((key) => {
                  const masked = key.length > 12 ? \`\${key.slice(0, 8)}...\${key.slice(-5)}\` : key;
                  const bal = deepseekBalances[key] || "Đang đọc số dư...";
                  return /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-row is-active", children: [
                    /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-row__radio is-on", "aria-hidden": "true" }),
                    /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-row__who", children: [
                      /* @__PURE__ */ jsxRuntimeExports.jsx("b", { children: masked }),
                      /* @__PURE__ */ jsxRuntimeExports.jsx("span", { children: "DeepSeek V3 (deepseek-chat) · Trả phí qua token" })
                    ] }),
                    /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-tag account-tag--success", style: { fontWeight: 600 }, children: bal }),
                    /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-row__actions", children: [
                      /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                        "aria-label": \`Kiểm tra số dư \${masked}\`,
                        className: "button button--ghost",
                        onClick: () => void refreshDeepSeekBalance(key),
                        type: "button",
                        title: "Kiểm tra kết nối & đọc số dư",
                        children: /* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "sparkles" })
                      }),
                      /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                        "aria-label": \`Xoá key \${masked}\`,
                        className: "button button--ghost",
                        onClick: () => void removeDeepSeekKey(key),
                        type: "button",
                        title: "Xóa key này",
                        children: /* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "trash" })
                      })
                    ] })
                  ] }, key);
                })
              ) : executionMode === "api" && apiAccountTab === "gemini" ? (
                geminiApiKeys.length === 0 ? /* @__PURE__ */ jsxRuntimeExports.jsx("p", { className: "account-panel__empty", children: "Chưa có Gemini API key nào. Vui lòng nhập key ở bên dưới." }) : geminiApiKeys.map((key, index) => {
                  const keyInfo = keyStatusMap[key];
                  const masked = key.length > 12 ? \`\${key.slice(0, 8)}...\${key.slice(-5)}\` : key;
                  const isReady = keyInfo?.status === "ready";
                  const isBlocked = keyInfo?.status === "blocked";
                  const isQuotaExceeded = keyInfo?.status === "quota_exceeded";
                  const statusTone = isReady ? "success" : isBlocked ? "danger" : isQuotaExceeded ? "warn" : "muted";
                  const statusLabel = isReady ? \`(\${keyInfo?.quota?.usedToday ?? 1}/\${keyInfo?.quota?.rpd || 500})\` : isBlocked ? "Key lỗi" : isQuotaExceeded ? "Hết quota" : "Chưa test";
                  return /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: \`account-row \${isReady ? "is-active" : ""}\`, children: [
                    /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: \`account-row__radio \${isReady ? "is-on" : ""}\`, "aria-hidden": "true" }),
                    /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-row__who", children: [
                      /* @__PURE__ */ jsxRuntimeExports.jsx("b", { children: masked }),
                      /* @__PURE__ */ jsxRuntimeExports.jsx("span", { children: keyInfo?.message || (index === 0 ? "Key mặc định" : "Key dự phòng xoay tua") })
                    ] }),
                    /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: \`account-tag account-tag--\${statusTone}\`, children: statusLabel }),
                    /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-row__actions", children: [
                      /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                        "aria-label": \`Kiểm tra key \${masked}\`,
                        className: "button button--ghost",
                        disabled: apiTesting,
                        onClick: () => void testSingleKey(key),
                        type: "button",
                        title: "Kiểm tra kết nối & hạn mức",
                        children: /* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "edit" })
                      }),
                      /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                        "aria-label": \`Xoá key \${masked}\`,
                        className: "button button--ghost",
                        onClick: () => void removeApiKey(key),
                        type: "button",
                        title: "Xóa key này",
                        children: /* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "trash" })
                      })
                    ] })
                  ] }, key);
                })
              ) : null,
              executionMode === "api" ? null :`
);

renderer = replace(
  renderer,
  'providerAccounts.map((account) => {',
  'executionMode === "api" ? null : providerAccounts.map((account) => {'
);

// 12. Account Panel Foot when executionMode === "api"
renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__foot", children: [',
  `/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__foot", "data-api-foot-switch": "true", children: [
              executionMode === "api" && apiAccountTab === "deepseek" ? [
                /* @__PURE__ */ jsxRuntimeExports.jsx("input", {
                  className: "api-key-panel__input",
                  style: { flex: "1 1 auto", minWidth: "180px", padding: "6px 10px", fontSize: "12px", background: "var(--input-bg, #222)", color: "var(--text, #eee)", border: "1px solid var(--border, #444)", borderRadius: "6px" },
                  placeholder: "Dán DeepSeek API key (sk-...)...",
                  value: newDeepseekKeyInput,
                  onChange: (e) => setNewDeepseekKeyInput(e.target.value)
                }, "deepseek-input"),
                /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                  className: "button button--primary button--tiny",
                  onClick: () => void handleAddNewDeepSeekKeys(),
                  type: "button",
                  children: [/* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "sparkles" }), " Thêm Key"]
                }, "deepseek-add-btn"),
                /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                  className: "button button--secondary button--tiny",
                  onClick: () => { for (const k of deepseekApiKeys) void refreshDeepSeekBalance(k); },
                  type: "button",
                  title: "Làm mới số dư tất cả key",
                  children: [/* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "wand" }), " Kiểm tra số dư"]
                }, "deepseek-check-btn")
              ] : executionMode === "api" && apiAccountTab === "gemini" ? [
                /* @__PURE__ */ jsxRuntimeExports.jsx("input", {
                  className: "api-key-panel__input",
                  style: { flex: "1 1 auto", minWidth: "180px", padding: "6px 10px", fontSize: "12px", background: "var(--input-bg, #222)", color: "var(--text, #eee)", border: "1px solid var(--border, #444)", borderRadius: "6px" },
                  placeholder: "Dán Gemini API key (AIzaSy...)...",
                  value: newKeyInput,
                  onChange: (e) => setNewKeyInput(e.target.value)
                }, "gemini-input"),
                /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                  className: "button button--primary button--tiny",
                  onClick: () => void handleAddNewKeys(),
                  type: "button",
                  children: [/* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "sparkles" }), " Thêm Key"]
                }, "gemini-add-btn"),
                /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                  className: "button button--secondary button--tiny",
                  disabled: apiTesting,
                  onClick: () => void testAllKeys(),
                  type: "button",
                  children: [/* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "edit" }), " Kiểm tra tất cả Key"]
                }, "gemini-test-all-btn")
              ] : null,
              executionMode === "api" ? null :`
);

renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs(\n                "button",\n                {\n                  className: "button button--secondary",\n                  disabled: accountsBusy || connection === "connecting",\n                  onClick: () => void connectAi(),',
  'executionMode === "api" ? null : /* @__PURE__ */ jsxRuntimeExports.jsxs(\n                "button",\n                {\n                  className: "button button--secondary",\n                  disabled: accountsBusy || connection === "connecting",\n                  onClick: () => void connectAi(),'
);

renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs(\n                "button",\n                {\n                  className: "button button--secondary",\n                  disabled: accountsBusy || translationState === "running" || translationState === "cancelling",\n                  onClick: () => void cleanupJunk(),',
  'executionMode === "api" ? null : /* @__PURE__ */ jsxRuntimeExports.jsxs(\n                "button",\n                {\n                  className: "button button--secondary",\n                  disabled: accountsBusy || translationState === "running" || translationState === "cancelling",\n                  onClick: () => void cleanupJunk(),'
);

// 13. Popover api-key-panel head, rows, foot for DeepSeek V3
renderer = replace(
  renderer,
  'const defaultModelLimit = geminiApiModel.includes("2.5-flash") && !geminiApiModel.includes("lite") ? 20 : 500;',
  `const isDeepSeekSelected = geminiApiModel === "deepseek-chat";
              if (isDeepSeekSelected) {
                return /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__head", "data-api-key-panel-deepseek": "true", children: [
                  /* @__PURE__ */ jsxRuntimeExports.jsx("strong", { children: "DeepSeek V3 API Key" }),
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-panel__count", children: [deepseekApiKeys.length, " key đã lưu"] }),
                  /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-panel__hint", children: deepseekApiKeys.length > 0 ? "Hiển thị số dư theo thời gian thực" : "Chưa lưu API key nào" })
                ] });
              }
              const defaultModelLimit = geminiApiModel.includes("2.5-flash") && !geminiApiModel.includes("lite") ? 20 : 500;`
);

renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "account-panel__rows api-key-panel__rows", children: geminiApiKeys.length === 0',
  `/* @__PURE__ */ jsxRuntimeExports.jsx("div", { className: "account-panel__rows api-key-panel__rows", children: geminiApiModel === "deepseek-chat" ? (
              deepseekApiKeys.length === 0 ? /* @__PURE__ */ jsxRuntimeExports.jsx("p", { className: "account-panel__empty", children: "Chưa có DeepSeek API key nào. Vui lòng nhập key ở bên dưới." }) : deepseekApiKeys.map((key) => {
                const masked = key.length > 12 ? \`\${key.slice(0, 8)}...\${key.slice(-5)}\` : key;
                const bal = deepseekBalances[key] || "Đang đọc số dư...";
                return /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-row is-active", children: [
                  /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-row__radio is-on", "aria-hidden": "true" }),
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-row__who", children: [
                    /* @__PURE__ */ jsxRuntimeExports.jsx("b", { children: masked }),
                    /* @__PURE__ */ jsxRuntimeExports.jsx("span", { children: "DeepSeek V3 (deepseek-chat) · Trả phí qua token" })
                  ] }),
                  /* @__PURE__ */ jsxRuntimeExports.jsx("span", { className: "account-tag account-tag--success", style: { fontWeight: 600 }, children: bal }),
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("span", { className: "account-row__actions", children: [
                    /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                      "aria-label": \`Kiểm tra số dư \${masked}\`,
                      className: "button button--ghost",
                      onClick: () => void refreshDeepSeekBalance(key),
                      type: "button",
                      title: "Kiểm tra kết nối & đọc số dư",
                      children: /* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "sparkles" })
                    }),
                    /* @__PURE__ */ jsxRuntimeExports.jsx("button", {
                      "aria-label": \`Xoá key \${masked}\`,
                      className: "button button--ghost",
                      onClick: () => void removeDeepSeekKey(key),
                      type: "button",
                      title: "Xóa key này",
                      children: /* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "trash" })
                    })
                  ] })
                ] }, key);
              })
            ) : geminiApiKeys.length === 0`
);

renderer = replace(
  renderer,
  '/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__foot api-key-panel__foot", children: [',
  `/* @__PURE__ */ jsxRuntimeExports.jsxs("div", { className: "account-panel__foot api-key-panel__foot", children: [
              geminiApiModel === "deepseek-chat" ? [
                /* @__PURE__ */ jsxRuntimeExports.jsx("textarea", {
                  className: "api-key-panel__input",
                  placeholder: "Dán thêm DeepSeek API key (sk-...)...",
                  rows: 2,
                  value: newDeepseekKeyInput,
                  onChange: (e) => setNewDeepseekKeyInput(e.target.value)
                }, "ds-key-input"),
                /* @__PURE__ */ jsxRuntimeExports.jsxs("div", { style: { display: "flex", gap: "8px", width: "100%" }, children: [
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                    className: "button button--primary button--tiny",
                    onClick: () => void handleAddNewDeepSeekKeys(),
                    type: "button",
                    children: [/* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "sparkles" }), " Thêm Key"]
                  }),
                  /* @__PURE__ */ jsxRuntimeExports.jsxs("button", {
                    className: "button button--secondary button--tiny",
                    onClick: () => { for (const k of deepseekApiKeys) void refreshDeepSeekBalance(k); },
                    type: "button",
                    children: [/* @__PURE__ */ jsxRuntimeExports.jsx(Icon, { name: "wand" }), " Kiểm tra số dư"]
                  })
                ] }, "ds-key-actions")
              ] : null,
              geminiApiModel === "deepseek-chat" ? null :`
);

// 15. QWEN AI WEB + 5-PROVIDER ORDER + DEFAULT CHECKBOX (RENDERER)
renderer = replace(
  renderer,
  `const AI_PROVIDER_OPTIONS = [\n  { value: "chatgpt", label: "ChatGPT", short: "ChatGPT" },\n  { value: "kimi", label: "Kimi AI", short: "Kimi" },\n  { value: "deepseek", label: "DeepSeek AI", short: "DeepSeek" },\n  { value: "gemini", label: "Gemini AI", short: "Gemini" }\n];`,
  `const AI_PROVIDER_OPTIONS = [\n  { value: "chatgpt", label: "ChatGPT", short: "ChatGPT" },\n  { value: "qwen", label: "Qwen AI", short: "Qwen" },\n  { value: "deepseek", label: "DeepSeek AI", short: "DeepSeek" },\n  { value: "kimi", label: "Kimi AI", short: "Kimi" },\n  { value: "gemini", label: "Gemini AI", short: "Gemini" }\n];`
);
renderer = replace(
  renderer,
  `function aiProviderLabel(provider) {\n  if (provider === "kimi") return "Kimi AI";\n  if (provider === "deepseek") return "DeepSeek AI";\n  if (provider === "gemini") return "Gemini AI";\n  return "ChatGPT";\n}\nconst ALL_AI_PROVIDERS = ["chatgpt", "kimi", "deepseek", "gemini"];`,
  `function aiProviderLabel(provider) {\n  if (provider === "qwen") return "Qwen AI";\n  if (provider === "kimi") return "Kimi AI";\n  if (provider === "deepseek") return "DeepSeek AI";\n  if (provider === "gemini") return "Gemini AI";\n  return "ChatGPT";\n}\nconst ALL_AI_PROVIDERS = ["chatgpt", "qwen", "deepseek", "kimi", "gemini"];`
);
renderer = replace(
  renderer,
  'const [allowedAiProviders, setAllowedAiProviders] = reactExports.useState([...ALL_AI_PROVIDERS]);',
  'const [allowedAiProviders, setAllowedAiProviders] = reactExports.useState(["chatgpt"]);'
);
renderer = replace(
  renderer,
  '    if (isAiProvider(job.aiProvider)) setAiProvider(job.aiProvider);\n    if (job.allowedAiProviders?.length) setAllowedAiProviders([...job.allowedAiProviders]);',
  '    if (isAiProvider(job.aiProvider)) setAiProvider(job.aiProvider);\n    if (job.allowedAiProviders?.length) setAllowedAiProviders([...job.allowedAiProviders]);\n    else if (job.status === "paused") setAllowedAiProviders([...ALL_AI_PROVIDERS]);'
);
renderer = replace(
  renderer,
  'allowedAiProviders: executionMode === "api" ? (geminiApiModel === "deepseek-chat" ? ["deepseek"] : ["gemini"]) : [...allowedAiProviders],',
  'allowedAiProviders: executionMode === "api" ? (geminiApiModel === "deepseek-chat" ? ["deepseek"] : ["gemini"]) : (allowedAiProviders.includes(aiProvider) ? [...allowedAiProviders] : (setAllowedAiProviders([aiProvider]), [aiProvider])),'
);
renderer = replace(
  renderer,
  'responseTimeoutMs: aiProvider === "deepseek" ? 12e5 : aiProvider === "kimi" ? 6e5 : aiProvider === "gemini" ? 12e5 : 48e4',
  'responseTimeoutMs: aiProvider === "deepseek" ? 12e5 : aiProvider === "qwen" ? 72e4 : aiProvider === "kimi" ? 6e5 : aiProvider === "gemini" ? 12e5 : 48e4'
);

try{parse(renderer);}catch(err){const ls=renderer.split('\n');const ln=err.loc?.line||1;console.error('RENDERER PARSE ERR LINE '+ln+':'+err.loc?.column);console.error(ls.slice(Math.max(0,ln-5),ln+5).map((x,i)=>(Math.max(1,ln-4)+i)+': '+x).join('\n'));throw err;}await fs.writeFile(rendererFile,renderer);
const cssKey=list.find(n=>/out[\\/]renderer[\\/]assets[\\/].*\.css$/u.test(n)).replace(/^[\\/]/u,''),cssFile=path.join(stage,cssKey);let css=await fs.readFile(cssFile,'utf8');
css=replace(css,'.chapter-numbering-control__field input {\n  width: 78px;','.chapter-numbering-control__field input {\n  width: 100px;');
await fs.writeFile(cssFile,css);
await fs.cp('resources/huli-browser-helper',path.join(stage,'resources/huli-browser-helper'),{recursive:true});
const output=path.join(root,'app-v3.asar');await asar.createPackageWithOptions(stage,output,{unpack:'**/node_modules/playwright-core/**/*'});
const changed=[],added=[];for(const file of asar.listPackage(output)){const key=file.replace(/^[\\/]/u,''),stat=asar.statFile(output,key);if(stat.files||stat.link)continue;if(!list.includes(file))added.push(file);else if(!asar.extractFile(baseline,key).equals(asar.extractFile(output,key)))changed.push(file);}
const allow=[/out[\\/]main[\\/](?:index\.js|story-source-step1\.cjs)$/u,/out[\\/]preload[\\/]index\.cjs$/u,/out[\\/]renderer[\\/]assets[\\/](?:index-[^\\/]+\.js|.*\.css)$/u,/resources[\\/]huli-browser-helper[\\/]/u];
if(changed.some(p=>!allow.some(re=>re.test(p)))||added.some(p=>! /out[\\/]main[\\/]translation-v3\.cjs$/u.test(p)&&!/resources[\\/]huli-browser-helper[\\/]/u.test(p)))throw Error('Unexpected package changes: '+JSON.stringify({changed,added}));
const report={builtAt:new Date().toISOString(),baselineHash:info.archiveHash,archiveHash:hash(await fs.readFile(output)),changed,added,apiUiAndAdaptersPreserved:true,legacyJobsRemainLegacy:true};await fs.writeFile(path.join(root,'package-report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
