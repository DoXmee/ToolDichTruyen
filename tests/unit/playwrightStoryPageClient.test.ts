import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page, Response } from "playwright-core";
import { configureOptimizedBrowserContext, type OptimizedBrowserContext } from "../../src/main/browserOptimization";
import {
  classifyCloudflareChallenge,
  PlaywrightPageClient,
  storyNavigationTimeoutMs,
} from "../../src/main/storySources/PlaywrightStoryPageClient";
import type { StoryPageSnapshot } from "../../src/main/storySources/types";

function documentData(overrides: Partial<StoryPageSnapshot> = {}) {
  return {
    url: "https://m.huliwang.net/dir/1703891.html",
    title: "Just a moment...",
    canonicalUrl: undefined,
    charset: "UTF-8",
    htmlLanguage: "en-US",
    bodyText: "Performing security verification Cloudflare Ray ID",
    elements: {},
    links: [],
    fontFamilies: [],
    fontAssets: [],
    readerMetadata: undefined,
    challenge: "passive" as const,
    ...overrides,
  };
}

describe("PlaywrightPageClient Cloudflare status tracking", () => {
  it("uses the shorter recoverable navigation window only for C6K6", () => {
    expect(storyNavigationTimeoutMs("https://m.c6k6.com/117/117694/29473777.html")).toBe(20_000);
    expect(storyNavigationTimeoutMs("https://czbooks.net/n/pmeef4")).toBe(45_000);
  });

  it("does not classify a normal story surface with hidden Cloudflare wording as a challenge", () => {
    expect(classifyCloudflareChallenge({
      title: "Mẹ Vu và thức ăn",
      bodyText: "Nội dung chương bình thường. Checking your browser Cloudflare Ray ID",
      hasStorySurface: true,
      hasVisibleChallengeControl: false,
    })).toBe("none");
    expect(classifyCloudflareChallenge({
      title: "Mẹ Vu và thức ăn",
      bodyText: "Checking your browser",
      hasStorySurface: false,
      hasVisibleChallengeControl: false,
    })).toBe("none");
  });

  it("requires a real Cloudflare signature when no story surface exists", () => {
    expect(classifyCloudflareChallenge({
      title: "Just a moment...",
      bodyText: "Checking your browser",
      hasStorySurface: false,
      hasVisibleChallengeControl: false,
    })).toBe("passive");
    expect(classifyCloudflareChallenge({
      title: "Verification",
      bodyText: "Performing security verification — Cloudflare Ray ID 123",
      hasStorySurface: false,
      hasVisibleChallengeControl: false,
    })).toBe("passive");
  });

  it("replaces the initial challenge 403 after the same tab navigates to story content with HTTP 200", async () => {
    const mainFrame = {};
    const responseHandlers: Array<(response: Response) => void> = [];
    let currentDocument = documentData();

    const response = (status: number, url = "https://m.huliwang.net/dir/1703891.html"): Response => ({
      status: () => status,
      url: () => url,
      frame: () => mainFrame,
      request: () => ({ isNavigationRequest: () => true, url: () => url }),
    } as unknown as Response);

    const page = {
      on: (event: string, handler: (value: Response) => void) => {
        if (event === "response") responseHandlers.push(handler);
      },
      mainFrame: () => mainFrame,
      goto: async () => {
        const blocked = response(403);
        responseHandlers.forEach((handler) => handler(blocked));
        return blocked;
      },
      evaluate: async () => currentDocument,
      url: () => currentDocument.url,
      close: async () => undefined,
    } as unknown as Page;
    const context = { newPage: async () => page } as unknown as BrowserContext;
    const networkGuard = {
      assert: async () => undefined,
      clearNavigationFailure: () => undefined,
      takeNavigationFailure: () => undefined,
    };
    const client = new PlaywrightPageClient(context, networkGuard as never);

    const challenge = await client.visit("https://m.huliwang.net/dir/1703891.html");
    expect(challenge).toMatchObject({ status: 403, challenge: "passive" });

    currentDocument = documentData({
      title: "Mục lục truyện",
      bodyText: "Nội dung trang truyện đã tải xong sau khi xác minh.",
      challenge: "none",
    });
    const accepted = response(200);
    responseHandlers.forEach((handler) => handler(accepted));

    const inspected = await client.inspectCurrent();
    expect(inspected).toMatchObject({
      status: 200,
      challenge: "none",
      title: "Mục lục truyện",
    });
  });

  it("ignores stale main-frame responses from the previous requested URL", async () => {
    const mainFrame = {};
    const responseHandlers: Array<(response: Response) => void> = [];
    const requestedUrl = "https://www.timotxt.com/1509589610/13.html";
    let currentDocument = documentData({
      url: requestedUrl,
      title: "第13章",
      bodyText: "Nội dung chương TimoTXT đã tải xong.",
      challenge: "none",
    });

    const response = (status: number, url: string): Response => ({
      status: () => status,
      url: () => url,
      frame: () => mainFrame,
      request: () => ({ isNavigationRequest: () => true, url: () => url }),
    } as unknown as Response);

    const page = {
      on: (event: string, handler: (value: Response) => void) => {
        if (event === "response") responseHandlers.push(handler);
      },
      mainFrame: () => mainFrame,
      goto: async () => {
        responseHandlers.forEach((handler) => handler(response(403, "https://www.timotxt.com/1509589610/dir")));
        return response(200, requestedUrl);
      },
      evaluate: async () => currentDocument,
      url: () => currentDocument.url,
      close: async () => undefined,
    } as unknown as Page;
    const context = { newPage: async () => page } as unknown as BrowserContext;
    const networkGuard = {
      assert: async () => undefined,
      clearNavigationFailure: () => undefined,
      takeNavigationFailure: () => undefined,
    };
    const client = new PlaywrightPageClient(context, networkGuard as never);

    const snapshot = await client.visit(requestedUrl);
    expect(snapshot).toMatchObject({ status: 200, title: "第13章" });
  });

  it("reuses the initial tab under single-tab optimization instead of triggering auto-close ERR_ABORTED", async () => {
    const mainFrame = {};
    const pageListeners = new Map<string, Array<(payload: unknown) => void>>();
    const contextListeners = new Map<string, Array<(page: Page) => void>>();
    const pages: Page[] = [];

    const createMockPage = (initialUrl: string): Page => {
      let closed = false;
      let currentUrl = initialUrl;
      const mockPage = {
        on: (event: string, handler: (payload: unknown) => void) => {
          const list = pageListeners.get(event) ?? [];
          list.push(handler);
          pageListeners.set(event, list);
        },
        mainFrame: () => mainFrame,
        url: () => currentUrl,
        isClosed: () => closed,
        goto: vi.fn(async (targetUrl: string) => {
          if (closed) throw new Error("page.goto: net::ERR_ABORTED; maybe frame was detached?");
          currentUrl = targetUrl;
          return {
            status: () => 200,
            url: () => targetUrl,
            frame: () => mainFrame,
            request: () => ({ isNavigationRequest: () => true, url: () => targetUrl }),
          } as unknown as Response;
        }),
        evaluate: async () => documentData({
          url: currentUrl,
          title: "Xbanxia book",
          bodyText: "Mục lục truyện hợp lệ với đủ nội dung kiểm tra.",
          challenge: "none",
        }),
        close: vi.fn(async () => {
          closed = true;
          (pageListeners.get("close") ?? []).forEach((h) => h(mockPage));
        }),
      } as unknown as Page;
      return mockPage;
    };

    const initialTab = createMockPage("about:blank");
    pages.push(initialTab);

    const newPageSpy = vi.fn(async () => {
      const fresh = createMockPage("about:blank");
      pages.push(fresh);
      (contextListeners.get("page") ?? []).forEach((listener) => listener(fresh));
      await Promise.resolve();
      return fresh;
    });

    const context = {
      pages: () => pages,
      newPage: newPageSpy,
      on: (event: string, listener: (p: Page) => void) => {
        const list = contextListeners.get(event) ?? [];
        list.push(listener);
        contextListeners.set(event, list);
      },
      route: vi.fn(async () => undefined),
    } as unknown as OptimizedBrowserContext;

    await configureOptimizedBrowserContext(context);

    const networkGuard = {
      assert: async () => undefined,
      clearNavigationFailure: () => undefined,
      takeNavigationFailure: () => undefined,
    };
    const client = new PlaywrightPageClient(context, networkGuard as never);

    const snapshot = await client.visit("https://www.xbanxia.cc/books/418560.html");
    expect(snapshot).toMatchObject({ status: 200, title: "Xbanxia book" });
    expect(newPageSpy).not.toHaveBeenCalled();
    expect(initialTab.close).not.toHaveBeenCalled();

    // If the active tab is later closed externally, visit recovers cleanly by opening a fresh exempt page
    await initialTab.close();
    pages.length = 0;
    const recovered = await client.visit("https://www.xbanxia.cc/books/418560.html");
    expect(recovered).toMatchObject({ status: 200, title: "Xbanxia book" });
    expect(newPageSpy).toHaveBeenCalledTimes(1);
    expect(pages[0]!.isClosed()).toBe(false);
  });
});
