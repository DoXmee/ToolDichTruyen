// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { ChatGptWebAdapter } from '../../src/main/chatgpt/ChatGptWebAdapter.js';

describe('ChatGptWebAdapter checkChatGptSafetyRefusal DOM isolation', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('strips user message wrapper ("Bạn đã nói:" / TDTOWN_) and returns only ChatGPT refusal banner text', async () => {
    document.body.innerHTML = `
      <main>
        <div class="border-red-500 p-2">
          <h5>Bạn đã nói:</h5>
          <div>Bạn</div>
          <div data-message-author-role="user">
            [Metadata nội bộ của Tool Dịch Truyện: TDTOWN_a26a0e2b23c51408c85314cee8072ce9. Không đưa dòng metadata này hoặc mã TDTOWN vào bản dịch.]
            [CẢNH BÁO QUAN TRỌNG KHI DỊCH LẠI - LẦN THỬ 4/4]
          </div>
          <div class="text-red-500">Không thể hiển thị nội dung này vì lý do an toàn. Tìm hiểu thêm về cách chúng tôi tiếp cận các cuộc trò chuyện nhạy cảm.</div>
        </div>
      </main>
    `;

    const adapter = new ChatGptWebAdapter({ profileDirectory: 'test-profile' });
    const fakePage = {
      evaluate: async <T>(fn: () => T): Promise<T> => fn(),
    };

    const result = await (adapter as any).checkChatGptSafetyRefusal(fakePage);
    expect(result).toBe(
      'Không thể hiển thị nội dung này vì lý do an toàn. Tìm hiểu thêm về cách chúng tôi tiếp cận các cuộc trò chuyện nhạy cảm.',
    );
    expect(result).not.toContain('Bạn đã nói');
    expect(result).not.toContain('TDTOWN_');
  });

  it('does not false-trigger when safety keywords appear only inside the user prompt or composer', async () => {
    document.body.innerHTML = `
      <main>
        <div class="border-red-500 p-2">
          <h5>Bạn đã nói:</h5>
          <div data-message-author-role="user">
            [Metadata nội bộ của Tool Dịch Truyện: TDTOWN_11111111111111111111111111111111.]
            Lần dịch trước của bạn chưa hợp lệ do lỗi: ChatGPT từ chối vì lý do an toàn.
          </div>
        </div>
        <div role="alert">
          <div id="prompt-textarea" contenteditable="true">không thể hiển thị nội dung này vì lý do an toàn</div>
        </div>
      </main>
    `;

    const adapter = new ChatGptWebAdapter({ profileDirectory: 'test-profile' });
    const fakePage = {
      evaluate: async <T>(fn: () => T): Promise<T> => fn(),
    };

    const result = await (adapter as any).checkChatGptSafetyRefusal(fakePage);
    expect(result).toBeNull();
  });

  it('ignores Tailwind --app-shell-root-banner-height thread wrapper containing user bubbles and composer alerts', async () => {
    document.body.innerHTML = `
      <main>
        <div class="relative flex h-full [--app-shell-root-banner-height:0px]">
          <div data-user-message-bubble="true">
            [TDT_CLUSTER_SCOUT] Tin nhắn bạn gửi quá dài, vui lòng chỉnh sửa và gửi lại.
            You've reached your usage limit. This conversation has reached its maximum length.
            Tôi xin lỗi, nhưng tôi không thể hỗ trợ yêu cầu này.
          </div>
          <div data-chatgpt-search-unit-key="turn-1:user">
            Tôi không thể tiếp tục nội dung này. Tin nhắn bạn gửi quá dài.
          </div>
          <div id="prompt-textarea" contenteditable="true">
            TDTOWN_draft_abc Tôi xin lỗi, tôi không thể dịch đoạn này.
          </div>
        </div>
      </main>
    `;

    const adapter = new ChatGptWebAdapter({ profileDirectory: 'test-profile' });
    const fakePage = {
      evaluate: async <T>(fn: () => T): Promise<T> => fn(),
    };

    expect(await (adapter as any).checkChatGptMessageTooLong(fakePage)).toBeNull();
    expect(await (adapter as any).checkChatGptUsageLimit(fakePage)).toBeNull();
    expect(await (adapter as any).checkChatGptContextLimit(fakePage)).toBeNull();
    expect(await (adapter as any).checkChatGptSafetyRefusal(fakePage)).toBeNull();
  });

  it('still detects real role=alert message-too-long toast outside user turns', async () => {
    document.body.innerHTML = `
      <main>
        <div class="relative flex h-full [--app-shell-root-banner-height:0px]">
          <div data-user-message-bubble="true">Nội dung user bình thường</div>
          <div role="alert">Tin nhắn bạn gửi quá dài, vui lòng chỉnh sửa và gửi lại.</div>
        </div>
      </main>
    `;

    const adapter = new ChatGptWebAdapter({ profileDirectory: 'test-profile' });
    const fakePage = {
      evaluate: async <T>(fn: () => T): Promise<T> => fn(),
    };

    const tooLong = await (adapter as any).checkChatGptMessageTooLong(fakePage);
    expect(tooLong).toContain('Tin nhắn bạn gửi quá dài');
  });

  it('prunes TDTOWN_ zombie drafts from localStorage and ProseMirror while keeping user drafts', async () => {
    localStorage.setItem(
      'oai/apps/conversationDrafts',
      JSON.stringify({
        drafts: [
          { id: 'new', content: 'TDTOWN_deadbeefdeadbeefdeadbeefdeadbeef zombie 174k draft' },
          { id: 'personal', content: 'Ghi chú cá nhân của người dùng' },
        ],
      }),
    );
    document.body.innerHTML = `
      <div id="prompt-textarea" contenteditable="true">
        <p>TDTOWN_deadbeefdeadbeefdeadbeefdeadbeef</p>
        <p>Nội dung zombie cũ còn sót lại</p>
      </div>
    `;
    let selectedAll = false;
    const origExec = (document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand;
    (document as unknown as { execCommand: (cmd: string) => boolean }).execCommand = (cmd: string) => {
      if (cmd === 'selectAll') {
        selectedAll = true;
        return true;
      }
      if (cmd === 'delete' && selectedAll) {
        const el = document.getElementById('prompt-textarea');
        if (el) el.innerHTML = '';
        return true;
      }
      return false;
    };

    try {
      const adapter = new ChatGptWebAdapter({ profileDirectory: 'test-profile' });
      const fakePage = {
        evaluate: async <T>(fn: () => T): Promise<T> => fn(),
      };

      await (adapter as any).pruneStaleChatGptDrafts(fakePage);

      const stored = JSON.parse(localStorage.getItem('oai/apps/conversationDrafts') || '{}');
      expect(stored.drafts).toEqual([{ id: 'personal', content: 'Ghi chú cá nhân của người dùng' }]);
      expect(document.getElementById('prompt-textarea')?.textContent?.trim() ?? '').toBe('');
    } finally {
      (document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = origExec;
      localStorage.removeItem('oai/apps/conversationDrafts');
    }
  });
});
