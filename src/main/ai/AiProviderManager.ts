import { EventEmitter } from "node:events";
import path from "node:path";
import type { AiProvider } from "../../shared/types.js";
import type { AccountRegistry, StoredAccount } from "../accounts/AccountRegistry.js";
import { detectOfflineLoginIdentity } from "../accounts/offlineProbe.js";
import { GeminiQuotaExceededError, parseQuotaResetAt } from "../chatgpt/geminiModel.js";
import { QwenQuotaExceededError } from "../chatgpt/qwenModel.js";
import {
  ChatGptUsageLimitError,
  ChatGptWebAdapter,
  type ChatGptCloseOptions,
  type ChatGptStatusSnapshot,
  type SendMessageOptions,
} from "../chatgpt/ChatGptWebAdapter.js";

export interface AiProviderStatusSnapshot extends ChatGptStatusSnapshot {
  provider: AiProvider;
}

export interface AiProviderManagerOptions {
  initialProvider: AiProvider;
  chatgpt: ChatGptWebAdapter;
  qwen?: ChatGptWebAdapter;
  kimi: ChatGptWebAdapter;
  deepseek: ChatGptWebAdapter;
  gemini: ChatGptWebAdapter;
  /** Saved logins per bot. Without it the manager keeps its single profile. */
  accounts?: AccountRegistry;
  /** Folder that holds one browser profile per non-Google account. */
  accountProfileRoot?: string;
  persistProvider?: (provider: AiProvider) => Promise<unknown>;
}

/**
 * Raised after the active account ran out of quota and another saved account of
 * the same bot took over. The runner retries the same segment without spending
 * a retry, because the new account has not been tried yet.
 */
export class AiAccountRotatedError extends Error {
  public constructor(
    public readonly accountLabel: string,
    options?: ErrorOptions,
  ) {
    super(
      `Tài khoản đang dùng đã hết hạn mức. Đã chuyển sang tài khoản "${accountLabel}" và gửi lại đoạn này.`,
      options,
    );
    this.name = "AiAccountRotatedError";
  }
}

function usageLimitNotice(error: unknown): string | undefined {
  for (let current: unknown = error, hops = 0; current instanceof Error && hops < 5; current = current.cause, hops += 1) {
    if (
      current instanceof GeminiQuotaExceededError ||
      current instanceof QwenQuotaExceededError ||
      current instanceof ChatGptUsageLimitError
    ) {
      return current.notice;
    }
    if (/hết hạn mức sử dụng hiện tại/iu.test(current.message)) return current.message;
  }
  return undefined;
}

function quotaBlocked(account: StoredAccount, now = Date.now()): boolean {
  if (account.quotaBlockedUntil) {
    const until = Date.parse(account.quotaBlockedUntil);
    return Number.isFinite(until) ? until > now : true;
  }
  return Boolean(account.quotaNotice);
}

function normalizeProvider(provider: AiProvider): AiProvider {
  if (provider !== "chatgpt" && provider !== "qwen" && provider !== "kimi" && provider !== "deepseek" && provider !== "gemini") {
    throw new TypeError("Nhà cung cấp AI không hợp lệ.");
  }
  return provider;
}

function isInternalAccountLabel(label: string | undefined): boolean {
  return /__|appkit|storage|\/chat_|chào buổi sáng|bắt đầu trò chuyện|suy nghĩ sâu|tìm kiếm thông minh|trò chuyện mới|hôm qua|\b7 ngày\b|\b30 ngày\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu.test(label ?? "");
}

function providerDefaultAccountLabel(provider: AiProvider): string {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Tài khoản Google";
  return "ChatGPT";
}

function providerMessage(provider: AiProvider, message?: string): string | undefined {
  if (!message || provider === "chatgpt") return message;
  const label = providerLabel(provider);
  return message.replaceAll("ChatGPT Web", label).replaceAll("ChatGPT", label);
}

function providerLabel(provider: AiProvider): string {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Gemini AI";
  return "ChatGPT";
}

const MANAGER_PROVIDERS: readonly AiProvider[] = ["chatgpt", "qwen", "deepseek", "kimi", "gemini"];

/**
 * Owns completely separate persistent browser profiles and exposes the
 * same surface the translation runner already uses. A checkpoint selects its
 * own provider before any browser operation, so resuming can never silently
 * switch an old job to the provider currently shown in the UI.
 */
export class AiProviderManager {
  private readonly emitter = new EventEmitter();
  private readonly adapters: Partial<Record<AiProvider, ChatGptWebAdapter>>;
  private readonly accountIds: Partial<Record<AiProvider, string>> = {};
  private provider: AiProvider;

  public constructor(private readonly options: AiProviderManagerOptions) {
    this.adapters = {
      chatgpt: options.chatgpt,
      ...(options.qwen ? { qwen: options.qwen } : {}),
      kimi: options.kimi,
      deepseek: options.deepseek,
      gemini: options.gemini,
    };
    const requestedInitial = normalizeProvider(options.initialProvider);
    this.provider = this.adapters[requestedInitial] ? requestedInitial : "chatgpt";
    for (const provider of MANAGER_PROVIDERS) {
      const adapter = this.adapters[provider];
      if (!adapter) continue;
      adapter.onStatus((snapshot) => {
        if (provider !== this.provider) return;
        this.emitter.emit("status", this.decorate(provider, snapshot));
      });
      // A manual login finishes when its plain browser window is closed. That is
      // the first moment the profile can be read, so the account is recorded
      // without asking the user for another click.
      adapter.setManualLoginClosedHandler(async () => {
        await this.handleManualLoginWindowClosed(provider);
      });
    }
  }

  public activeProvider(): AiProvider {
    return this.provider;
  }

  /** Saved accounts of every bot, for the settings panel. */
  public async listAccounts(): Promise<StoredAccount[]> {
    if (!this.options.accounts) return [];
    await this.options.accounts.clearExpiredQuotaBlocks();
    return this.options.accounts.list();
  }

  /** The account this bot will send with, if the user saved more than one. */
  public activeAccountId(provider: AiProvider = this.provider): string | undefined {
    return this.accountIds[provider];
  }

  /**
   * Registers a login that already exists as a browser profile, which is how the
   * profiles from earlier versions become "Tài khoản 1".
   */
  public async adoptProfile(provider: AiProvider, label: string): Promise<StoredAccount | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    const existing = await registry.listFor(provider);
    if (existing.length) {
      return await this.ensureActiveAccount(provider);
    }
    const adapter = this.adapters[provider];
    if (!adapter) return undefined;
    const defaultProfile = adapter.currentProfileDirectory();
    const defaultOffline = await detectOfflineLoginIdentity(defaultProfile, provider).catch(() => undefined);
    if (defaultOffline?.hasEvidence) {
      const account = await registry.register({
        provider,
        label: defaultOffline.label || label,
        profileDirectory: defaultProfile,
        ...(defaultOffline.email ? { email: defaultOffline.email } : {}),
      });
      await registry.markVerified(account.id);
      this.accountIds[provider] = account.id;
      return account;
    }
    if (this.options.accountProfileRoot) {
      try {
        const fs = await import("node:fs/promises");
        const entries = await fs.readdir(this.options.accountProfileRoot).catch(() => []);
        for (const entry of entries) {
          if (entry.startsWith(`${provider}-`)) {
            const fullDir = path.join(this.options.accountProfileRoot, entry);
            const offline = await detectOfflineLoginIdentity(fullDir, provider).catch(() => undefined);
            if (offline?.hasEvidence) {
              const account = await registry.register({
                provider,
                label: offline.label || label,
                profileDirectory: fullDir,
                ...(offline.email ? { email: offline.email } : {}),
              });
              await registry.markVerified(account.id);
              this.accountIds[provider] = account.id;
              const adapterForProfile = this.adapters[provider];
              if (adapterForProfile) await adapterForProfile.useProfileDirectory(fullDir);
              return account;
            }
          }
        }
      } catch {}
    }
    const account = await registry.register({
      provider,
      label,
      profileDirectory: adapter.currentProfileDirectory(),
    });
    this.accountIds[provider] = account.id;
    return account;
  }

  /**
   * Ensures that the adapter for the given provider is pointed at the
   * active saved account profile rather than a fallback blank directory.
   */
  public async ensureActiveAccount(provider: AiProvider = this.provider): Promise<StoredAccount | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    let accounts = await registry.listFor(provider);
    if (accounts.length === 0) {
      if (this.options.accountProfileRoot) {
        try {
          const fs = await import("node:fs/promises");
          const entries = await fs.readdir(this.options.accountProfileRoot).catch(() => []);
          for (const entry of entries) {
            if (entry.startsWith(`${provider}-`)) {
              const fullDir = path.join(this.options.accountProfileRoot, entry);
              const offline = await detectOfflineLoginIdentity(fullDir, provider).catch(() => undefined);
              if (offline?.hasEvidence) {
                const label = offline.label || providerDefaultAccountLabel(provider);
                await registry.register({
                  provider,
                  label,
                  profileDirectory: fullDir,
                  ...(offline.email ? { email: offline.email } : {}),
                });
              }
            }
          }
          accounts = await registry.listFor(provider);
        } catch {}
      }
      if (accounts.length === 0) return undefined;
    }

    const currentId = this.accountIds[provider];
    let target = currentId ? accounts.find((candidate) => candidate.id === currentId) : undefined;
    if (!target) {
      const usable = accounts.filter((candidate) => !quotaBlocked(candidate));
      target = usable.length > 0 ? usable[0] : accounts[0];
    }
    if (target) {


      const adapter = this.adapters[provider];
      if (!adapter) return undefined;
      if (adapter.isManualLoginRunning?.()) {
        return target;
      }
      if (
        this.accountIds[provider] !== target.id ||
        adapter.currentProfileDirectory() !== target.profileDirectory
      ) {
        return await this.activateAccount(target.id, { switchProvider: false });
      }
      return target;
    }
    return undefined;
  }

  /**
   * Points a bot at one saved login. Google keeps several accounts inside a
   * single profile, so the account index travels with the profile directory.
   */
  public async activateAccount(
    accountId: string,
    options: { switchProvider?: boolean } = {},
  ): Promise<StoredAccount | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    let account = (await registry.list()).find((candidate) => candidate.id === accountId);
    if (!account) return undefined;
    if (account.provider === "gemini" && account.authuser === undefined && account.email && this.adapters.gemini) {
      const authuser = await this.adapters.gemini.resolveAuthuserForEmail(account.email);
      if (authuser !== undefined) {
        account = (await registry.update(account.id, { authuser })) ?? { ...account, authuser };
      }
    }
    const targetAdapter = this.adapters[account.provider];
    if (!targetAdapter) return undefined;
    await targetAdapter.useProfileDirectory(account.profileDirectory, {
      ...(account.authuser === undefined ? {} : { authuser: account.authuser }),
    });
    this.accountIds[account.provider] = account.id;
    await registry.markUsed(account.id);
    if (options.switchProvider && this.provider !== account.provider) {
      await this.selectProvider(account.provider);
    }
    return account;
  }

  /**
   * Adds a login. Every bot, including Gemini, gets a fresh temporary profile:
   * opening a Google login URL inside the old Gemini profile would immediately
   * reuse the already signed-in account and make adding a second account
   * impossible. The account is persisted only after verification reads a real
   * signed-in identity from that profile.
   */
  public async addAccount(provider: AiProvider, _label?: string): Promise<StoredAccount | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    const normalized = normalizeProvider(provider);
    const targetAdapter = this.adapters[normalized];
    if (!targetAdapter) {
      throw new Error(`Chưa khởi tạo adapter cho ${providerLabel(normalized)}.`);
    }
    if (this.provider !== normalized) await this.selectProvider(normalized);
    const profileDirectory = !this.options.accountProfileRoot
      ? targetAdapter.currentProfileDirectory()
      : path.join(this.options.accountProfileRoot, `${normalized}-${Date.now().toString(36)}`);
    await targetAdapter.useProfileDirectory(profileDirectory);
    delete this.accountIds[normalized];
    return undefined;
  }

  /**
   * Reads the account currently signed in on the active bot and stores it, which
   * is how a login the user just performed becomes a saved account.
   */
  public async syncCurrentAccount(): Promise<StoredAccount | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    const provider = this.provider;
    const adapter = this.adapters[provider];
    if (!adapter) return undefined;
    let identity = await adapter.readAccountIdentity();
    if (!identity) {
      const profileDir = adapter.currentProfileDirectory();
      const offline = await detectOfflineLoginIdentity(profileDir, provider).catch(() => undefined);
      if (offline?.hasEvidence) {
        identity = {
          label: offline.label || providerDefaultAccountLabel(provider),
          ...(offline.email ? { email: offline.email } : {}),
        };
      }
    }
    return await this.storeIdentity(provider, identity);
  }

  /**
   * Records what the page says about the signed-in account. Gemini reports the
   * address, ChatGPT reports the name and plan, and the account is matched by
   * address when there is one so a second login never overwrites the first.
   */
  private async storeIdentity(
    provider: AiProvider,
    identity: { label: string; email?: string; plan?: string } | undefined,
  ): Promise<StoredAccount | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    const adapter = this.adapters[provider];
    if (!adapter) return undefined;
    const hint = adapter.accountHint();
    const accounts = await registry.listFor(provider);
    const known = accounts.find((account) => (
      account.profileDirectory === hint.profileDirectory && account.authuser === hint.authuser
    ));
    const byEmail = identity?.email
      ? accounts.find((account) => account.email?.toLowerCase() === identity.email!.toLowerCase())
      : undefined;
    if (!identity && !known && !byEmail) return undefined;
    const emailLabel = byEmail && !isInternalAccountLabel(byEmail.label) ? byEmail.label : undefined;
    const knownLabel = known && !isInternalAccountLabel(known.label) ? known.label : undefined;
    const label = identity?.label?.trim()
      || emailLabel
      || knownLabel
      || providerDefaultAccountLabel(provider)
      || `Tài khoản ${accounts.length + 1}`;
    const account = await registry.register({
      provider,
      label,
      profileDirectory: hint.profileDirectory,
      ...(identity?.email ? { email: identity.email } : {}),
      ...(identity?.plan ? { plan: identity.plan } : {}),
      ...(hint.authuser === undefined ? {} : { authuser: hint.authuser }),
    });
    await registry.markVerified(account.id);
    this.accountIds[provider] = account.id;
    return (await registry.list()).find((candidate) => candidate.id === account.id) ?? account;
  }

  /**
   * Runs when the plain browser window used for a login is closed: takes the
   * profile back, reads who signed in and reports it in the status line.
   */
  private async handleManualLoginWindowClosed(provider: AiProvider): Promise<void> {
    if (!this.options.accounts) return;
    const adapter = this.adapters[provider];
    if (!adapter) return;
    try {
      await new Promise((resolve) => setTimeout(resolve, 800));
      let identity = await adapter.readAccountAfterManualLogin();
      if (!identity) {
        const profileDir = adapter.currentProfileDirectory();
        const offline = await detectOfflineLoginIdentity(profileDir, provider).catch(() => undefined);
        if (offline?.hasEvidence) {
          identity = {
            label: offline.label || providerDefaultAccountLabel(provider),
            ...(offline.email ? { email: offline.email } : {}),
          };
        }
      }
      if (!identity) {
        this.setMessage(
          `Cửa sổ đăng nhập ${providerLabel(provider)} đã đóng nhưng chưa phát hiện phiên đăng nhập. `
          + "Hãy đăng nhập cho đến khi vào hẳn giao diện chính rồi đóng cửa sổ.",
        );
        return;
      }
      if (this.provider !== provider) await this.selectProvider(provider);
      const account = await this.storeIdentity(provider, identity);
      const detail = account?.email ? `${account.label} (${account.email})` : account?.label;
      this.setMessage(
        detail
          ? `Đã đọc và lưu tài khoản ${providerLabel(provider)} vào danh sách: ${detail}`
          : `Đã kết nối ${providerLabel(provider)}.`,
      );
    } catch (error) {
      this.setMessage(
        `Không đọc được tài khoản ${providerLabel(provider)}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Pushes a short status line without changing the connection state. */
  private setMessage(message: string): void {
    this.emitter.emit("status", { ...this.status(), message });
  }

  /**
   * Frees disk space without removing any account: cache inside every known
   * profile, plus profiles left behind by accounts the user deleted.
   */
  public async cleanJunk(): Promise<{ freedBytes: number; removed: number }> {
    const registry = this.options.accounts;
    if (!registry) return { freedBytes: 0, removed: 0 };
    const profiles = new Set<string>(
      Object.values(this.adapters).map((adapter) => adapter.currentProfileDirectory()),
    );
    for (const account of await registry.list()) profiles.add(account.profileDirectory);
    if (registry.dataDirectory) {
      profiles.add(path.join(registry.dataDirectory, "story-source-browser-profile"));
    }
    // Nothing may run while its profile is being emptied.
    await this.close();
    const caches = await registry.cleanToolCaches([...profiles]);
    const orphans = await registry.cleanupOrphanProfiles();
    const obsolete = await registry.cleanupObsoleteBackups();
    return {
      freedBytes: caches.freedBytes + orphans.freedBytes + obsolete.freedBytes,
      removed: caches.removed.length + orphans.removed.length + obsolete.removed.length,
    };
  }

  /**
   * Safe automatic cleanup running on startup in the background.
   * Cleans orphan account folders and backups older than 7 days without interrupting active windows.
   */
  public async autoCleanup(): Promise<{ freedBytes: number; removed: number }> {
    const registry = this.options.accounts;
    if (!registry) return { freedBytes: 0, removed: 0 };
    const orphans = await registry.cleanupOrphanProfiles().catch(() => ({ removed: [], freedBytes: 0 }));
    const obsolete = await registry.cleanupObsoleteBackups({ maxAgeDays: 7 }).catch(() => ({ removed: [], freedBytes: 0 }));
    return {
      freedBytes: orphans.freedBytes + obsolete.freedBytes,
      removed: orphans.removed.length + obsolete.removed.length,
    };
  }

  /**
   * Forgets a saved login. Its browser profile is deliberately left on disk so
   * the cleanup action can reclaim it later — deleting an account and cleaning
   * junk stay two separate, explicit actions.
   */
  public async removeAccount(id: string): Promise<boolean> {
    const registry = this.options.accounts;
    if (!registry) return false;
    const removed = await registry.remove(id);
    if (!removed) return false;
    if (this.accountIds[removed.provider] === id) delete this.accountIds[removed.provider];
    return true;
  }

  /**
   * Renames a saved login. Kimi and DeepSeek never expose the account name in
   * their pages, so the label the user types is the only name they get.
   */
  public async renameAccount(id: string, label: string): Promise<boolean> {
    const registry = this.options.accounts;
    if (!registry) return false;
    const trimmed = label.trim().slice(0, 60);
    if (!trimmed) return false;
    return (await registry.update(id, { label: trimmed })) !== undefined;
  }

  /**
   * Moves to the next saved account of the same bot after a usage limit, and
   * reports its label. Accounts already tried are never revisited, which is the
   * "run through the list once" rule.
   */
  private async rotateToNextAvailableAccount(
    notice: string,
    until?: string,
    options: { allowCooldownWrapAround?: boolean } = {},
  ): Promise<string | undefined> {
    const registry = this.options.accounts;
    if (!registry) return undefined;
    const accounts = await registry.listFor(this.provider);
    if (accounts.length < 2) return undefined;
    const currentId = this.accountIds[this.provider];
    if (currentId) {
      await registry.markQuotaBlocked(currentId, notice, until);
    }
    let next = accounts.find((account) => account.id !== currentId && !quotaBlocked(account));
    if (!next && options.allowCooldownWrapAround) {
      const stalledWrapCandidates = accounts
        .filter((account) =>
          account.id !== currentId
          && Boolean(account.quotaBlockedUntil)
          && /tạm treo ô gửi/iu.test(account.quotaNotice ?? ""),
        )
        .sort((a, b) => Date.parse(a.quotaBlockedUntil!) - Date.parse(b.quotaBlockedUntil!));
      next = stalledWrapCandidates[0];
      if (next) {
        await registry.clearQuota(next.id);
      }
    }
    if (!next) return undefined;
    await this.activateAccount(next.id);
    return next.label;
  }

  public async getProviderAccountCount(): Promise<number> {
    const registry = this.options.accounts;
    if (!registry) return 1;
    const accounts = await registry.listFor(this.provider);
    return Math.max(1, accounts.length);
  }

  private async rotateAccountAfterUsageLimit(error: unknown): Promise<string | undefined> {
    const notice = usageLimitNotice(error);
    if (!notice) return undefined;
    return this.rotateToNextAvailableAccount(notice, parseQuotaResetAt(notice));
  }

  /** Xoay sang tài khoản ChatGPT kế tiếp khi ô nhập bị treo hoàn toàn sau khi đã tải lại & khởi động lại. */
  public async rotateAccountOnStalledSubmit(
    reason: string,
    options: { allowCooldownWrapAround?: boolean } = {},
  ): Promise<string | undefined> {
    if (this.provider !== "chatgpt") return undefined;
    const cooldownUntil = new Date(Date.now() + 15 * 60_000).toISOString();
    return this.rotateToNextAvailableAccount(
      `Tài khoản ChatGPT tạm treo ô gửi: ${reason.slice(0, 160)}`,
      cooldownUntil,
      options,
    );
  }

  public onStatus(listener: (snapshot: AiProviderStatusSnapshot) => void): () => void {
    this.emitter.on("status", listener);
    return () => this.emitter.off("status", listener);
  }

  public status(): AiProviderStatusSnapshot {
    return this.decorate(this.provider, this.current().status());
  }

  public async selectProvider(provider: AiProvider): Promise<void> {
    const next = normalizeProvider(provider);
    if (next === this.provider) {
      await this.ensureActiveAccount(next);
      return;
    }
    const previous = this.current();
    if (previous.status().status === "busy") {
      throw new Error("Không thể đổi AI khi tác vụ dịch đang chạy.");
    }
    await previous.close();
    this.provider = next;
    await this.ensureActiveAccount(next);
    await this.options.persistProvider?.(next);
    this.emitter.emit("status", this.status());
  }

  public async openLogin(): Promise<AiProviderStatusSnapshot> {
    const adapter = this.current();
    if (adapter.isManualLoginRunning?.()) {
      const snapshot = await adapter.openLogin();
      if (snapshot.status === "ready") {
        await this.syncCurrentAccount().catch(() => undefined);
        if (this.accountIds[this.provider]) {
          await this.invoke((readyAdapter) => readyAdapter.openLogin()).catch(() => undefined);
        }
      }
      return this.decorate(this.provider, snapshot);
    }

    const snapshot = await this.invoke((targetAdapter) => targetAdapter.openLogin());
    if (snapshot.status === "ready") {
      await this.syncCurrentAccount().catch(() => undefined);
    }
    return this.decorate(this.provider, snapshot);
  }

  public async openManualLogin(): Promise<AiProviderStatusSnapshot> {
    return this.decorate(this.provider, await this.current().openManualLogin());
  }

  public async refreshStatus(waitMs = 0): Promise<AiProviderStatusSnapshot> {
    return this.decorate(
      this.provider,
      await this.invoke((adapter) => adapter.refreshStatus(waitMs)),
    );
  }

  public async ensureReady(): Promise<void> {
    await this.ensureActiveAccount();
    const registry = this.options.accounts;
    if (registry) {
      const accounts = await registry.listFor(this.provider);
      if (accounts.length === 0) {
        throw new Error(
          `Chưa có tài khoản ${providerLabel(this.provider)} nào. Hãy bấm "Thêm tài khoản" để đăng nhập trước khi dịch.`,
        );
      }
    }
    await this.invoke((adapter) => adapter.ensureReady());
  }

  public async startNewConversation(): Promise<void> {
    await this.invoke((adapter) => adapter.startNewConversation());
  }

  public async setReasoning(enabled: boolean): Promise<boolean> {
    return await this.invoke((adapter) => adapter.setReasoning(enabled));
  }

  public async sendAndWait(message: string, options?: SendMessageOptions): Promise<string> {
    try {
      return await this.invoke((adapter) => adapter.sendAndWait(message, options));
    } catch (error) {
      const rotatedTo = await this.rotateAccountAfterUsageLimit(error);
      if (rotatedTo) throw new AiAccountRotatedError(rotatedTo, { cause: error });
      throw error;
    }
  }

  public async cancelGeneration(): Promise<void> {
    await this.invoke((adapter) => adapter.cancelGeneration());
  }

  public async reloadForRecovery(): Promise<void> {
    await this.invoke((adapter) => adapter.reloadForRecovery());
  }

  public async restartForRecovery(): Promise<void> {
    await this.invoke((adapter) => adapter.restartForRecovery());
  }

  public async close(options?: ChatGptCloseOptions): Promise<void> {
    await Promise.all(
      Object.values(this.adapters).map((adapter) => adapter?.close(options)),
    );
  }

  private current(): ChatGptWebAdapter {
    const adapter = this.adapters[this.provider];
    if (!adapter) {
      throw new Error(`Chưa khởi tạo adapter cho ${providerLabel(this.provider)}.`);
    }
    return adapter;
  }

  private decorate(
    provider: AiProvider,
    snapshot: ChatGptStatusSnapshot,
  ): AiProviderStatusSnapshot {
    const message = providerMessage(provider, snapshot.message);
    return { provider, status: snapshot.status, ...(message ? { message } : {}) };
  }

  private async invoke<T>(operation: (adapter: ChatGptWebAdapter) => Promise<T>): Promise<T> {
    await this.ensureActiveAccount();
    try {
      return await operation(this.current());
    } catch (error) {
      if (error instanceof Error && this.provider !== "chatgpt") {
        // Rewrite the whole cause chain: the runner surfaces the innermost
        // reason, so leaving it untouched reported "ChatGPT ..." while the
        // active provider was Gemini.
        const seen = new Set<unknown>();
        for (
          let current: unknown = error;
          current instanceof Error && !seen.has(current);
          current = current.cause
        ) {
          seen.add(current);
          current.message = providerMessage(this.provider, current.message) ?? current.message;
        }
      }
      throw error;
    }
  }
}
