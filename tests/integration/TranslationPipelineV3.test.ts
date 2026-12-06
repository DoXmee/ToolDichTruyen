import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { TranslationJobRunner } from '../../src/main/translation/TranslationJobRunner';
import { installTranslationPipelineV3 } from '../../src/main/translation/TranslationPipelineV3';
import {
  ChatGptFreshChatRecoveryError,
  ChatGptSafetyRefusalError,
  ChatGptConversationVerificationError,
  ChatGptMessageTooLongError,
  ChatGptUsageLimitError,
} from '../../src/main/chatgpt/ChatGptWebAdapter';
import { AiAccountRotatedError } from '../../src/main/ai/AiProviderManager';

describe('installed-runner-compatible two-turn workflow (Turn 1: Scout & Turn 2: Translation)', () => {
  beforeAll(() => {
    process.env.SKIP_DIGEST_IN_TEST = 'true';
  });

  afterAll(() => {
    delete process.env.SKIP_DIGEST_IN_TEST;
  });
  it('scouts characters, cuts garbage, translates with locked names, and strips brackets', async () => {
    const values = new Map<string, any>(), calls: string[] = [];
    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          calls.push('scout');
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [{ text: 'Đọc truyện tại website abc', reason: 'quảng cáo' }],
            newCharacters: [{ source: '柳如煙', vi: 'Liễu Như Yên', gender: 'female', role: 'nhân vật chính' }],
            relations: [],
          });
        }
        calls.push('translation');
        expect(prompt).toContain('⟦Liễu Như Yên⟧');
        expect(prompt).not.toContain('Đọc truyện tại website abc');
        expect(prompt).not.toContain('<THUC_THE_MOI>');
        return `<BAN_DICH id="V3-CH1-CH2">\nChương 1\n⟦Liễu Như Yên⟧ đi đến chợ. ⟦Liễu Như Yên⟧ nói chuyện.\n\nChương 2\n⟦Liễu Như Yên⟧ đi đến chợ.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) {
          values.set(j.id, structuredClone(j));
        },
        async loadJob(id: string) {
          return values.get(id) || null;
        },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n柳如煙走來。柳如煙說話。\nĐọc truyện tại website abc\nChương 2\n柳如煙走來。',
      promptMode: 'ancient',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 2,
      settings: { maxRetries: 1 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(j.segments).toHaveLength(1);
    expect(j.pipelineV3.bootstrapDone).toBe(true);
    expect(j.translatedText).toContain('Liễu Như Yên');
    expect(j.translatedText).not.toMatch(/[⟦⟧]/u);
    expect(j.translatedText).not.toContain('Đọc truyện tại website abc');
    expect(calls).toEqual(['scout', 'translation']);
  });

  it('falls back gracefully if Turn 1 scout JSON fails repeatedly and completes translation', async () => {
    const values = new Map<string, any>(), calls: string[] = [];
    let scoutFailures = 0;
    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          calls.push('scout');
          scoutFailures++;
          // Simulate AI returning non-JSON story text
          return 'Đây là bản dịch tiếng Việt ngẫu nhiên không có JSON.';
        }
        calls.push('translation');
        return `<BAN_DICH id="V3-CH1-CH2">\nChương 1\nBản dịch chương 1.\n\nChương 2\nBản dịch chương 2.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) {
          values.set(j.id, structuredClone(j));
        },
        async loadJob(id: string) {
          return values.get(id) || null;
        },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\nNội dung một.\nChương 2\nNội dung hai.',
      promptMode: 'ancient',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 2,
      settings: { maxRetries: 1 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    // The job MUST complete without failing!
    // 2 cluster scout attempts fail without faking integrity -> safely fallbacks to single-segment scout (2 attempts) -> completes translation
    expect(j.status, j.error).toBe('completed');
    expect(j.translatedText).toContain('Bản dịch chương 1.');
    expect(j.translatedText).toContain('Bản dịch chương 2.');
    expect(calls).toEqual(['scout', 'scout', 'scout', 'scout', 'translation']);
  });

  it('repairs localized stray Han characters without retranslating full chapters', async () => {
    const values = new Map<string, any>(), calls: string[] = [];
    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          calls.push('scout');
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [],
            relations: [],
          });
        }
        if (prompt.includes('<CAU_CAN_SUA')) {
          calls.push('repair');
          const idMatch = prompt.match(/<CAU_CAN_SUA\s+id="([^"]+)">/);
          const targetId = idMatch ? idMatch[1] : 'target-1';
          return `<CAU_DA_SUA id="${targetId}">Cô ấy nhìn hắn rồi khẽ gật đầu một tiếng.</CAU_DA_SUA>`;
        }
        calls.push('translation');
        return `<BAN_DICH id="V3-CH1-CH2">\nChương 1\nCô ấy nhìn hắn rồi khẽ 嗯 một tiếng.\n\nChương 2\nNội dung chương 2 bình thường.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) {
          values.set(j.id, structuredClone(j));
        },
        async loadJob(id: string) {
          return values.get(id) || null;
        },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n她看著他。\nChương 2\n第二章內容。',
      promptMode: 'ancient',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 2,
      settings: { maxRetries: 1 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(j.translatedText).toContain('Cô ấy nhìn hắn rồi khẽ gật đầu một tiếng.');
    expect(j.translatedText).not.toContain('嗯');
    expect(calls).toEqual(['scout', 'translation', 'repair']);
  });

  it('recovers from ChatGptSafetyRefusalError without self-poisoning warningBlock and strips entity role notes', async () => {
    const values = new Map<string, any>();
    const translationPrompts: string[] = [];
    let newChatCount = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {
        newChatCount++;
      },
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [
              {
                source: '韓靖琛',
                vi: 'Hàn Tĩnh Sâm',
                gender: 'male',
                role: 'Bị tính kế để phát sinh quan hệ nhạy cảm với người khác',
              },
            ],
            relations: [],
          });
        }
        translationPrompts.push(prompt);
        if (translationPrompts.length === 1) {
          throw new ChatGptSafetyRefusalError(
            'ChatGPT từ chối vì lý do an toàn: "Không thể hiển thị nội dung này vì lý do an toàn."',
          );
        }
        return `<BAN_DICH id="V3-CH1">\nChương 1: Bình an trở về\n⟦Hàn Tĩnh Sâm⟧ mỉm cười nhìn cả nhà và bước vào sân.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) {
          values.set(j.id, structuredClone(j));
        },
        async loadJob(id: string) {
          return values.get(id) || null;
        },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1: 終于是安心了\n韓靖琛微笑着看向家人，緩步走進院子裏。',
      promptMode: 'period',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 1,
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(translationPrompts).toHaveLength(2);
    expect(translationPrompts[0]).toContain('Bị tính kế để phát sinh quan hệ nhạy cảm');
    expect(translationPrompts[1]).toContain('NGỮ CẢNH VÀ MỤC ĐÍCH XỬ LÝ VĂN BẢN');
    expect(translationPrompts[1]).not.toContain('CẢNH BÁO QUAN TRỌNG KHI DỊCH LẠI');
    expect(translationPrompts[1]).not.toContain('ChatGptSafetyRefusalError');
    expect(translationPrompts[1]).not.toContain('Bị tính kế để phát sinh quan hệ nhạy cảm');
    expect(newChatCount).toBeGreaterThanOrEqual(3);
    expect(j.translatedText).toContain('Hàn Tĩnh Sâm mỉm cười');
  });

  it('escalates to balanced half-splitting when full-segment retries continue receiving safety refusals', async () => {
    const values = new Map<string, any>();
    const translationPrompts: string[] = [];

    const longSource = [
      'Chương 954: 終于是安心了',
      '為了安全起見，他們只能在這裏待一天。張奶奶打發了過來打探消息的鄰裏，示意他們進屋說話，自己則提了菜坐到了大門口擇起了菜，當然，目的就是為了放風。',
      '屋裏的幾人沒有過多寒暄，分析了當前的形勢與接下來的安排，大家都希望一切順利平安。',
      '等車子駛出馬蘭鎮，顧婉晴看向女兒：“妍妍，明天就要回學校，你要不要再請一天假休息一下？”',
      '心妍搖頭笑了笑：“媽，不用請假，再休息一晚，這腳也就沒問題了，我們很快就會平安回去的。”',
    ].join('\n');

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [],
            relations: [],
          });
        }
        translationPrompts.push(prompt);
        if (prompt.includes('id="V3-CH954-S1"')) {
          return `<BAN_DICH id="V3-CH954-S1">\nChương 954: Cuối cùng cũng yên lòng rồi\nĐể đảm bảo an toàn, họ chỉ có thể ở lại đây một ngày. Bà Trương tiễn hàng xóm sang hỏi thăm về, ra hiệu cho mọi người vào nhà nói chuyện, còn mình thì xách rổ rau ra cổng ngồi nhặt để canh chừng.\nMấy người trong nhà không khách sáo nhiều, cùng phân tích tình hình hiện tại và kế hoạch sắp tới, ai cũng mong mọi việc thuận lợi bình an.\n</BAN_DICH>`;
        }
        if (prompt.includes('id="V3-CH954-S2"')) {
          return `<BAN_DICH id="V3-CH954-S2">\nKhi xe rời khỏi trấn Mã Lan, Cố Uyển Tình nhìn con gái hỏi: “Nghiên Nghiên, ngày mai phải về trường rồi, con có cần xin nghỉ thêm một ngày không?”\nTâm Nghiên lắc đầu mỉm cười: “Mẹ à, không cần xin nghỉ đâu, nghỉ thêm một đêm là chân con sẽ ổn thôi, chúng ta sẽ nhanh chóng về nhà bình an.”\n</BAN_DICH>`;
        }
        // Refuse full-chapter prompts (including visible assistant text refusal on attempt 2)
        if (translationPrompts.length === 2) {
          return 'Không thể hiển thị nội dung này vì lý do an toàn. Tìm hiểu thêm về cách chúng tôi tiếp cận các cuộc trò chuyện nhạy cảm.';
        }
        throw new ChatGptSafetyRefusalError('ChatGPT từ chối vì lý do an toàn: "Không thể hiển thị nội dung này"');
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) {
          values.set(j.id, structuredClone(j));
        },
        async loadJob(id: string) {
          return values.get(id) || null;
        },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: longSource,
      promptMode: 'period',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 1,
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(translationPrompts.some((p) => p.includes('id="V3-CH954-S1"'))).toBe(true);
    expect(translationPrompts.some((p) => p.includes('id="V3-CH954-S2"'))).toBe(true);
    expect(j.translatedText).toContain('Chương 954: Cuối cùng cũng yên lòng rồi');
    expect(j.translatedText).toContain('Tâm Nghiên lắc đầu mỉm cười');
  });

  it('reuses conversations cleanly on Qwen (max 6) and ChatGPT Web (separate multi-turn Scout wave & Translation chats with compact Turn 2+) while keeping Kimi fresh per turn', async () => {
    const runWithProvider = async (aiProvider: 'qwen' | 'chatgpt' | 'kimi', chapterCount: number) => {
      const values = new Map<string, any>();
      let newChatCalls = 0;
      const prompts: string[] = [];
      const adapter = {
        async ensureReady() {},
        async startNewConversation() {
          newChatCalls++;
        },
        async cancelGeneration() {},
        async sendAndWait(prompt: string) {
          prompts.push(prompt);
          if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
            const ids = [...prompt.matchAll(/\b((?:V3-)?CH\d+)\b/g)].map((m) => m[1]);
            const uniqueIds = [...new Set(ids)];
            if (uniqueIds.length > 1 || prompt.includes('segments')) {
              return JSON.stringify({
                segments: uniqueIds.map((segmentId) => ({
                  segmentId,
                  integrity: { status: 'ok', reason: '' },
                  garbage: [],
                })),
                newCharacters: [],
                relations: [],
              });
            }
            return JSON.stringify({
              integrity: { status: 'ok', reason: '' },
              garbage: [],
              newCharacters: [],
              relations: [],
            });
          }
          const chMatch = prompt.match(/Chương (\d+)/);
          const chNum = chMatch ? chMatch[1] : '1';
          return `<BAN_DICH>\nChương ${chNum}\nBản dịch sạch cho chương ${chNum}.\n</BAN_DICH>`;
        },
      };

      const runner = new TranslationJobRunner({
        chatGpt: adapter as any,
        persistence: {
          async saveJob(j: any) {
            values.set(j.id, structuredClone(j));
          },
          async loadJob(id: string) {
            return values.get(id) || null;
          },
        },
      });

      installTranslationPipelineV3(runner);
      const { jobId } = await runner.start({
        source: Array.from({ length: chapterCount }, (_, idx) => {
          const n = idx + 1;
          return `Chương ${n}\nNội dung chương ${n} khá dài để kiểm tra xoay vòng.`;
        }).join('\n'),
        promptMode: 'period',
        resolvedPrompt: 'Dịch thuần Việt.',
        aiProvider,
        batchChaptersCount: 1,
        settings: { maxRetries: 1 },
      });

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const j = values.get(jobId);
        if (j?.status === 'completed' || j?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const j = values.get(jobId);
      await runner.shutdown();
      return { status: j.status, error: j.error, newChatCalls, sendCount: (j.pipelineV3?.audit ?? []).length, prompts };
    };

    const qwenRun = await runWithProvider('qwen', 8);
    expect(qwenRun.status, qwenRun.error).toBe('completed');
    // Qwen V3 shares 1 conversation across up to 6 turns without redundant Runner resets
    expect(qwenRun.sendCount).toBeGreaterThanOrEqual(8);
    expect(qwenRun.newChatCalls).toBe(Math.ceil(qwenRun.sendCount / 6));
    expect(qwenRun.newChatCalls).toBeLessThan(qwenRun.sendCount);

    const chatGptRun = await runWithProvider('chatgpt', 6);
    expect(chatGptRun.status, chatGptRun.error).toBe('completed');
    // ChatGPT Web reuses 1 Scout chat + Translation chat (<= 5 turns each), with compact Khối A anchor on turn 2+
    expect(chatGptRun.sendCount).toBeGreaterThanOrEqual(7);
    expect(chatGptRun.newChatCalls).toBeLessThan(chatGptRun.sendCount);
    expect(chatGptRun.prompts.some((p) => p.includes('### KHỐI A: MỎ NEO NHẮC LẠI'))).toBe(true);

    const kimiRun = await runWithProvider('kimi', 3);
    expect(kimiRun.status, kimiRun.error).toBe('completed');
    expect(kimiRun.newChatCalls).toBeGreaterThanOrEqual(kimiRun.sendCount);
  });

  it('wires 2-way addressing, Block C continuity, parent-attached short alias, and chapter-scoped surname changes with defaultGenreRules preserved', async () => {
    const values = new Map<string, any>();
    const translationPrompts: Array<{ segmentId: string; prompt: string }> = [];

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          const ch1Payload = {
            segmentId: 'V3-CH1',
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            sceneSummary: 'Lục Thời Hoài và Úc Tâm Nghiên gặp nhau ở đại đội.',
            sceneState: 'normal',
            newCharacters: [
              { source: '陆时淮', vi: 'Lục Thời Hoài', gender: 'male', role: 'Nam chính' },
              { source: '郁心妍', vi: 'Úc Tâm Nghiên', gender: 'female', role: 'Nữ chính' },
            ],
            relations: [
              {
                charA: '陆时淮',
                charB: '郁心妍',
                relation: 'Vợ chồng',
                aToB: { self: 'anh', call: 'em' },
                bToA: { self: 'em', call: 'anh' },
              },
            ],
          };
          const ch2Payload = {
            segmentId: 'V3-CH2',
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            sceneSummary: 'Úc Tâm Nghiên chính thức đổi lại họ Hàn thành Hàn Tâm Nghiên.',
            sceneState: 'tense',
            newCharacters: [],
            nameChanges: [
              {
                oldSource: '郁心妍',
                newSource: '韩心妍',
                newVi: 'Hàn Tâm Nghiên',
                effectiveFromChapter: 2,
              },
            ],
            relations: [],
          };
          if (prompt.includes('V3-CH1') && prompt.includes('V3-CH2')) {
            return JSON.stringify({ segments: [ch1Payload, ch2Payload] });
          }
          if (prompt.includes('V3-CH1')) return JSON.stringify(ch1Payload);
          return JSON.stringify(ch2Payload);
        }

        if (prompt.includes('id="V3-CH1"')) {
          translationPrompts.push({ segmentId: 'V3-CH1', prompt });
          return `<BAN_DICH id="V3-CH1">\nChương 1\n⟦Lục Thời Hoài⟧ nói chuyện với kế toán đại đội ⟦Úc Tâm Nghiên⟧, lại nghe có người gọi ⟦Thời Hoài⟧, liền nhẹ giọng dặn dò: "Em ăn cơm trước đi."\n</BAN_DICH>`;
        }
        translationPrompts.push({ segmentId: 'V3-CH2', prompt });
        return `<BAN_DICH id="V3-CH2">\nChương 2\nSang chương thứ hai, ⟦Hàn Tâm Nghiên⟧ không còn dính dáng gì tới cái tên Úc Tâm Nghiên ngày trước nữa, còn ⟦Lục Thời Hoài⟧ vẫn lặng lẽ đứng chờ ngoài cửa.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: [
        'Chương 1\n陆时淮和大队会计郁心妍说话，又听人喊时淮。',
        'Chương 2\n到了第二章，韩心妍和以前的郁心妍再无瓜葛，陆时淮站在门外。',
      ].join('\n'),
      promptMode: 'period',
      resolvedPrompt: 'PROMPT NỘI BỘ DÀI KHÔNG PHẢI CUSTOM PROMPT CỦA USER',
      aiProvider: 'chatgpt',
      batchChaptersCount: 1,
      settings: { maxRetries: 1 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    const p1 = translationPrompts.find((x) => x.segmentId === 'V3-CH1')!.prompt;
    const p2 = translationPrompts.find((x) => x.segmentId === 'V3-CH2')!.prompt;

    // 1. resolvedPrompt did not override defaultGenreRules, so Block F glossary and Period rules stay active
    expect(p1).toContain('### KHỐI F: THUẬT NGỮ NIÊN ĐẠI');
    // 2. Parent-attached short alias shows full name (and no orphan -given entity)
    expect(p1).toContain('时淮 -> Thời Hoài (tên đầy đủ: Lục Thời Hoài)');
    expect((j.pipelineV3.registry.characters as any[]).some((c) => c.id.endsWith('-given'))).toBe(false);
    // 3. 2-way directional addressing present in Block E
    expect(p1).toContain('Lục Thời Hoài -> Úc Tâm Nghiên: Tự xưng "anh", gọi đối phương "em"');
    expect(p1).toContain('Úc Tâm Nghiên -> Lục Thời Hoài: Tự xưng "em", gọi đối phương "anh"');
    // 4. Segment 2 receives Segment 1 continuity (summary + tail) + retired old surname + tense sceneState
    expect(p2).toContain('Lục Thời Hoài và Úc Tâm Nghiên gặp nhau ở đại đội.');
    expect(p2).toContain('Em ăn cơm trước đi.');
    expect(p2).toContain('⟦Hàn Tâm Nghiên⟧');
    expect(p2).not.toContain('⟦Úc Tâm Nghiên⟧');
    expect(p2).toContain('以前的郁心妍');
    expect(p2).toContain('Tên cũ: 郁心妍 -> Úc Tâm Nghiên');
    expect(p2).toContain('ĐỐI ĐẦU / CĂNG THẲNG');
  });

  it('auto-normalizes reversed titles, syncs canonical surnames, merges variants, repairs gender mismatches, and splits source on budget overflow', async () => {
    const values = new Map<string, any>();
    const translationPrompts: string[] = [];
    let genderRepairCalls = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [
              { source: '曹老師', vi: 'Tào lão sư', gender: 'female', role: 'Giáo viên môn Toán' },
              { source: '曹老师', vi: 'Tào lão sư', gender: 'female', role: 'Giáo viên môn Toán' },
              { source: '盧副市長', vi: 'Lư phó thị trưởng', gender: 'male', role: 'Phó thị trưởng' },
              { source: '運輸公司', vi: 'Công ty Vận tải', gender: 'unknown', role: 'Đơn vị' },
            ],
            locations: [{ source: '運輸公司', vi: 'Công ty Vận tải', type: 'org' }],
            relations: [],
          });
        }
        if (prompt.includes('KIỂM TRA ĐỐI CHIẾU & SỬA LỆCH GIỚI TÍNH')) {
          genderRepairCalls++;
          const idMatch = prompt.match(/<CAU_CAN_SUA\s+id="([^"]+)">/);
          const targetId = idMatch ? idMatch[1] : 'target-1';
          return `<CAU_DA_SUA id="${targetId}">Hôm nay cô Tào lên lớp giảng Toán cho cả lớp.</CAU_DA_SUA>`;
        }
        translationPrompts.push(prompt);
        const idMatch = prompt.match(/<BAN_DICH\s+id="([^"]+)">/);
        const segId = idMatch ? idMatch[1] : 'V3-CH1';
        return `<BAN_DICH id="${segId}">\nChương 1\nHôm nay thầy Tào lên lớp giảng Toán cho cả lớp.\nPhó thị trưởng Lô đi qua công ty vận tải.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n今天曹老師上課。盧副市長經過運輸公司。',
      promptMode: 'period',
      resolvedPrompt: 'Dịch tự nhiên.',
      aiProvider: 'chatgpt',
      batchChaptersCount: 1,
      settings: { maxRetries: 1 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    // 1. Reversed title & surname synced cleanly (`盧副市長` -> `Phó thị trưởng Lô`, `曹老師` + `曹老师` merged into 1 female `cô Tào`)
    const chars = j.pipelineV3.registry.characters as any[];
    expect(chars.filter((c) => c.source.startsWith('曹'))).toHaveLength(1);
    expect(chars.find((c) => c.source === '曹老師')?.vi).toBe('cô Tào');
    expect(chars.find((c) => c.source === '盧副市長')?.vi).toBe('Phó thị trưởng Lô');
    // 2. Common facility `運輸公司` was blocked from locking
    expect(chars.some((c) => c.source === '運輸公司')).toBe(false);
    expect(translationPrompts[0]).not.toContain('⟦Công ty Vận tải⟧');
    // 3. Gender mismatch localized check ran and corrected `thầy Tào` -> `cô Tào`
    expect(genderRepairCalls).toBe(1);
    expect(j.translatedText).toContain('Hôm nay cô Tào lên lớp giảng Toán cho cả lớp.');
    expect(j.translatedText).not.toContain('thầy Tào');
  });

  it('splits oversized Turn-2 source into parts on budget overflow while keeping full Khối C and Khối D in every part', async () => {
    const values = new Map<string, any>();
    const translationPrompts: string[] = [];

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [
              { source: '韓心研', vi: 'Hàn Tâm Nghiên', gender: 'female', role: 'Nữ chính' },
            ],
            relations: [],
          });
        }
        translationPrompts.push(prompt);
        const idMatch = prompt.match(/<BAN_DICH\s+id="([^"]+)">/);
        const segId = idMatch ? idMatch[1] : 'V3-CH1';
        const bodyMatch = prompt.match(/<NGUYEN_BAN[^>]*>\s*([\s\S]*?)\s*<\/NGUYEN_BAN>/);
        const lines = (bodyMatch?.[1] || '').split(/\r?\n/).filter((l) => l.trim());
        const translatedLines = lines.map((line, lineIdx) =>
          /^Chương\s+\d+/i.test(line)
            ? line
            : `${line.includes('⟦Hàn Tâm Nghiên⟧') ? '⟦Hàn Tâm Nghiên⟧' : 'Cô'} ghi chép cẩn thận đơn thuốc số ${lineIdx + 1} vào sổ tay với vẻ mặt điềm tĩnh.`,
        );
        return `<BAN_DICH id="${segId}">\n${translatedLines.join('\n')}\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    // Custom prompt + 9500-char source exceeds ChatGPT Web safeTotalMessageChars (12500) so Turn 2 MUST split source, NOT trim blocks
    const longBody = Array.from({ length: 120 }, (_, i) => `韓心研在筆記本上記下第${i + 1}條醫案藥方與注意事項，神情專注而沉穩。`).join('\n');
    const { jobId } = await runner.start({
      source: `Chương 1\n${longBody}`,
      promptMode: 'custom',
      resolvedPrompt: 'Giữ nguyên bối cảnh thập niên 80.',
      customPrompt: 'Giữ nguyên bối cảnh thập niên 80. '.repeat(60),
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 1, validation: { minimumLengthRatio: 0.01 } },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(translationPrompts.length).toBeGreaterThanOrEqual(2);
    for (const p of translationPrompts) {
      expect(p).toContain('### KHỐI C: MẠCH TRUYỆN LIÊN TỤC');
      expect(p).toContain('### KHỐI D: QUY ƯỚC NHÂN VẬT');
      expect(p).toContain('Hàn Tâm Nghiên');
    }
  });

  it('recovers from ChatGptConversationVerificationError via reload -> restart without poisoning prompts or burning 8 attempts', async () => {
    const values = new Map<string, any>();
    let reloadCalls = 0;
    let restartCalls = 0;
    let sendCount = 0;
    const translationPrompts: string[] = [];

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() {
        reloadCalls += 1;
      },
      async restartForRecovery() {
        restartCalls += 1;
      },
      async sendAndWait(prompt: string) {
        sendCount += 1;
        // Lần 1 (trinh sát chùm) & Lần 2 (sau khi reload): lỗi xác minh chat
        if (sendCount <= 2) {
          throw new ChatGptConversationVerificationError(
            'Tin nhắn đã được gửi nhưng tool không xác minh được ID và quyền sở hữu chat mới. Đã chặn gửi lại để tránh trùng nội dung hoặc gửi nhầm chat.',
            { cause: new Error('Tin nhắn đã được gửi nhưng ChatGPT không cấp URL /c/{id} hợp lệ.') },
          );
        }
        if (prompt.includes('[TDT_CLUSTER_SCOUT]') || prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '林晚', vi: 'Lâm Vãn', gender: 'female', role: 'Nữ chính' }],
            relations: [],
          });
        }
        translationPrompts.push(prompt);
        return `<BAN_DICH id="V3-CH1">\nChương 1\n⟦Lâm Vãn⟧ bước vào phòng họp.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n林晚走進會議室。',
      promptMode: 'modern',
      resolvedPrompt: 'Dịch tự nhiên.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(reloadCalls).toBe(1);
    expect(restartCalls).toBe(1);
    expect(sendCount).toBe(4); // 2 lỗi (kích reload -> restart) + 1 trinh sát ok + 1 dịch ok
    expect(translationPrompts[0]).not.toContain('ChatGptConversationVerificationError');
    expect(translationPrompts[0]).not.toContain('CẢNH BÁO QUAN TRỌNG KHI DỊCH LẠI');
  });

  it('stops cascading retries immediately in V3 after reload & restart recovery are exhausted on verification failure', async () => {
    const values = new Map<string, any>();
    let reloadCalls = 0;
    let restartCalls = 0;
    let sendCount = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() {
        reloadCalls += 1;
      },
      async restartForRecovery() {
        restartCalls += 1;
      },
      async sendAndWait() {
        sendCount += 1;
        throw new ChatGptConversationVerificationError(
          'Tin nhắn đã được gửi nhưng tool không xác minh được ID và quyền sở hữu chat mới. Đã chặn gửi lại để tránh trùng nội dung hoặc gửi nhầm chat.',
          { cause: new Error('Không tìm thấy marker sở hữu của tin nhắn tool vừa gửi.') },
        );
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n林晚走進會議室。',
      promptMode: 'modern',
      resolvedPrompt: 'Dịch tự nhiên.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status).toBe('failed');
    expect(reloadCalls).toBe(1);
    expect(restartCalls).toBe(1);
    // Tối đa 3 lần (1 gốc + 1 sau reload + 1 sau restart), tuyệt đối KHÔNG đốt 8 lần sang singleScout & 4x Turn 2
    expect(sendCount).toBe(3);
    expect(j.error).toContain('Không tìm thấy marker sở hữu');
  });

  it('rotates to backup ChatGPT account in V3 (reload -> restart -> rotateAccountOnStalledSubmit) on persistent stalled composer and completes', async () => {
    const values = new Map<string, any>();
    let currentAccount = 'Alexander Bryant';
    let reloadCalls = 0;
    let restartCalls = 0;
    let rotateCalls = 0;
    let sendCount = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() {
        reloadCalls += 1;
      },
      async restartForRecovery() {
        restartCalls += 1;
      },
      async rotateAccountOnStalledSubmit() {
        rotateCalls += 1;
        currentAccount = 'Thành Đông';
        return currentAccount;
      },
      async sendAndWait(prompt: string) {
        sendCount += 1;
        if (currentAccount === 'Alexander Bryant') {
          throw new Error('ChatGPT chưa tiếp nhận tin nhắn (nội dung vẫn còn trong ô nhập và nút gửi không phản hồi).');
        }
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '林晚', vi: 'Lâm Vãn', gender: 'female', role: 'Nữ chính' }],
            relations: [],
          });
        }
        return `<BAN_DICH id="V3-CH1">\nChương 1\n⟦Lâm Vãn⟧ bước vào phòng họp.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n林晚走進會議室。',
      promptMode: 'modern',
      resolvedPrompt: 'Dịch tự nhiên.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(reloadCalls).toBe(1);
    expect(restartCalls).toBe(1);
    expect(rotateCalls).toBe(1);
    expect(sendCount).toBe(5); // 3 lỗi trên TK 1 (gốc + reload + restart) -> xoay sang TK 2 -> trinh sát ok + dịch ok
  });

  it('recovers cleanly in V3 when AiAccountRotatedError wraps ChatGptUsageLimitError', async () => {
    const values = new Map<string, any>();
    let reloadCalls = 0;
    let restartCalls = 0;
    let sendCount = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() {
        reloadCalls += 1;
      },
      async restartForRecovery() {
        restartCalls += 1;
      },
      async sendAndWait(prompt: string) {
        sendCount += 1;
        if (sendCount === 1) {
          throw new AiAccountRotatedError('Thành Đông', {
            cause: new ChatGptUsageLimitError('ChatGPT đã hết hạn mức sử dụng hiện tại: Free plan limit'),
          });
        }
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '林晚', vi: 'Lâm Vãn', gender: 'female', role: 'Nữ chính' }],
            relations: [],
          });
        }
        return `<BAN_DICH id="V3-CH1">\nChương 1\n⟦Lâm Vãn⟧ bước vào phòng họp.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n林晚走進會議室。',
      promptMode: 'modern',
      resolvedPrompt: 'Dịch tự nhiên.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(reloadCalls).toBe(0);
    expect(restartCalls).toBe(0);
    expect(sendCount).toBe(3); // 1 rotated + 1 trinh sát ok + 1 dịch ok
  });

  it('keeps 100% of full original prompt and splits source smaller when ChatGptMessageTooLongError occurs', async () => {
    const values = new Map<string, any>();
    const translationPrompts: string[] = [];
    let tooLongThrownOnce = false;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() {},
      async restartForRecovery() {},
      async sendAndWait(prompt: string) {
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '林晚', vi: 'Lâm Vãn', gender: 'female', role: 'Nữ chính' }],
            relations: [],
          });
        }
        translationPrompts.push(prompt);
        if (!tooLongThrownOnce) {
          tooLongThrownOnce = true;
          throw new ChatGptMessageTooLongError('ChatGPT báo tin nhắn gửi quá dài: "Tin nhắn bạn gửi quá dài, vui lòng chỉnh sửa và gửi lại."');
        }
        const tagMatch = /<NGUYEN_BAN id="([^"]+)">([\s\S]*?)<\/NGUYEN_BAN>/u.exec(prompt);
        const segId = tagMatch?.[1] ?? 'V3-CH1';
        const body = tagMatch?.[2] ?? '';
        const lines = body
          .split(/\n/u)
          .filter((l) => l.trim())
          .map((l) => (l.includes('Chương 1') ? 'Chương 1: Khởi đầu' : `⟦Lâm Vãn⟧ xử lý công việc thứ ${l.length}.`));
        return `<BAN_DICH id="${segId}">\n${lines.join('\n')}\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const customRule = 'GIỮ NGUYÊN 100% QUY TẮC VĂN PHONG GỐC CỦA NGƯỜI DÙNG TRONG MỌI MẢNH.';
    const paragraphs = Array.from({ length: 24 }, (_, idx) => `林晚走進車間查看第${idx + 1}號機器設備。`).join('\n');
    const { jobId } = await runner.start({
      source: `Chương 1\n${paragraphs}`,
      promptMode: 'custom',
      resolvedPrompt: customRule,
      customPrompt: customRule,
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 2, validation: { minimumLengthRatio: 0.05 } },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(translationPrompts.length).toBeGreaterThanOrEqual(3); // 1 lần lỗi quá dài + >= 2 mảnh nguồn sau khi tách
    for (const sentPrompt of translationPrompts.slice(1)) {
      expect(sentPrompt).toContain(customRule);
      expect(sentPrompt).toContain('### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC');
      expect(sentPrompt).toContain('### KHỐI D: QUY ƯỚC NHÂN VẬT');
      expect(sentPrompt).toContain('### KHỐI E: MẪU XƯNG HÔ THAM KHẢO');
    }
  });

  it('rotates to backup ChatGPT account in Tier 3 when clean initial chat creation fails verification across reload and restart', async () => {
    const values = new Map<string, any>();
    let currentAccount = 'Thành Đông';
    let reloadCalls = 0;
    let restartCalls = 0;
    let rotateCalls = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() { reloadCalls += 1; },
      async restartForRecovery() { restartCalls += 1; },
      async rotateAccountOnStalledSubmit() {
        rotateCalls += 1;
        currentAccount = 'Samuel Lee';
        return currentAccount;
      },
      async sendAndWait(prompt: string) {
        if (currentAccount === 'Thành Đông') {
          throw new ChatGptConversationVerificationError(
            'Tin nhắn đã được gửi nhưng tool không xác minh được ID và quyền sở hữu chat mới. Đã chặn gửi lại để tránh trùng nội dung hoặc gửi nhầm chat. Nguyên nhân: Không xác minh được tin nhắn đầu tiên trong chat mới do tool tạo.',
          );
        }
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '林晚', vi: 'Lâm Vãn', gender: 'female', role: 'Nữ chính' }],
            relations: [],
          });
        }
        return `<BAN_DICH id="V3-CH1">\nChương 1\n⟦Lâm Vãn⟧ bước vào phòng họp.\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: 'Chương 1\n林晚走進會議室。',
      promptMode: 'modern',
      resolvedPrompt: 'Dịch tự nhiên.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(reloadCalls).toBe(1);
    expect(restartCalls).toBe(1);
    expect(rotateCalls).toBe(1);
  });

  it('repairs missing leading chapter header ONLY after strict opening completeness check and completes residual Han fix in 1 attempt', async () => {
    const values = new Map<string, any>();
    let rotateCalls = 0;
    let reloadCalls = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() { reloadCalls += 1; },
      async restartForRecovery() {},
      async rotateAccountOnStalledSubmit() {
        rotateCalls += 1;
        return 'Backup';
      },
      async sendAndWait(prompt: string) {
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH248', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '顧小玉', vi: 'Cố Tiểu Ngọc', gender: 'female', role: 'Em gái' }],
            relations: [],
          });
        }
        if (prompt.includes('[TDT_HEADER_AUDIT_AND_REPAIR]')) {
          return JSON.stringify({
            openingComplete: true,
            translatedHeader: 'Chương 248: Khiến người kinh ngạc',
          });
        }
        if (prompt.includes('<CAU_CAN_SUA')) {
          const targetId = /<CAU_CAN_SUA\s+id="([^"]+)">/u.exec(prompt)?.[1] ?? 'V3-CH248-han-0-10';
          return `<CAU_DA_SUA id="${targetId}">Cố Tiểu Ngọc lấy ra chiếc ống tay áo này dùng vải đen đính hình gấu nhỏ rất xinh xắn.</CAU_DA_SUA>`;
        }
        // Mô phỏng AI dịch đủ cả 3 đoạn thân bài (nhưng bỏ rụng dòng tiêu đề Chương 248 và sót 1 chữ Hán 這)
        return [
          '<BAN_DICH id="V3-CH248">',
          'Dù sao khi đưa tới bên Bách Hóa Đại Lâu cũng sẽ có người kiểm tra rất kỹ lưỡng từng đường kim mũi chỉ.',
          'Họ đều làm ăn lâu dài, điều đầu tiên chính là chất lượng phải đạt tiêu chuẩn kiểm định nghiêm ngặt.',
          '⟦Cố Tiểu Ngọc⟧ lấy ra chiếc ống tay áo này 這 dùng vải đen đính hình gấu nhỏ rất xinh xắn.',
          '</BAN_DICH>',
        ].join('\n\n');
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: [
        'Chương 248: 讓人震驚',
        '反正到了百貨大樓那邊，也會有人仔細檢查。',
        '他們做的都是長期生意，第一個就是質量要合格。',
        '顧小玉把這個套袖拿過來，用黑布貼出小熊圖案。',
      ].join('\n'),
      promptMode: 'period',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 3 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(j.segments[0].attempts).toBe(1);
    expect(j.segments[0].translatedText).toContain('Chương 248: Khiến người kinh ngạc');
    expect(j.segments[0].translatedText).not.toContain('這');
    expect(reloadCalls).toBe(0);
    expect(rotateCalls).toBe(0);
  });

  it('refuses header repair when opening paragraph was omitted, retries cleanly without rotating account, and passes once full translation arrives', async () => {
    const values = new Map<string, any>();
    let rotateCalls = 0;
    let reloadCalls = 0;
    let headerAuditCalls = 0;
    let translateCalls = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() { reloadCalls += 1; },
      async restartForRecovery() {},
      async rotateAccountOnStalledSubmit() {
        rotateCalls += 1;
        return 'Backup';
      },
      async sendAndWait(prompt: string) {
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH248', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [{ source: '顧小玉', vi: 'Cố Tiểu Ngọc', gender: 'female', role: 'Em gái' }],
            relations: [],
          });
        }
        if (prompt.includes('[TDT_HEADER_AUDIT_AND_REPAIR]')) {
          headerAuditCalls += 1;
          return JSON.stringify({ openingComplete: false, translatedHeader: '' });
        }
        translateCalls += 1;
        if (translateCalls === 1) {
          // Lần 1 AI bỏ rụng CẢ dòng tiêu đề LẪN đoạn 1 chứa Cố Tiểu Ngọc!
          return [
            '<BAN_DICH id="V3-CH248">',
            'Họ đều làm ăn lâu dài, tiêu chí đầu tiên là chất lượng luôn phải bảo đảm.',
            'Các thím trong xưởng ai nấy đều chăm chỉ tháo đường chỉ sai để may lại cẩn thận.',
            '</BAN_DICH>',
          ].join('\n\n');
        }
        return [
          '<BAN_DICH id="V3-CH248">',
          'Chương 248: Khiến người kinh ngạc',
          '⟦Cố Tiểu Ngọc⟧ cầm chiếc ống tay áo vừa may tới khoe mọi người.',
          'Họ đều làm ăn lâu dài, tiêu chí đầu tiên là chất lượng luôn phải bảo đảm.',
          'Các thím trong xưởng ai nấy đều chăm chỉ tháo đường chỉ sai để may lại cẩn thận.',
          '</BAN_DICH>',
        ].join('\n\n');
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: [
        'Chương 248: 讓人震驚',
        '顧小玉拿來剛縫好的套袖給大家看。',
        '他們做的都是長期生意，第一個就是質量要合格。',
        '這邊的嬸子們都很實在，遇上線頭不行的都會拆了重做。',
      ].join('\n'),
      promptMode: 'period',
      resolvedPrompt: 'Dịch thuần Việt.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 2 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    expect(headerAuditCalls).toBe(0); // Bị lớp tiền kiểm tra số đoạn + tên nhân vật mở đầu chặn ngay trước khi gọi AI!
    expect(translateCalls).toBe(2);
    expect(j.segments[0].translatedText).toContain('Cố Tiểu Ngọc');
    expect(reloadCalls).toBe(0);
    expect(rotateCalls).toBe(0);
  });

  it('never rotates ChatGPT accounts on persistent ChatGptMessageTooLongError after 2 bounded splits', async () => {
    const values = new Map<string, any>();
    let rotateCalls = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async reloadForRecovery() {},
      async restartForRecovery() {},
      async rotateAccountOnStalledSubmit() {
        rotateCalls += 1;
        return 'Backup';
      },
      async sendAndWait(prompt: string) {
        if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
          return JSON.stringify({
            segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
            newCharacters: [],
            relations: [],
          });
        }
        throw new ChatGptMessageTooLongError('Tin nhắn bạn gửi quá dài, vui lòng chỉnh sửa và gửi lại.');
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      source: `Chương 1\n${'林晚走進車間。'.repeat(120)}`,
      promptMode: 'modern',
      resolvedPrompt: 'Dịch tự nhiên.',
      batchChaptersCount: 1,
      aiProvider: 'chatgpt',
      executionMode: 'web',
      settings: { maxRetries: 2 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status).toBe('failed');
    expect(rotateCalls).toBe(0);
  });

  it('skips browser restart after reload when Suy luận:disabled + Gửi:aria-disabled persists, cycles A->B->C and wraps back to A once on transient glitch', async () => {
    const values = new Map<string, any>();
    const accounts = ['AccA', 'AccB', 'AccC'];
    let accIdx = 0;
    const cooldownSet = new Set<string>();
    const visitedSequence: string[] = [];
    let reloadCalls = 0;
    let restartCalls = 0;
    let callsOnRound2AccA = 0;

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async getProviderAccountCount() {
        return accounts.length;
      },
      async reloadForRecovery() {
        reloadCalls += 1;
      },
      async restartForRecovery() {
        restartCalls += 1;
      },
      async rotateAccountOnStalledSubmit(_reason: string, opts?: { allowCooldownWrapAround?: boolean }) {
        cooldownSet.add(accounts[accIdx]!);
        const nextIdx = accounts.findIndex((a) => a !== accounts[accIdx] && !cooldownSet.has(a));
        if (nextIdx >= 0) {
          accIdx = nextIdx;
          return accounts[accIdx]!;
        }
        if (opts?.allowCooldownWrapAround) {
          cooldownSet.delete('AccA');
          accIdx = 0;
          return 'AccA';
        }
        return undefined;
      },
      async sendAndWait(prompt: string) {
        const active = accounts[accIdx]!;
        visitedSequence.push(active);
        const accACount = visitedSequence.filter((x) => x === 'AccA').length;
        if (active === 'AccA' && accACount >= 3) {
          callsOnRound2AccA += 1;
          if (prompt.includes('"integrity"') && prompt.includes('"newCharacters"')) {
            return JSON.stringify({
              segments: [{ segmentId: 'V3-CH1', integrity: { status: 'ok', reason: '' }, garbage: [] }],
              newCharacters: [],
              relations: [],
            });
          }
          return `<BAN_DICH id="V3-CH1">\nChương 1\nVòng quay lại tài khoản A thành công.\n</BAN_DICH>`;
        }
        throw new Error(
          'ChatGPT chưa tiếp nhận tin nhắn (nội dung vẫn còn trong ô nhập và nút gửi không phản hồi). Chi tiết DOM: nút=[Thêm tệp, Mở rộng, Suy luận:disabled, Chép lời, Gửi:aria-disabled]; composerLen=8200',
        );
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    vi.useFakeTimers();
    try {
      installTranslationPipelineV3(runner);
      const { jobId } = await runner.start({
        source: 'Chương 1\n林晚走進會議室。',
        promptMode: 'modern',
        resolvedPrompt: 'Dịch tự nhiên.',
        batchChaptersCount: 1,
        aiProvider: 'chatgpt',
        executionMode: 'web',
        settings: { maxRetries: 2 },
      });

      for (let step = 0; step < 60; step += 1) {
        const j = values.get(jobId);
        if (j?.status === 'completed' || j?.status === 'failed') break;
        await vi.advanceTimersByTimeAsync(500);
      }

      const j = values.get(jobId);
      await runner.shutdown();

      expect(j.status, j.error).toBe('completed');
      expect(restartCalls).toBe(0);
      expect(reloadCalls).toBe(3);
      expect(visitedSequence).toEqual(['AccA', 'AccA', 'AccB', 'AccB', 'AccC', 'AccC', 'AccA', 'AccA']);
      expect(callsOnRound2AccA).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fills up to real ChatGPT Web token/turn budget per Scout & Translation chat, resets with full Khối A on chat rollover, and switches directly on context-full errors', async () => {
    const values = new Map<string, any>();
    let newChatCalls = 0;
    let reloadCalls = 0;
    let restartCalls = 0;
    let simulatedContextFullOnce = false;
    const prompts: string[] = [];

    const adapter = {
      async ensureReady() {},
      async startNewConversation() {
        newChatCalls += 1;
      },
      async cancelGeneration() {},
      async reloadForRecovery() {
        reloadCalls += 1;
      },
      async restartForRecovery() {
        restartCalls += 1;
      },
      async sendAndWait(prompt: string) {
        prompts.push(prompt);
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          const ids = [...prompt.matchAll(/\b((?:V3-)?CH\d+)\b/g)].map((m) => m[1]);
          const uniqueIds = [...new Set(ids)];
          return JSON.stringify({
            segments: uniqueIds.map((segmentId) => ({
              segmentId,
              integrity: { status: 'ok', reason: '' },
              garbage: [],
            })),
            newCharacters: [],
            relations: [],
          });
        }
        if (!simulatedContextFullOnce && prompt.includes('Chương 6')) {
          simulatedContextFullOnce = true;
          throw new ChatGptFreshChatRecoveryError(
            'ChatGPT hiển thị thông báo: "Cửa sổ ngữ cảnh này đã đầy, vui lòng bắt đầu một cuộc trò chuyện mới để tiếp tục."',
          );
        }
        const chMatch = prompt.match(/Chương (\d+)/);
        const chNum = chMatch ? chMatch[1] : '1';
        // Trả về bản dịch ~5.800 ký tự gồm các câu khác nhau (~2.600 tokens) để kiểm tra rollover thực tế
        const distinctSentences = Array.from(
          { length: 75 },
          (_, k) => `Ở khâu kiểm tra số ${k + 1} của phân đoạn chương ${chNum}, Lâm Vãn ghi chép cẩn thận các số liệu thiết bị.`,
        ).join(' ');
        return `<BAN_DICH>\nChương ${chNum}\n${distinctSentences}\n</BAN_DICH>`;
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: adapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const { jobId } = await runner.start({
      // 7 chương (~1.100 chữ Hán/chương -> 1 lượt scout = ~3 chương = ~7.000 tokens -> 3 lượt scout fit 1 chat trinh sát!)
      source: Array.from({ length: 7 }, (_, idx) => {
        const n = idx + 1;
        const distinctZh = Array.from(
          { length: 45 },
          (__, k) => `第${n}章第${k + 1}條記錄顯示林晚在車間核對新型設備參數與工人班次。`,
        ).join('');
        return `Chương ${n}\n${distinctZh}`;
      }).join('\n'),
      promptMode: 'period',
      resolvedPrompt: 'Dịch thuần Việt.',
      aiProvider: 'chatgpt',
      executionMode: 'web',
      batchChaptersCount: 1,
      settings: { maxRetries: 2 },
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const j = values.get(jobId);
    await runner.shutdown();

    expect(j.status, j.error).toBe('completed');
    // Chạm lỗi context-full trên Chương 6 phải chuyển thẳng chat mới, KHÔNG reload/restart tốn thời gian
    expect(reloadCalls).toBe(0);
    expect(restartCalls).toBe(0);
    expect(simulatedContextFullOnce).toBe(true);

    // Mọi lượt đầu của một đoạn chat Dịch mới sau rollover BẮT BUỘC mang đầy đủ Khối A, không mang Khối A rút gọn
    const translationPrompts = prompts.filter((p) => !p.includes('[TDT_SCOUT]') && !p.startsWith('[TDT_V3_ANALYSIS]'));
    expect(translationPrompts[0]).toContain('### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC');
    expect(translationPrompts.some((p) => p.includes('### KHỐI A: MỎ NEO NHẮC LẠI'))).toBe(true);
    // Phải đổi chat mới ít nhất 1 lần cho Scout->Translation và >= 1 lần do dự báo vượt ngưỡng token + context-full
    expect(newChatCalls).toBeGreaterThanOrEqual(3);
  });

  it('escalates Gemini API safety blocks to split-halves on attempt 3 and supports ChatGPT Web single-segment rescue', async () => {
    const values = new Map<string, any>();
    const geminiPrompts: string[] = [];
    const chatGptPrompts: string[] = [];
    let geminiTranslationAttempt = 0;

    const geminiAdapter = {
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        geminiPrompts.push(prompt);
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [{ source: '林晚', vi: 'Lâm Vãn', gender: 'female' }],
            relations: [],
          });
        }
        geminiTranslationAttempt += 1;
        // Chặng 1 (Chương 1): attempt 1 & attempt 2 bị Gemini safety block -> attempt 3 phải tách đôi (halvesForSafety)
        if (prompt.includes('V3-CH1')) {
          if (prompt.includes('-S1') || prompt.includes('-S2')) {
            return prompt.includes('-S1')
              ? '<BAN_DICH id="V3-CH1-S1">\nChương 1\n⟦Lâm Vãn⟧ sáng sớm bước vào phân xưởng nhà máy để kiểm tra tiến độ dây chuyền sản xuất và bảng kê vật tư. Sau đó cô cùng quản đốc phân xưởng đối chiếu báo cáo chi tiết rồi quay lại văn phòng tiếp tục sắp xếp toàn bộ hồ sơ lưu trữ.\n</BAN_DICH>'
              : '<BAN_DICH id="V3-CH1-S2">\nBuổi chiều khi nắng ngả về tây, công nhân các tổ lần lượt tan ca ra về khiến khoảng sân trước xưởng dần trở nên yên tĩnh. ⟦Lâm Vãn⟧ kiểm lại khóa cửa kho, ghi chép bàn giao ca trực cuối ngày rồi mới thu dọn túi xách rời khỏi khu xưởng.\n</BAN_DICH>';
          }
          const safetyErr = new Error(
            'Gemini API chặn từ văn bản gốc do Chế độ an toàn đầu vào (blockReason=SAFETY) — truyện nghi dính: Bạo lực / Hành vi nguy hiểm [HIGH].',
          ) as Error & { isSafetyRefusal: boolean };
          safetyErr.name = 'ChatGptSafetyRefusalError';
          safetyErr.isSafetyRefusal = true;
          throw safetyErr;
        }
        // Chặng 2 (Chương 2): Gemini bị PROHIBITED_CONTENT ở tất cả lần thử để test cứu ngoài nhóm bằng ChatGPT
        const blockErr = new Error(
          'Gemini API chặn cứng ngay ở đầu vào (PROHIBITED_CONTENT).',
        ) as Error & { isSafetyRefusal: boolean };
        blockErr.name = 'ChatGptSafetyRefusalError';
        blockErr.isSafetyRefusal = true;
        throw blockErr;
      },
    };

    const chatGptAdapter = {
      async selectProvider() {},
      async ensureReady() {},
      async startNewConversation() {},
      async cancelGeneration() {},
      async sendAndWait(prompt: string) {
        chatGptPrompts.push(prompt);
        if (prompt.includes('[TDT_SCOUT]') || prompt.startsWith('[TDT_V3_ANALYSIS]')) {
          return JSON.stringify({
            integrity: { status: 'ok', reason: '' },
            garbage: [],
            newCharacters: [],
            relations: [],
          });
        }
        return '<BAN_DICH id="V3-CH2">\nChương 2\n⟦Lâm Vãn⟧ khép sổ và khóa cửa lại.\n</BAN_DICH>';
      },
    };

    const runner = new TranslationJobRunner({
      chatGpt: chatGptAdapter as any,
      geminiApi: geminiAdapter as any,
      persistence: {
        async saveJob(j: any) { values.set(j.id, structuredClone(j)); },
        async loadJob(id: string) { return values.get(id) || null; },
      },
    });

    installTranslationPipelineV3(runner);
    const ch1Source = [
      'Chương 1',
      '第一段正文內容寫林晚清晨走進工廠車間仔細檢查各條生產線進度與每日物料領用清單記錄。',
      '第二段正文內容寫她與車間主任核對報表細節與設備保養紀錄後回到辦公室繼續整理檔案資料。',
      '第三段正文內容寫下午太陽西斜時工人陸續下班離開廠區，寬敞的院子裡逐漸安靜下來了。',
      '第四段正文內容寫林晚檢查完倉庫門鎖並寫好交接班日誌，這才收拾公文包準備回家休息。',
    ].join('\n');
    const ch2Source = 'Chương 2\n翌日早晨天邊微亮，林晚推開家門來到院子裡整理帳本並核對單據。';

    const { jobId } = await runner.start({
      source: `${ch1Source}\n\n${ch2Source}`,
      promptMode: 'period',
      resolvedPrompt: 'Dịch thuần Việt.',
      executionMode: 'api',
      aiProvider: 'gemini',
      allowedAiProviders: ['gemini'],
      batchChaptersCount: 1,
      settings: { maxRetries: 1 },
    });

    // Chờ Chương 1 tự phục hồi bằng split-halves xong và Chương 2 dừng failed vì PROHIBITED_CONTENT
    const deadline1 = Date.now() + 10_000;
    while (Date.now() < deadline1) {
      const j = values.get(jobId);
      if (j?.status === 'failed' || j?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const pausedOnSeg2 = values.get(jobId);
    expect(pausedOnSeg2.segments[0]?.status, pausedOnSeg2.segments[0]?.error).toBe('completed');
    expect(pausedOnSeg2.segments[0]?.translatedText).toContain('Lâm Vãn sáng sớm bước vào phân xưởng nhà máy');
    expect(pausedOnSeg2.segments[1]?.status).toBe('failed');
    expect(pausedOnSeg2.segments[1]?.error).toContain('PROHIBITED_CONTENT');
    expect(pausedOnSeg2.activityLog.some((e: any) => e.message.includes('Gemini API kích hoạt Chế độ an toàn'))).toBe(true);
    expect(chatGptPrompts).toHaveLength(0);

    // Giờ bấm cứu duy nhất Chương 2 bằng ChatGPT Web ngoài nhóm
    await runner.retrySegment({
      jobId,
      segmentId: pausedOnSeg2.segments[1].id,
      aiProvider: 'chatgpt',
    });

    const deadline2 = Date.now() + 10_000;
    while (Date.now() < deadline2) {
      const j = values.get(jobId);
      if (j?.status === 'completed' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finished = values.get(jobId);
    await runner.shutdown();

    expect(finished.status, finished.error).toBe('completed');
    expect(chatGptPrompts.some((p) => p.includes('<NGUYEN_BAN id="V3-CH2">') && p.includes('推開家門來到院子裡整理帳本'))).toBe(true);
    expect(finished.aiProvider).toBe('gemini');
    expect(finished.executionMode).toBe('api');
    expect(finished.translatedText).toContain('Lâm Vãn khép sổ và khóa cửa lại.');
    expect(geminiTranslationAttempt).toBeGreaterThanOrEqual(4);
  }, 15_000);
});
