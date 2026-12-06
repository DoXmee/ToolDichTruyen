import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/renderer/App';
import type {
  StoryToolApi,
  TranslationEvent,
  TranslationRequest,
} from '../../src/renderer/ipc';
import type { AiProvider, TranslationJobSnapshot } from '../../src/shared';
import {
  chapterContentFingerprint,
  combinedChapterContentFingerprint,
} from '../../src/shared/exportIntegrity';

/**
 * Connecting is no longer a toolbar button: the toolbar opens the account panel
 * and the connect action lives inside it, next to the saved accounts.
 */
async function connectViaAccountPanel() {
  fireEvent.click(await screen.findByRole('button', { name: 'Tài khoản' }));
  fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra kết nối/u }));
}

interface StoryToolHarness {
  api: StoryToolApi;
  emit: (event: TranslationEvent) => void;
  loadPrompts: ReturnType<typeof vi.fn>;
  connectChatGPT: ReturnType<typeof vi.fn>;
  startTranslation: ReturnType<typeof vi.fn>;
  cancelTranslation: ReturnType<typeof vi.fn>;
  discardTranslation: ReturnType<typeof vi.fn>;
  restartTranslation: ReturnType<typeof vi.fn>;
  getTranslation: ReturnType<typeof vi.fn>;
  analyzeStoryUrl: ReturnType<typeof vi.fn>;
  openManualStoryVerification: ReturnType<typeof vi.fn>;
  revealHuliBrowserHelper: ReturnType<typeof vi.fn>;
  fetchStoryChapters: ReturnType<typeof vi.fn>;
  chooseChapterDirectory: ReturnType<typeof vi.fn>;
  validateChapterDirectory: ReturnType<typeof vi.fn>;
  exportChapters: ReturnType<typeof vi.fn>;
  exportOriginalChapters: ReturnType<typeof vi.fn>;
  exportCombinedChapters: ReturnType<typeof vi.fn>;
  exportCombinedSourceChapters: ReturnType<typeof vi.fn>;
}

function installStoryTool(options: {
  draft?: unknown;
  period?: string;
  modern?: string;
  connectionStatus?: string;
  translationJob?: TranslationJobSnapshot;
  activeTranslations?: TranslationJobSnapshot[];
  storyAnalysis?: import('../../src/shared').StorySourceAnalysis;
  storyFetch?: import('../../src/shared').StoryFetchResult;
  /** Defaults to one saved login for the active bot. Use [] for the empty case. */
  accounts?: Array<{ id: string; provider: string; label: string }>;
} = {}): StoryToolHarness {
  let eventListener: ((event: TranslationEvent) => void) | undefined;
  const loadPrompts = vi.fn(async () => ({
    period: options.period ?? 'Prompt niên đại mặc định',
    modern: options.modern ?? 'Prompt hiện đại mặc định',
    ancient: 'Prompt cổ trang mặc định',
    cultivation: 'Prompt tu tiên mặc định',
  }));
  const connectChatGPT = vi.fn(async () => ({ status: options.connectionStatus ?? 'ready' }));
  let aiProvider: AiProvider = 'chatgpt';
  const setAiProvider = vi.fn(async (provider: AiProvider) => {
    aiProvider = provider;
    return { provider, status: 'closed' };
  });
  const connectAi = vi.fn(async () => {
    if (aiProvider === 'chatgpt') {
      const result = await connectChatGPT();
      return { provider: aiProvider, ...result };
    }
    // Tests that opt into a ready connection also get a ready session for the
    // non-ChatGPT providers, so start-translation flows can be exercised.
    if (options.connectionStatus === 'ready') {
      return { provider: aiProvider, status: 'ready' };
    }
    return {
      provider: aiProvider,
      status: 'login-required',
      message: `Hãy đăng nhập ${
        aiProvider === 'qwen'
          ? 'Qwen AI'
          : aiProvider === 'kimi'
            ? 'Kimi AI'
            : aiProvider === 'deepseek'
              ? 'DeepSeek AI'
              : 'Gemini AI'
      }.`,
    };
  });
  const startTranslation = vi.fn(async (_request: TranslationRequest) => ({ jobId: 'job-1' }));
  // A saved login per bot: the app refuses to start a translation without one,
  // which is exactly what the account flow is for.
  const listAccounts = vi.fn(async () => ({
    accounts: options.accounts ?? [{
      id: `${aiProvider}-saved`,
      provider: aiProvider,
      label: 'Tài khoản 1',
      profileDirectory: `profile-${aiProvider}`,
      createdAt: '2026-09-19T00:00:00.000Z',
    }],
    activeProvider: aiProvider,
    activeAccountId: options.accounts?.length === 0 ? undefined : `${aiProvider}-saved`,
  }));
  const addAccount = vi.fn(async () => listAccounts());
  const cancelTranslation = vi.fn(async () => undefined);
  const discardTranslation = vi.fn(async () => undefined);
  const restartTranslation = vi.fn(async () => ({ jobId: 'job-restarted' }));
  const getTranslation = vi.fn(async () => options.translationJob ?? ({
    id: 'job-1',
    updatedAt: '2026-08-12T00:00:01.000Z',
    status: 'running',
    totalSegments: 0,
    completedSegments: 0,
    segments: [],
  } satisfies TranslationJobSnapshot));
  const analyzeStoryUrl = vi.fn(async () => options.storyAnalysis ?? Promise.reject(new Error('Chưa cấu hình fixture nguồn web.')));
  const openManualStoryVerification = vi.fn(async () => undefined);
  const revealHuliBrowserHelper = vi.fn(async () => ({ directory: 'D:\\Tool dịch truyện\\Huli Browser Helper' }));
  const fetchStoryChapters = vi.fn(async () => options.storyFetch ?? Promise.reject(new Error('Chưa cấu hình fixture nguồn web.')));
  const chooseChapterDirectory = vi.fn(async () => ({ canceled: false, directory: 'D:\\Truyện đã dịch' }));
  const validateChapterDirectory = vi.fn(async (directory: string) => ({ directory }));
  const exportChapters = vi.fn(async ({ directory, exportJobId, chapters }) => ({
    directory,
    records: chapters.map((chapter: { index: number; title: string; content: string; wordCount: number }) => ({
      exportJobId,
      exportDirectory: directory,
      contentHash: chapterContentFingerprint(chapter),
      index: chapter.index,
      title: chapter.title,
      wordCount: chapter.wordCount,
      fileName: `Chương ${chapter.index}.txt`,
      filePath: `${directory}\\Chương ${chapter.index}.txt`,
      status: 'saved' as const,
    })),
  }));
  const exportOriginalChapters = vi.fn(async ({ directory, exportJobId, chapters }) => ({
    directory: `${directory}\\original-translated`,
    records: chapters.map((chapter: { index: number; title: string; content: string; wordCount: number }) => ({
      exportJobId,
      exportDirectory: directory,
      contentHash: chapterContentFingerprint(chapter),
      index: chapter.index,
      title: chapter.title,
      wordCount: chapter.wordCount,
      fileName: `original-${chapter.index}.txt`,
      filePath: `${directory}\\original-translated\\original-${chapter.index}.txt`,
      status: 'saved' as const,
    })),
  }));
  const exportCombinedChapters = vi.fn(async ({ directory, exportJobId, startChapter, endChapter, chapters }) => ({
    directory,
    exportDirectory: directory,
    exportJobId,
    contentHash: combinedChapterContentFingerprint(startChapter, endChapter, chapters),
    fileName: `combined-${startChapter}-${endChapter}.txt`,
    filePath: `${directory}\\combined-${startChapter}-${endChapter}.txt`,
    startChapter,
    endChapter,
    chapterCount: chapters.length,
    status: 'saved' as const,
  }));
  const exportCombinedSourceChapters = vi.fn(async ({
    directory,
    exportJobId,
    sourceStartChapter,
    sourceEndChapter,
    outputStartChapter,
    outputEndChapter,
    splitOutputStartChapter,
    splitOutputEndChapter,
    chapters,
  }) => ({
    directory,
    exportDirectory: directory,
    exportJobId,
    contentHash: combinedChapterContentFingerprint(outputStartChapter, outputEndChapter, chapters),
    fileName: `File tổng c.gốc (${sourceStartChapter}-${sourceEndChapter})_c.mới (${splitOutputStartChapter ?? outputStartChapter}-${splitOutputEndChapter ?? outputEndChapter}).txt`,
    filePath: `${directory}\\File tổng c.gốc (${sourceStartChapter}-${sourceEndChapter})_c.mới (${splitOutputStartChapter ?? outputStartChapter}-${splitOutputEndChapter ?? outputEndChapter}).txt`,
    startChapter: outputStartChapter,
    endChapter: outputEndChapter,
    chapterCount: chapters.length,
    status: 'saved' as const,
  }));

  const api: StoryToolApi = {
    loadPrompts,
    getDraft: vi.fn(async () => options.draft ?? null),
    saveDraft: vi.fn(async () => undefined),
    connectChatGPT,
    getAiProvider: vi.fn(async () => aiProvider),
    setAiProvider,
    listAccounts,
    addAccount,
    connectAi,
    getAiStatus: vi.fn(async () => ({ provider: aiProvider, status: 'closed' })),
    startTranslation,
    pauseTranslation: vi.fn(async () => undefined),
    resumeTranslation: vi.fn(async () => undefined),
    restartTranslation,
    cancelTranslation,
    discardTranslation,
    getTranslation,
    getActiveTranslations: vi.fn(async () => options.activeTranslations ?? []),
    discoverTranslations: vi.fn(async () => options.activeTranslations ?? []),
    retrySegment: vi.fn(async () => undefined),
    onTranslationEvent: vi.fn((callback) => {
      eventListener = callback;
      return () => { eventListener = undefined; };
    }),
    analyzeStoryUrl,
    openManualStoryVerification,
    revealHuliBrowserHelper,
    fetchStoryChapters,
    cancelStoryFetch: vi.fn(async () => undefined),
    onStorySourceProgress: vi.fn(() => () => undefined),
    exportText: vi.fn(async () => ({ canceled: false, filePath: 'D:\\ban-dich.txt' })),
    chooseChapterDirectory,
    validateChapterDirectory,
    exportChapters,
    exportOriginalChapters,
    exportCombinedChapters,
    exportCombinedSourceChapters,
    generateTitles: vi.fn(async ({ chapters }) => ({
      titles: chapters.map((_, index) => `Tên gợi ý ${index + 1}`),
      model: 'gemini-test',
    })),
  };

  Object.defineProperty(window, 'storyTool', {
    configurable: true,
    value: api,
  });

  return {
    api,
    loadPrompts,
    connectChatGPT,
    startTranslation,
    cancelTranslation,
    discardTranslation,
    restartTranslation,
    getTranslation,
    analyzeStoryUrl,
    openManualStoryVerification,
    revealHuliBrowserHelper,
    fetchStoryChapters,
    chooseChapterDirectory,
    validateChapterDirectory,
    exportChapters,
    exportOriginalChapters,
    exportCombinedChapters,
    exportCombinedSourceChapters,
    emit: (event) => {
      if (!eventListener) throw new Error('Renderer chưa đăng ký translation listener.');
      eventListener(event);
    },
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem('tool-dich-truyen:color-theme');
  window.localStorage.removeItem('tool-dich-truyen:api-model');
  Reflect.deleteProperty(window, 'storyTool');
  vi.restoreAllMocks();
});

describe('App renderer', () => {
  it('đổi chatbot chỉ đổi lựa chọn, không mở trình duyệt', async () => {
    const harness = installStoryTool();
    render(<App />);

    const kimi = await screen.findByRole('radio', { name: 'Kimi AI' });
    await waitFor(() => expect(kimi).toBeEnabled());
    fireEvent.click(kimi);

    await waitFor(() => {
      expect(harness.api.setAiProvider).toHaveBeenCalledWith('kimi');
      expect(kimi).toHaveAttribute('aria-checked', 'true');
    });
    // Switching bots must never open a browser window; only adding an account
    // or starting a translation may do that.
    expect(harness.api.connectAi).not.toHaveBeenCalled();
    expect(screen.getByText('Chưa kết nối Kimi AI')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }));
    await waitFor(() => {
      expect(harness.api.setAiProvider).toHaveBeenLastCalledWith('chatgpt');
      expect(screen.getByRole('radio', { name: 'ChatGPT' })).toHaveAttribute('aria-checked', 'true');
    });
    expect(harness.api.connectAi).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'DeepSeek AI' }));
    await waitFor(() => {
      expect(harness.api.setAiProvider).toHaveBeenLastCalledWith('deepseek');
      expect(screen.getByRole('radio', { name: 'DeepSeek AI' })).toHaveAttribute('aria-checked', 'true');
    });

    fireEvent.click(screen.getByRole('radio', { name: 'Gemini AI' }));
    await waitFor(() => {
      expect(harness.api.setAiProvider).toHaveBeenLastCalledWith('gemini');
      expect(screen.getByRole('radio', { name: 'Gemini AI' })).toHaveAttribute('aria-checked', 'true');
    });
    expect(harness.api.connectAi).not.toHaveBeenCalled();
  });

  it('yêu cầu thêm tài khoản trước khi dịch khi chưa có tài khoản nào', async () => {
    const harness = installStoryTool({ accounts: [] });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: '第一章。' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));

    expect(await screen.findByText(/Chưa có tài khoản nào cho/u)).toBeInTheDocument();
    // The panel opens by itself so the missing login can be added right away.
    expect(await screen.findByRole('dialog', { name: 'Tài khoản đã lưu' })).toBeInTheDocument();
    expect(harness.startTranslation).not.toHaveBeenCalled();
  });

  it('chỉ nút Thêm tài khoản mới mở trình duyệt', async () => {
    const harness = installStoryTool({ accounts: [] });
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Tài khoản' }));
    fireEvent.click(await screen.findByRole('button', { name: /Thêm tài khoản/u }));

    await waitFor(() => expect(harness.api.addAccount).toHaveBeenCalledOnce());
    expect(harness.api.connectAi).not.toHaveBeenCalled();
  });

  it('mặc định chỉ tích ChatGPT, sắp xếp đúng 5 AI Web và chạy đúng nhóm đã chọn', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    const checkboxes = await screen.findAllByRole('checkbox');
    const poolLabels = checkboxes
      .map((el) => el.getAttribute('aria-label'))
      .filter((label): label is string => ['ChatGPT', 'Qwen AI', 'DeepSeek AI', 'Kimi AI', 'Gemini AI'].includes(label ?? ''));
    expect(poolLabels).toEqual(['ChatGPT', 'Qwen AI', 'DeepSeek AI', 'Kimi AI', 'Gemini AI']);

    expect(screen.getByRole('checkbox', { name: 'ChatGPT' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Qwen AI' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'DeepSeek AI' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Kimi AI' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Gemini AI' })).not.toBeChecked();

    const source = '她推开门，看见庭院里的白梅。';
    fireEvent.change(screen.getByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: source },
    });

    fireEvent.click(screen.getByRole('checkbox', { name: 'Qwen AI' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'DeepSeek AI' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Kimi AI' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Gemini AI' }));

    const gemini = await screen.findByRole('radio', { name: 'Gemini AI' });
    await waitFor(() => expect(gemini).toBeEnabled());
    fireEvent.click(gemini);
    await waitFor(() => expect(harness.api.setAiProvider).toHaveBeenLastCalledWith('gemini'));

    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));

    await waitFor(() => {
      expect(harness.startTranslation).toHaveBeenCalledWith(expect.objectContaining({
        aiProvider: 'gemini',
        allowedAiProviders: ['chatgpt', 'qwen', 'deepseek', 'kimi', 'gemini'],
        source,
        settings: expect.objectContaining({ responseTimeoutMs: 1_200_000 }),
      }));
    });
  });

  it('gửi Qwen AI với timeout 720s khi chọn chạy trực tiếp bằng Qwen', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    const source = '她推开门，看见庭院里的白梅。';
    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: source },
    });

    const qwen = await screen.findByRole('radio', { name: 'Qwen AI' });
    await waitFor(() => expect(qwen).toBeEnabled());
    fireEvent.click(qwen);
    await waitFor(() => expect(harness.api.setAiProvider).toHaveBeenLastCalledWith('qwen'));

    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));

    await waitFor(() => {
      expect(harness.startTranslation).toHaveBeenCalledWith(expect.objectContaining({
        aiProvider: 'qwen',
        allowedAiProviders: ['qwen'],
        source,
        settings: expect.objectContaining({ responseTimeoutMs: 720_000 }),
      }));
    });
  });

  it('cho phép đổi AI khi checkpoint chỉ đang tạm dừng', async () => {
    const pausedJob: TranslationJobSnapshot = {
      id: 'job-paused-provider-switch',
      updatedAt: '2026-08-25T00:00:00.000Z',
      status: 'paused',
      totalSegments: 2,
      completedSegments: 1,
      currentSegmentIndex: 1,
      segments: [
        { id: 'segment-done', index: 0, status: 'completed' },
        { id: 'segment-waiting', index: 1, status: 'queued' },
      ],
    };
    const harness = installStoryTool({
      activeTranslations: [pausedJob],
      translationJob: pausedJob,
    });
    render(<App />);

    const kimi = await screen.findByRole('radio', { name: 'Kimi AI' });
    await waitFor(() => expect(kimi).toBeEnabled());
    fireEvent.click(kimi);

    await waitFor(() => {
      expect(harness.api.setAiProvider).toHaveBeenCalledWith('kimi');
      expect(kimi).toHaveAttribute('aria-checked', 'true');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    await waitFor(() => {
      expect(harness.api.resumeTranslation).toHaveBeenCalledWith(
        'job-paused-provider-switch',
        'kimi',
      );
    });
  });

  it('khi tạm dừng thường chỉ cho đổi trong nhóm AI cố định', async () => {
    const pausedJob: TranslationJobSnapshot = {
      id: 'job-paused-fixed-pool',
      updatedAt: '2026-09-01T00:00:00.000Z',
      status: 'paused',
      aiProvider: 'chatgpt',
      allowedAiProviders: ['chatgpt'],
      totalSegments: 1,
      completedSegments: 0,
      currentSegmentIndex: 0,
      segments: [{ id: 'segment-waiting', index: 0, status: 'queued' }],
    };
    installStoryTool({ activeTranslations: [pausedJob], translationJob: pausedJob });
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'ChatGPT' })).toBeEnabled();
      expect(screen.getByRole('radio', { name: 'Kimi AI' })).toBeDisabled();
      expect(screen.getByRole('radio', { name: 'DeepSeek AI' })).toBeDisabled();
    });
  });

  it('tiếp tục checkpoint lỗi bằng DeepSeek do người dùng vừa chọn', async () => {
    const failedJob: TranslationJobSnapshot = {
      id: 'job-failed-deepseek-switch',
      updatedAt: '2026-09-01T00:00:00.000Z',
      status: 'failed',
      aiProvider: 'chatgpt',
      allowedAiProviders: ['chatgpt'],
      totalSegments: 2,
      completedSegments: 1,
      currentSegmentIndex: 1,
      error: 'ChatGPT không tạo được phản hồi.',
      segments: [
        { id: 'segment-done', index: 0, status: 'completed' },
        { id: 'segment-failed', index: 1, status: 'failed', error: 'Lỗi AI.' },
      ],
    };
    const harness = installStoryTool({
      draft: {
        source: '原文', output: 'checkpoint', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/', exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'job-failed-deepseek-switch', exportedRecords: [],
      },
      activeTranslations: [failedJob],
      translationJob: failedJob,
    });
    render(<App />);

    const deepseek = await screen.findByRole('radio', { name: 'DeepSeek AI' });
    await waitFor(() => expect(deepseek).toBeEnabled());
    fireEvent.click(deepseek);
    await waitFor(() => expect(harness.api.setAiProvider).toHaveBeenCalledWith('deepseek'));

    fireEvent.click(await screen.findByText(/Lịch sử checkpoint cần xử lý/u));
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu từ CP lỗi' }));
    await waitFor(() => {
      expect(harness.api.retrySegment).toHaveBeenCalledWith({
        jobId: 'job-failed-deepseek-switch',
        segmentId: 'segment-failed',
        aiProvider: 'deepseek',
      });
    });
  });

  it('nút tiếp tục ngay trên tiến trình dùng đúng AI cứu ngoài nhóm vừa chọn', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: '第一章。' },
    });
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledWith(
      expect.objectContaining({ allowedAiProviders: ['chatgpt'] }),
    ));
    act(() => harness.emit({
      jobId: 'job-1',
      type: 'segment-failed',
      timestamp: 1,
      payload: {
        segment: { id: 'segment-direct-failed', index: 0, status: 'failed', error: 'Lỗi ChatGPT.' },
        error: 'Lỗi ChatGPT.',
      },
    }));

    const deepseek = await screen.findByRole('radio', { name: 'DeepSeek AI' });
    await waitFor(() => expect(deepseek).toBeEnabled());
    fireEvent.click(deepseek);
    await waitFor(() => expect(harness.api.setAiProvider).toHaveBeenCalledWith('deepseek'));
    fireEvent.click(await screen.findByRole('button', { name: /Tiếp tục từ đoạn lỗi/u }));

    await waitFor(() => expect(harness.api.retrySegment).toHaveBeenCalledWith({
      jobId: 'job-1',
      segmentId: 'segment-direct-failed',
      aiProvider: 'deepseek',
    }));
  });

  it('giữ công cụ chia chương thu gọn mặc định và mở được bằng bàn phím hoặc chuột', async () => {
    installStoryTool();
    render(<App />);

    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });
    const drawer = document.querySelector('details.chapter-drawer');
    const summary = drawer?.querySelector('summary');

    expect(drawer).toBeInstanceOf(HTMLDetailsElement);
    expect(summary).toHaveTextContent('Chia chương tự động');
    expect((drawer as HTMLDetailsElement).open).toBe(false);
    expect(screen.queryByRole('heading', { name: 'Chia chương tự động' })).not.toBeInTheDocument();

    fireEvent.click(summary as HTMLElement);
    fireEvent(drawer as HTMLElement, new Event('toggle'));
    expect((drawer as HTMLDetailsElement).open).toBe(true);
    expect(await screen.findByRole('heading', { name: 'Chia chương tự động' })).toBeInTheDocument();
  });

  it('nạp nguyên vẹn prompts và draft UTF-8', async () => {
    const historical = 'Niên đại – giữ xưng hô Hán–Việt, không thêm lời.';
    const modern = 'Hiện đại: lời thoại tự nhiên và dứt khoát.';
    const source = '第一章，重逢；繁體小說「測試」……';
    const output = 'Chương 12: Ắ ằ ễ ộ ỳ · A\u0306\u0301 a\u0306\u0300 e\u0302\u0303 o\u0323\u0302 y\u0300 😀';
    const harness = installStoryTool({
      period: historical,
      modern,
      draft: {
        source,
        output,
        promptMode: 'modern',
        customPrompt: 'Giữ đúng sắc thái nhân vật nữ chính.',
        splitConfig: {
          targetWords: 720,
          prefix: 'Quyển một',
          suffix: '',
          startIndex: 12,
          inputLanguage: 'vi',
          autoDetectTitle: true,
        },
      },
    });

    render(<App />);

    expect(await screen.findByDisplayValue(source)).toBeInTheDocument();
    expect(screen.getByDisplayValue(output)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Truyện hiện đại/i })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Truyện niên đại/i }).closest('label')).not.toHaveTextContent('ký tự');
    expect(screen.getByRole('radio', { name: /Truyện hiện đại/i }).closest('label')).not.toHaveTextContent('ký tự');
    expect(harness.loadPrompts).toHaveBeenCalledOnce();
  });

  it('cho phép đặt số chương khi catalog chỉ có nhãn hoặc thứ tự đọc', async () => {
    installStoryTool({
      storyAnalysis: {
        analysisId: 'label-only',
        site: 'xszj',
        inputKind: 'book',
        inputUrl: 'https://ixdzs8.com/read/label-only/',
        bookId: 'label-only',
        bookTitle: 'Catalog không có trường number',
        bookUrl: 'https://ixdzs8.com/read/label-only/',
        catalogUrl: 'https://ixdzs8.com/read/label-only/',
        chapters: [
          { id: 'intro', order: 0, numberLabel: '', title: 'Giới thiệu', url: 'https://x/intro', partUrls: ['https://x/intro'], isIntroduction: true, selectedByDefault: false },
          { id: 'label-40', order: 1, numberLabel: '第40章', title: 'Chương có nhãn', url: 'https://x/40', partUrls: ['https://x/40'], isIntroduction: false, selectedByDefault: true },
        ],
        defaultSelectedChapterIds: ['label-40'],
        verification: 'not-needed',
        notices: [],
      },
    });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: 'https://ixdzs8.com/read/label-only/' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    const field = await screen.findByLabelText('Số chương xuất bắt đầu');
    expect(field).toBeEnabled();
    expect(field).toHaveValue(40);
    fireEvent.change(field, { target: { value: '101' } });
    expect(field).toHaveValue(101);
  });

  it('chuyển giao diện tối rõ ràng và ghi nhớ lựa chọn trên máy', async () => {
    installStoryTool();
    render(<App />);

    const toggle = await screen.findByRole('button', { name: 'Chuyển sang giao diện tối' });
    fireEvent.click(toggle);

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem('tool-dich-truyen:color-theme')).toBe('dark');
    expect(screen.getByRole('button', { name: 'Chuyển sang giao diện sáng' })).toBeInTheDocument();
  });

  it('tự chọn chế độ Khác khi người dùng gõ prompt tùy chỉnh', async () => {
    installStoryTool();
    render(<App />);

    const customRadio = await screen.findByRole('radio', { name: /^Khác/i });
    const periodRadio = screen.getByRole('radio', { name: /Truyện niên đại/i });
    expect(periodRadio).toBeChecked();

    fireEvent.change(screen.getByLabelText('Prompt tùy chỉnh'), {
      target: { value: 'Dịch theo giọng trinh thám lạnh và cô đọng.' },
    });

    expect(customRadio).toBeChecked();
    expect(periodRadio).not.toBeChecked();
  });

  it('kết nối trạng thái ready và gửi đúng request khi bắt đầu dịch', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    const source = '她推开门，看见庭院里的白梅。';
    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: source },
    });
    await connectViaAccountPanel();

    expect(await screen.findByText('ChatGPT đã kết nối')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));

    await waitFor(() => {
      expect(harness.startTranslation).toHaveBeenCalledWith(expect.objectContaining({
        allowedAiProviders: ['chatgpt'],
        source,
        promptMode: 'period',
        settings: {
          maxRetries: 3,
          maxCharsPerSegment: 12_000,
          responseTimeoutMs: 480_000,
        },
      }));
    });
    expect(harness.connectChatGPT).toHaveBeenCalledOnce();
    expect(await screen.findByText('ChatGPT đang dịch')).toBeInTheDocument();
  });

  it('cho phép bắt đầu dịch khi chọn chế độ Khác mà để trống prompt tùy chỉnh', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    const source = '她推开门，看见庭院里的白梅。';
    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: source },
    });
    await connectViaAccountPanel();

    const customRadio = await screen.findByRole('radio', { name: /^Khác/i });
    fireEvent.click(customRadio);
    expect(customRadio).toBeChecked();

    const startButton = screen.getByRole('button', { name: 'Bắt đầu dịch' });
    expect(startButton).not.toBeDisabled();
    fireEvent.click(startButton);

    await waitFor(() => {
      expect(harness.startTranslation).toHaveBeenCalledWith(
        expect.objectContaining({
          source,
          promptMode: 'custom',
          customPrompt: undefined,
        }),
      );
    });
  });

  it('ghép segment-completed và chuyển sang hoàn tất khi nhận job-completed', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: '月色很好，她终于回家了。' },
    });
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());

    act(() => {
      harness.emit({
        jobId: 'job-1',
        type: 'job-created',
        timestamp: 1,
        payload: {
          job: {
            status: 'queued',
            segments: [{ id: 'segment-1', index: 0, status: 'queued' }],
          },
        },
      });
      harness.emit({
        jobId: 'job-1',
        type: 'segment-completed',
        timestamp: 2,
        payload: {
          segment: {
            id: 'segment-1',
            index: 0,
            status: 'completed',
            translatedText: 'Ánh trăng rất đẹp, cuối cùng cô cũng trở về nhà.',
          },
          translatedText: 'Ánh trăng rất đẹp, cuối cùng cô cũng trở về nhà.',
        },
      });
    });

    expect(screen.getByLabelText('Nội dung truyện đã dịch')).toHaveValue(
      'Ánh trăng rất đẹp, cuối cùng cô cũng trở về nhà.',
    );

    act(() => {
      harness.emit({
        jobId: 'job-1',
        type: 'job-completed',
        timestamp: 3,
        payload: {
          translatedText: 'Chương 1: Trở về\n\nÁnh trăng rất đẹp, cuối cùng cô cũng trở về nhà.',
          job: {
            status: 'completed',
            segments: [{ id: 'segment-1', index: 0, status: 'completed' }],
          },
        },
      });
    });

    expect(await screen.findByText('Dịch hoàn tất')).toBeInTheDocument();
    expect(screen.getByLabelText('Nội dung truyện đã dịch')).toHaveValue(
      'Chương 1: Trở về\n\nÁnh trăng rất đẹp, cuối cùng cô cũng trở về nhà.',
    );
    expect(screen.getByText('1/1 đoạn · 100%')).toBeInTheDocument();
  });

  it('chia checkpoint đã dịch song song và giữ nút tiếp tục đúng đoạn khi phần sau lỗi', async () => {
    const harness = installStoryTool({ connectionStatus: 'ready' });
    render(<App />);

    const drawer = document.querySelector('details.chapter-drawer') as HTMLDetailsElement;
    fireEvent.click(drawer.querySelector('summary') as HTMLElement);
    fireEvent(drawer, new Event('toggle'));

    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: '第一段。第二段。' },
    });
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());

    const firstOutput = 'Chương 1: Checkpoint\n\nPhần đầu đã được dịch, kiểm tra và lưu an toàn trước khi phần sau tiếp tục.';
    act(() => {
      harness.emit({
        jobId: 'job-1',
        type: 'job-created',
        timestamp: 1,
        payload: { job: { status: 'running', segments: [
          { id: 'segment-1', index: 0, status: 'queued' },
          { id: 'segment-2', index: 1, status: 'queued' },
        ] } },
      });
      harness.emit({
        jobId: 'job-1',
        type: 'segment-completed',
        timestamp: 2,
        payload: {
          segment: { id: 'segment-1', index: 0, status: 'completed', translatedText: firstOutput },
          translatedText: firstOutput,
        },
      });
    });

    expect(screen.getByLabelText('Nội dung truyện đã dịch')).toHaveValue(firstOutput);
    await waitFor(() => {
      expect(screen.getByText(/Đã checkpoint & chia tạm 1 chương/)).toBeInTheDocument();
    }, { timeout: 5_000 });

    act(() => {
      harness.emit({
        jobId: 'job-1',
        type: 'segment-failed',
        timestamp: 3,
        payload: {
          segment: { id: 'segment-2', index: 1, status: 'failed', error: 'Mất kết nối ChatGPT.' },
          error: 'Đoạn 2 cần tiếp tục.',
        },
      });
    });
    expect(await screen.findByRole('button', { name: /Tiếp tục từ đoạn lỗi/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Nội dung truyện đã dịch')).toHaveValue(firstOutput);
  });

  it('xuất ngay chương đã có ranh giới chắc chắn, giữ chương cuối tạm thời rồi xuất nó khi job hoàn tất', async () => {
    const first = Array.from({ length: 800 }, (_, index) => `mot${index + 1}`).join(' ');
    const partialSecond = Array.from({ length: 40 }, (_, index) => `hai${index + 1}`).join(' ');
    const completedSecond = Array.from({ length: 800 }, (_, index) => `hai${index + 1}`).join(' ');
    const harness = installStoryTool({
      draft: {
        source: '原文', output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/', exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'job-checkpoint', exportedRecords: [],
      },
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });

    const runningOutput = `Chương 1: Đã khóa\n${first}\n\nChương 2: Đang dịch\n${partialSecond}`;
    act(() => {
      harness.emit({
        jobId: 'job-checkpoint', type: 'job-created', timestamp: 1,
        payload: { job: { status: 'running', segments: [] } },
      });
      harness.emit({
        jobId: 'job-checkpoint', type: 'job-progress', timestamp: 2,
        payload: { status: 'running', totalSegments: 2, completedSegments: 1, translatedText: runningOutput },
      });
    });

    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    expect(harness.exportChapters.mock.calls[0]?.[0]).toMatchObject({
      directory: 'D:\\Truyện đã dịch',
      chapters: [expect.objectContaining({ index: 1, title: 'Chương 1: Đã khóa', wordCount: 800 })],
    });
    expect((harness.exportChapters.mock.calls[0]?.[0] as { chapters: Array<{ title: string }> }).chapters)
      .not.toContainEqual(expect.objectContaining({ title: 'Chương 2: Đang dịch' }));

    act(() => harness.emit({
      jobId: 'job-checkpoint', type: 'job-completed', timestamp: 3,
      payload: {
        translatedText: `Chương 1: Đã khóa\n${first}\n\nChương 2: Đang dịch\n${completedSecond}`,
        job: { status: 'completed', segments: [
          { id: 's1', index: 0, status: 'completed' },
          { id: 's2', index: 1, status: 'completed' },
        ] },
      },
    }));

    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledTimes(2));
    expect(harness.exportChapters.mock.calls[1]?.[0]).toMatchObject({
      // Terminal publication reconciles the full sequence, not merely the
      // new tail. This also recreates any TXT lost before a Retry/restart.
      chapters: [
        expect.objectContaining({ index: 1, title: 'Chương 1: Đã khóa', wordCount: 800 }),
        expect.objectContaining({ index: 2, title: 'Chương 2: Đang dịch', wordCount: 800 }),
      ],
    });
  });

  it('hiện tiếp tục từ checkpoint khi job lỗi trước lúc một đoạn được gửi', async () => {
    const resumeTranslation = vi.fn(async () => undefined);
    const failedCheckpoint: TranslationJobSnapshot = {
      id: 'job-setup-failure', updatedAt: '2026-08-13T01:00:00.000Z', status: 'failed',
      totalSegments: 2, completedSegments: 1, translatedText: 'checkpoint', error: 'setup failed',
      segments: [{ id: 's1', index: 0, status: 'completed' }, { id: 's2', index: 1, status: 'queued' }],
    };
    const harness = installStoryTool({
      draft: {
        source: '原文', output: 'Chương 1: Đã dịch\nNội dung checkpoint.', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/', exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'job-setup-failure', exportedRecords: [],
      },
      activeTranslations: [failedCheckpoint],
      translationJob: {
        id: 'job-setup-failure', updatedAt: '2026-08-13T01:00:00.000Z', status: 'failed',
        totalSegments: 2, completedSegments: 1,
        translatedText: 'Chương 1: Đã dịch\nNội dung checkpoint.',
        error: 'Không tìm thấy lệnh Xóa.',
        segments: [
          { id: 's1', index: 0, status: 'completed' },
          { id: 's2', index: 1, status: 'queued' },
        ],
      },
    });
    harness.api.resumeTranslation = resumeTranslation;
    render(<App />);

    const history = await screen.findByText(/Lịch sử checkpoint cần xử lý/u);
    fireEvent.click(history);
    const button = await screen.findByRole('button', { name: 'Bắt đầu từ CP lỗi' });
    fireEvent.click(button);
    await waitFor(() => expect(resumeTranslation).toHaveBeenCalledWith('job-setup-failure', 'chatgpt'));
  });

  it('hiện tiếp tục trong lịch sử cho checkpoint đã hủy còn đoạn chờ', async () => {
    const cancelledCheckpoint: TranslationJobSnapshot = {
      id: 'job-cancelled-checkpoint', updatedAt: '2026-08-15T10:39:36.987Z', status: 'cancelled',
      totalSegments: 3, completedSegments: 1, translatedText: 'Phần đầu đã dịch.',
      segments: [
        { id: 's1', index: 0, status: 'completed' },
        { id: 's2', index: 1, status: 'cancelled' },
        { id: 's3', index: 2, status: 'queued' },
      ],
    };
    const harness = installStoryTool({ activeTranslations: [cancelledCheckpoint] });
    const resumeTranslation = vi.fn(async () => undefined);
    harness.api.resumeTranslation = resumeTranslation;
    render(<App />);

    const history = await screen.findByText(/Lịch sử checkpoint cần xử lý/u);
    fireEvent.click(history);
    const resume = await screen.findByRole('button', { name: 'Bắt đầu từ CP lỗi' });
    fireEvent.click(resume);
    await waitFor(() => expect(resumeTranslation).toHaveBeenCalledWith('job-cancelled-checkpoint', 'chatgpt'));
  });

  it('khôi phục đích xuất của checkpoint đã hủy rồi tiếp tục lưu vào đúng thư mục', async () => {
    const words = Array.from({ length: 820 }, (_, index) => `tu${index + 1}`).join(' ');
    const output = `Chương 3: Mở đầu\n${words}\n\nChương 4: Tiếp theo\n${words}`;
    const binding = {
      directory: 'D:\\Bo-giu-nguyen',
      startChapter: 3,
      endChapter: 4,
      sourceChapterNumbers: [3, 4],
      exportOriginalChapters: true,
      exportCombinedChapters: true,
      omitOutputChapterTitles: true,
    };
    const checkpoint: TranslationJobSnapshot = {
      id: 'job-export-resume', updatedAt: '2026-08-17T10:55:49.000Z', status: 'cancelled',
      totalSegments: 4, completedSegments: 2, translatedText: output, autoExport: binding,
      segments: [
        { id: 's1', index: 0, status: 'completed' },
        { id: 's2', index: 1, status: 'completed' },
        { id: 's3', index: 2, status: 'cancelled' },
        { id: 's4', index: 3, status: 'queued' },
      ],
    };
    const harness = installStoryTool({ activeTranslations: [checkpoint], translationJob: checkpoint });
    const resumeTranslation = vi.fn(async () => undefined);
    harness.api.resumeTranslation = resumeTranslation;
    render(<App />);

    fireEvent.click(await screen.findByText(/Lịch sử checkpoint cần xử lý/u));
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu từ CP lỗi' }));

    await waitFor(() => expect(resumeTranslation).toHaveBeenCalledWith('job-export-resume', 'chatgpt'));
    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalled());
    expect(harness.exportChapters.mock.calls[0]?.[0]).toMatchObject({
      directory: 'D:\\Bo-giu-nguyen',
      exportJobId: 'job-export-resume',
    });
    expect(harness.exportOriginalChapters.mock.calls[0]?.[0]).toMatchObject({
      directory: 'D:\\Bo-giu-nguyen',
      exportJobId: 'job-export-resume',
    });
  });

  it('tiếp tục đúng đoạn lỗi trực tiếp từ lịch sử checkpoint', async () => {
    const failedCheckpoint: TranslationJobSnapshot = {
      id: 'job-failed-segment-history', updatedAt: '2026-08-15T11:13:33.695Z', status: 'failed',
      totalSegments: 3, completedSegments: 1, translatedText: 'Phần đầu đã dịch.',
      segments: [
        { id: 's1', index: 0, status: 'completed' },
        { id: 's2', index: 1, status: 'failed', error: 'Bị ngắt giữa chừng.' },
        { id: 's3', index: 2, status: 'queued' },
      ],
    };
    const harness = installStoryTool({ activeTranslations: [failedCheckpoint] });
    const retrySegment = vi.fn(async () => undefined);
    harness.api.retrySegment = retrySegment;
    render(<App />);

    fireEvent.click(await screen.findByText(/Lịch sử checkpoint cần xử lý/u));
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu từ CP lỗi' }));
    await waitFor(() => expect(retrySegment).toHaveBeenCalledWith({
      jobId: 'job-failed-segment-history', segmentId: 's2', aiProvider: 'chatgpt',
    }));
  });

  it('bắt đầu lại đúng tiến trình trong lịch sử, không dùng nút Mở gián tiếp', async () => {
    const checkpoint: TranslationJobSnapshot = {
      id: 'job-restart-history', updatedAt: '2026-08-15T11:13:33.695Z', status: 'failed',
      totalSegments: 3, completedSegments: 1, segments: [
        { id: 's1', index: 0, status: 'completed' },
        { id: 's2', index: 1, status: 'failed', error: 'Lỗi cũ.' },
      ],
    };
    const harness = installStoryTool({ activeTranslations: [checkpoint] });
    render(<App />);

    fireEvent.click(await screen.findByText(/Lịch sử checkpoint cần xử lý/u));
    expect(screen.queryByRole('button', { name: 'Mở' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Bắt đầu lại từ đầu' }));
    await waitFor(() => expect(harness.restartTranslation).toHaveBeenCalledWith('job-restart-history'));
  });

  it('đồng bộ job hoàn tất khi bỏ lỡ toàn bộ sự kiện IPC', async () => {
    const source = '她终于回到了家。';
    const translatedText = 'Cuối cùng cô cũng đã trở về nhà.';
    const harness = installStoryTool({
      connectionStatus: 'ready',
      translationJob: {
        id: 'job-1',
        createdAt: '2026-08-12T00:00:00.000Z',
        updatedAt: '2026-08-12T00:00:02.000Z',
        status: 'completed',
        totalSegments: 1,
        completedSegments: 1,
        translatedText,
        segments: [{
          id: 'segment-1',
          index: 0,
          status: 'completed',
        }],
      },
    });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: source },
    });
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu dịch' }));

    await waitFor(() => expect(harness.getTranslation).toHaveBeenCalledWith('job-1'));
    expect(await screen.findByText('Dịch hoàn tất')).toBeInTheDocument();
    expect(screen.getByLabelText('Nội dung truyện đã dịch')).toHaveValue(translatedText);
    expect(screen.getByText('1/1 đoạn · 100%')).toBeInTheDocument();
  });

  it('khôi phục job đang chạy sau khi renderer được nạp lại và bỏ qua job failed cũ', async () => {
    const runningJob: TranslationJobSnapshot = {
      id: 'job-running',
      updatedAt: '2026-08-12T00:00:02.000Z',
      status: 'running',
      totalSegments: 2,
      completedSegments: 1,
      translatedText: 'Phần checkpoint đã hoàn tất trước khi cửa sổ được mở lại.',
      currentSegmentIndex: 1,
      segments: [
        { id: 'segment-1', index: 0, status: 'completed' },
        { id: 'segment-2', index: 1, status: 'streaming' },
      ],
    };
    const failedJob: TranslationJobSnapshot = {
      id: 'job-failed',
      updatedAt: '2026-08-12T00:00:03.000Z',
      status: 'failed',
      totalSegments: 1,
      completedSegments: 0,
      segments: [{ id: 'failed-segment', index: 0, status: 'failed', error: 'Lỗi cũ' }],
      error: 'Job cũ đã lỗi',
    };
    const harness = installStoryTool({
      activeTranslations: [failedJob, runningJob],
      translationJob: runningJob,
    });

    render(<App />);

    expect(await screen.findByText('ChatGPT đang dịch')).toBeInTheDocument();
    expect(screen.getByText('1/2 đoạn · 50%')).toBeInTheDocument();
    expect(screen.getByLabelText('Nội dung truyện đã dịch')).toHaveValue(
      'Phần checkpoint đã hoàn tất trước khi cửa sổ được mở lại.',
    );
    await waitFor(() => expect(harness.getTranslation).toHaveBeenCalledWith('job-running'));
  });

  it('giữ checkpoint tạm dừng để tiếp tục hoặc hủy khi lượt dịch link mới bị chặn', async () => {
    const pausedJob: TranslationJobSnapshot = {
      id: 'job-paused-existing',
      updatedAt: '2026-08-14T00:33:03.000Z',
      status: 'paused',
      totalSegments: 36,
      completedSegments: 0,
      currentSegmentIndex: 0,
      segments: [
        { id: 'segment-1', index: 0, status: 'streaming' },
        { id: 'segment-2', index: 1, status: 'queued' },
      ],
    };
    const storyAnalysis = {
      analysisId: 'new-selection', site: 'timotxt' as const, inputKind: 'book' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/', bookId: '1509589610', bookTitle: 'Bộ chương mới',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [
        { id: 'new-c1', order: 0, number: 101, numberLabel: 'Chương 101', title: 'Chương mới', url: 'https://www.timotxt.com/1509589610/101.html', partUrls: ['https://www.timotxt.com/1509589610/101.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['new-c1'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({
      connectionStatus: 'ready',
      activeTranslations: [pausedJob],
      translationJob: pausedJob,
      storyAnalysis,
      storyFetch: {
        analysisId: storyAnalysis.analysisId, site: 'timotxt', bookId: storyAnalysis.bookId,
        bookTitle: storyAnalysis.bookTitle, chapters: [], combinedSource: 'Chương 101: Chương mới\n\n原文。', warnings: [],
      },
    });
    harness.startTranslation.mockRejectedValueOnce(new Error('Hãy hoàn tất hoặc hủy tác vụ dịch hiện tại trước.'));
    render(<App />);

    await screen.findByRole('button', { name: 'Tiếp tục' });
    fireEvent.click(screen.getByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText(storyAnalysis.bookTitle);
    fireEvent.click(screen.getByRole('button', { name: /(?:Chọn|Đổi) thư mục lưu/u }));
    await waitFor(() => expect(harness.chooseChapterDirectory).toHaveBeenCalledOnce());
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/u }));

    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());
    expect(await screen.findByText(/Hãy hoàn tất hoặc hủy tác vụ dịch hiện tại trước/u)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tiếp tục' })).toBeInTheDocument();
    const cancel = screen.getByRole('button', { name: 'Hủy' });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    await waitFor(() => expect(harness.cancelTranslation).toHaveBeenCalledWith('job-paused-existing'));
  });

  it('phân tích link bộ truyện, chọn mặc định toàn bộ chương và gửi đúng nội dung đã tải', async () => {
    const storyAnalysis = {
      analysisId: 'analysis-1',
      site: 'qingrenyouxi' as const,
      inputKind: 'book' as const,
      inputUrl: 'https://www.qingrenyouxi.com/book/114551.html',
      bookId: '114551',
      bookTitle: '七零新婚夜',
      bookUrl: 'https://www.qingrenyouxi.com/book/114551.html',
      catalogUrl: 'https://www.qingrenyouxi.com/book/114551.html',
      chapters: [
        { id: 'intro', order: 0, numberLabel: '', title: '内容简介', url: 'https://example/intro', partUrls: ['https://example/intro'], isIntroduction: true, selectedByDefault: false },
        { id: 'c1', order: 1, number: 1, numberLabel: '第1章', title: '重回新婚夜', url: 'https://example/1', partUrls: ['https://example/1'], isIntroduction: false, selectedByDefault: true },
        { id: 'c2', order: 2, number: 2, numberLabel: '第2章', title: '想退婚还来得及', url: 'https://example/2', partUrls: ['https://example/2'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c1', 'c2'],
      verification: 'not-needed' as const,
      notices: [],
    };
    const combinedSource = '第1章 重回新婚夜\n\n第一章内容。\n\n第2章 想退婚还来得及\n\n第二章内容。';
    const harness = installStoryTool({
      connectionStatus: 'ready',
      storyAnalysis,
      storyFetch: {
        analysisId: 'analysis-1',
        site: 'qingrenyouxi',
        bookId: '114551',
        bookTitle: '七零新婚夜',
        chapters: [],
        combinedSource,
        warnings: [],
      },
    });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));

    expect(await screen.findByText('七零新婚夜')).toBeInTheDocument();
    expect(screen.getByText((_content, element) => element?.textContent === '2 chương đã chọn')).toBeInTheDocument();
    expect(screen.getByText('内容简介')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await waitFor(() => expect(harness.chooseChapterDirectory).toHaveBeenCalledOnce());
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    await waitFor(() => expect(harness.fetchStoryChapters).toHaveBeenCalledWith({
      analysisId: 'analysis-1',
      chapterIds: expect.arrayContaining(['c1', 'c2']),
    }));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledWith(expect.objectContaining({
      source: combinedSource,
    })));
  });

  it('tải chương và chuyển sang dịch thành công ngay cả khi promptMode là custom nhưng để trống prompt', async () => {
    const storyAnalysis = {
      analysisId: 'analysis-custom-empty',
      site: 'qingrenyouxi' as const,
      inputKind: 'book' as const,
      inputUrl: 'https://www.qingrenyouxi.com/book/114551.html',
      bookId: '114551',
      bookTitle: '七零新婚夜',
      bookUrl: 'https://www.qingrenyouxi.com/book/114551.html',
      catalogUrl: 'https://www.qingrenyouxi.com/book/114551.html',
      chapters: [
        { id: 'c1', order: 1, number: 1, numberLabel: '第1章', title: '重回新婚夜', url: 'https://example/1', partUrls: ['https://example/1'], isIntroduction: false, selectedByDefault: true },
        { id: 'c2', order: 2, number: 2, numberLabel: '第2章', title: '想退婚还来得及', url: 'https://example/2', partUrls: ['https://example/2'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c1', 'c2'],
      verification: 'not-needed' as const,
      notices: [],
    };
    const combinedSource = 'Chương 1: Mở đầu\n\nBạch Mai mở cửa.';
    const harness = installStoryTool({
      connectionStatus: 'ready',
      storyAnalysis,
      storyFetch: {
        analysisId: storyAnalysis.analysisId,
        site: 'qingrenyouxi',
        bookId: '114551',
        bookTitle: storyAnalysis.bookTitle,
        chapters: [
          {
            id: 'c1',
            number: 1,
            title: 'Mở đầu',
            sourceText: 'Bạch Mai mở cửa.',
            warnings: [],
            extractedMemory: { characters: [], terms: [], locations: [], plotNodes: [] },
          },
        ],
        combinedSource,
        warnings: [],
      },
    });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));

    expect(await screen.findByText('七零新婚夜')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await waitFor(() => expect(harness.chooseChapterDirectory).toHaveBeenCalledOnce());
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');

    const customRadio = await screen.findByRole('radio', { name: /^Khác/i });
    fireEvent.click(customRadio);
    expect(customRadio).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    await waitFor(() => expect(harness.fetchStoryChapters).toHaveBeenCalledWith({
      analysisId: 'analysis-custom-empty',
      chapterIds: expect.arrayContaining(['c1', 'c2']),
    }));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledWith(expect.objectContaining({
      source: combinedSource,
      promptMode: 'custom',
      customPrompt: undefined,
    })));
  });

  it('khóa đúng số chương mặc định đang hiển thị thay vì dùng startIndex cũ của công cụ chia', async () => {
    const storyAnalysis = {
      analysisId: 'visible-default-numbering',
      site: 'qingrenyouxi' as const,
      inputKind: 'book' as const,
      inputUrl: 'https://www.qingrenyouxi.com/book/visible-default.html',
      bookId: 'visible-default',
      bookTitle: 'Kiểm tra số chương hiển thị',
      bookUrl: 'https://www.qingrenyouxi.com/book/visible-default.html',
      catalogUrl: 'https://www.qingrenyouxi.com/book/visible-default.html',
      chapters: [
        { id: 'c1', order: 0, number: 1, numberLabel: '第1章', title: 'Mở đầu', url: 'https://example/1', partUrls: ['https://example/1'], isIntroduction: false, selectedByDefault: true },
        { id: 'c2', order: 1, number: 2, numberLabel: '第2章', title: 'Tiếp theo', url: 'https://example/2', partUrls: ['https://example/2'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c1', 'c2'],
      verification: 'not-needed' as const,
      notices: [],
    };
    const combinedSource = 'Chương 1: Mở đầu\n\n第一章内容。\n\nChương 2: Tiếp theo\n\n第二章内容。';
    const harness = installStoryTool({
      connectionStatus: 'ready',
      storyAnalysis,
      storyFetch: {
        analysisId: storyAnalysis.analysisId,
        site: storyAnalysis.site,
        bookId: storyAnalysis.bookId,
        bookTitle: storyAnalysis.bookTitle,
        chapters: [],
        combinedSource,
        warnings: [],
      },
      draft: {
        source: '',
        output: '',
        promptMode: 'period',
        customPrompt: '',
        sourceMode: 'link',
        storyUrl: '',
        exportDirectory: '',
        splitConfig: {
          targetWords: 800,
          prefix: '',
          suffix: '',
          startIndex: 3,
          inputLanguage: 'vi',
          autoDetectTitle: true,
        },
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    await screen.findByText(storyAnalysis.bookTitle);
    expect(screen.getByLabelText('Số chương xuất bắt đầu')).toHaveValue(1);
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await waitFor(() => expect(harness.chooseChapterDirectory).toHaveBeenCalledOnce());
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());
    const request = harness.startTranslation.mock.calls[0]?.[0];
    expect(request).toEqual(expect.objectContaining({
      autoExport: expect.objectContaining({ startChapter: 1, endChapter: 2 }),
    }));
    expect(request?.autoExport).not.toHaveProperty('outputChapterStart');

    const first = Array.from({ length: 800 }, (_, index) => `mot${index + 1}`).join(' ');
    const second = Array.from({ length: 800 }, (_, index) => `hai${index + 1}`).join(' ');
    act(() => harness.emit({
      jobId: 'job-1',
      type: 'segment-completed',
      timestamp: 1,
      payload: {
        translatedText: `Chương 1: Mở đầu\n${first}\n\nChương 2: Tiếp theo\n${second}`,
        job: {
          status: 'running',
          autoExport: request?.autoExport,
          segments: [
            { id: 'segment-1', index: 0, status: 'completed' },
            { id: 'segment-2', index: 1, status: 'streaming' },
          ],
        },
      },
    }));
    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalled());
    expect(harness.exportChapters.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      chapters: expect.arrayContaining([
        expect.objectContaining({ index: 1, title: 'Chương 1: Mở đầu' }),
      ]),
    }));
  });

  it('chặn tải và tạo job khi thư mục export từ draft không còn tồn tại', async () => {
    const storyAnalysis = {
      analysisId: 'analysis-missing-directory', site: 'xbanxia' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.xbanxia.cc/books/420871/73048292.html', bookId: '420871', bookTitle: 'Kiểm tra thư mục',
      bookUrl: 'https://www.xbanxia.cc/books/420871.html', catalogUrl: 'https://www.xbanxia.cc/books/420871.html',
      chapters: [{ id: 'c1', order: 0, number: 1, numberLabel: '第1章', title: 'Mở đầu', url: 'https://www.xbanxia.cc/books/420871/73048292.html', partUrls: ['https://www.xbanxia.cc/books/420871/73048292.html'], isIntroduction: false, selectedByDefault: true }],
      defaultSelectedChapterIds: ['c1'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({
      connectionStatus: 'ready',
      storyAnalysis,
      storyFetch: { analysisId: storyAnalysis.analysisId, site: 'xbanxia', bookId: '420871', bookTitle: storyAnalysis.bookTitle, chapters: [], combinedSource: 'Không được tải.', warnings: [] },
      draft: {
        source: '', output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link', storyUrl: storyAnalysis.inputUrl,
        exportDirectory: 'D:\\Đã mất', autoExportJobId: '', exportedRecords: [], originalExportedRecords: [],
      },
    });
    harness.validateChapterDirectory.mockRejectedValueOnce(new Error('Không tìm thấy thư mục xuất; không thể bắt đầu dịch. Thư mục xuất không tồn tại.'));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText(storyAnalysis.bookTitle);
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/u }));

    expect(await screen.findByText(/Không tìm thấy thư mục xuất; không thể bắt đầu dịch/u)).toBeInTheDocument();
    expect(harness.fetchStoryChapters).not.toHaveBeenCalled();
    expect(harness.startTranslation).not.toHaveBeenCalled();
  });

  it('kết nối trình duyệt mặc định cho Huliwang rồi tự phân tích lại link', async () => {
    const huliwangUrl = 'https://m.huliwang.net/1703891/1.html';
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValueOnce(new Error(
      'Cloudflare chỉ chấp nhận phiên trình duyệt thông thường.',
    )).mockResolvedValueOnce({
      analysisId: 'huli-paired',
      site: 'huliwang',
      inputKind: 'chapter',
      inputUrl: huliwangUrl,
      bookId: '1703891',
      bookTitle: 'Truyện Huliwang đã kết nối',
      bookUrl: 'https://m.huliwang.net/1703891/',
      catalogUrl: 'https://m.huliwang.net/dir/1703891.html',
      chapters: [{
        id: 'huliwang:1703891:1', order: 0, number: 1, numberLabel: 'Chương 1', title: 'Mở đầu',
        url: huliwangUrl, partUrls: [huliwangUrl], isIntroduction: false, selectedByDefault: true,
      }],
      defaultSelectedChapterIds: ['huliwang:1703891:1'],
      verification: 'not-needed',
      notices: [],
    });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: huliwangUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    const connectDefaultBrowser = await screen.findByRole('button', { name: 'Kết nối trình duyệt mặc định' });
    expect(screen.getByText('Huliwang cần Microsoft Edge hoặc Google Chrome và profile bạn dùng hằng ngày.')).toBeInTheDocument();
    expect(screen.getByText(/edge:\/\/extensions[\s\S]*chrome:\/\/extensions/iu)).toBeInTheDocument();
    expect(screen.getByText(/Tool không dùng Cốc Cốc cho bước này/u)).toBeInTheDocument();
    expect(screen.getByText(/Huli Browser Helper nằm ngay cạnh ToolDichTruyen\.exe/u)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mở thư mục tiện ích' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chuyển sang Dán nội dung' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mở thư mục tiện ích' }));
    await waitFor(() => expect(harness.revealHuliBrowserHelper).toHaveBeenCalledOnce());
    expect(await screen.findByText(/Đã mở thư mục tiện ích Huliwang/u)).toBeInTheDocument();

    fireEvent.click(connectDefaultBrowser);
    await waitFor(() => expect(harness.openManualStoryVerification).toHaveBeenCalledWith(huliwangUrl));
    await waitFor(() => expect(harness.analyzeStoryUrl).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Truyện Huliwang đã kết nối')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kết nối trình duyệt mặc định' })).not.toBeInTheDocument();
  });

  it('kết nối trình duyệt mặc định cho XSZJ rồi tự phân tích lại link', async () => {
    const xszjUrl = 'https://xszj.org/b/485734';
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValueOnce(new Error(
      'XSZJ/爱下电子书 yêu cầu xác minh thủ công trong trình duyệt mặc định.',
    )).mockResolvedValueOnce({
      analysisId: 'xszj-paired',
      site: 'xszj',
      inputKind: 'book',
      inputUrl: xszjUrl,
      bookId: '485734',
      bookTitle: 'Truyện XSZJ đã kết nối',
      bookUrl: xszjUrl,
      catalogUrl: 'https://xszj.org/b/485734/cs/1',
      chapters: [{
        id: 'xszj:485734:856451', order: 0, number: 1, numberLabel: 'Chương 1', title: 'Mở đầu',
        url: 'https://xszj.org/b/485734/c/856451', partUrls: ['https://xszj.org/b/485734/c/856451'], isIntroduction: false, selectedByDefault: true,
      }],
      defaultSelectedChapterIds: ['xszj:485734:856451'],
      verification: 'not-needed',
      notices: [],
    });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: xszjUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    expect(await screen.findByText('XSZJ/爱下电子书 cần Microsoft Edge hoặc Google Chrome và profile bạn dùng hằng ngày.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối trình duyệt mặc định' }));
    await waitFor(() => expect(harness.openManualStoryVerification).toHaveBeenCalledWith(xszjUrl));
    await waitFor(() => expect(harness.analyzeStoryUrl).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Truyện XSZJ đã kết nối')).toBeInTheDocument();
  });

  it('offers default browser pairing when the Huli helper version is stale', async () => {
    const huliwangUrl = 'https://m.huliwang.net/1703891/1.html';
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValueOnce(new Error(
      'Huli Browser Helper needs Reload version 1.0.2.',
    ));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: huliwangUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    expect(await screen.findByText(/Huli Browser Helper needs Reload version 1\.0\.2/u)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kết nối trình duyệt mặc định' })).toBeInTheDocument();
  });

  it('khóa thao tác xung đột trong lúc chờ tiện ích trình duyệt ghép nối', async () => {
    const huliwangUrl = 'https://m.huliwang.net/1703891/1.html';
    let finishPairing: (() => void) | undefined;
    const pairing = new Promise<void>((resolve) => { finishPairing = resolve; });
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValue(new Error('Cloudflare đang kiểm tra trình duyệt.'));
    harness.openManualStoryVerification.mockReturnValueOnce(pairing);
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: huliwangUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    fireEvent.click(await screen.findByRole('button', { name: 'Kết nối trình duyệt mặc định' }));

    expect(await screen.findByText('Đang chờ trình duyệt mặc định kết nối…')).toBeInTheDocument();
    expect(screen.getByLabelText('Link bộ truyện hoặc chương truyện')).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Phân tích$/u })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Chuyển sang Dán nội dung' })).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Dán nội dung' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mở thư mục tiện ích' })).toBeEnabled();

    await act(async () => { finishPairing?.(); });
    await waitFor(() => expect(harness.analyzeStoryUrl).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: 'Kết nối trình duyệt mặc định' })).toBeEnabled();
  });

  it('báo rõ khi hết thời gian chờ tiện ích trình duyệt', async () => {
    const huliwangUrl = 'https://m.huliwang.net/1703891/1.html';
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValueOnce(new Error('Cloudflare đang kiểm tra trình duyệt.'));
    harness.openManualStoryVerification.mockRejectedValueOnce(new Error(
      'Hết thời gian chờ kết nối tiện ích Huliwang. Hãy kiểm tra tiện ích đã được cài trong trình duyệt mặc định rồi thử lại.',
    ));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: huliwangUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    fireEvent.click(await screen.findByRole('button', { name: 'Kết nối trình duyệt mặc định' }));

    expect(await screen.findByText(/Hết thời gian chờ kết nối tiện ích Huliwang/u)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kết nối trình duyệt mặc định' })).toBeEnabled();
    expect(harness.analyzeStoryUrl).toHaveBeenCalledTimes(1);
  });

  it('không hiện nút Edge thủ công cho lỗi Cloudflare ở website khác', async () => {
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValueOnce(new Error('Cloudflare chưa hoàn tất xác minh thụ động.'));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: 'https://www.qingrenyouxi.com/book/114551/33074751.html' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    await screen.findByText(/Cloudflare chưa hoàn tất xác minh thụ động/u);
    expect(screen.queryByRole('button', { name: 'Kết nối trình duyệt mặc định' })).not.toBeInTheDocument();
  });

  it.each([
    ['https://www.timotxt.com/1509589610/13.html', true],
    ['https://www.timotxt.com/0108567756/dir', true],
    ['https://www.qingrenyouxi.com/1234567/12.html', false],
    ['https://www.novel543.com/1013669909/8096_1_2.html', true],
    ['https://xszj.org/b/123456/c/1', true],
    ['https://m.huliwang.net/1703891/1.html', true],
    // Unknown mirror host: the path shape is the only available signal.
    ['https://mirror.example/1703891/1.html', true],
  ])('phân loại nguồn cần xác minh thủ công cho %s', async (url, expected) => {
    const harness = installStoryTool();
    harness.analyzeStoryUrl.mockRejectedValueOnce(new Error('Cloudflare chưa hoàn tất xác minh thụ động.'));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), { target: { value: url } });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));

    await screen.findByText(/Cloudflare chưa hoàn tất xác minh thụ động/u);
    const button = screen.queryByRole('button', { name: 'Kết nối trình duyệt mặc định' });
    expect(button !== null).toBe(expected);
  });

  it('hiện lại kết nối trình duyệt khi companion Huliwang mất giữa lúc tải', async () => {
    const huliwangUrl = 'https://m.huliwang.net/1703891/1.html';
    const storyAnalysis = {
      analysisId: 'huli-disconnected', site: 'huliwang' as const, inputKind: 'chapter' as const,
      inputUrl: huliwangUrl, bookId: '1703891', bookTitle: 'Huliwang',
      bookUrl: 'https://m.huliwang.net/1703891/', catalogUrl: 'https://m.huliwang.net/dir/1703891.html',
      chapters: [{
        id: 'huliwang:1703891:1', order: 0, number: 1, numberLabel: 'Chương 1', title: 'Mở đầu',
        url: huliwangUrl, partUrls: [huliwangUrl], isIntroduction: false, selectedByDefault: true,
      }],
      defaultSelectedChapterIds: ['huliwang:1703891:1'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({ connectionStatus: 'ready', storyAnalysis });
    harness.fetchStoryChapters.mockRejectedValueOnce(new Error(
      'Tiện ích Huliwang mất kết nối với trình duyệt mặc định.',
    ));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), { target: { value: huliwangUrl } });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    expect(await screen.findByText('Huliwang')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await waitFor(() => expect(harness.chooseChapterDirectory).toHaveBeenCalledOnce());
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    expect(await screen.findByRole('button', { name: 'Kết nối lại' })).toBeEnabled();
    expect(screen.getAllByText(/Tiện ích Huliwang mất kết nối với trình duyệt mặc định/u).length).toBeGreaterThan(0);
    expect(screen.queryByText('Huliwang cần Microsoft Edge hoặc Google Chrome và profile bạn dùng hằng ngày.')).not.toBeInTheDocument();
    expect(screen.getAllByText(/tiếp tục tải và dịch/u).length).toBeGreaterThan(0);
    expect(harness.startTranslation).not.toHaveBeenCalled();
  });

  it('hiển thị hai tùy chọn xuất link mặc định bật và lưu lựa chọn tắt vào draft', async () => {
    const storyAnalysis = {
      analysisId: 'export-options-default', site: 'timotxt' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/13.html', bookId: '1509589610', bookTitle: 'Tùy chọn xuất',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [
        { id: 'c13', order: 1, number: 13, numberLabel: 'Chương 13', title: 'Gặp lại', url: 'https://www.timotxt.com/1509589610/13.html', partUrls: ['https://www.timotxt.com/1509589610/13.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c13'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({ storyAnalysis });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));
    await screen.findByText(storyAnalysis.bookTitle);

    const originalCopy = screen.getByRole('checkbox', { name: /Lưu chương dịch gốc chưa chia/i });
    const combinedFile = screen.getByRole('checkbox', { name: /Xuất file tổng hợp chương đã chia/i });
    // Existing drafts have no option fields.  They must receive the new
    // default rather than silently losing either export format.
    expect(originalCopy).toBeChecked();
    expect(combinedFile).toBeChecked();

    fireEvent.click(originalCopy);
    fireEvent.click(combinedFile);
    expect(originalCopy).not.toBeChecked();
    expect(combinedFile).not.toBeChecked();

    await waitFor(() => {
      const savedDrafts = vi.mocked(harness.api.saveDraft).mock.calls.map(([draft]) => draft as {
        exportOriginalChapters?: boolean;
        exportCombinedChapters?: boolean;
      });
      expect(savedDrafts.some((draft) => (
        draft.exportOriginalChapters === false && draft.exportCombinedChapters === false
      ))).toBe(true);
    });
  });

  it('khôi phục các tùy chọn xuất link đã lưu trong draft', async () => {
    const storyAnalysis = {
      analysisId: 'export-options-saved', site: 'timotxt' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/14.html', bookId: '1509589610', bookTitle: 'Tùy chọn đã lưu',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [
        { id: 'c14', order: 1, number: 14, numberLabel: 'Chương 14', title: 'Tiếp theo', url: 'https://www.timotxt.com/1509589610/14.html', partUrls: ['https://www.timotxt.com/1509589610/14.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c14'], verification: 'not-needed' as const, notices: [],
    };
    installStoryTool({
      storyAnalysis,
      draft: {
        sourceMode: 'link',
        storyUrl: storyAnalysis.inputUrl,
        exportOriginalChapters: false,
        exportCombinedChapters: false,
      },
    });
    render(<App />);

    await screen.findByDisplayValue(storyAnalysis.inputUrl);
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));
    await screen.findByText(storyAnalysis.bookTitle);

    expect(screen.getByRole('checkbox', { name: /Lưu chương dịch gốc chưa chia/i })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Xuất file tổng hợp chương đã chia/i })).not.toBeChecked();
  });

  it('hiển thị Xbanxia như nguồn thứ tư và không chọn mục tác phẩm liên quan', async () => {
    const storyAnalysis = {
      analysisId: 'xbanxia-analysis',
      site: 'xbanxia' as const,
      inputKind: 'book' as const,
      inputUrl: 'https://www.xbanxia.cc/books/143300.html',
      bookId: '143300',
      bookTitle: '嫁給殘疾皇子後',
      author: '李寂v5',
      bookUrl: 'https://www.xbanxia.cc/books/143300.html',
      catalogUrl: 'https://www.xbanxia.cc/books/143300.html',
      chapters: [
        { id: 'related', order: 0, numberLabel: '作品相關', title: '作品相關', url: 'https://www.xbanxia.cc/books/143300/28251880.html', partUrls: ['https://www.xbanxia.cc/books/143300/28251880.html'], isIntroduction: true, selectedByDefault: false },
        { id: 'chapter-1', order: 1, number: 1, numberLabel: '第1章', title: '替婚', url: 'https://www.xbanxia.cc/books/143300/28251886.html', partUrls: ['https://www.xbanxia.cc/books/143300/28251886.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['chapter-1'],
      verification: 'not-needed' as const,
      notices: [],
    };
    installStoryTool({ storyAnalysis });
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    expect(screen.getByPlaceholderText(/Xbanxia/u)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));

    expect(await screen.findByText('嫁給殘疾皇子後')).toBeInTheDocument();
    expect(screen.getByText(/Xbanxia · 1 chương · 李寂v5/u)).toBeInTheDocument();
    expect(screen.getByText((_content, element) => element?.textContent === '1 chương đã chọn')).toBeInTheDocument();
    expect((screen.getAllByText('作品相關')[0]?.closest('label')?.querySelector('input') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByText('替婚').closest('label')?.querySelector('input') as HTMLInputElement).checked).toBe(true);
  });

  it('liệt kê và nhận diện Novel543 đúng tên nguồn', async () => {
    const storyAnalysis = {
      analysisId: 'novel543-analysis',
      site: 'novel543' as const,
      inputKind: 'book' as const,
      inputUrl: 'https://www.novel543.com/1013669909/',
      bookId: '1013669909',
      bookTitle: '驚！下鄉的女知青竟是頂級雇傭兵',
      bookUrl: 'https://www.novel543.com/1013669909/',
      catalogUrl: 'https://www.novel543.com/1013669909/dir',
      chapters: [
        { id: 'novel543:1013669909:8096_1', order: 0, number: 1, numberLabel: '第1章', title: '穿越重生', url: 'https://www.novel543.com/1013669909/8096_1.html', partUrls: ['https://www.novel543.com/1013669909/8096_1.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['novel543:1013669909:8096_1'],
      verification: 'not-needed' as const,
      notices: [],
    };
    installStoryTool({ storyAnalysis });
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Website hỗ trợ' }));
    expect(screen.getByRole('dialog', { name: 'Website được hỗ trợ' })).toHaveTextContent('Novel543');
    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), { target: { value: storyAnalysis.inputUrl } });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));
    expect(await screen.findByText(/Novel543 · 1 chương/u)).toBeInTheDocument();
  });

  it('chọn khoảng theo vị trí mục lục dù số chương bị nhảy và có phần giới thiệu', async () => {
    const storyAnalysis = {
      analysisId: 'range-analysis', site: 'timotxt' as const, inputKind: 'book' as const,
      inputUrl: 'https://www.timotxt.com/book123/', bookId: 'book123', bookTitle: 'Truyện range',
      bookUrl: 'https://www.timotxt.com/book123/', catalogUrl: 'https://www.timotxt.com/book123/dir',
      chapters: [
        { id: 'intro', order: 0, numberLabel: '', title: 'Nội dung giới thiệu', url: 'https://x/intro', partUrls: ['https://x/intro'], isIntroduction: true, selectedByDefault: false },
        { id: 'c10', order: 1, number: 10, numberLabel: 'Chương 10', title: 'A', url: 'https://x/10', partUrls: ['https://x/10'], isIntroduction: false, selectedByDefault: true },
        { id: 'c99', order: 2, number: 99, numberLabel: 'Chương 99', title: 'B', url: 'https://x/99', partUrls: ['https://x/99'], isIntroduction: false, selectedByDefault: true },
        { id: 'cx', order: 3, numberLabel: 'Ngoại truyện', title: 'C', url: 'https://x/x', partUrls: ['https://x/x'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c10', 'c99', 'cx'], verification: 'not-needed' as const, notices: [],
    };
    installStoryTool({ storyAnalysis });
    render(<App />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));
    await screen.findByText('Truyện range');
    fireEvent.change(screen.getByLabelText('Từ chương'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Đến chương'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Áp dụng' }));

    expect(screen.getByText((_content, element) => element?.textContent === '2 chương đã chọn')).toBeInTheDocument();
    expect((screen.getByText('A').closest('label')?.querySelector('input') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByText('B').closest('label')?.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByText('C').closest('label')?.querySelector('input') as HTMLInputElement).checked).toBe(true);
  });

  it('tự chia 750–800 chữ và xuất từng TXT sau khi job link hoàn tất', async () => {
    const words = Array.from({ length: 1500 }, (_, index) => `tu${index + 1}`)
      .reduce((lines, word, index) => {
        const line = Math.floor(index / 10);
        lines[line] = `${lines[line] ?? ''}${lines[line] ? ' ' : ''}${word}`;
        return lines;
      }, [] as string[])
      .join('\n');
    const harness = installStoryTool({
      draft: {
        source: '原文',
        output: '',
        promptMode: 'period',
        customPrompt: '',
        sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/',
        exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'job-web',
        exportedRecords: [],
        splitConfig: {
          targetWords: 800,
          prefix: '',
          suffix: '',
          startIndex: 1,
          inputLanguage: 'vi',
          autoDetectTitle: false,
        },
      },
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });

    act(() => {
      harness.emit({
        jobId: 'job-web',
        type: 'job-completed',
        timestamp: 4,
        payload: {
          translatedText: `Chương 1: Hôm nay anh đã về\n${words}`,
          job: { status: 'completed', segments: [{ id: 's1', index: 0, status: 'completed' }] },
        },
      });
    });

    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    const request = harness.exportChapters.mock.calls[0]?.[0] as {
      directory: string;
      chapters: Array<{ title: string; wordCount: number }>;
    };
    expect(request.directory).toBe('D:\\Truyện đã dịch');
    expect(request.chapters).toHaveLength(2);
    expect(request.chapters.every((chapter) => chapter.wordCount >= 750 && chapter.wordCount <= 800)).toBe(true);
    expect(request.chapters.map((chapter) => chapter.title)).toEqual([
      'Chương 1: Hôm nay anh đã về (1)',
      'Chương 2: Hôm nay anh đã về (2)',
    ]);
  });

  it('khôi phục job link đã hoàn tất sau khi mở lại app và tiếp tục lưu file', async () => {
    const first = Array.from({ length: 750 }, (_, index) => `mot${index}`).join(' ');
    const second = Array.from({ length: 750 }, (_, index) => `hai${index}`).join(' ');
    const translatedText = `Chương 5: Gặp lại\n${first}\n\n${second}`;
    const harness = installStoryTool({
      draft: {
        source: '原文',
        output: '',
        promptMode: 'period',
        customPrompt: '',
        sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/13.html',
        exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'job-restart',
        exportedRecords: [],
      },
      translationJob: {
        id: 'job-restart',
        updatedAt: '2026-08-12T01:00:00.000Z',
        status: 'completed',
        totalSegments: 1,
        completedSegments: 1,
        segments: [{ id: 'segment-1', index: 0, status: 'completed' }],
        translatedText,
      },
    });

    render(<App />);

    await waitFor(() => expect(harness.getTranslation).toHaveBeenCalledWith('job-restart'));
    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    expect(harness.exportChapters.mock.calls[0]?.[0]).toMatchObject({
      directory: 'D:\\Truyện đã dịch',
      chapters: [
        expect.objectContaining({ index: 5, title: 'Chương 5: Gặp lại (1)', wordCount: 750 }),
        expect.objectContaining({ index: 6, title: 'Chương 6: Gặp lại (2)', wordCount: 750 }),
      ],
    });
  });

  it('không nạp checkpoint hoàn tất dung lượng lớn khi thư mục xuất cũ đã mất', async () => {
    const harness = installStoryTool({
      draft: {
        source: '原文',
        output: 'Chương 1: Đã dịch\nNội dung.',
        promptMode: 'period',
        customPrompt: '',
        sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/',
        exportDirectory: 'D:\\Thu-muc-da-mat',
        autoExportResolvedDirectory: 'D:\\Thu-muc-da-mat',
        autoExportJobId: 'job-stale-completed',
        exportedRecords: [],
      },
      translationJob: {
        id: 'job-stale-completed',
        updatedAt: '2026-08-24T00:00:00.000Z',
        status: 'completed',
        totalSegments: 1,
        completedSegments: 1,
        segments: [{ id: 's1', index: 0, status: 'completed' }],
        translatedText: 'Chương 1: Đã dịch\nNội dung.',
      },
    });
    harness.validateChapterDirectory.mockRejectedValueOnce(new Error('Thư mục xuất không tồn tại.'));

    render(<App />);

    expect(await screen.findByText(/Thư mục bạn chọn sau đó chỉ áp dụng cho lượt dịch mới/u)).toBeInTheDocument();
    expect(harness.getTranslation).not.toHaveBeenCalled();
  });

  it('không dùng thư mục vừa chọn cho truyện mới để phát lại checkpoint hoàn tất cũ', async () => {
    const oldDirectory = 'D:\\Checkpoint cũ';
    const newDirectory = 'D:\\Truyện đã dịch';
    const newStoryUrl = 'https://www.timotxt.com/1509589610/';
    const storyAnalysis = {
      analysisId: 'new-story-after-stale-checkpoint', site: 'timotxt' as const, inputKind: 'book' as const,
      inputUrl: newStoryUrl, bookId: '1509589610', bookTitle: 'Truyện mới',
      bookUrl: newStoryUrl, catalogUrl: `${newStoryUrl}dir`,
      chapters: [{
        id: 'new-c1', order: 0, number: 1, numberLabel: 'Chương 1', title: 'Mở đầu',
        url: `${newStoryUrl}1.html`, partUrls: [`${newStoryUrl}1.html`], isIntroduction: false, selectedByDefault: true,
      }],
      defaultSelectedChapterIds: ['new-c1'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({
      storyAnalysis,
      draft: {
        source: '旧原文', output: 'Chương 1: Bản dịch cũ\nNội dung cũ.', promptMode: 'period', customPrompt: '',
        sourceMode: 'link', storyUrl: 'https://www.xbanxia.cc/books/old.html',
        exportDirectory: oldDirectory, autoExportResolvedDirectory: oldDirectory,
        autoExportJobId: 'job-old-completed', exportedRecords: [], originalExportedRecords: [],
      },
      translationJob: {
        id: 'job-old-completed', updatedAt: '2026-08-24T00:00:00.000Z', status: 'completed',
        totalSegments: 1, completedSegments: 1,
        segments: [{ id: 'old-s1', index: 0, status: 'completed' }],
        translatedText: 'Chương 1: Bản dịch cũ\nNội dung cũ.',
      },
    });
    harness.validateChapterDirectory.mockImplementation(async (directory: string) => {
      if (directory === oldDirectory) throw new Error('Thư mục checkpoint cũ không tồn tại.');
      return { directory };
    });

    render(<App />);
    expect(await screen.findByText(/Thư mục bạn chọn sau đó chỉ áp dụng cho lượt dịch mới/u)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), { target: { value: newStoryUrl } });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText('Truyện mới');
    fireEvent.click(screen.getByRole('button', { name: /(?:Chọn|Đổi) thư mục lưu/u }));

    await waitFor(() => expect(harness.chooseChapterDirectory).toHaveBeenCalledOnce());
    expect(screen.getByText(newDirectory)).toBeInTheDocument();
    expect(harness.getTranslation).not.toHaveBeenCalled();
    expect(harness.exportChapters).not.toHaveBeenCalled();

    await waitFor(() => {
      const savedDrafts = vi.mocked(harness.api.saveDraft).mock.calls.map(([draft]) => draft as {
        exportDirectory?: string;
        autoExportResolvedDirectory?: string;
      });
      expect(savedDrafts).toContainEqual(expect.objectContaining({
        exportDirectory: newDirectory,
        autoExportResolvedDirectory: oldDirectory,
      }));
    });
  });

  it('giữ thư mục mới trên biểu mẫu khi checkpoint cũ hoàn tất khôi phục đồng thời', async () => {
    const oldDirectory = 'D:\\Checkpoint đang hoàn tất';
    const newDirectory = 'D:\\Truyện đã dịch';
    const words = Array.from({ length: 800 }, (_, index) => `tu${index + 1}`).join(' ');
    let releaseValidation!: () => void;
    const validationBarrier = new Promise<void>((resolve) => { releaseValidation = resolve; });
    const storyAnalysis = {
      analysisId: 'new-story-during-recovery', site: 'timotxt' as const, inputKind: 'book' as const,
      inputUrl: 'https://www.timotxt.com/new/', bookId: 'new', bookTitle: 'Truyện kế tiếp',
      bookUrl: 'https://www.timotxt.com/new/', catalogUrl: 'https://www.timotxt.com/new/dir',
      chapters: [{ id: 'next-c1', order: 0, number: 1, numberLabel: 'Chương 1', title: 'Mới', url: 'https://www.timotxt.com/new/1.html', partUrls: ['https://www.timotxt.com/new/1.html'], isIntroduction: false, selectedByDefault: true }],
      defaultSelectedChapterIds: ['next-c1'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({
      storyAnalysis,
      draft: {
        source: 'Chương 1: Cũ\n原文', output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/old/', exportDirectory: oldDirectory,
        autoExportResolvedDirectory: oldDirectory, autoExportJobId: 'job-recovery-race',
        exportOriginalChapters: false, exportCombinedChapters: false,
        exportedRecords: [], originalExportedRecords: [],
      },
      translationJob: {
        id: 'job-recovery-race', createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:01:00.000Z',
        status: 'completed', totalSegments: 1, completedSegments: 1,
        sourceText: 'Chương 1: Cũ\n原文', translatedText: `Chương 1: Cũ\n${words}`,
        segments: [{ id: 's1', index: 0, status: 'completed' }],
        autoExport: {
          directory: oldDirectory, startChapter: 1, endChapter: 1, sourceChapterNumbers: [1],
          exportOriginalChapters: false, exportCombinedChapters: false,
          omitOutputChapterTitles: false,
        },
      },
    });
    harness.validateChapterDirectory.mockImplementation(async (directory: string) => {
      if (directory === oldDirectory) await validationBarrier;
      return { directory };
    });

    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });
    fireEvent.click(screen.getByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), { target: { value: storyAnalysis.inputUrl } });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText('Truyện kế tiếp');
    fireEvent.click(screen.getByRole('button', { name: /(?:Chọn|Đổi) thư mục lưu/u }));
    await waitFor(() => expect(screen.getByText(newDirectory)).toBeInTheDocument());

    releaseValidation();
    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    expect(harness.exportChapters).toHaveBeenCalledWith(expect.objectContaining({ directory: oldDirectory }));
    expect(screen.getByText(newDirectory)).toBeInTheDocument();
  });

  it('dò checkpoint khi app đóng trước lúc renderer nhận jobId', async () => {
    const startedAt = Date.parse('2026-08-12T02:00:00.000Z');
    const translatedText = `Chương 1: Khôi phục\n${Array.from({ length: 750 }, (_, i) => `tu${i}`).join(' ')}`;
    const completedJob: TranslationJobSnapshot = {
      id: 'job-discovered',
      createdAt: '2026-08-12T02:00:01.000Z',
      updatedAt: '2026-08-12T02:01:00.000Z',
      status: 'completed',
      totalSegments: 1,
      completedSegments: 1,
      segments: [{ id: 's1', index: 0, status: 'completed' }],
      translatedText,
    };
    const harness = installStoryTool({
      activeTranslations: [completedJob],
      draft: {
        source: '原文', output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/',
        exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'pending', autoExportStartedAt: startedAt, exportedRecords: [],
      },
    });

    render(<App />);

    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    expect(harness.exportChapters.mock.calls[0]?.[0]).toMatchObject({
      directory: 'D:\\Truyện đã dịch',
      chapters: [expect.objectContaining({ index: 1, wordCount: 750 })],
    });
  });

  it('xóa cờ chờ auto-export bền vững khi không khởi tạo được job dịch link', async () => {
    const storyAnalysis = {
      analysisId: 'start-failure-analysis', site: 'timotxt' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/13.html', bookId: '1509589610', bookTitle: 'Truyện lỗi khởi tạo',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [
        { id: 'c13', order: 1, number: 13, numberLabel: 'Chương 13', title: 'Gặp lại', url: 'https://www.timotxt.com/1509589610/13.html', partUrls: ['https://www.timotxt.com/1509589610/13.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c13'], verification: 'not-needed' as const, notices: [],
    };
    const harness = installStoryTool({
      connectionStatus: 'ready',
      storyAnalysis,
      storyFetch: {
        analysisId: storyAnalysis.analysisId, site: 'timotxt', bookId: storyAnalysis.bookId,
        bookTitle: storyAnalysis.bookTitle, chapters: [], combinedSource: 'Chương 13: Gặp lại\n\n原文。', warnings: [],
      },
    });
    harness.startTranslation.mockRejectedValueOnce(new Error('Không tạo được job thử nghiệm.'));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }));
    await screen.findByText(storyAnalysis.bookTitle);
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    expect(await screen.findByText('Không tạo được job thử nghiệm.')).toBeInTheDocument();
    const savedDrafts = vi.mocked(harness.api.saveDraft).mock.calls.map(([draft]) => draft as {
      autoExportJobId?: string;
      autoExportStartedAt?: number;
    });
    expect(savedDrafts.some((draft) => draft.autoExportJobId === 'pending')).toBe(true);
    expect(savedDrafts.some((draft) => draft.autoExportJobId === '' && draft.autoExportStartedAt === 0)).toBe(true);
  });

  it('giữ catalog gọn và tiếp tục tải chương sau khi kết nối lại Browser Helper từ lỗi fetch TimoTXT', async () => {
    const storyAnalysis = {
      analysisId: 'timotxt-fetch-reconnect', site: 'timotxt' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/318.html', bookId: '1509589610', bookTitle: '村女吴秀丽',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [
        { id: 'c318', order: 317, number: 318, numberLabel: 'Chương 318', title: '夜晚，城墙下', url: 'https://www.timotxt.com/1509589610/318.html', partUrls: ['https://www.timotxt.com/1509589610/318.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c318'], verification: 'not-needed' as const, notices: [],
    };
    const storyFetch = {
      analysisId: storyAnalysis.analysisId, site: 'timotxt' as const, bookId: storyAnalysis.bookId,
      bookTitle: storyAnalysis.bookTitle,
      chapters: [{
        id: 'c318', order: 317, number: 318, title: '夜晚，城墙下',
        sourceText: 'Chương 318\n夜色很深，城墙下的脚步声越来越近，这是一段足够长的原文。',
        sourceUrls: ['https://www.timotxt.com/1509589610/318.html'],
        warnings: [],
      }],
      combinedSource: 'Chương 318: 夜晚，城墙下\n\n夜色很深，城墙下的脚步声越来越近，这是一段足够长的原文。',
      warnings: [],
    };
    const harness = installStoryTool({ connectionStatus: 'ready', storyAnalysis, storyFetch });
    harness.fetchStoryChapters
      .mockRejectedValueOnce(new Error('Tiện ích trình duyệt không thể đọc trang TimoTXT. Browser Helper cần kết nối lại.'))
      .mockResolvedValueOnce(storyFetch);
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText(storyAnalysis.bookTitle);
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    expect((await screen.findAllByText(/Tiện ích trình duyệt không thể đọc trang TimoTXT/u)).length).toBeGreaterThan(0);
    expect(screen.queryByText('TimoTXT cần Microsoft Edge hoặc Google Chrome và profile bạn dùng hằng ngày.')).not.toBeInTheDocument();
    expect(screen.getByText(storyAnalysis.bookTitle)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối lại' }));

    await waitFor(() => expect(harness.openManualStoryVerification).toHaveBeenCalledWith(storyAnalysis.inputUrl));
    await waitFor(() => expect(harness.fetchStoryChapters).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());
    expect(harness.analyzeStoryUrl).toHaveBeenCalledTimes(1);
  });

  it('cho phép tải lại chương TimoTXT trên đúng tab đang xác minh mà không ghép nối lại', async () => {
    const storyAnalysis = {
      analysisId: 'timotxt-fetch-passive', site: 'timotxt' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/1.html', bookId: '1509589610', bookTitle: '村女吴秀丽',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [{
        id: 'c1', order: 0, number: 1, numberLabel: 'Chương 1', title: '夜晚，槐樹下',
        url: 'https://www.timotxt.com/1509589610/1.html', partUrls: ['https://www.timotxt.com/1509589610/1.html'], isIntroduction: false, selectedByDefault: true,
      }],
      defaultSelectedChapterIds: ['c1'], verification: 'not-needed' as const, notices: [],
    };
    const storyFetch = {
      analysisId: storyAnalysis.analysisId, site: 'timotxt' as const, bookId: storyAnalysis.bookId,
      bookTitle: storyAnalysis.bookTitle,
      chapters: [{
        id: 'c1', order: 0, number: 1, title: '夜晚，槐樹下',
        sourceText: 'Chương 1\nĐoạn nội dung đủ dài để kiểm thử luồng tiếp tục tải chương.',
        sourceUrls: ['https://www.timotxt.com/1509589610/1.html'], warnings: [],
      }],
      combinedSource: 'Chương 1: 夜晚，槐樹下\n\nĐoạn nội dung đủ dài để kiểm thử luồng tiếp tục tải chương.',
      warnings: [],
    };
    const harness = installStoryTool({ connectionStatus: 'ready', storyAnalysis, storyFetch });
    harness.fetchStoryChapters
      .mockRejectedValueOnce(new Error('TimoTXT chưa hoàn tất xác minh thụ động. Hãy giữ nguyên tab Browser Helper, chờ trang hiện nội dung rồi bấm Tải lại chương.'))
      .mockResolvedValueOnce(storyFetch);
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), { target: { value: storyAnalysis.inputUrl } });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText(storyAnalysis.bookTitle);
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    const retry = await screen.findByRole('button', { name: 'Tải lại chương' });
    expect(screen.queryByRole('button', { name: 'Kết nối lại' })).not.toBeInTheDocument();
    expect(await screen.findByText(/Hoàn tất xác minh trong tab hiện tại/iu)).toBeInTheDocument();
    fireEvent.click(retry);
    await waitFor(() => expect(harness.fetchStoryChapters).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());
    expect(harness.openManualStoryVerification).not.toHaveBeenCalled();
  });

  it('hiện lỗi version Browser Helper thật trong catalog TimoTXT thay vì cảnh báo kết nối chung', async () => {
    const storyAnalysis = {
      analysisId: 'timotxt-stale-helper', site: 'timotxt' as const, inputKind: 'chapter' as const,
      inputUrl: 'https://www.timotxt.com/1509589610/381.html', bookId: '1509589610', bookTitle: '村女吴秀丽',
      bookUrl: 'https://www.timotxt.com/1509589610/', catalogUrl: 'https://www.timotxt.com/1509589610/dir',
      chapters: [
        { id: 'c381', order: 380, number: 381, numberLabel: 'Chương 381', title: '深夜的纠缠', url: 'https://www.timotxt.com/1509589610/381.html', partUrls: ['https://www.timotxt.com/1509589610/381.html'], isIntroduction: false, selectedByDefault: true },
      ],
      defaultSelectedChapterIds: ['c381'], verification: 'not-needed' as const, notices: [],
    };
    const helperVersionError = 'Tiện ích Browser Helper đang là phiên bản 1.0.9, nhưng tool cần tối thiểu 1.0.11 để đọc TimoTXT. Hãy mở edge://extensions hoặc chrome://extensions, bấm Tải lại tiện ích rồi kết nối lại.';
    const harness = installStoryTool({ connectionStatus: 'ready', storyAnalysis });
    harness.fetchStoryChapters.mockRejectedValueOnce(new Error(helperVersionError));
    harness.openManualStoryVerification.mockRejectedValueOnce(new Error(helperVersionError));
    render(<App />);

    fireEvent.click(await screen.findByRole('tab', { name: 'Nhập link truyện' }));
    fireEvent.change(screen.getByLabelText('Link bộ truyện hoặc chương truyện'), {
      target: { value: storyAnalysis.inputUrl },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Phân tích$/u }));
    await screen.findByText(storyAnalysis.bookTitle);
    fireEvent.click(screen.getByRole('button', { name: /Chọn thư mục lưu/i }));
    await connectViaAccountPanel();
    await screen.findByText('ChatGPT đã kết nối');
    fireEvent.click(screen.getByRole('button', { name: /Tải, dịch và lưu/i }));

    expect((await screen.findAllByText(helperVersionError)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Phiên TimoTXT cần kết nối lại bằng trình duyệt mặc định/u)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Kết nối lại' }));
    await waitFor(() => expect(harness.openManualStoryVerification).toHaveBeenCalledWith(storyAnalysis.inputUrl));
    expect((await screen.findAllByText(helperVersionError)).length).toBeGreaterThan(0);
    expect(harness.fetchStoryChapters).toHaveBeenCalledTimes(1);
    expect(harness.startTranslation).not.toHaveBeenCalled();
  });

  it('giữ kết quả export đang chạy khi output thay đổi, không làm mất record', async () => {
    let resolveExport!: (value: Awaited<ReturnType<StoryToolApi['exportChapters']>>) => void;
    const deferred = new Promise<Awaited<ReturnType<StoryToolApi['exportChapters']>>>((resolve) => {
      resolveExport = resolve;
    });
    const harness = installStoryTool({
      draft: {
        source: '原文', output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/', exportDirectory: 'D:\\Truyện đã dịch',
        autoExportJobId: 'job-export-race', exportedRecords: [],
      },
    });
    const exportSpy = vi.fn(() => deferred);
    harness.api.exportChapters = exportSpy;
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });
    act(() => harness.emit({
      jobId: 'job-export-race', type: 'job-completed', timestamp: 5,
      payload: {
        translatedText: `Chương 1: A\n${Array.from({ length: 750 }, (_, i) => `tu${i}`).join(' ')}`,
        job: { status: 'completed', segments: [{ id: 's1', index: 0, status: 'completed' }] },
      },
    }));
    await waitFor(() => expect(exportSpy).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText('Nội dung truyện đã dịch'), { target: { value: 'Bản người dùng vừa sửa' } });
    const pendingExport = exportSpy.mock.calls[0]?.[0];
    const exportedChapter = pendingExport?.chapters[0];
    if (!pendingExport || !exportedChapter) throw new Error('Thiếu yêu cầu xuất checkpoint.');
    resolveExport({
      directory: 'D:\\Truyện đã dịch',
      records: [{
        exportJobId: pendingExport.exportJobId,
        exportDirectory: pendingExport.directory,
        contentHash: chapterContentFingerprint(exportedChapter),
        index: 1,
        title: 'Chương 1 A',
        fileName: 'Chương 1 - A.txt',
        filePath: 'D:\\Truyện đã dịch\\Chương 1 - A.txt',
        wordCount: 750,
        status: 'saved',
      }],
    });

    expect(await screen.findByText(/Đã checkpoint, chia(?: theo đoạn)? và lưu thêm 1 chương/u)).toBeInTheDocument();
    expect(screen.getByDisplayValue('Bản người dùng vừa sửa')).toBeInTheDocument();
    expect(exportSpy).toHaveBeenCalledOnce();
  });

  it('only publishes a sealed original translated chapter while running, then emits the trailing chapter on completion', async () => {
    const first = 'Đây là toàn bộ nội dung chương đã hoàn tất, không được cắt ngang lời thoại.';
    const trailing = 'Đây mới chỉ là phần đầu của chương sau nên chưa được phép lưu khi job đang chạy.';
    const completedTrailing = `${trailing}\n\nĐây là phần còn lại khi bản dịch đã hoàn tất.`;
    const harness = installStoryTool({
      draft: {
        source: 'Chương 152: Bản gốc\n\n原文 chương 152.\n\nChương 153: Bản gốc tiếp\n\n原文 chương 153.',
        output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/152.html', exportDirectory: 'D:\\Truyện đã dịch',
        exportOriginalChapters: true, exportCombinedChapters: false,
        autoExportJobId: 'job-original-checkpoint', exportedRecords: [],
      },
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });

    act(() => {
      harness.emit({
        jobId: 'job-original-checkpoint', type: 'job-created', timestamp: 1,
        payload: { job: { status: 'running', segments: [] } },
      });
      harness.emit({
        jobId: 'job-original-checkpoint', type: 'job-progress', timestamp: 2,
        payload: {
          status: 'running',
          translatedText: `Chương 152: Đã khóa\n${first}\n\nChương 153: Đang dịch\n${trailing}`,
        },
      });
    });

    await waitFor(() => expect(harness.exportOriginalChapters).toHaveBeenCalledTimes(1));
    expect(harness.exportOriginalChapters.mock.calls[0]?.[0]).toMatchObject({
      directory: 'D:\\Truyện đã dịch',
      chapters: [expect.objectContaining({
        index: 152,
        title: 'Chương 152: Đã khóa',
        content: first,
      })],
    });
    expect((harness.exportOriginalChapters.mock.calls[0]?.[0] as { chapters: Array<{ index: number }> }).chapters)
      .not.toContainEqual(expect.objectContaining({ index: 153 }));

    act(() => harness.emit({
      jobId: 'job-original-checkpoint', type: 'job-completed', timestamp: 3,
      payload: {
        translatedText: `Chương 152: Đã khóa\n${first}\n\nChương 153: Đang dịch\n${completedTrailing}`,
        job: { status: 'completed', segments: [
          { id: 's1', index: 0, status: 'completed' },
          { id: 's2', index: 1, status: 'completed' },
        ] },
      },
    }));

    await waitFor(() => expect(harness.exportOriginalChapters).toHaveBeenCalledTimes(2));
    expect(harness.exportOriginalChapters.mock.calls[1]?.[0]).toMatchObject({
      chapters: [
        expect.objectContaining({ index: 152, title: 'Chương 152: Đã khóa', content: first }),
        expect.objectContaining({ index: 153, title: 'Chương 153: Đang dịch', content: completedTrailing }),
      ],
    });
  });

  it('creates the terminal combined file from the sealed checkpoint without waiting for a slow split TXT', async () => {
    const first = Array.from({ length: 800 }, (_, index) => `mot${index + 1}`).join(' ');
    const partialSecond = Array.from({ length: 40 }, (_, index) => `hai${index + 1}`).join(' ');
    const second = Array.from({ length: 800 }, (_, index) => `hai${index + 1}`).join(' ');
    let resolveTerminalSplit!: (value: Awaited<ReturnType<StoryToolApi['exportChapters']>>) => void;
    const terminalSplit = new Promise<Awaited<ReturnType<StoryToolApi['exportChapters']>>>((resolve) => {
      resolveTerminalSplit = resolve;
    });
    const harness = installStoryTool({
      draft: {
        source: 'Chương 152: Bản gốc\n\n原文 chương 152.\n\nChương 153: Bản gốc tiếp\n\n原文 chương 153.',
        output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/152.html', exportDirectory: 'D:\\Truyện đã dịch',
        exportOriginalChapters: false, exportCombinedChapters: true,
        autoExportJobId: 'job-combined-after-split', exportedRecords: [],
      },
    });
    let splitCall = 0;
    const exportSplit = vi.fn((request: Parameters<StoryToolApi['exportChapters']>[0]) => {
      splitCall += 1;
      if (splitCall === 2) return terminalSplit;
      return Promise.resolve({
        directory: request.directory,
        records: request.chapters.map((chapter) => ({
          exportJobId: request.exportJobId,
          exportDirectory: request.directory,
          contentHash: chapterContentFingerprint(chapter),
          index: chapter.index,
          title: chapter.title,
          wordCount: chapter.wordCount,
          fileName: `chapter-${chapter.index}.txt`,
          filePath: `${request.directory}\\chapter-${chapter.index}.txt`,
          status: 'saved' as const,
        })),
      });
    });
    harness.api.exportChapters = exportSplit;
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });

    act(() => {
      harness.emit({
        jobId: 'job-combined-after-split', type: 'job-created', timestamp: 1,
        payload: { job: { status: 'running', segments: [] } },
      });
      harness.emit({
        jobId: 'job-combined-after-split', type: 'job-progress', timestamp: 2,
        payload: {
          status: 'running',
          translatedText: `Chương 152: Phần một\n${first}\n\nChương 153: Phần hai\n${partialSecond}`,
        },
      });
    });
    await waitFor(() => expect(exportSplit).toHaveBeenCalledTimes(1));

    act(() => harness.emit({
      jobId: 'job-combined-after-split', type: 'job-completed', timestamp: 3,
      payload: {
        translatedText: `Chương 152: Phần một\n${first}\n\nChương 153: Phần hai\n${second}`,
        job: { status: 'completed', segments: [
          { id: 's1', index: 0, status: 'completed' },
          { id: 's2', index: 1, status: 'completed' },
        ] },
      },
    }));
    await waitFor(() => expect(exportSplit).toHaveBeenCalledTimes(2));
    // The aggregate is independently safe at terminal completion.  It must
    // not disappear merely because one individual TXT is slow or conflicts
    // with an older user file.
    await waitFor(() => expect(harness.exportCombinedChapters).toHaveBeenCalledTimes(1));

    const terminalRequest = exportSplit.mock.calls[1]?.[0];
    const terminalChapter = terminalRequest?.chapters[0];
    if (!terminalRequest || !terminalChapter) throw new Error('Thiếu yêu cầu xuất checkpoint cuối.');
    resolveTerminalSplit({
      directory: 'D:\\Truyện đã dịch',
      records: [{
        exportJobId: terminalRequest.exportJobId,
        exportDirectory: terminalRequest.directory,
        contentHash: chapterContentFingerprint(terminalChapter),
        index: 153,
        title: 'Chương 153: Phần hai',
        wordCount: 800,
        fileName: 'chapter-153.txt',
        filePath: 'D:\\Truyện đã dịch\\chapter-153.txt',
        status: 'saved',
      }],
    });

    expect(harness.exportCombinedChapters).toHaveBeenCalledWith(expect.objectContaining({
      directory: 'D:\\Truyện đã dịch',
      startChapter: 152,
      endChapter: 153,
      chapters: [
        expect.objectContaining({ index: 152, title: 'Chương 152: Phần một', wordCount: 800 }),
        expect.objectContaining({ index: 153, title: 'Chương 153: Phần hai', wordCount: 800 }),
      ],
    }));
  });

  it('retries a transient final combined-file failure after a completed checkpoint', async () => {
    const words = Array.from({ length: 800 }, (_, index) => `tu${index + 1}`).join(' ');
    const harness = installStoryTool({
      draft: {
        source: 'Chương 50: Bản gốc\n\n原文 chương 50.',
        output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/50.html', exportDirectory: 'D:\\Truyện đã dịch',
        exportOriginalChapters: false, exportCombinedChapters: true,
        autoExportJobId: 'job-combined-retry', exportedRecords: [],
      },
    });
    let combinedAttempt = 0;
    harness.api.exportCombinedChapters = harness.exportCombinedChapters = vi.fn(async ({
      directory, exportJobId, startChapter, endChapter, chapters,
    }) => {
      combinedAttempt += 1;
      if (combinedAttempt === 1) throw new Error('Lỗi ghi đĩa tạm thời');
      return {
        directory,
        exportDirectory: directory,
        exportJobId,
        contentHash: combinedChapterContentFingerprint(startChapter, endChapter, chapters),
        fileName: `combined-${startChapter}-${endChapter}.txt`,
        filePath: `${directory}\\combined-${startChapter}-${endChapter}.txt`,
        startChapter,
        endChapter,
        chapterCount: chapters.length,
        status: 'saved' as const,
      };
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });

    act(() => harness.emit({
      jobId: 'job-combined-retry', type: 'job-completed', timestamp: 1,
      payload: {
        translatedText: `Chương 50: Bản dịch\n${words}`,
        job: { status: 'completed', segments: [{ id: 's1', index: 0, status: 'completed' }] },
      },
    }));

    await waitFor(() => expect(harness.exportCombinedChapters).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    expect(harness.exportCombinedChapters).toHaveBeenLastCalledWith(expect.objectContaining({
      exportJobId: 'job-combined-retry', startChapter: 50, endChapter: 50,
    }));
  });

  it('restores an orphaned completed export set and creates its missing final file', async () => {
    const words = Array.from({ length: 800 }, (_, index) => `tu${index + 1}`).join(' ');
    const chapter = { index: 50, title: 'Chương 50: Bản dịch', content: words, wordCount: 800 };
    const harness = installStoryTool({
      draft: {
        source: 'Chương 50: Bản gốc\n\n原文 chương 50.', output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/50.html', exportDirectory: 'D:\\Truyện đã dịch',
        exportOriginalChapters: false, exportCombinedChapters: true,
        autoExportJobId: '', autoExportOutput: `Chương 50: Bản dịch\n${words}`,
        exportedRecords: [{
          exportJobId: 'job-orphaned-combined', exportDirectory: 'D:\\Truyện đã dịch',
          contentHash: chapterContentFingerprint(chapter), index: 50, title: chapter.title, wordCount: 800,
          fileName: 'chapter-50.txt', filePath: 'D:\\Truyện đã dịch\\chapter-50.txt', status: 'saved',
        }], originalExportedRecords: [],
        autoExportRange: { startChapter: 50, endChapter: 50, sourceChapterNumbers: [50] },
      },
      translationJob: {
        id: 'job-orphaned-combined', updatedAt: '2026-08-16T00:00:00.000Z', status: 'completed',
        totalSegments: 1, completedSegments: 1, translatedText: `Chương 50: Bản dịch\n${words}`,
        segments: [{ id: 's1', index: 0, status: 'completed' }],
      },
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });
    // The persisted record may outlive a missing TXT after an interruption.
    // A restored completed job must re-submit the whole split set once.
    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    expect(harness.exportChapters).toHaveBeenCalledWith(expect.objectContaining({
      exportJobId: 'job-orphaned-combined',
      recoveryOnConflict: true,
      chapters: [expect.objectContaining({ index: 50, title: 'Chương 50: Bản dịch' })],
    }));
    await waitFor(() => expect(harness.exportCombinedChapters).toHaveBeenCalledOnce());
    expect(harness.exportCombinedChapters).toHaveBeenCalledWith(expect.objectContaining({
      exportJobId: 'job-orphaned-combined', startChapter: 50, endChapter: 50,
    }));
  });

  it('creates a combined range when selected source chapters have a gap', async () => {
    const first = Array.from({ length: 800 }, (_, index) => `mot${index + 1}`).join(' ');
    const third = Array.from({ length: 800 }, (_, index) => `ba${index + 1}`).join(' ');
    const harness = installStoryTool({
      draft: {
        source: 'Chương 152: Bản gốc\n\n原文 chương 152.\n\nChương 154: Bản gốc tiếp\n\n原文 chương 154.',
        output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1509589610/152.html', exportDirectory: 'D:\\Truyện đã dịch',
        exportOriginalChapters: false, exportCombinedChapters: true,
        autoExportJobId: 'job-combined-gap', exportedRecords: [],
      },
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Nội dung tiếng Trung' });

    act(() => harness.emit({
      jobId: 'job-combined-gap', type: 'job-completed', timestamp: 1,
      payload: {
        translatedText: `Chương 152: Phần một\n${first}\n\nChương 154: Phần ba\n${third}`,
        job: { status: 'completed', segments: [{ id: 's1', index: 0, status: 'completed' }] },
      },
    }));

    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalled());
    await waitFor(() => expect(harness.exportCombinedChapters).toHaveBeenCalledOnce());
    expect(harness.exportCombinedChapters).toHaveBeenCalledWith(expect.objectContaining({
      startChapter: 152,
      endChapter: 154,
      sourceChapterNumbers: [152, 154],
    }));
  });

  it('keeps frozen numbering and the no-title choice through split, original and combined exports', async () => {
    const firstPart = Array.from({ length: 750 }, (_, index) => `mot${index + 1}`).join(' ');
    const secondPart = Array.from({ length: 750 }, (_, index) => `hai${index + 1}`).join(' ');
    const nextChapter = Array.from({ length: 750 }, (_, index) => `ba${index + 1}`).join(' ');
    const translatedText = [
      'Chương 40: Mở đầu',
      firstPart,
      secondPart,
      'Chương 41: Tiếp theo',
      nextChapter,
    ].join('\n\n');
    const harness = installStoryTool({
      draft: {
        source: 'Chương 40: Gốc\n\n原文 40.\n\nChương 41: Gốc\n\n原文 41.',
        output: '', promptMode: 'period', customPrompt: '', sourceMode: 'link',
        storyUrl: 'https://www.timotxt.com/1/', exportDirectory: 'D:\\Truyện đã dịch',
        exportOriginalChapters: true, exportCombinedChapters: true,
        exportCombinedSourceChapters: true,
        // The editable field may already point at a future run; this job must
        // use the immutable value recorded when its translation began.
        outputChapterStart: 777,
        autoExportOutputChapterStart: 101,
        autoExportOmitOutputChapterTitles: true,
        autoExportRange: { startChapter: 40, endChapter: 41, sourceChapterNumbers: [40, 41] },
        autoExportJobId: 'job-renumbered', exportedRecords: [], originalExportedRecords: [],
      },
      translationJob: {
        id: 'job-renumbered', updatedAt: '2026-08-13T00:00:00.000Z', status: 'completed',
        totalSegments: 1, completedSegments: 1,
        segments: [{ id: 'segment-1', index: 0, status: 'completed' }],
        translatedText,
        sourceText: 'Chương 40: 原题甲\n\n第一段原文。\n\nChương 41: 原题乙\n\n第二段原文。',
      },
    });

    render(<App />);

    await waitFor(() => expect(harness.exportChapters).toHaveBeenCalledOnce());
    expect(harness.exportChapters.mock.calls[0]?.[0]).toMatchObject({
      chapters: [
        expect.objectContaining({ index: 101, sourceChapterNumber: 40, title: 'Chương 101' }),
        expect.objectContaining({ index: 102, sourceChapterNumber: 40, title: 'Chương 102' }),
        expect.objectContaining({ index: 103, sourceChapterNumber: 41, title: 'Chương 103' }),
      ],
    });
    await waitFor(() => expect(harness.exportOriginalChapters).toHaveBeenCalledOnce());
    expect(harness.exportOriginalChapters.mock.calls[0]?.[0]).toMatchObject({
      chapters: [
        expect.objectContaining({ index: 101, sourceChapterNumber: 40, title: 'Chương 101' }),
        expect.objectContaining({ index: 103, sourceChapterNumber: 41, title: 'Chương 103' }),
      ],
    });
    await waitFor(() => expect(harness.exportCombinedChapters).toHaveBeenCalledOnce());
    expect(harness.exportCombinedChapters).toHaveBeenCalledWith(expect.objectContaining({
      startChapter: 101,
      endChapter: 103,
      sourceChapterNumbers: [40, 41],
      chapters: [
        expect.objectContaining({ index: 101, sourceChapterNumber: 40, title: 'Chương 101' }),
        expect.objectContaining({ index: 102, sourceChapterNumber: 40, title: 'Chương 102' }),
        expect.objectContaining({ index: 103, sourceChapterNumber: 41, title: 'Chương 103' }),
      ],
    }));
    await waitFor(() => expect(harness.exportCombinedSourceChapters).toHaveBeenCalledOnce());
    expect(harness.exportCombinedSourceChapters).toHaveBeenCalledWith(expect.objectContaining({
      sourceStartChapter: 40,
      sourceEndChapter: 41,
      sourceChapterNumbers: [40, 41],
      outputStartChapter: 101,
      outputEndChapter: 102,
      splitOutputStartChapter: 101,
      splitOutputEndChapter: 103,
      chapters: [
        expect.objectContaining({
          index: 101,
          sourceChapterNumber: 40,
          title: 'Chương 101',
          content: expect.stringContaining('第一段原文。'),
        }),
        expect.objectContaining({
          index: 102,
          sourceChapterNumber: 41,
          title: 'Chương 102',
          content: expect.stringContaining('第二段原文。'),
        }),
      ],
    }));
    const sourceAggregateRequest = harness.exportCombinedSourceChapters.mock.calls[0]?.[0] as {
      chapters: Array<{ content: string }>;
    };
    expect(sourceAggregateRequest.chapters.map((item) => item.content).join('\n')).not.toContain('mot1');
  });

  it('hiển thị nút chuyển AI Web ↔ Khóa API, quản lý API key và gửi đúng executionMode khi dịch', async () => {
    let persistedMode: 'web' | 'api' = 'web';
    let geminiKeys = ['AIzaSyTestExistingGeminiKey12345'];
    let geminiModel = 'gemini-3.5-flash-lite';
    let deepseekKeys: string[] = [];
    let deepseekModel = 'deepseek-chat';

    const harness = installStoryTool({ accounts: [] });
    harness.api.getGeminiApiConfig = vi.fn(async () => ({
      apiKeys: [...geminiKeys],
      model: geminiModel,
      batchChaptersCount: 2,
      executionMode: persistedMode,
    }));
    harness.api.configureGeminiApi = vi.fn(async (req) => {
      if (req.apiKeys) geminiKeys = [...req.apiKeys];
      if (req.model) geminiModel = req.model;
      if (req.executionMode) persistedMode = req.executionMode;
      return { apiKeys: [...geminiKeys], model: geminiModel, batchChaptersCount: 2, executionMode: persistedMode };
    });
    harness.api.getDeepSeekApiConfig = vi.fn(async () => ({
      apiKeys: [...deepseekKeys],
      model: deepseekModel,
      executionMode: persistedMode,
    }));
    harness.api.configureDeepSeekApi = vi.fn(async (req) => {
      if (req.apiKeys) deepseekKeys = [...req.apiKeys];
      if (req.model) deepseekModel = req.model;
      if (req.executionMode) persistedMode = req.executionMode;
      return { apiKeys: [...deepseekKeys], model: deepseekModel, executionMode: persistedMode };
    });
    harness.api.checkDeepSeekBalance = vi.fn(async () => '12.50 USD');

    render(<App />);

    const modeButton = await screen.findByRole('button', { name: /AI Web/u });
    fireEvent.click(modeButton);

    await waitFor(() => {
      expect(harness.api.configureGeminiApi).toHaveBeenCalledWith({ executionMode: 'api' });
      expect(harness.api.configureDeepSeekApi).toHaveBeenCalledWith({ executionMode: 'api' });
      expect(screen.getByRole('button', { name: /Khóa API/u })).toBeInTheDocument();
    });

    const modelSelect = screen.getByLabelText('Model API');
    fireEvent.change(modelSelect, { target: { value: 'deepseek-chat' } });
    await waitFor(() => {
      expect(harness.api.configureDeepSeekApi).toHaveBeenCalledWith({ model: 'deepseek-chat' });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản' }));
    expect(await screen.findByRole('dialog', { name: 'Tài khoản đã lưu' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Nhập DeepSeek API key'), { target: { value: 'sk-test-deepseek-key-999999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Thêm Key' }));

    await waitFor(() => {
      expect(harness.api.configureDeepSeekApi).toHaveBeenCalledWith({ apiKeys: ['sk-test-deepseek-key-999999'] });
      expect(screen.getByText('12.50 USD')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản' }));
    fireEvent.change(screen.getByLabelText('Nội dung tiếng Trung cần dịch'), {
      target: { value: '第一章\n她推开门走进院子。' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Bắt đầu dịch/u }));

    await waitFor(() => expect(harness.startTranslation).toHaveBeenCalledOnce());
    expect(harness.startTranslation.mock.calls[0]?.[0]).toMatchObject({
      executionMode: 'api',
      aiProvider: 'deepseek',
      allowedAiProviders: ['deepseek'],
    });
  });
});
