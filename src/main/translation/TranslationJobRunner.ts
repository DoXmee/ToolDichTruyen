/**
 * ============================================================================
 * QUY TẮC KIẾN TRÚC NGHIÊM NGẶT - 3 LUỒNG AI ĐỘC LẬP (STRICT ARCHITECTURE GUARDRAILS)
 * ============================================================================
 * Hệ thống Tool Dịch Truyện vận hành 3 luồng dịch hoàn toàn tách biệt:
 * 1. CHATGPT WEB (Web Browser UI / Playwright CDP):
 *    - Giới hạn DOM tin nhắn: tối đa ~12.500 ký tự (prompt + nguồn).
 *    - Quản lý session, cookies, Cloudflare, luân chuyển chat định kỳ.
 * 2. DEEPSEEK API (Direct HTTP REST API):
 *    - Context lớn, tính phí theo token, giới hạn completion output 4k-8k tokens.
 *    - Tối ưu chi phí: trinh sát chùm lớn (36k ký tự), gom sửa chữ Hán định kỳ (2 lần/bộ).
 * 3. GEMINI API (Direct HTTP REST API):
 *    - Context siêu lớn 1M tokens, giới hạn output 8k tokens.
 *    - Trinh sát chùm tới 50k ký tự.
 * 
 * NGUYÊN TẮC BẮT BUỘC KHI PHÁT TRIỂN / SỬA LỖI:
 * - 3 luồng độc lập về cấu hình, phân mẻ, prompt và xử lý lỗi.
 * - Khi chỉnh sửa bất kỳ luồng nào, Developer/Agent BẮT BUỘC phải khảo sát kỹ,
 *   hỏi rõ người dùng và CHỈ ĐƯỢC PHÉP sửa đúng phạm vi luồng đó.
 * - TUYỆT ĐỐI CẤM can thiệp hoặc sửa đổi logic chung gây ảnh hưởng chéo sang các luồng khác!
 * ============================================================================
 */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { pipelineRestartOptions } from './TranslationPipelineV3.js';
import {
  autoExtractStoryMemory,
  buildContinuationRetryPrompt,
  buildContinuationTranslationPrompt,
  buildLocalizedHanRepairPrompt,
  buildRetryPrompt,
  buildTranslationPrompt,
  chunkSourceText,
  compileStoryBiblePrompt,
  compileStoryDigestPrompt,
  createCharacterClusters,
  createEmptyStoryMemory,
  extractRecentDialogues,
  formatStoryMemoryForPrompt,
  getGenreProfile,
  harvestCharacterContext,
  harvestLocationContext,
  isNonEntityOrCommonWord,
  mergeStoryMemory,
  parseStoryDigestResponse,
  sanitizeStoryMemory,
  sanitizeTranslationResponse,
  extractDiscoveredDataFromResponse,
  extractDiscoveredEntitiesFromResponse,
  scanBookForEntities,
  scanBookForLocations,
  transcribeHanViet,
  findCrossTranslationRepetition,
  isSafetyRefusalResponse,
  SAFETY_REFUSAL_MAXIMUM_ATTEMPTS,
  SAFETY_TRANSLATION_CONTEXT_PROMPT,
  stripCrawlerNoise,
  validateTranslation,
} from "../../core/index.js";
import { resolveExecutionModeForProvider } from "../../core/aiProviderLimits.js";
export { SAFETY_TRANSLATION_CONTEXT_PROMPT, isSafetyRefusalResponse };
import type {
  DiscoveredCharacterEntity,
  DiscoveredStoryData,
  DiscoveredStoryEntity,
  LocalizedHanRepairPromptInput,
  StoryBible,
  StoryBibleEntity,
  StoryBibleRelation,
} from "../../core/index.js";
import type {
  PromptMode,
  AiProvider,
  StoryEntity,
  StoryMemory,
  TranslationJob,
  TranslationJobSnapshot,
  TranslationActivityEntry,
  TranslationActivityTone,
  TranslationAutoExportBinding,
  TranslationSegment,
  TranslationSettings,
  TranslationValidationResult,
} from "../../shared/types.js";

function storyMemoryToStoryBible(memory: StoryMemory, promptMode?: string): StoryBible {
  const profileId = promptMode ?? "period";
  const entities: StoryBibleEntity[] = (memory.entities ?? []).map((ent) => ({
    id: ent.id,
    category: ent.category ?? "character",
    zh: ent.chinese,
    vi: ent.vietnamese,
    aliases: ent.aliases?.map((a) => (typeof a === 'string' ? { zh: a } : { zh: (a as any).zh || (a as any).chinese, viDisplay: (a as any).viDisplay || (a as any).vietnamese })),
    gender: ent.gender,
    narrationPronoun: ent.narrationPronoun,
    role: ent.role,
    status: ent.status ?? "active",
  }));

  const resolveId = (nameOrId: string): string => {
    const trimmed = (nameOrId ?? "").trim();
    const found = entities.find(
      (e) => e.id === trimmed || e.vi === trimmed || e.zh === trimmed,
    );
    return found ? found.id : trimmed;
  };

  const relations: StoryBibleRelation[] = (memory.relations ?? []).map((rel) => {
    const addr = rel.directionalAddress ?? {
      aToB: { self: "tôi", call: "bạn" },
      bToA: { self: "tôi", call: "bạn" },
    };
    return {
      id: rel.id,
      from: resolveId(rel.sourceCharacter),
      to: resolveId(rel.targetCharacter),
      type: rel.relationType,
      samples: rel.samples,
      address: {
        aToB: {
          self: addr.aToB?.self ?? "tôi",
          call: addr.aToB?.call ?? "bạn",
          tenseSelf: addr.aToB?.tenseSelf,
          tenseCall: addr.aToB?.tenseCall,
        },
        bToA: {
          self: addr.bToA?.self ?? "tôi",
          call: addr.bToA?.call ?? "bạn",
          tenseSelf: addr.bToA?.tenseSelf,
          tenseCall: addr.bToA?.tenseCall,
        },
      },
    };
  });

  return {
    schemaVersion: 2,
    profileId,
    storyTitle: memory.storyTitle,
    entities,
    relations,
    timeline: [],
    pending: [],
    updatedAt: memory.updatedAt ?? new Date().toISOString(),
  };
}
import {
  ChatGptConversationVerificationError,
  ChatGptFreshChatRecoveryError,
  ChatGptGenerationStopError,
  ChatGptNonRetryableSafetyError,
  ChatGptSafetyRefusalError,
  type ChatGptWebAdapter,
} from "../chatgpt/ChatGptWebAdapter.js";
import { GeminiQuotaExceededError } from "../chatgpt/geminiModel.js";
import { QwenQuotaExceededError, QwenRateLimitError } from "../chatgpt/qwenModel.js";
import { AiAccountRotatedError } from "../ai/AiProviderManager.js";
import type { PersistenceService } from "../persistence/PersistenceService.js";
import { repairLegacyXbanxiaCheckpointSegment } from "../storySources/text.js";

export interface StartTranslationRequest {
  source: string;
  promptMode: PromptMode;
  customPrompt?: string;
  resolvedPrompt: string;
  aiProvider?: AiProvider;
  allowedAiProviders?: AiProvider[];
  executionMode?: "web" | "api";
  autoExport?: TranslationAutoExportBinding;
  memory?: StoryMemory;
  batchChaptersCount?: number;
  sourceChapters?: import('../../core/translationPipelineV3.js').ChapterInput[];
  settings?: Partial<TranslationSettings> & {
    maxChunkChars?: number;
    timeoutMs?: number;
  };
}

interface PersistedTranslationJob extends TranslationJob {
  settings: TranslationSettings;
  memory: StoryMemory;
  executionMode?: "web" | "api";
  storyDigestAttempted?: boolean;
  conversationInitialized: boolean;
  conversationRecoveryPending: boolean;
  conversationHasBasePrompt: boolean;
  conversationAccumulatedCharacters?: number;
  conversationSegmentCount?: number;
  browserRecycleSegmentCount?: number;
  browserRecyclePending?: boolean;
  localizedHanRepairAttempts: Record<string, number>;
  /**
   * A bounded, durable hand-off after ordinary retries have all failed.
   * The value is intentionally per segment so a book cannot get trapped in
   * a new-chat loop, while a later segment can still recover independently.
  */
  freshChatRecoveryAttempts: Record<string, number>;
  /**
   * Cumulative send ceiling set when the one safe fresh-chat recovery is
   * armed.  It retains the ordinary retry budget after the old browser
   * context has been abandoned, plus the one compensating fresh-chat send.
   */
  freshChatRecoveryAttemptLimits: Record<string, number>;
  /**
   * Recovery ladder dedicated to an abnormally short translation. The first
   * result moves to a newly created tool chat; a repeat then restarts the
   * tool-owned browser before creating its replacement chat.
   */
  shortTranslationRecoveryAttempts: Record<string, number>;
  /** Number of bounded full browser restarts used for a segment. */
  browserRestartRecoveryAttempts: Record<string, number>;
  /** Number of bounded in-place ChatGPT page reloads used for a segment. */
  pageReloadRecoveryAttempts: Record<string, number>;
  /** Context prompts sent after ChatGPT itself returned a safety refusal. */
  safetyRefusalPromptAttempts: Record<string, number>;
  /** A safety refusal may move to one clean chat after three in-chat prompts. */
  safetyRefusalFreshChatAttempts: Record<string, number>;
  /** Durable marker: the next translation request must carry the context prompt. */
  safetyRefusalContextPending: Record<string, boolean>;
  /** Durable cross-provider recovery state. It survives app restarts. */
  providerFailover: ProviderFailoverState;
  /** A user-selected provider outside the fixed pool may run once on one failed segment. */
  manualProviderRescue?: ManualProviderRescueState;
}

interface ManualProviderRescueState {
  provider: AiProvider;
  returnProvider: AiProvider;
  segmentId: string;
}

type ProviderFailoverMode =
  | "primary-chatgpt"
  | "qwen-primary"
  | "kimi-rescue"
  | "kimi-primary"
  | "chatgpt-final-rescue"
  | "deepseek-primary"
  | "chatgpt-deepseek-rescue"
  | "gemini-primary";

interface ProviderFailoverState {
  baseProvider: AiProvider;
  mode: ProviderFailoverMode;
  /** Successful temporary Kimi rescues followed by a return to ChatGPT. */
  chatgptRescueCycles: number;
  activeSegmentId?: string;
  /** Providers already exhausted for the active segment; prevents failover loops. */
  attemptedProviders?: AiProvider[];
}

const MAX_ACTIVITY_LOG_ENTRIES = 240;

export interface TranslationEvent {
  jobId: string;
  type:
    | "job-created"
    | "job-status"
    | "segment-status"
    | "segment-retry"
    | "segment-completed"
    | "segment-failed"
    | "job-completed"
    | "job-failed"
    | "activity-log"
    | "story-memory-updated";
  timestamp: number;
  payload?: unknown;
}

export interface TranslationRunnerDependencies {
  chatGpt: Pick<
    ChatGptWebAdapter,
    "ensureReady" | "startNewConversation" | "sendAndWait" | "cancelGeneration"
  > & Partial<Pick<ChatGptWebAdapter, "restartForRecovery" | "reloadForRecovery" | "setReasoning" | "close">> & {
    selectProvider?: (provider: AiProvider) => Promise<void>;
    rotateAccountOnStalledSubmit?: (
      reason: string,
      options?: { allowCooldownWrapAround?: boolean },
    ) => Promise<string | undefined>;
    getProviderAccountCount?: () => Promise<number>;
  };
  geminiApi?: {
    ensureReady: () => Promise<void>;
    startNewConversation?: () => Promise<void>;
    cancelGeneration?: () => void | Promise<void>;
    sendAndWait: (message: string, options?: any) => Promise<string>;
  };
  deepseekApi?: {
    ensureReady: () => Promise<void>;
    startNewConversation?: () => Promise<void>;
    cancelGeneration?: () => void | Promise<void>;
    sendAndWait: (message: string, options?: any) => Promise<string>;
  };
  persistence: Pick<PersistenceService, "saveJob" | "loadJob"> &
    Partial<Pick<PersistenceService, "listJobs" | "listJobSummaries" | "removeJob">>;
  chunker?: typeof chunkSourceText;
  validator?: typeof validateTranslation;
  promptBuilder?: typeof buildTranslationPrompt;
  retryPromptBuilder?: typeof buildRetryPrompt;
  continuationPromptBuilder?: typeof buildContinuationTranslationPrompt;
  continuationRetryPromptBuilder?: typeof buildContinuationRetryPrompt;
  localizedRepairPromptBuilder?: (
    input: LocalizedHanRepairPromptInput,
  ) => string;
}

/** Normal website chapters are translated whole; only unusually long chapters
 * are divided at a safe paragraph or sentence boundary. */
const WEB_SEGMENT_MAX_CHARS = 12_000;
const LEGACY_WEB_SEGMENT_MAX_CHARS = 3_000;
const WEB_RESPONSE_TIMEOUT_MS = 480_000;
// Kimi is materially slower for long-form output, especially after a job
// fails over from ChatGPT. Keep the original job setting for persistence, but
// give active Kimi sends enough time to finish instead of discarding a healthy
// response at the ChatGPT-oriented eight-minute boundary.
const KIMI_RESPONSE_TIMEOUT_MS = 15 * 60_000;
const QWEN_RESPONSE_TIMEOUT_MS = 12 * 60_000;
const DEEPSEEK_RESPONSE_TIMEOUT_MS = 20 * 60_000;
// Gemini answers long-form translations in one pass without the continuation
// prompts Kimi needs, but its web app is still slower than ChatGPT at the same
// chapter length. Keep the same long window DeepSeek needs.
const GEMINI_RESPONSE_TIMEOUT_MS = 20 * 60_000;
const LEGACY_WEB_RESPONSE_TIMEOUT_MS = 180_000;

function repairLegacyXbanxiaCheckpoint(job: PersistedTranslationJob): number {
  if (!job.autoExport || !/^Chương\s+\d+/mu.test(job.sourceText)) return 0;
  const controlCount = (job.sourceText.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu) ?? []).length;
  const unmistakableXbanxiaNoise = controlCount >= 10
    || /\?{5,}|cx\d+|(?:^|\n)\s*【\s*第\s*\d+\s*章/imu.test(job.sourceText);
  if (!unmistakableXbanxiaNoise) return 0;

  let repairedCount = 0;
  for (const segment of job.segments) {
    try {
      const repaired = repairLegacyXbanxiaCheckpointSegment(segment.sourceText);
      if (repaired === segment.sourceText) continue;
      segment.sourceText = repaired;
      repairedCount += 1;
    } catch {
      // Gracefully preserve existing segment text if repair encounters an issue; never crash resume
    }
  }
  if (repairedCount) job.sourceText = job.segments.map((segment) => segment.sourceText.trim()).join("\n\n");
  return repairedCount;
}

const DEFAULT_SETTINGS: TranslationSettings = {
  // A complete ordinary chapter preserves narration and dialogue context.
  // The chapter-aware chunker only splits an unusually long chapter.
  maxCharsPerSegment: WEB_SEGMENT_MAX_CHARS,
  maxRetries: 3,
  // A normal long-form translation on the web can exceed three minutes even
  // when the page is healthy. Do not mistake that for a hung response.
  responseTimeoutMs: WEB_RESPONSE_TIMEOUT_MS,
  validation: {
    requireNoHan: true,
    minimumSourceLengthForRatioCheck: 80,
    minimumLengthRatio: 0.2,
    checkPreamble: true,
    checkTruncation: true,
    checkRepetition: true,
  },
};

const MAX_LOCALIZED_HAN_RUNS = 10;
const MAX_LOCALIZED_HAN_TARGETS = 10;
const MAX_LOCALIZED_HAN_REPAIR_ATTEMPTS = 3;
// A failed adapter send already consumes one ordinary attempt.  With the
// current maximum of three retries, at most three hand-offs can remain before
// the fourth consumed attempt terminally fails.  Do not let a browser/context
// failure discard those remaining attempts merely because it happened more
// than once.
const MAX_AUTOMATIC_FRESH_CHAT_RECOVERY_ATTEMPTS = 3;
const MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS = 1;
const MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS = 2;
const MAX_SAFETY_REFUSAL_CONTEXT_ATTEMPTS = 3;
const MAX_SAFETY_REFUSAL_FRESH_CHAT_ATTEMPTS = 1;
const MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES = 3;

export const CONVERSATION_ROTATION_CHARACTER_THRESHOLD = 32_000;
export const CONVERSATION_ROTATION_SEGMENT_CEILING = 5;
export const BROWSER_RECYCLE_SEGMENT_INTERVAL = 20;

function normalizeAiProvider(provider: unknown): AiProvider {
  return provider === "qwen" || provider === "kimi" || provider === "deepseek" || provider === "gemini"
    ? provider
    : "chatgpt";
}

const ALL_AI_PROVIDERS: AiProvider[] = ["chatgpt", "qwen", "deepseek", "kimi", "gemini"];

function normalizeAllowedAiProviders(value: unknown, preferred?: AiProvider): AiProvider[] {
  const requested = Array.isArray(value)
    ? value.filter((provider): provider is AiProvider => ALL_AI_PROVIDERS.includes(provider as AiProvider))
    : ALL_AI_PROVIDERS;
  const unique = ALL_AI_PROVIDERS.filter((provider) => requested.includes(provider));
  return unique.length ? unique : (preferred ? [preferred] : [...ALL_AI_PROVIDERS]);
}

function aiProviderLabel(provider: AiProvider): string {
  if (provider === "qwen") return "Qwen AI";
  if (provider === "kimi") return "Kimi AI";
  if (provider === "deepseek") return "DeepSeek AI";
  if (provider === "gemini") return "Gemini AI";
  return "ChatGPT";
}

const PRIMARY_FAILOVER_MODES: Record<AiProvider, ProviderFailoverMode> = {
  chatgpt: "primary-chatgpt",
  qwen: "qwen-primary",
  deepseek: "deepseek-primary",
  kimi: "kimi-primary",
  gemini: "gemini-primary",
};

function initialProviderFailover(provider: AiProvider): ProviderFailoverState {
  return {
    baseProvider: provider,
    mode: PRIMARY_FAILOVER_MODES[provider],
    chatgptRescueCycles: 0,
  };
}

function normalizedProviderFailover(
  value: ProviderFailoverState | undefined,
  provider: AiProvider,
): ProviderFailoverState {
  const validModes: ProviderFailoverMode[] = [
    "primary-chatgpt",
    "qwen-primary",
    "kimi-rescue",
    "kimi-primary",
    "chatgpt-final-rescue",
    "deepseek-primary",
    "chatgpt-deepseek-rescue",
    "gemini-primary",
  ];
  if (!value || !validModes.includes(value.mode)) return initialProviderFailover(provider);
  const baseProvider = normalizeAiProvider(value.baseProvider);
  const chatgptRescueCycles = Math.min(
    MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES,
    Math.max(0, Math.trunc(value.chatgptRescueCycles ?? 0)),
  );
  return {
    baseProvider,
    mode: value.mode,
    chatgptRescueCycles,
    ...(typeof value.activeSegmentId === "string" ? { activeSegmentId: value.activeSegmentId } : {}),
    ...(Array.isArray(value.attemptedProviders)
      ? { attemptedProviders: normalizeAllowedAiProviders(value.attemptedProviders).filter((provider) =>
          value.attemptedProviders?.includes(provider)) }
      : {}),
  };
}

interface SentenceTarget {
  start: number;
  end: number;
  text: string;
}

interface LocalizedHanTarget extends SentenceTarget {
  targetId: string;
}

type LocalizedRepairOutcome =
  | "completed"
  | "retry"
  | "full-retry"
  | "stopped"
  | "fresh-chat"
  | "failed";

function isSentenceBoundary(character: string): boolean {
  return /[.!?。！？]/u.test(character);
}

function sentenceContainingOffset(text: string, offset: number): SentenceTarget {
  if (!Number.isInteger(offset) || offset < 0 || offset >= text.length) {
    throw new RangeError("Vị trí chữ Hán cần sửa không hợp lệ.");
  }

  let start = 0;
  for (let index = offset - 1; index >= 0; index -= 1) {
    const character = text[index] ?? "";
    if (character === "\n" || character === "\r" || isSentenceBoundary(character)) {
      start = index + 1;
      break;
    }
  }
  while (start < offset && /\s/u.test(text[start] ?? "")) start += 1;

  let end = text.length;
  for (let index = offset; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (character === "\n" || character === "\r") {
      end = index;
      break;
    }
    if (!isSentenceBoundary(character)) continue;
    end = index + 1;
    while (end < text.length && /["'”’»）)\]]/u.test(text[end] ?? "")) end += 1;
    break;
  }
  while (end > start && /\s/u.test(text[end - 1] ?? "")) end -= 1;

  const sentence = text.slice(start, end);
  if (!sentence.trim()) throw new Error("Không tìm được câu chứa chữ Hán cần sửa.");
  return { start, end, text: sentence };
}

function localizedHanRunCount(validation: TranslationValidationResult): number {
  let runs = 0;
  let previousEnd = -1;
  for (const character of validation.hanCharacters) {
    if (character.start !== previousEnd) runs += 1;
    previousEnd = character.end;
  }
  return runs;
}

function isLocalizedHanOnly(validation: TranslationValidationResult): boolean {
  return (
    validation.issues.length === 1 &&
    validation.issues[0]?.code === "han_remaining" &&
    validation.hanCharacters.length > 0 &&
    localizedHanRunCount(validation) <= MAX_LOCALIZED_HAN_RUNS
  );
}

/** A ChatGPT refusal/usage-limit response is a page-health failure, not a
 * translation-quality failure. It gets the bounded reload ladder below. */
function isChatGptPageFailure(validation: TranslationValidationResult): boolean {
  return validation.issues.some((issue) => issue.code === "error_response");
}

/** Short or structurally truncated output is an incomplete answer signal. */
function isAbnormallyShortTranslation(validation: TranslationValidationResult): boolean {
  return validation.issues.some(
    (issue) =>
      issue.code === "too_short" ||
      issue.code === "likely_truncated" ||
      issue.code === "truncated_tail",
  );
}

function localizedHanTargets(
  text: string,
  validation: TranslationValidationResult,
  segmentId: string,
): LocalizedHanTarget[] | null {
  if (!isLocalizedHanOnly(validation)) return null;

  const targets: LocalizedHanTarget[] = [];
  const seenRanges = new Set<string>();
  for (const han of validation.hanCharacters) {
    const target = sentenceContainingOffset(text, han.start);
    const rangeKey = `${target.start}:${target.end}`;
    if (seenRanges.has(rangeKey)) continue;
    seenRanges.add(rangeKey);
    targets.push({
      ...target,
      targetId: `${segmentId}-han-${target.start}-${target.end}`,
    });
  }

  return targets.length > 0 && targets.length <= MAX_LOCALIZED_HAN_TARGETS
    ? targets
    : null;
}

function hasLocalizedRepairState(segment: Pick<TranslationSegment, "translatedText" | "validation">): boolean {
  return Boolean(segment.translatedText.trim() && segment.validation && isLocalizedHanOnly(segment.validation));
}

function localizedRepairResponseError(
  target: SentenceTarget,
  response: string,
  targetId: string,
): string | null {
  const candidate = response.normalize("NFC").trim();
  if (!candidate) return "AI trả về câu sửa trống.";
  if (/\r|\n/u.test(candidate)) return "Phản hồi sửa cục bộ chứa nhiều dòng.";
  if (candidate.toLocaleLowerCase("en-US").includes(targetId.toLocaleLowerCase("en-US"))) {
    return "Phản hồi làm lộ mã target sửa cục bộ.";
  }
  if (
    /<\/?[A-Za-z_][^>]*>|^(?:[-*#>]\s*)?(?:mã\s+target|target|câu\s+(?:đã\s+)?sửa|bản\s+(?:đã\s+)?sửa|(?:đây|dưới\s+đây)\s+là\s+(?:câu|bản|phần)\s+(?:dịch|(?:đã\s+)?sửa)|corrected\s+sentence|here(?:'s|\s+is))/iu.test(
      candidate,
    )
  ) {
    return "Phản hồi sửa cục bộ chứa lời dẫn hoặc metadata.";
  }
  if ((candidate.match(/[.!?。！？]+/gu) ?? []).length > 1) {
    return "Phản hồi sửa cục bộ không phải đúng một câu.";
  }

  // A matching target id alone is not enough: ChatGPT can occasionally put
  // an unrelated sentence inside the requested tag.  The repaired sentence
  // must retain most of the non-Han wording, in the same order, before it is
  // allowed to replace the checkpoint text.
  const stableTokens = (value: string): string[] => (
    value
      .normalize("NFC")
      .replace(/[\u3400-\u9fff\uf900-\ufaff]/gu, " ")
      .toLocaleLowerCase("vi-VN")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
  const originalTokens = stableTokens(target.text);
  const candidateTokens = stableTokens(candidate);
  if (originalTokens.length >= 3) {
    const row = new Array<number>(candidateTokens.length + 1).fill(0);
    for (const originalToken of originalTokens) {
      let diagonal = 0;
      for (let index = 1; index <= candidateTokens.length; index += 1) {
        const previous = row[index] ?? 0;
        row[index] = originalToken === candidateTokens[index - 1]
          ? diagonal + 1
          : Math.max(row[index] ?? 0, row[index - 1] ?? 0);
        diagonal = previous;
      }
    }
    const retainedRatio = (row[candidateTokens.length] ?? 0) / originalTokens.length;
    if (retainedRatio < 0.6) {
      return "AI trả về không đúng câu đang cần sửa.";
    }
  }

  const validation = validateTranslation(target.text, candidate, {
    requireNoHan: true,
    minimumSourceLengthForRatioCheck: Number.MAX_SAFE_INTEGER,
    minimumLengthRatio: 0,
    checkPreamble: true,
    checkTruncation: false,
    checkRepetition: false,
  });
  const issue = validation.issues[0];
  return issue ? issue.message : null;
}

function localizedRepairBatchResponseError(
  response: string,
  targets: readonly LocalizedHanTarget[],
): { error?: string; replacements?: Map<string, string> } {
  const candidate = response.normalize("NFC").trim();
  if (!candidate) return { error: "AI trả về phần sửa cục bộ trống." };

  const matches = [...candidate.matchAll(
    /<CAU_DA_SUA\s+id=["']([^"']+)["']\s*>([\s\S]*?)<\/CAU_DA_SUA>/giu,
  )];
  // Older persisted jobs could already have a one-sentence repair response in
  // flight when they are resumed. Accept that narrow legacy shape, although
  // every newly built prompt asks for the tagged form above.
  if (matches.length === 0 && targets.length === 1) {
    const target = targets[0];
    if (!target) return { error: "Không tìm thấy câu cần sửa cục bộ." };
    const responseError = localizedRepairResponseError(target, candidate, target.targetId);
    return responseError
      ? { error: responseError }
      : { replacements: new Map([[target.targetId, candidate]]) };
  }
  if (matches.length !== targets.length) {
    const candidateLines = candidate
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("<") && !line.startsWith("#"));
    if (candidateLines.length === targets.length) {
      const replacements = new Map<string, string>();
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i]!;
        const cleaned = candidateLines[i]!.replace(/^\d+[\.\:\-\s]+/, "").trim();
        replacements.set(t.targetId, cleaned);
      }
      return { replacements };
    }
    return { error: "Phản hồi sửa cục bộ không chứa đủ các câu theo mã target." };
  }

  const expected = new Map(targets.map((target) => [target.targetId, target]));
  const replacements = new Map<string, string>();
  for (const match of matches) {
    const targetId = match[1]?.trim() ?? "";
    const target = expected.get(targetId);
    if (!target || replacements.has(targetId)) {
      return { error: "Phản hồi sửa cục bộ có mã target không hợp lệ hoặc trùng lặp." };
    }
    const responseError = localizedRepairResponseError(target, match[2] ?? "", targetId);
    if (responseError) return { error: responseError };
    replacements.set(targetId, (match[2] ?? "").normalize("NFC").trim());
  }
  return { replacements };
}

function replaceLocalizedTargets(
  text: string,
  targets: readonly LocalizedHanTarget[],
  replacements: ReadonlyMap<string, string>,
): string {
  let result = text;
  for (const target of [...targets].sort((left, right) => right.start - left.start)) {
    const replacement = replacements.get(target.targetId);
    if (!replacement) throw new Error("Thiếu câu sửa cục bộ để thay vào bản dịch.");
    result = result.slice(0, target.start) + replacement + result.slice(target.end);
  }
  return result;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Keep the user-facing failure concise, but do not discard Error.cause. The
 * ChatGPT adapter deliberately wraps an uncertain stop state in
 * ChatGptGenerationStopError so the runner will never replay a prompt that
 * may still be generating. Its cause often contains the useful browser
 * diagnostic (for example, which verification step timed out). Persisting
 * only the outer message made those two facts impossible to distinguish in a
 * saved job or its log.
 */
function errorChain(error: unknown, maximumDepth = 4): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let current: unknown = error;

  for (let depth = 0; depth < maximumDepth && current !== undefined; depth += 1) {
    if (typeof current === "object" && current !== null) {
      if (seen.has(current)) break;
      seen.add(current);
    }
    chain.push(current);

    try {
      current = current instanceof Error
        ? current.cause
        : typeof current === "object" && current !== null && "cause" in current
          ? (current as { cause?: unknown }).cause
          : undefined;
    } catch {
      // A hostile/custom getter must not prevent the original failure from
      // being checkpointed.
      break;
    }
  }
  return chain;
}

function singleErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.trim();
  if (typeof error === "string") return error.trim();
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message.trim();
  }
  try {
    return String(error).trim();
  } catch {
    return "Không rõ lỗi";
  }
}

function errorMessage(error: unknown): string {
  const messages: string[] = [];
  for (const item of errorChain(error)) {
    const message = singleErrorMessage(item);
    if (message && !messages.some((existing) => existing.includes(message))) messages.push(message);
  }
  if (messages.length === 0) return "Không rõ lỗi";

  // Stored job errors are rendered inline by the UI. Keep the causal context
  // readable without allowing a browser error to flood the local checkpoint.
  const visible = messages.join(" Nguyên nhân: ");
  return visible.length <= 1_200 ? visible : `${visible.slice(0, 1_197)}...`;
}

function isUnsafeToRetry(error: unknown): boolean {
  return errorChain(error).some(
    (item) =>
      item instanceof ChatGptGenerationStopError ||
      item instanceof ChatGptNonRetryableSafetyError,
  );
}

/**
 * This is intentionally separate from `ChatGptGenerationStopError`: the
 * adapter only emits it after closing its Playwright context and forgetting
 * the tool conversation pointer, so the old response cannot overlap a new
 * prompt.  Honour the explicit marker through wrappers too, which preserves
 * the adapter's safety contract if a caller adds diagnostic context.
 */
function isSafeForFreshChatRecovery(error: unknown): boolean {
  return errorChain(error).some(
    (item) =>
      item instanceof ChatGptFreshChatRecoveryError ||
      (typeof item === "object" &&
        item !== null &&
        "safeForFreshChatRecovery" in item &&
        (item as { safeForFreshChatRecovery?: unknown }).safeForFreshChatRecovery === true) ||
      /(?:cửa sổ ngữ cảnh|ngữ cảnh đã đầy|context window)/iu.test(errorMessage(item)),
  );
}

/**
 * Kimi sometimes silently suppresses a sensitive fictional passage: the
 * submitted user turn remains in the owned conversation, but no assistant
 * turn is ever rendered and the adapter eventually reaches its response
 * timeout. Treat only that narrow, provider-specific timeout as an implicit
 * refusal so the existing bounded safety-context workflow can explain the
 * translation purpose before resending. Other Kimi/browser errors keep the
 * normal reload/restart policy.
 */
function isKimiSilentSafetyTimeout(provider: AiProvider, error: unknown): boolean {
  if (provider !== "kimi") return false;
  const message = errorMessage(error).toLocaleLowerCase("vi-VN");
  return message.includes("kimi ai không hoàn tất phản hồi")
    && message.includes("kimi dom:")
    && !message.includes("kimi http:");
}

function isChatGptSafetyRefusalError(provider: AiProvider, error: unknown): boolean {
  if (provider !== "chatgpt") return false;
  return errorChain(error).some(
    (item) =>
      item instanceof ChatGptSafetyRefusalError ||
      (typeof item === "object" &&
        item !== null &&
        "isSafetyRefusal" in item &&
        (item as { isSafetyRefusal?: unknown }).isSafetyRefusal === true) ||
      /(?:lý do an toàn|cuộc trò chuyện nhạy cảm|safety reasons|sensitive conversations|violate our usage policies|content policy)/iu.test(errorMessage(item)),
  );
}

/**
 * Explains an exhausted provider quota, or undefined when this is an ordinary
 * failure. Gemini reports it as a typed error carrying the reset time; Kimi
 * only exposes a message.
 */
function providerUsageExhaustedNotice(provider: AiProvider, error: unknown): string | undefined {
  for (const item of errorChain(error)) {
    if (item instanceof GeminiQuotaExceededError || item instanceof QwenQuotaExceededError) {
      return item.notice;
    }
  }
  if (
    provider === "kimi"
    && errorMessage(error).toLocaleLowerCase("vi-VN")
      .includes("kimi ai đã hết hạn mức sử dụng hiện tại")
  ) {
    return "Kimi AI đã hết hạn mức sử dụng hiện tại. Hãy thử lại sau khi Kimi cho phép.";
  }
  if (
    provider === "qwen"
    && errorMessage(error).toLocaleLowerCase("vi-VN")
      .includes("qwen ai đã hết hạn mức sử dụng hiện tại")
  ) {
    return errorMessage(error);
  }
  return undefined;
}

function rateLimitBackoffMsForError(error: unknown, attempts: number): number | undefined {
  for (const item of errorChain(error)) {
    if (item instanceof QwenRateLimitError) {
      return Math.min(30_000, Math.max(item.retryAfterMs, 10_000 * Math.max(1, attempts)));
    }
  }
  const msg = errorMessage(error);
  if (/(?:HTTP\s*429|tạm giới hạn tần suất|tạm giới hạn tốc độ|too many requests|too frequent)/iu.test(msg)) {
    return Math.min(30_000, 10_000 * Math.max(1, attempts));
  }
  return undefined;
}

/** Kimi can acknowledge a sensitive request by echoing almost the whole
 * Chinese source instead of returning a visible refusal card. While the
 * bounded safety workflow is active, keep that response in the same recovery
 * ladder rather than mistaking it for an ordinary wording defect. */
function isEffectivelyUntranslatedHan(validation: TranslationValidationResult): boolean {
  const sourceHan = validation.metrics.sourceHanCharacters;
  return sourceHan >= 20
    && validation.metrics.remainingHanCharacters / sourceHan >= 0.8;
}

/**
 * The prompt may have reached ChatGPT, but its conversation was never proven
 * to belong to the tool.  Never replay into that untrusted page.  Recovery
 * must reset to a fresh root first, then send the checkpoint in a new chat.
 */
function isConversationVerificationFailure(error: unknown): boolean {
  return errorChain(error).some(
    (item) => item instanceof ChatGptConversationVerificationError,
  );
}

function boundedFreshChatRecoveryAttempts(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return 0;
  return Math.min(value, MAX_AUTOMATIC_FRESH_CHAT_RECOVERY_ATTEMPTS);
}

function boundedFreshChatRecoveryAttemptLimit(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function normalizedSettings(input: StartTranslationRequest["settings"]): TranslationSettings {
  const maxChars = input?.maxCharsPerSegment ?? input?.maxChunkChars ?? DEFAULT_SETTINGS.maxCharsPerSegment;
  const timeout = input?.responseTimeoutMs ?? input?.timeoutMs ?? DEFAULT_SETTINGS.responseTimeoutMs;
  return {
    maxCharsPerSegment: Math.min(40_000, Math.max(500, Math.trunc(maxChars))),
    // Three retries means at most four total sends for a segment.
    maxRetries: Math.min(3, Math.max(0, Math.trunc(input?.maxRetries ?? DEFAULT_SETTINGS.maxRetries))),
    responseTimeoutMs: Math.min(30 * 60_000, Math.max(10_000, Math.trunc(timeout))),
    validation: { ...DEFAULT_SETTINGS.validation, ...(input?.validation ?? {}) },
  };
}

function responseTimeoutForProvider(job: PersistedTranslationJob): number {
  if (job.aiProvider === "qwen") {
    return Math.max(job.settings.responseTimeoutMs, QWEN_RESPONSE_TIMEOUT_MS);
  }
  if (job.aiProvider === "kimi") {
    return Math.max(job.settings.responseTimeoutMs, KIMI_RESPONSE_TIMEOUT_MS);
  }
  if (job.aiProvider === "deepseek") {
    return Math.max(job.settings.responseTimeoutMs, DEEPSEEK_RESPONSE_TIMEOUT_MS);
  }
  if (job.aiProvider === "gemini") {
    return Math.max(job.settings.responseTimeoutMs, GEMINI_RESPONSE_TIMEOUT_MS);
  }
  return job.settings.responseTimeoutMs;
}

/**
 * Jobs stored by 1.2.0 before the responsiveness fix retain their original
 * slices, which must stay byte-for-byte stable for checkpoint/resume.  Give
 * those legacy retries the longer web timeout, rather than silently claiming
 * a 3k split that has not actually been performed. New jobs are created with
 * the smaller slice size above.
 */
function upgradeLegacyWebTimeout(job: PersistedTranslationJob): boolean {
  if (
    job.settings.maxCharsPerSegment > LEGACY_WEB_SEGMENT_MAX_CHARS &&
    job.settings.responseTimeoutMs <= LEGACY_WEB_RESPONSE_TIMEOUT_MS
  ) {
    job.settings.responseTimeoutMs = WEB_RESPONSE_TIMEOUT_MS;
    return true;
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && /(?:hủy|cancel|abort)/iu.test(error.message))
  );
}

function jobHasStatus(job: TranslationJob, status: TranslationJob["status"]): boolean {
  // Kept as a function because asynchronous controls may mutate the job while
  // an awaited browser operation is in flight.
  return job.status === status;
}

function publicSegment(segment: TranslationSegment): TranslationSegment {
  return {
    ...segment,
    validation: segment.validation
      ? {
          ...segment.validation,
          issues: segment.validation.issues.map((issue) => ({ ...issue })),
          hanCharacters: segment.validation.hanCharacters.map((item) => ({ ...item })),
          metrics: { ...segment.validation.metrics },
        }
      : undefined,
  };
}

export class TranslationJobRunner {
  private readonly emitter = new EventEmitter();
  private readonly jobs = new Map<string, PersistedTranslationJob>();
  private readonly persistedJobSummaries = new Map<string, TranslationJobSnapshot>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly pauseRequests = new Set<string>();
  private readonly cancelRequests = new Set<string>();
  /** Exhausted-quota notices keyed by segment, used to pause instead of fail. */
  private readonly quotaNotices = new Map<string, string>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly chunker: typeof chunkSourceText;
  private readonly validator: typeof validateTranslation;
  private readonly promptBuilder: typeof buildTranslationPrompt;
  private readonly retryPromptBuilder: typeof buildRetryPrompt;
  private readonly continuationPromptBuilder: typeof buildContinuationTranslationPrompt;
  private readonly continuationRetryPromptBuilder: typeof buildContinuationRetryPrompt;
  private readonly localizedRepairPromptBuilder: (
    input: LocalizedHanRepairPromptInput,
  ) => string;
  private restorePromise: Promise<void> | undefined;
  private restoreComplete = false;
  private shuttingDown = false;
  private activeDraftMemory?: StoryMemory;
  private readonly discoveredDataBySegment = new Map<string, DiscoveredStoryData>();

  public constructor(private readonly dependencies: TranslationRunnerDependencies) {
    this.chunker = dependencies.chunker ?? chunkSourceText;
    this.validator = dependencies.validator ?? validateTranslation;
    this.promptBuilder = dependencies.promptBuilder ?? buildTranslationPrompt;
    this.retryPromptBuilder = dependencies.retryPromptBuilder ?? buildRetryPrompt;
    this.continuationPromptBuilder =
      dependencies.continuationPromptBuilder ?? buildContinuationTranslationPrompt;
    this.continuationRetryPromptBuilder =
      dependencies.continuationRetryPromptBuilder ?? buildContinuationRetryPrompt;
    this.localizedRepairPromptBuilder =
      dependencies.localizedRepairPromptBuilder ?? buildLocalizedHanRepairPrompt;
  }

  public getAiAdapter(job?: { executionMode?: string; aiProvider?: AiProvider }): any {
    if (resolveExecutionModeForProvider(job?.executionMode, job?.aiProvider) === "api") {
      if (job?.aiProvider === "deepseek" && this.dependencies.deepseekApi) {
        return this.dependencies.deepseekApi;
      }
      if (this.dependencies.geminiApi) {
        return this.dependencies.geminiApi;
      }
    }
    return this.dependencies.chatGpt;
  }

  private validateSegment(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
  ): TranslationValidationResult {
    const validation = this.validator(
      segment.sourceText,
      segment.translatedText,
      job.settings.validation,
    );
    if (!validation.valid) return validation;

    // A model can replay an older answer well beyond the immediately
    // preceding turns (for example chapter 12 again while translating chapter
    // 16). Check every completed predecessor so a fixed lookback window cannot
    // leave a predictable blind spot.
    const previous = job.segments
      .slice(0, segment.index)
      .filter((candidate) => candidate.status === 'completed' && candidate.translatedText.trim())
      .map((candidate) => ({
        segmentIndex: candidate.index,
        sourceText: candidate.sourceText,
        translatedText: candidate.translatedText,
      }));
    const repeated = findCrossTranslationRepetition(
      segment.sourceText,
      segment.translatedText,
      previous,
    );
    if (!repeated) return validation;

    return {
      ...validation,
      valid: false,
      issues: [
        ...validation.issues,
        {
          code: 'cross_chapter_repetition',
          severity: 'error',
          message: `Bản dịch lặp bất thường nội dung đoạn ${repeated.previousSegmentIndex + 1}; sẽ tạo chat mới và dịch lại đoạn hiện tại.`,
          sample: repeated.sample,
        },
      ],
    };
  }

  public onEvent(listener: (event: TranslationEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  public async start(request: StartTranslationRequest): Promise<{ jobId: string }> {
    if (this.shuttingDown) throw new Error("Ứng dụng đang đóng.");
    if (typeof request?.source !== "string" || request.source.trim().length === 0) {
      throw new TypeError("Nội dung tiếng Trung không được để trống.");
    }
    if (request.source.length > 20_000_000) {
      throw new RangeError("Nội dung nguồn vượt quá 20 triệu ký tự.");
    }
    if (typeof request.resolvedPrompt !== "string" || request.resolvedPrompt.trim().length === 0) {
      throw new TypeError("Prompt dịch không hợp lệ.");
    }
    this.assertNoOtherActiveJob();
    if (request.executionMode === "api" && typeof this.dependencies.chatGpt.close === "function") {
      await this.dependencies.chatGpt.close().catch(() => undefined);
    }

    const settings = normalizedSettings(request.settings);
    const sourceText = request.source.normalize("NFC").trim();
    const chunks = this.chunker(sourceText, { maxChars: settings.maxCharsPerSegment });
    if (chunks.length === 0) throw new Error("Không thể chia nội dung nguồn thành đoạn dịch.");
    const timestamp = nowIso();
    const id = randomUUID();
    const segments: TranslationSegment[] = chunks.map((chunk) => ({
      id: chunk.id,
      index: chunk.index,
      start: chunk.start,
      end: chunk.end,
      sourceText: chunk.text,
      translatedText: "",
      status: "queued",
      attempts: 0,
    }));
    const requestedProvider = normalizeAiProvider(request.aiProvider);
    const allowedAiProviders = normalizeAllowedAiProviders(request.allowedAiProviders, requestedProvider);
    const initialProvider = allowedAiProviders.includes(requestedProvider)
      ? requestedProvider
      : allowedAiProviders[0]!;
    let initialMemory = request.memory;
    if (!initialMemory && request.autoExport?.directory) {
      initialMemory = await this.readMemoryFromDisk(request.autoExport.directory);
    }
    const memory = initialMemory ?? createEmptyStoryMemory({
      storyId: id,
      storyTitle: request.autoExport ? path.basename(request.autoExport.directory) : undefined,
      genre: request.promptMode,
    });

    const job: PersistedTranslationJob = {
      id,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: "queued",
      aiProvider: initialProvider,
      allowedAiProviders,
      ...(request.executionMode ? { executionMode: request.executionMode } : {}),
      promptMode: request.promptMode,
      ...(request.customPrompt ? { customPrompt: request.customPrompt } : {}),
      resolvedPrompt: request.resolvedPrompt,
      ...(request.autoExport ? { autoExport: request.autoExport } : {}),
      sourceText,
      translatedText: "",
      segments,
      settings,
      memory,
      conversationInitialized: false,
      conversationRecoveryPending: false,
      conversationHasBasePrompt: false,
      conversationAccumulatedCharacters: 0,
      conversationSegmentCount: 0,
      browserRecycleSegmentCount: 0,
      browserRecyclePending: false,
      localizedHanRepairAttempts: {},
      freshChatRecoveryAttempts: {},
      freshChatRecoveryAttemptLimits: {},
      shortTranslationRecoveryAttempts: {},
      browserRestartRecoveryAttempts: {},
      pageReloadRecoveryAttempts: {},
      safetyRefusalPromptAttempts: {},
      safetyRefusalFreshChatAttempts: {},
      safetyRefusalContextPending: {},
      providerFailover: initialProviderFailover(initialProvider),
      activityLog: [],
    };
    this.logActivity(job, `Đã tạo checkpoint. Đang chuẩn bị kết nối ${aiProviderLabel(job.aiProvider)}.`);
    this.jobs.set(id, job);
    this.ensureStoryMemoryEntities(job);
    await this.autoSyncStoryMemoryFromSegments(job, { silent: true });
    await this.checkpoint(job);
    this.emit(job.id, "job-created", { job: this.publicJob(job) });
    this.launch(job);
    return { jobId: id };
  }

  public async pause(jobId: string): Promise<void> {
    const job = await this.requireJob(jobId);
    if (job.status !== "running" && job.status !== "queued") {
      throw new Error("Chỉ có thể tạm dừng tác vụ đang chạy.");
    }
    this.pauseRequests.add(job.id);
    job.status = "paused";
    const interrupted = job.segments.find((segment) =>
      ["sending", "streaming", "validating", "retrying"].includes(segment.status),
    );
    const interruptedStatus = interrupted?.status;
    this.logActivity(job, "Đang dừng phản hồi AI hiện tại trước khi chốt checkpoint tạm dừng.", "warning");
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.abortControllers.get(job.id)?.abort(new DOMException("Đã tạm dừng tác vụ.", "AbortError"));
    await Promise.resolve(this.getAiAdapter(job).cancelGeneration?.()).catch((error: unknown) => {
      this.logActivity(
        job,
        `Không xác nhận được nút dừng AI, nhưng tiến trình cục bộ vẫn đã bị ngắt: ${errorMessage(error)}`,
        "warning",
        interrupted,
      );
    });
    await this.running.get(job.id)?.catch(() => undefined);
    if (interrupted && interrupted.status !== "completed") {
      if (interruptedStatus === "sending" || interruptedStatus === "streaming") {
        interrupted.status = "queued";
        interrupted.translatedText = "";
        interrupted.validation = undefined;
        interrupted.error = undefined;
        if (interrupted.attempts > 0) interrupted.attempts -= 1;
      } else {
        // A localized repair already owns a validated partial translation.
        // Preserve that checkpoint and retry only the repair after resume.
        interrupted.status = "retrying";
      }
      job.currentSegmentIndex = interrupted.index;
    }
    job.status = "paused";
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationSegmentCount = 0;
    job.conversationAccumulatedCharacters = 0;
    job.conversationRecoveryPending = job.segments.some(
      (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
    );
    this.rebuildTranslation(job);
    this.logActivity(job, "Người dùng đã tạm dừng tác vụ. AI cũ đã dừng hẳn và checkpoint đã được giữ nguyên.", "warning");
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status, aiProvider: job.aiProvider });
  }

  public async resume(jobId: string, aiProvider?: AiProvider): Promise<void> {
    const job = await this.requireJob(jobId);
    const resumePausedJob = job.status === "paused";
    // Cancellation is terminal only until the user explicitly chooses to
    // continue from its durable checkpoint. Do not revive a cancelled job
    // containing an independently failed segment: that still needs the
    // targeted retry action, not a blind full-job resume.
    const resumeCancelledJob =
      job.status === "cancelled" &&
      !job.segments.some((segment) => segment.status === "failed");
    const resumeLifecycleFailure =
      job.status === "failed" && this.canResumeLifecycleFailure(job);
    if (!resumePausedJob && !resumeCancelledJob && !resumeLifecycleFailure) {
      throw new Error(
        job.status === "failed"
          ? "Tác vụ có đoạn đã lỗi hoặc đã hủy; hãy thử lại đúng đoạn đó."
          : "Tác vụ không ở trạng thái tạm dừng.",
      );
    }
    this.assertNoOtherActiveJob(job.id);
    if (resumePausedJob || resumeLifecycleFailure) {
      // Checkpoints paused by older builds could persist the interrupted turn
      // as `sending`/`streaming`. Normalize it before selecting a provider so
      // a manual pause never consumes retry budget or reuses partial output.
      const interrupted = job.segments.find((segment) =>
        ["sending", "streaming"].includes(segment.status)
        && !hasLocalizedRepairState(segment),
      );
      if (interrupted) {
        const interruptedStatus = interrupted.status;
        interrupted.status = "queued";
        interrupted.translatedText = "";
        interrupted.validation = undefined;
        interrupted.error = undefined;
        if (
          (interruptedStatus === "sending" || interruptedStatus === "streaming")
          && interrupted.attempts > 0
        ) {
          interrupted.attempts -= 1;
        }
        job.currentSegmentIndex = interrupted.index;
      }
      const targetSegment = interrupted ?? job.segments.find((s) => s.status === "queued" || s.status === "failed");
      if (targetSegment) {
        delete job.pageReloadRecoveryAttempts[targetSegment.id];
        delete job.browserRestartRecoveryAttempts[targetSegment.id];
        delete job.freshChatRecoveryAttempts[targetSegment.id];
      }
    }
    if (aiProvider && aiProvider !== job.aiProvider) {
      const outsidePool = !job.allowedAiProviders?.includes(aiProvider);
      if (outsidePool && !resumeLifecycleFailure) {
        throw new Error("AI ngoài nhóm chỉ được chọn khi tiến trình đã dừng vì lỗi.");
      }
      if (outsidePool) {
        const pendingSegment = job.segments.find((segment) => segment.status === "queued");
        if (!pendingSegment) throw new Error("Không tìm thấy đoạn lỗi để AI ngoài nhóm xử lý một lần.");
        this.armManualProviderRescue(job, pendingSegment, aiProvider);
      } else {
        delete job.manualProviderRescue;
        job.aiProvider = aiProvider;
        // An explicit in-pool choice changes only the current provider; the
        // fixed provider pool chosen at job creation remains immutable.
        job.providerFailover = initialProviderFailover(aiProvider);
      }
      // A conversation belongs to one provider only. Reusing its state after
      // a provider switch could skip the base prompt in the newly selected AI.
      job.conversationInitialized = false;
      job.conversationHasBasePrompt = false;
      job.conversationRecoveryPending = job.segments.some(
        (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
      );
      if (!outsidePool) {
        this.logActivity(
          job,
          `Đã chuyển checkpoint sang ${aiProviderLabel(aiProvider)} trong nhóm AI của tiến trình; sẽ tạo chat mới và gửi lại prompt gốc trước khi dịch tiếp.`,
          "success",
        );
      }
    }
    const repairedXbanxiaSegments = repairLegacyXbanxiaCheckpoint(job);
    if (repairedXbanxiaSegments) {
      this.logActivity(
        job,
        `Đã làm sạch ${repairedXbanxiaSegments} đoạn Xbanxia trong checkpoint: loại ký tự ẩn, ghi chú ngoài truyện và tiêu đề lặp trước khi tiếp tục.`,
        "success",
      );
    }
    this.pauseRequests.delete(job.id);
    this.cancelRequests.delete(job.id);
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationSegmentCount = 0;
    job.conversationAccumulatedCharacters = 0;
    job.conversationRecoveryPending = job.segments.some(
      (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
    );
    if (resumeCancelledJob) {
      // `cancel()` marks only the in-flight segment as cancelled. Make that
      // exact checkpoint eligible again while preserving every completed
      // segment and all untouched queued segments.
      for (const segment of job.segments) {
        if (segment.status === "cancelled") segment.status = "queued";
      }
      job.error = undefined;
      job.conversationInitialized = false;
      job.conversationHasBasePrompt = false;
      job.conversationRecoveryPending = job.segments.some(
        (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
      );
      job.currentSegmentIndex = job.segments.find((segment) => segment.status === "queued")?.index;
      this.rebuildTranslation(job);
    }
    if (resumeLifecycleFailure) {
      // No source segment failed: the browser/setup lifecycle stopped before
      // it could start the next queued piece. Start a fresh owned chat and
      // carry only the validated completed tail as recovery context.
      job.error = undefined;
      job.conversationInitialized = false;
      job.conversationHasBasePrompt = false;
      job.conversationRecoveryPending = job.segments.some(
        (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
      );
      job.currentSegmentIndex = job.segments.find((segment) => segment.status === "queued")?.index;
      this.rebuildTranslation(job);
    }
    const existingRunWillContinue = this.running.has(job.id);
    job.status = existingRunWillContinue ? "running" : "queued";
    this.ensureStoryMemoryEntities(job);
    await this.autoSyncStoryMemoryFromSegments(job);
    this.logActivity(job, "Đã tiếp tục từ checkpoint đã lưu.");
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status });
    if (!existingRunWillContinue) this.launch(job);
  }

  /**
   * Starts a new durable job from a terminal checkpoint's original input.
   * The old checkpoint is intentionally retained so the user can still
   * inspect or discard it explicitly.
   */
  public async restart(jobId: string): Promise<{ jobId: string }> {
    const job = await this.requireJob(jobId);
    if (["queued", "running", "paused"].includes(job.status)) {
      throw new Error("Hãy hủy hoặc chờ tác vụ đang hoạt động trước khi bắt đầu lại.");
    }
    return this.start({
      ...pipelineRestartOptions(job),
      source: job.sourceText,
      promptMode: job.promptMode,
      ...(job.customPrompt ? { customPrompt: job.customPrompt } : {}),
      resolvedPrompt: job.resolvedPrompt,
      aiProvider: job.allowedAiProviders?.includes(job.aiProvider)
        ? job.aiProvider
        : job.allowedAiProviders?.[0] ?? job.aiProvider,
      allowedAiProviders: [...normalizeAllowedAiProviders(job.allowedAiProviders, job.aiProvider)],
      ...(job.autoExport
        ? { autoExport: { ...job.autoExport, sourceChapterNumbers: [...job.autoExport.sourceChapterNumbers] } }
        : {}),
      settings: {
        ...job.settings,
        validation: { ...job.settings.validation },
      },
    });
  }

  public async cancel(jobId: string): Promise<void> {
    if (typeof jobId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/u.test(jobId)) {
      throw new TypeError("Mã tác vụ không hợp lệ.");
    }
    // Record intent before the first await. A response/checkpoint continuation
    // must not win the microtask race and mark the job completed after the
    // caller has already requested cancellation.
    this.cancelRequests.add(jobId);
    let job: PersistedTranslationJob;
    try {
      job = await this.requireJob(jobId);
    } catch (error) {
      this.cancelRequests.delete(jobId);
      throw error;
    }
    if (job.status === "completed") {
      this.cancelRequests.delete(jobId);
      return;
    }
    if (job.status === "cancelled") return;
    this.pauseRequests.delete(job.id);
    job.status = "cancelled";
    this.logActivity(job, "Người dùng đã hủy tác vụ. Checkpoint vẫn được giữ để có thể xem lại.", "warning");
    job.updatedAt = nowIso();
    const current = job.segments.find((segment) =>
      ["sending", "streaming", "validating", "retrying"].includes(segment.status),
    );
    if (current) current.status = "cancelled";
    this.abortControllers.get(job.id)?.abort(new DOMException("Đã hủy tác vụ.", "AbortError"));
    let stopError: unknown;
    try {
      await Promise.resolve(this.getAiAdapter(job).cancelGeneration?.());
    } catch (error) {
      stopError = error;
    }
    // Local cancellation is the durable source of truth. Persist it even when
    // ChatGPT's stop button disappeared or its DOM changed, otherwise restart
    // recovery could revive a job the user already cancelled.
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status });
    if (stopError !== undefined) {
      throw new Error(
        "Tác vụ đã được lưu là đã hủy, nhưng không thể xác nhận dừng phản hồi trên AI Web.",
        { cause: stopError },
      );
    }
  }

  public async retrySegment(input: {
    jobId: string;
    segmentId: string;
    aiProvider?: AiProvider;
  }): Promise<void> {
    const job = await this.requireJob(input.jobId);
    upgradeLegacyWebTimeout(job);
    const segment = job.segments.find((candidate) => candidate.id === input.segmentId);
    if (!segment) throw new Error("Không tìm thấy đoạn dịch cần thử lại.");
    if (segment.status !== "failed" && segment.status !== "cancelled") {
      throw new Error("Chỉ có thể thử lại đoạn đã lỗi hoặc đã hủy.");
    }
    this.assertNoOtherActiveJob(job.id);
    this.cancelRequests.delete(job.id);
    if (input.aiProvider && input.aiProvider !== job.aiProvider) {
      if (!job.allowedAiProviders?.includes(input.aiProvider)) {
        this.armManualProviderRescue(job, segment, input.aiProvider);
      } else {
        delete job.manualProviderRescue;
        job.aiProvider = input.aiProvider;
        job.providerFailover = initialProviderFailover(input.aiProvider);
        this.logActivity(
          job,
          `Đã chuyển checkpoint sang ${aiProviderLabel(input.aiProvider)} trong nhóm AI của tiến trình; tiếp tục đúng đoạn lỗi trong chat mới.`,
          "success",
          segment,
        );
      }
    }
    // A failed localized-Han repair already has a complete translation except
    // for a bounded batch of faulty sentences. Retrying it must never discard
    // that work or resend the full source segment; the fresh conversation
    // receives only the current faulty-sentence batch below.
    const preserveLocalizedRepair = !this.isManualProviderRescue(job, segment)
      && hasLocalizedRepairState(segment);
    segment.status = "queued";
    segment.attempts = 0;
    segment.error = undefined;
    if (!preserveLocalizedRepair) {
      segment.validation = undefined;
      segment.translatedText = "";
    }
    delete job.localizedHanRepairAttempts[segment.id];
    // A manual retry is a deliberate new user action. It receives its normal
    // retry budget again, including one later automatic fresh-chat hand-off.
    delete job.freshChatRecoveryAttempts[segment.id];
    delete job.freshChatRecoveryAttemptLimits[segment.id];
    delete job.shortTranslationRecoveryAttempts[segment.id];
    delete job.browserRestartRecoveryAttempts[segment.id];
    delete job.pageReloadRecoveryAttempts[segment.id];
    this.clearSafetyRefusalRecovery(job, segment.id);
    // A manual retry is a new run decision. Provider exhaustion recorded by
    // the previous failed run must not suppress a fresh Kimi -> ChatGPT (or
    // ChatGPT -> Kimi) rescue for this same durable checkpoint.
    job.providerFailover = initialProviderFailover(
      job.manualProviderRescue?.returnProvider ?? job.aiProvider,
    );
    job.error = undefined;
    job.status = "queued";
    // A failed/cancelled job may have yielded the shared ChatGPT adapter to a
    // later job. Retrying must create a fresh owned conversation, which safely
    // cleans the latest tool chat instead of appending to another job's chat.
    job.conversationInitialized = false;
    job.conversationRecoveryPending = true;
    job.conversationHasBasePrompt = false;
    this.logActivity(job, `Đã đưa đoạn ${segment.index + 1} về hàng đợi để thử lại từ checkpoint lỗi.`, "warning", segment);
    job.updatedAt = nowIso();
    this.rebuildTranslation(job);
    await this.checkpoint(job);
    this.emit(job.id, "segment-status", { segment: publicSegment(segment) });
    if (!this.running.has(job.id)) this.launch(job);
  }

  public activeJobs(): TranslationJobSnapshot[] {
    return [...this.jobs.values()]
      // Failed and cancelled checkpoints are history, not active work.  They
      // must never prevent the user from starting another translation.
      .filter((job) => ["queued", "running", "paused"].includes(job.status))
      .map((job) => this.snapshot(job, false));
  }

  /**
   * Removes a terminal checkpoint at the user's explicit request. Completed
   * jobs are deliberately protected because they may be the only durable copy
   * of a translation waiting to be exported.
   */
  public async discard(jobId: string): Promise<void> {
    const job = await this.requireJob(jobId);
    if (this.running.has(job.id) && (job.status === "running" || job.status === "queued")) {
      throw new Error("Hãy dừng hoặc hủy tác vụ đang chạy trước khi bỏ checkpoint.");
    }
    if (!this.dependencies.persistence.removeJob) {
      throw new Error("Bộ nhớ phiên bản này chưa hỗ trợ bỏ checkpoint.");
    }

    this.running.delete(job.id);
    this.abortControllers.delete(job.id);
    this.pauseRequests.delete(job.id);
    this.cancelRequests.delete(job.id);
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationSegmentCount = 0;
    job.conversationAccumulatedCharacters = 0;
    job.conversationRecoveryPending = job.segments.some(
      (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
    );
    this.jobs.delete(job.id);
    this.persistedJobSummaries.delete(job.id);
    this.quotaNotices.delete(job.id);
    for (const segment of job.segments) {
      this.quotaNotices.delete(segment.id);
      delete job.localizedHanRepairAttempts[segment.id];
      delete job.freshChatRecoveryAttempts[segment.id];
      delete job.freshChatRecoveryAttemptLimits[segment.id];
      delete job.shortTranslationRecoveryAttempts[segment.id];
      delete job.browserRestartRecoveryAttempts[segment.id];
      delete job.pageReloadRecoveryAttempts[segment.id];
    }

    // Dọn sạch tệp bộ nhớ truyện trên đĩa nếu tác vụ có thư mục tự động xuất
    const directory = job.autoExport?.directory;
    if (directory) {
      try {
        const memoryPath = path.join(directory, ".tool-dich-truyen-memory.json");
        await unlink(memoryPath).catch(() => undefined);
      } catch {}
    }

    // Làm sạch bộ nhớ của job và phát sự kiện thông báo để UI dọn sạch
    delete (job as any).memory;
    this.emit(job.id, "story-memory-updated", {
      memory: createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode }),
    });

    await this.dependencies.persistence.removeJob(job.id);
  }

  private async restoreCandidate(candidate: PersistedTranslationJob | null | undefined): Promise<void> {
    if (!candidate || typeof candidate.id !== "string" || !Array.isArray(candidate.segments)) return;
    if (this.jobs.has(candidate.id)) return;
    candidate.localizedHanRepairAttempts ??= {};
    candidate.aiProvider = normalizeAiProvider(candidate.aiProvider);
    candidate.freshChatRecoveryAttempts ??= {};
    candidate.freshChatRecoveryAttemptLimits ??= {};
    candidate.shortTranslationRecoveryAttempts ??= {};
    candidate.browserRestartRecoveryAttempts ??= {};
    candidate.pageReloadRecoveryAttempts ??= {};
    candidate.safetyRefusalPromptAttempts ??= {};
    candidate.safetyRefusalFreshChatAttempts ??= {};
    candidate.safetyRefusalContextPending ??= {};
    candidate.providerFailover = normalizedProviderFailover(
      candidate.providerFailover,
      candidate.aiProvider,
    );
    candidate.activityLog ??= [];
    upgradeLegacyWebTimeout(candidate);
    candidate.conversationInitialized = false;
    candidate.conversationHasBasePrompt = false;
    candidate.conversationAccumulatedCharacters = 0;
    candidate.conversationSegmentCount = 0;
    candidate.browserRecycleSegmentCount = Math.max(0, candidate.browserRecycleSegmentCount ?? 0);
    candidate.browserRecyclePending = false;
    candidate.conversationRecoveryPending = candidate.segments.some(
      (segment) => segment.status === "completed" && Boolean(segment.translatedText?.trim()),
    );
    if (candidate.memory) {
      candidate.memory = sanitizeStoryMemory(candidate.memory);
    }
    if (candidate.status === "running" || candidate.status === "queued") {
      candidate.status = "paused";
      candidate.updatedAt = nowIso();
      await this.dependencies.persistence.saveJob(candidate);
    }
    this.jobs.set(candidate.id, candidate);
    this.persistedJobSummaries.set(candidate.id, this.snapshot(candidate, false));
  }

  public restorePersistedJobs(): Promise<void> {
    if (this.restoreComplete) return Promise.resolve();
    if (this.restorePromise) return this.restorePromise;

    this.restorePromise = (async () => {
      if (this.dependencies.persistence.listJobSummaries) {
        const summaries = await this.dependencies.persistence.listJobSummaries();
        for (const summary of summaries) this.persistedJobSummaries.set(summary.id, summary);
        const activeIds = summaries
          .filter((summary) => ["queued", "running", "paused"].includes(summary.status))
          .map((summary) => summary.id);
        for (const id of activeIds) {
          const candidate = await this.dependencies.persistence.loadJob<PersistedTranslationJob>(id);
          if (candidate) await this.restoreCandidate(candidate);
        }
        this.restoreComplete = true;
        return;
      }
      const persisted = await this.dependencies.persistence.listJobs?.<PersistedTranslationJob>() ?? [];
      for (const candidate of persisted) {
        await this.restoreCandidate(candidate);
      }
      this.restoreComplete = true;
    })().finally(() => {
      if (!this.restoreComplete) this.restorePromise = undefined;
    });
    return this.restorePromise;
  }

  /**
   * Discovers durable checkpoints after a renderer/app restart. Unlike
   * activeJobs(), this includes terminal jobs and their final output so a
   * pending link-import export can be resumed even if the renderer closed in
   * the short interval before it learned the generated job id.
   */
  public async discoverJobs(): Promise<TranslationJobSnapshot[]> {
    await this.restorePersistedJobs();
    const summaries = new Map(this.persistedJobSummaries);
    for (const job of this.jobs.values()) summaries.set(job.id, this.snapshot(job, false));
    return [...summaries.values()]
      .sort((left, right) => Date.parse(right.createdAt ?? "") - Date.parse(left.createdAt ?? ""));
  }

  public async get(jobId: string): Promise<TranslationJobSnapshot> {
    return this.snapshot(await this.requireJob(jobId), true);
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const [jobId, controller] of this.abortControllers) {
      controller.abort(new DOMException("Ứng dụng đang đóng.", "AbortError"));
      const job = this.jobs.get(jobId);
      if (job && job.status === "running") {
        job.status = "paused";
        job.updatedAt = nowIso();
        await this.checkpoint(job).catch(() => undefined);
      }
    }
    await this.dependencies.chatGpt.cancelGeneration().catch(() => undefined);
  }

  private launch(job: PersistedTranslationJob): void {
    const promise = this.run(job)
      .catch(async (error: unknown) => {
        if (this.cancelRequests.has(job.id) || job.status === "cancelled" || isAbortError(error)) return;
        const pendingSegment = job.segments.find(
          (segment) => segment.index === job.currentSegmentIndex && segment.status !== "completed",
        ) ?? job.segments.find((segment) => segment.status !== "completed");
        if (pendingSegment) {
          pendingSegment.error = errorMessage(error);
          this.logActivity(
            job,
            `Lỗi vòng đời ${aiProviderLabel(job.aiProvider)}: ${pendingSegment.error}`,
            "warning",
            pendingSegment,
          );
          if (this.isManualProviderRescue(job, pendingSegment)) {
            await this.queueReturnAfterManualProviderRescue(job, pendingSegment, false);
            return;
          }
          if (await this.tryQueueProviderFailover(job, pendingSegment)) return;
        }
        job.status = "failed";
        job.error = errorMessage(error);
        job.updatedAt = nowIso();
        await this.checkpoint(job).catch(() => undefined);
        this.emit(job.id, "job-failed", { error: job.error, job: this.publicJob(job) });
      })
      .finally(() => {
        this.running.delete(job.id);
        this.abortControllers.delete(job.id);
        const needsContinuation =
          !this.shuttingDown &&
          !this.cancelRequests.has(job.id) &&
          !this.pauseRequests.has(job.id) &&
          (jobHasStatus(job, "queued") || jobHasStatus(job, "running")) &&
          job.segments.some((segment) => segment.status !== "completed");
        if (needsContinuation) this.launch(job);
      });
    this.running.set(job.id, promise);
  }

  private async run(job: PersistedTranslationJob): Promise<void> {
    if (this.cancelRequests.has(job.id) || job.status === "cancelled") return;
    const controller = new AbortController();
    this.abortControllers.set(job.id, controller);
    let usedWebBrowser = resolveExecutionModeForProvider(job.executionMode, job.aiProvider) !== "api";
    await this.prepareProviderLifecycle(job, controller.signal);
    if (this.shouldStop(job, controller.signal)) return;
    if (this.pauseRequests.has(job.id) || job.status === "paused") return;
    job.status = "running";
    this.logActivity(job, "Bắt đầu xử lý các đoạn còn lại.");
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    if (this.shouldStop(job, controller.signal)) return;
    this.emit(job.id, "job-status", { status: job.status });
    this.ensureStoryMemoryEntities(job);
    await this.ensureAiStoryDigest(job, controller.signal);
    if (this.shouldStop(job, controller.signal)) return;

    for (const segment of job.segments) {
      if (this.shouldStop(job, controller.signal)) return;
      if (this.pauseRequests.has(job.id) || jobHasStatus(job, "paused")) return;
      if (segment.status === "completed") continue;
      if (resolveExecutionModeForProvider(job.executionMode, job.aiProvider) !== "api") {
        usedWebBrowser = true;
      }
      if (!job.conversationInitialized) {
        await this.prepareProviderLifecycle(job, controller.signal);
        if (this.shouldStop(job, controller.signal)) return;
        if (resolveExecutionModeForProvider(job.executionMode, job.aiProvider) !== "api") {
          usedWebBrowser = true;
        }
      }
      job.currentSegmentIndex = segment.index;
      const completed = await this.processSegment(job, segment, controller.signal);
      if (!completed) return;
    }

    // processSegment contains awaited response/checkpoint work. Cancellation
    // may have arrived after the final segment became valid, so terminal state
    // must be checked again before assigning the job's completed status.
    if (this.shouldStop(job, controller.signal)) return;
    this.rebuildTranslation(job);
    if (this.shouldStop(job, controller.signal)) return;
    job.status = "completed";
    job.currentSegmentIndex = undefined;
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-completed", {
      translatedText: job.translatedText,
      job: this.publicJob(job),
    });
    if (usedWebBrowser && typeof this.dependencies.chatGpt.close === "function") {
      await this.dependencies.chatGpt.close().catch(() => undefined);
    }
  }

  /**
   * Provider hand-offs can land while the newly opened page is still
   * hydrating. Apply the same bounded page/browser recovery ladder before a
   * lifecycle error is allowed to consume the cross-provider fallback. No
   * translation prompt is sent here, so this can never duplicate a segment.
   */
  private async prepareProviderLifecycle(
    job: PersistedTranslationJob,
    signal: AbortSignal,
  ): Promise<void> {
    const segment = job.segments.find(
      (candidate) => candidate.index === job.currentSegmentIndex && candidate.status !== "completed",
    ) ?? job.segments.find((candidate) => candidate.status !== "completed");

    while (true) {
      if (this.shouldStop(job, signal)) return;
      const providerLabel = aiProviderLabel(job.aiProvider);
      const activeMode = resolveExecutionModeForProvider(job.executionMode, job.aiProvider);
      try {
        if (activeMode === "api") {
          const apiAdapter = this.getAiAdapter(job);
          const apiLabel = job.aiProvider === "deepseek" ? "DeepSeek API" : "Gemini API";
          this.logActivity(job, `Đang kiểm tra phiên ${apiLabel} trước khi dịch tiếp.`);
          await apiAdapter.ensureReady();
          if (this.shouldStop(job, signal)) return;
          if (!job.conversationInitialized) {
            this.logActivity(job, "Đang khởi tạo phiên dịch API mới cho đoạn kế tiếp.");
            await apiAdapter.startNewConversation?.();
            if (this.shouldStop(job, signal)) return;
            job.conversationInitialized = true;
            job.conversationHasBasePrompt = false;
            job.conversationAccumulatedCharacters = 0;
            job.conversationSegmentCount = 0;
            await this.checkpoint(job);
            this.logActivity(job, "Đã sẵn sàng phiên dịch API.", "success");
          }
          return;
        }
        await this.dependencies.chatGpt.selectProvider?.(job.aiProvider);
        if (job.browserRecyclePending) {
          job.browserRecyclePending = false;
          job.browserRecycleSegmentCount = 0;
          this.logActivity(job, `Đang khởi động lại sạch trình duyệt ${providerLabel} để giải phóng RAM tích lũy...`);
          if (this.dependencies.chatGpt.restartForRecovery) {
            await this.dependencies.chatGpt.restartForRecovery();
          } else if (typeof this.dependencies.chatGpt.close === "function") {
            await this.dependencies.chatGpt.close().catch(() => undefined);
          }
          await this.checkpoint(job);
        }
        this.logActivity(job, `Đang kiểm tra phiên ${providerLabel} trước khi dịch tiếp.`);
        await this.dependencies.chatGpt.ensureReady();
        if (this.shouldStop(job, signal)) return;
        if (!job.conversationInitialized) {
          this.logActivity(job, "Đang tạo chat dịch mới và gửi prompt gốc cho đoạn kế tiếp.");
          await this.dependencies.chatGpt.startNewConversation();
          if (this.shouldStop(job, signal)) return;
          job.conversationInitialized = true;
          job.conversationHasBasePrompt = false;
          job.conversationAccumulatedCharacters = 0;
          job.conversationSegmentCount = 0;
          await this.checkpoint(job);
          this.logActivity(job, "Đã sẵn sàng chat dịch mới.", "success");
        }
        return;
      } catch (error) {
        if (this.shouldStop(job, signal) || isAbortError(error) || !segment) throw error;
        if (resolveExecutionModeForProvider(job.executionMode, job.aiProvider) === "api") throw error;
        segment.error = errorMessage(error);
        this.logActivity(
          job,
          `Phiên ${providerLabel} chưa sẵn sàng: ${segment.error}`,
          "warning",
          segment,
        );

        const isAuthError = /(?:đăng nhập|login|chưa có tài khoản|chưa được đăng nhập)/iu.test(segment.error);
        if (isAuthError) {
          throw error;
        }

        const reloadUsed = Math.min(
          MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS,
          Math.max(0, Math.trunc(job.pageReloadRecoveryAttempts[segment.id] ?? 0)),
        );
        if (
          reloadUsed < MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS
          && this.dependencies.chatGpt.reloadForRecovery
        ) {
          const next = reloadUsed + 1;
          job.pageReloadRecoveryAttempts[segment.id] = next;
          job.conversationInitialized = false;
          job.conversationHasBasePrompt = false;
          this.logActivity(
            job,
            `Tải lại trang ${providerLabel} để khôi phục phiên, lần ${next}/${MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS}.`,
            "warning",
            segment,
          );
          await this.checkpoint(job);
          await this.dependencies.chatGpt.reloadForRecovery().catch((reloadError: unknown) => {
            segment.error = errorMessage(reloadError);
          });
          continue;
        }

        const restartUsed = Math.min(
          MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS,
          Math.max(0, Math.trunc(job.browserRestartRecoveryAttempts[segment.id] ?? 0)),
        );
        if (
          restartUsed < MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS
          && this.dependencies.chatGpt.restartForRecovery
        ) {
          const next = restartUsed + 1;
          job.browserRestartRecoveryAttempts[segment.id] = next;
          job.conversationInitialized = false;
          job.conversationHasBasePrompt = false;
          this.logActivity(
            job,
            `Khởi động lại browser ${providerLabel} để khôi phục phiên, lần ${next}/${MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS}.`,
            "warning",
            segment,
          );
          await this.checkpoint(job);
          await this.dependencies.chatGpt.restartForRecovery();
          continue;
        }
        throw error;
      }
    }
  }

  private async processSegment(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<boolean> {
    let previousTranslation = segment.translatedText;
    let previousValidation = segment.validation;
    const normalMaximumAttempts = 1 + job.settings.maxRetries;
    const freshChatRecoveryAttempts = boundedFreshChatRecoveryAttempts(
      job.freshChatRecoveryAttempts[segment.id],
    );
    const browserRestartRecoveryAttempts = boundedFreshChatRecoveryAttempts(
      job.browserRestartRecoveryAttempts[segment.id],
    );
    let pageReloadRecoveryAttempts = Math.min(
      Math.max(0, Math.trunc(job.pageReloadRecoveryAttempts[segment.id] ?? 0)),
      MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS,
    );
    // A previous build persisted an early fresh-chat hand-off with a ceiling
    // of `attempts + 1`, which silently threw away unused retries.  A safely
    // abandoned chat has no overlapping response, so the replacement chat
    // receives every remaining ordinary retry; it is not an extra retry.
    // Reloading the page twice, then restarting the browser, changes the
    // recovery environment only. It does not silently grant extra sends.
    let maximumAttempts = this.isManualProviderRescue(job, segment)
      ? 1
      : this.hasSafetyRefusalRecovery(job, segment.id)
      ? Math.max(normalMaximumAttempts, SAFETY_REFUSAL_MAXIMUM_ATTEMPTS)
      : normalMaximumAttempts;
    if (
      freshChatRecoveryAttempts > 0 &&
      boundedFreshChatRecoveryAttemptLimit(job.freshChatRecoveryAttemptLimits[segment.id])
        !== maximumAttempts
    ) {
      job.freshChatRecoveryAttemptLimits[segment.id] = maximumAttempts;
    }

    if (
      this.shouldStop(job, signal) ||
      this.pauseRequests.has(job.id) ||
      jobHasStatus(job, "paused")
    ) {
      return false;
    }

    // A pause or process shutdown can happen after an invalid translation was
    // checkpointed, or while a bounded local repair was in flight.  Resume
    // the local repair directly so validated text outside the faulty sentences
    // is never needlessly rewritten.
    if (previousValidation?.valid && previousTranslation.trim()) {
      return this.completeSegment(job, segment, signal);
    }
    if (previousValidation && isLocalizedHanOnly(previousValidation)) {
      if (!previousTranslation.trim()) {
        segment.error = "Checkpoint sửa chữ Hán không có bản dịch để phục hồi.";
        return this.failOrSwitchProvider(job, segment, signal);
      }
      const outcome = await this.repairLocalizedHan(
        job,
        segment,
        signal,
        maximumAttempts,
      );
      if (outcome === "stopped") return false;
      if (outcome === "fresh-chat") {
          return this.queueFreshChatRecovery(job, segment, signal, {
            normalMaximumAttempts: maximumAttempts,
            preserveLocalizedRepair: true,
        });
      }
      if (outcome === "completed") {
        return this.completeSegment(job, segment, signal);
      }
      if (outcome !== "full-retry") return this.failOrSwitchProvider(job, segment, signal);
      previousTranslation = segment.translatedText;
      previousValidation = segment.validation;
    }

    // A send attempt is durably consumed before entering ChatGPT. If the app
    // stopped during the final non-local request, there is no safe automatic
    // resend left. Mark it failed now instead of returning with status=running;
    // launch.finally would otherwise keep relaunching this exhausted segment.
    if (segment.attempts >= maximumAttempts) {
      segment.error ||= "Đã dùng hết số lần thử cho đoạn dịch.";
      return this.failOrSwitchProvider(job, segment, signal);
    }

    while (segment.attempts < maximumAttempts) {
      if (
        this.shouldStop(job, signal) ||
        this.pauseRequests.has(job.id) ||
        jobHasStatus(job, "paused")
      ) {
        return false;
      }
      segment.attempts += 1;
      const cleanSource = stripCrawlerNoise(segment.sourceText);
      if (cleanSource && cleanSource.length !== segment.sourceText.length) {
        segment.sourceText = cleanSource;
      }
      const isRetry = segment.attempts > 1;
      segment.status = isRetry ? "retrying" : "sending";
      segment.error = undefined;
      this.logActivity(
        job,
        `${isRetry ? "Thử lại" : "Gửi"} đoạn ${segment.index + 1}/${job.segments.length}, lần ${segment.attempts}/${maximumAttempts} (${segment.sourceText.length.toLocaleString("vi-VN")} ký tự nguồn).`,
        isRetry ? "warning" : "info",
        segment,
      );
      job.updatedAt = nowIso();
      await this.checkpoint(job);
      if (this.shouldStop(job, signal)) return false;
      this.emit(job.id, segment.status === "retrying" ? "segment-retry" : "segment-status", {
        segment: publicSegment(segment),
        maximumAttempts,
      });

      const dynamicMemorySnippet = formatStoryMemoryForPrompt(
        job.memory,
        segment.sourceText,
        { genre: job.promptMode },
      );

      const commonPromptInput = {
        basePrompt: job.resolvedPrompt,
        sourceText: segment.sourceText,
        segmentIndex: segment.index,
        totalSegments: job.segments.length,
        segmentId: segment.id,
        glossary: dynamicMemorySnippet,
      };
      // Every retry repeats the full base prompt.  A fresh request for the
      // next normal segment may still use the short continuation envelope,
      // but no error recovery relies on context that ChatGPT may have lost.
      const isFirstTurnInChat = !job.conversationHasBasePrompt || (job.conversationSegmentCount ?? 0) === 0;
      const includeBasePrompt = isRetry
        || isFirstTurnInChat
        || job.aiProvider !== "chatgpt";
      const retryPromptInput = previousValidation
        ? {
            ...commonPromptInput,
            previousTranslation,
            validation: previousValidation,
            attempt: segment.attempts,
          }
        : undefined;
      const hasEntities = (job.memory?.entities?.length ?? 0) > 0;
      const shouldUseStoryBible = hasEntities;
      const isContinuationTurn = !includeBasePrompt && job.aiProvider === "chatgpt";
      let prompt: string;

      if (shouldUseStoryBible) {
        const bible = storyMemoryToStoryBible(job.memory, job.promptMode);
        const genreProfile = getGenreProfile(job.promptMode ?? "universal");
        const prevCompletedSegment = job.segments
          .slice(0, segment.index)
          .reverse()
          .find((s) => s.status === "completed" && Boolean(s.translatedText?.trim()));
        const continuityTailVi = prevCompletedSegment?.translatedText?.trim()
          ? prevCompletedSegment.translatedText.trim().slice(-250)
          : undefined;
        const compiled = compileStoryBiblePrompt({
          segmentId: segment.id,
          segmentIndex: segment.index,
          totalSegments: job.segments.length,
          sourceText: segment.sourceText,
          bible,
          genreProfile,
          sceneState: "normal",
          previousSegmentTailVi: continuityTailVi,
          customPrompt: job.customPrompt?.trim() ? job.customPrompt : undefined,
          isContinuationTurn,
        });

        if (retryPromptInput) {
          const attempt = Math.max(1, Math.trunc(segment.attempts));
          const issues = retryPromptInput.validation?.issues?.length
            ? retryPromptInput.validation.issues
                .map(
                  (issue, index) =>
                    `${index + 1}. [${issue.code}] ${issue.message}${
                      issue.sample ? ` (mẫu: ${issue.sample})` : ""
                    }`,
                )
                .join("\n")
            : "1. [unknown] Bản dịch chưa vượt qua bước kiểm tra.";

          prompt = `${compiled.fullPrompt}\n\n---\n### LƯU Ý SỬA LỖI (LẦN THỬ ${attempt}):\nCác điểm cần chỉnh sửa:\n${issues}\nHÃY DỊCH LẠI ĐẦY ĐỦ VÀ CHÍNH XÁC TOÀN BỘ NỘI DUNG VÀO TRONG THẺ <BAN_DICH id="${segment.id}">.`;
        } else {
          prompt = compiled.fullPrompt;
        }
      } else {
        prompt = retryPromptInput
          ? this.retryPromptBuilder(retryPromptInput)
          : includeBasePrompt
            ? this.promptBuilder(commonPromptInput)
            : this.continuationPromptBuilder(commonPromptInput);
      }
      prompt = this.withPendingRecoveryContext(job, prompt);
      prompt = this.withSafetyRefusalContext(job, segment.id, prompt);
      if (includeBasePrompt) job.conversationHasBasePrompt = true;

      let retryUnsafe = false;
      let freshChatRecoveryRequested = false;
      let adapterErrorOccurred = false;
      let lastAttemptError: unknown;
      let pageRecoveryRequested = false;
      let conversationVerificationFailed = false;
      let safetyRefusalDetected = false;
      let crossChapterRepetitionDetected = false;
      let chapterStructureMismatchDetected = false;
      let exhaustedQuotaNotice: string | undefined;
      let accountRotatedTo: string | undefined;
      try {
        segment.status = "streaming";
        this.logActivity(job, `${aiProviderLabel(job.aiProvider)} đang tạo bản dịch cho đoạn ${segment.index + 1}/${job.segments.length}.`, "info", segment);
        await this.checkpoint(job);
        if (this.shouldStop(job, signal)) return false;
        this.emit(job.id, "segment-status", { segment: publicSegment(segment) });
        const response = await this.getAiAdapter(job).sendAndWait(prompt, {
          timeoutMs: responseTimeoutForProvider(job),
          signal,
          reasoning: false,
        });
        if (this.shouldStop(job, signal)) return false;
        this.consumeRecoveryContext(job);
        this.consumeSafetyRefusalContext(job, segment.id);
        segment.status = "validating";
        segment.translatedText = sanitizeTranslationResponse(segment.sourceText, response);
        const discoveredData = extractDiscoveredDataFromResponse(response);
        if (discoveredData.entities.length > 0 || discoveredData.relations.length > 0) {
          this.discoveredDataBySegment.set(segment.id, discoveredData);
        }
        job.updatedAt = nowIso();
        await this.checkpoint(job);
        this.logActivity(job, `Đã nhận phản hồi, đang kiểm tra chất lượng đoạn ${segment.index + 1}/${job.segments.length}.`, "info", segment);
        if (this.shouldStop(job, signal)) return false;
        this.emit(job.id, "segment-status", { segment: publicSegment(segment) });

        const validation = this.validateSegment(job, segment);
        segment.validation = validation;
        previousTranslation = segment.translatedText;
        previousValidation = validation;
        if (validation.valid) {
          return this.completeSegment(job, segment, signal);
        }
        if (this.isManualProviderRescue(job, segment)) {
          segment.error = validation.issues.map((issue) => issue.message).join("; ");
          this.logActivity(
            job,
            `${aiProviderLabel(job.aiProvider)} không đạt kiểm tra trong lượt cứu duy nhất: ${segment.error}`,
            "warning",
            segment,
          );
          await this.queueReturnAfterManualProviderRescue(job, segment, false);
          return false;
        }
        safetyRefusalDetected = isSafetyRefusalResponse(segment.translatedText)
          || (
            this.hasSafetyRefusalRecovery(job, segment.id)
            && isEffectivelyUntranslatedHan(validation)
          );
        if (isLocalizedHanOnly(validation)) {
          const outcome = await this.repairLocalizedHan(
            job,
            segment,
            signal,
            maximumAttempts,
          );
          if (outcome === "stopped") return false;
          if (outcome === "fresh-chat") {
            return this.queueFreshChatRecovery(job, segment, signal, {
              normalMaximumAttempts: maximumAttempts,
              preserveLocalizedRepair: true,
            });
          }
          if (outcome === "completed") {
            return this.completeSegment(job, segment, signal);
          }
          if (outcome !== "full-retry") return this.failOrSwitchProvider(job, segment, signal);
          previousTranslation = segment.translatedText;
          previousValidation = segment.validation;
          // The local path already produced a replacement request and an
          // invalid response. Preserve that validation for the next full
          // retry instead of overwriting its specific error below.
          continue;
        }
        pageRecoveryRequested = isChatGptPageFailure(validation);
        crossChapterRepetitionDetected = validation.issues.some(
          (issue) => issue.code === 'cross_chapter_repetition',
        );
        chapterStructureMismatchDetected = validation.issues.some(
          (issue) => issue.code === 'chapter_structure',
        );
        segment.error = validation.issues.map((issue) => issue.message).join("; ");
        this.logActivity(job, `Đoạn chưa đạt kiểm tra: ${segment.error}`, "warning", segment);
      } catch (error) {
        if (this.shouldStop(job, signal) || isAbortError(error)) return false;
        adapterErrorOccurred = true;
        lastAttemptError = error;
        segment.error = errorMessage(error);
        exhaustedQuotaNotice = providerUsageExhaustedNotice(job.aiProvider, error);
        if (error instanceof AiAccountRotatedError) {
          // The manager already moved to another saved account, so this attempt
          // is given back: every account gets exactly one try per segment.
          accountRotatedTo = error.accountLabel;
          segment.attempts = Math.max(0, segment.attempts - 1);
        }
        this.logActivity(job, `Lỗi khi chờ ${aiProviderLabel(job.aiProvider)}: ${segment.error}`, "warning", segment);
        safetyRefusalDetected = isKimiSilentSafetyTimeout(job.aiProvider, error)
          || isChatGptSafetyRefusalError(job.aiProvider, error);
        freshChatRecoveryRequested = isSafeForFreshChatRecovery(error);
        if (
          !freshChatRecoveryRequested &&
          segment.attempts >= 2 &&
          job.aiProvider !== "gemini" &&
          /(?:không hoàn tất phản hồi|hết hạn chờ|timeout|đang bận|quá lâu)/iu.test(segment.error ?? "")
        ) {
          freshChatRecoveryRequested = true;
          this.logActivity(
            job,
            `Đoạn dịch bị quá thời gian/treo nhiều lần (${segment.attempts} lần thử). Kích hoạt xoay sang chat mới sạch để giải phóng bộ nhớ và khôi phục tốc độ.`,
            "warning",
            segment,
          );
        }
        conversationVerificationFailed = isConversationVerificationFailure(error);
        // A context that the adapter has positively abandoned is the one
        // exception to the normal fail-closed stop rule. Its explicit marker
        // wins because the adapter has already ensured an old generation
        // cannot overlap the next fresh chat.
        retryUnsafe =
          !freshChatRecoveryRequested &&
          !conversationVerificationFailed &&
          isUnsafeToRetry(error);
        // A transport/UI failure has no invalid translation to include. The next
        // attempt resends the complete original request.
        if (!previousValidation?.valid && !previousTranslation) previousValidation = undefined;
      }

      if (this.shouldStop(job, signal)) return false;
      if (accountRotatedTo) {
        this.logActivity(
          job,
          `Đã chuyển sang tài khoản "${accountRotatedTo}" của ${aiProviderLabel(job.aiProvider)}; gửi lại đoạn ${segment.index + 1}/${job.segments.length} bằng tài khoản mới.`,
          "warning",
          segment,
        );
        job.updatedAt = nowIso();
        job.conversationHasBasePrompt = false;
        job.conversationInitialized = false;
        job.conversationRecoveryPending = true;
        await this.checkpoint(job);
        segment.error = undefined;
        continue;
      }
      if (this.isManualProviderRescue(job, segment)) {
        await this.queueReturnAfterManualProviderRescue(job, segment, false);
        return false;
      }
      if (adapterErrorOccurred && exhaustedQuotaNotice) {
        // Retrying the same account cannot help until the quota resets, so move
        // straight to the hand-off decision: another allowed AI can finish the
        // job, and a job with no other AI is paused with the reset time instead
        // of being marked failed.
        this.quotaNotices.set(segment.id, exhaustedQuotaNotice);
        this.logActivity(
          job,
          exhaustedQuotaNotice,
          "warning",
          segment,
        );
        return this.failOrSwitchProvider(job, segment, signal);
      }
      if (freshChatRecoveryRequested) {
        if (/(?:cửa sổ ngữ cảnh|ngữ cảnh đã đầy|context window)/iu.test(segment.error ?? "")) {
          this.logActivity(
            job,
            "ChatGPT đạt giới hạn ngữ cảnh (Context Window). Tự động xoay sang chat mới sạch sẽ để tiếp tục dịch ngay lập tức.",
            "warning",
            segment,
          );
        }
        return this.queueFreshChatRecovery(job, segment, signal, {
          normalMaximumAttempts: maximumAttempts,
        });
      }
      if (retryUnsafe) {
        return this.failOrSwitchProvider(job, segment, signal);
      }

      if (safetyRefusalDetected) {
        maximumAttempts = Math.max(maximumAttempts, SAFETY_REFUSAL_MAXIMUM_ATTEMPTS);
        const freshChatUsed = Math.min(
          MAX_SAFETY_REFUSAL_FRESH_CHAT_ATTEMPTS,
          Math.max(0, Math.trunc(job.safetyRefusalFreshChatAttempts[segment.id] ?? 0)),
        );
        const contextLimit = freshChatUsed > 0 ? 1 : MAX_SAFETY_REFUSAL_CONTEXT_ATTEMPTS;
        const contextUsed = Math.min(
          contextLimit,
          Math.max(0, Math.trunc(job.safetyRefusalPromptAttempts[segment.id] ?? 0)),
        );
        if (contextUsed < contextLimit) {
          const nextContextAttempt = contextUsed + 1;
          job.safetyRefusalPromptAttempts[segment.id] = nextContextAttempt;
          job.safetyRefusalContextPending[segment.id] = true;
          segment.status = "retrying";
          segment.error = `${aiProviderLabel(job.aiProvider)} trả thông báo an toàn; sẽ gửi ngữ cảnh dịch thuật rồi gửi lại đúng đoạn.`;
          this.logActivity(
            job,
            freshChatUsed > 0
              ? "Chat mới trả thông báo an toàn: gửi ngữ cảnh dịch thuật lần duy nhất rồi gửi lại đoạn."
              : `ChatGPT trả thông báo an toàn: gửi ngữ cảnh dịch thuật lần ${nextContextAttempt}/${MAX_SAFETY_REFUSAL_CONTEXT_ATTEMPTS} rồi gửi lại đoạn.`,
            "warning",
            segment,
          );
          job.updatedAt = nowIso();
          await this.checkpoint(job);
          if (this.shouldStop(job, signal)) return false;
          this.emit(job.id, "segment-retry", {
            segment: publicSegment(segment),
            kind: "safety-context",
            contextAttempt: nextContextAttempt,
            maximumContextAttempts: contextLimit,
            maximumAttempts,
          });
          await this.waitBeforeRetry(segment.attempts, signal);
          continue;
        }
        if (freshChatUsed < MAX_SAFETY_REFUSAL_FRESH_CHAT_ATTEMPTS) {
          job.safetyRefusalFreshChatAttempts[segment.id] = freshChatUsed + 1;
          job.safetyRefusalPromptAttempts[segment.id] = 0;
          delete job.safetyRefusalContextPending[segment.id];
          this.logActivity(
            job,
            `${aiProviderLabel(job.aiProvider)} vẫn trả thông báo an toàn sau 3 lần nhắc ngữ cảnh; tạo chat mới để thử lại đoạn một lần.`,
            "warning",
            segment,
          );
          return this.queueFreshChatRecovery(job, segment, signal, {
            normalMaximumAttempts: maximumAttempts,
            trigger: "safety-refusal",
          });
        }
        segment.error = `${aiProviderLabel(job.aiProvider)} tiếp tục từ chối nội dung sau khi đã gửi ngữ cảnh trong chat mới.`;
        return this.failOrSwitchProvider(job, segment, signal);
      }
      if (this.hasSafetyRefusalRecovery(job, segment.id)) {
        // A later reply is an ordinary translation failure, so return to the
        // existing retry policy instead of extending the special safety budget.
        this.clearSafetyRefusalRecovery(job, segment.id);
        maximumAttempts = normalMaximumAttempts;
      }

      // A missing ownership marker is special: the outgoing prompt may exist
      // in an unknown ChatGPT conversation.  Reload once to clear transient
      // rendering, then let `startNewConversation()` move to a clean root
      // before the checkpoint is resent with its base prompt.  If the same
      // proof fails again, restart the tool-owned browser before creating the
      // next fresh chat.  We never send again into the unverified page.
      if (conversationVerificationFailed) {
        // DeepSeek can accept and fully answer a prompt before its client-side
        // conversation DOM becomes verifiable. Retrying that uncertain send
        // would translate the same chapter again. Fail closed instead: keep
        // the checkpoint and require an explicit user action, without reload,
        // fresh-chat resend, browser restart, or provider failover.
        if (job.aiProvider === "deepseek") {
          segment.error =
            `${segment.error ?? "DeepSeek AI không xác minh được tin nhắn vừa gửi."} ` +
            "Tool đã dừng mà không gửi lại để tránh dịch trùng chương.";
          return this.failSegment(job, segment, signal);
        }
        if (
          pageReloadRecoveryAttempts === 0 &&
          this.dependencies.chatGpt.reloadForRecovery
        ) {
          const reloaded = await this.queuePageReloadRecovery(job, segment, signal);
          pageReloadRecoveryAttempts = Math.min(
            Math.max(0, Math.trunc(job.pageReloadRecoveryAttempts[segment.id] ?? 0)),
            MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS,
          );
          if (reloaded) {
            return this.queueFreshChatRecovery(job, segment, signal, {
              normalMaximumAttempts: maximumAttempts,
            });
          }
        }
        return this.queueBrowserRestartRecovery(job, segment, signal, {
          normalMaximumAttempts: maximumAttempts,
        });
      }

      if (crossChapterRepetitionDetected || (segment.attempts >= 2 && chapterStructureMismatchDetected)) {
        this.logActivity(
          job,
          chapterStructureMismatchDetected
            ? 'Phát hiện tiêu đề chương bị lặp lại hoặc sai lệch so với nguồn; chuyển sang chat mới để xóa ngữ cảnh cũ trước khi thử lại.'
            : 'Phát hiện bản dịch lặp chéo checkpoint trước; loại phản hồi và chuyển sang chat mới trước khi dịch lại.',
          'warning',
          segment,
        );
        return this.queueFreshChatRecovery(job, segment, signal, {
          normalMaximumAttempts: maximumAttempts,
          trigger: 'cross-chapter-repetition',
        });
      }

      // An abnormally short response is commonly an incomplete ChatGPT turn.
      // Do not append a repair to that same turn: first delete the verified
      // tool chat and create a new one; if the fresh chat still returns a
      // short answer, restart the browser and create another clean chat.
      if (previousValidation && isAbnormallyShortTranslation(previousValidation)) {
        const shortRecoveryAttempts = Math.min(
          Math.max(0, Math.trunc(job.shortTranslationRecoveryAttempts[segment.id] ?? 0)),
          2,
        );
        if (shortRecoveryAttempts === 0) {
          job.shortTranslationRecoveryAttempts[segment.id] = 1;
          this.logActivity(
            job,
            "Bản dịch ngắn bất thường: đang xóa chat do tool tạo và tạo chat mới để gửi lại prompt gốc.",
            "warning",
            segment,
          );
          return this.queueFreshChatRecovery(job, segment, signal, {
            normalMaximumAttempts: maximumAttempts,
            trigger: "short-translation",
          });
        }
        if (shortRecoveryAttempts === 1) {
          job.shortTranslationRecoveryAttempts[segment.id] = 2;
          this.logActivity(
            job,
            "Chat mới vẫn trả bản dịch ngắn: đang khởi động lại browser rồi tạo chat mới để gửi lại prompt gốc.",
            "warning",
            segment,
          );
          return this.queueBrowserRestartRecovery(job, segment, signal, {
            normalMaximumAttempts: maximumAttempts,
            trigger: "short-translation-after-fresh-chat",
          });
        }
      }

      const rateLimitCooldownMs = rateLimitBackoffMsForError(lastAttemptError, segment.attempts);

      // A genuine page/browser failure uses a deterministic ladder before we
      // give up the segment: reload the same verified page twice, then use the
      // last ordinary send in a newly opened tool browser/chat. Quality
      // validation failures and pure RPM/429 rate-limit waits deliberately skip reloads.
      if (!rateLimitCooldownMs && (adapterErrorOccurred || pageRecoveryRequested)) {
        if (
          pageReloadRecoveryAttempts < MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS &&
          this.dependencies.chatGpt.reloadForRecovery
        ) {
          const reloaded = await this.queuePageReloadRecovery(job, segment, signal);
          pageReloadRecoveryAttempts = Math.min(
            Math.max(0, Math.trunc(job.pageReloadRecoveryAttempts[segment.id] ?? 0)),
            MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS,
          );
          if (reloaded) {
            previousTranslation = segment.translatedText;
            previousValidation = segment.validation;
            continue;
          }
        }
        if (
          pageReloadRecoveryAttempts >= MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS &&
          browserRestartRecoveryAttempts < MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS &&
          this.dependencies.chatGpt.restartForRecovery
        ) {
          return this.queueBrowserRestartRecovery(job, segment, signal, {
            normalMaximumAttempts,
          });
        }
      }

      if (segment.attempts >= maximumAttempts) {
        return this.failOrSwitchProvider(job, segment, signal);
      }

      segment.status = "retrying";
      this.logActivity(
        job,
        rateLimitCooldownMs
          ? `Chờ ${Math.round(rateLimitCooldownMs / 1000)}s hạ nhiệt theo chu kỳ chống giới hạn RPM trước khi thử lại đoạn ${segment.index + 1}.`
          : `Chờ ngắn trước khi thử lại đoạn ${segment.index + 1}.`,
        "warning",
        segment,
      );
      await this.checkpoint(job);
      if (this.shouldStop(job, signal)) return false;
      this.emit(job.id, "segment-retry", {
        segment: publicSegment(segment),
        nextAttempt: segment.attempts + 1,
        maximumAttempts,
      });
      await this.waitBeforeRetry(segment.attempts, signal, lastAttemptError);
    }
    return false;
  }

  /**
   * The adapter has positively closed the old browser context, so the old
   * generation cannot overlap a new prompt. Persist the hand-off before
   * leaving this run; launch.finally starts the replacement chat afterwards.
   * The validation exceptions are `too_short` and `likely_truncated`, which
   * use this mechanism because an incomplete answer must not share the old
   * conversation.
   */
  private async queueFreshChatRecovery(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
    input: {
      normalMaximumAttempts: number;
      preserveLocalizedRepair?: boolean;
      trigger?: "safe-adapter" | "short-translation" | "safety-refusal" | "cross-chapter-repetition";
    },
  ): Promise<false> {
    if (
      this.shouldStop(job, signal) ||
      this.pauseRequests.has(job.id) ||
      jobHasStatus(job, "paused")
    ) {
      return false;
    }

    const usedAttempts = boundedFreshChatRecoveryAttempts(
      job.freshChatRecoveryAttempts[segment.id],
    );
    if (usedAttempts >= MAX_AUTOMATIC_FRESH_CHAT_RECOVERY_ATTEMPTS) {
      return this.failOrSwitchProvider(job, segment, signal);
    }

    // A fresh chat does not grant an extra attempt. It continues exactly the
    // unused ordinary budget that remains after the safely failed send.
    const attemptLimit = input.normalMaximumAttempts;
    if (segment.attempts >= attemptLimit) {
      return this.failOrSwitchProvider(job, segment, signal);
    }

    const freshChatAttempt = usedAttempts + 1;
    job.freshChatRecoveryAttempts[segment.id] = freshChatAttempt;
    job.freshChatRecoveryAttemptLimits[segment.id] = attemptLimit;
    const preserveLocalizedRepair = input.preserveLocalizedRepair === true
      && hasLocalizedRepairState(segment);
    // A normal failed source request must never become a retry prompt in the
    // new conversation. A localized-Han hand-off is different: it deliberately
    // retains the completed translation and will send only its bad sentence.
    if (!preserveLocalizedRepair) {
      segment.translatedText = "";
      segment.validation = undefined;
    }
    segment.error = undefined;
    // Retain only the durable total-send budget. Local repairs are naturally
    // bounded by that same segment budget rather than a separate two-send cap.
    delete job.localizedHanRepairAttempts[segment.id];
    segment.status = "queued";
    job.status = "queued";
    job.error = undefined;
    job.currentSegmentIndex = segment.index;
    // The adapter owns cleanup of the previous tool-created chat. The next
    // run deliberately has no conversation state and receives only validated
    // completed output as continuity context.
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationAccumulatedCharacters = 0;
    job.conversationSegmentCount = 0;
    job.conversationRecoveryPending = job.segments.some(
      (candidate) => candidate.status === "completed" && Boolean(candidate.translatedText.trim()),
    );
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    if (this.shouldStop(job, signal) || this.pauseRequests.has(job.id) || jobHasStatus(job, "paused")) {
      return false;
    }
    this.emit(job.id, "job-status", { status: job.status });
    this.emit(job.id, "segment-retry", {
      segment: publicSegment(segment),
      kind: "fresh-chat",
      freshChatAttempt,
      maximumFreshChatAttempts: Math.max(0, input.normalMaximumAttempts - 1),
      normalMaximumAttempts: input.normalMaximumAttempts,
      maximumAttempts: attemptLimit,
      trigger: input.trigger ?? "safe-adapter",
    });
    return false;
  }

  /**
   * Reload the existing, verified ChatGPT page after a transient page error.
   * The failed send is already checkpointed; the next loop iteration resends
   * the same segment with the full retry prompt.
   */
  private async queuePageReloadRecovery(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (
      this.shouldStop(job, signal) ||
      this.pauseRequests.has(job.id) ||
      jobHasStatus(job, "paused") ||
      !this.dependencies.chatGpt.reloadForRecovery
    ) {
      return false;
    }

    const used = Math.min(
      Math.max(0, Math.trunc(job.pageReloadRecoveryAttempts[segment.id] ?? 0)),
      MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS,
    );
    if (used >= MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS) return false;

    try {
      await this.dependencies.chatGpt.reloadForRecovery();
    } catch (error) {
      // A reload itself failing means the current browser cannot be trusted.
      // Escalate directly to the restart tier instead of sending again in a
      // page whose state we could not reset.
      job.pageReloadRecoveryAttempts[segment.id] = MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS;
      segment.error = `Không thể tải lại trang ChatGPT: ${errorMessage(error)}`;
      job.updatedAt = nowIso();
      await this.checkpoint(job);
      return false;
    }

    job.pageReloadRecoveryAttempts[segment.id] = used + 1;
    segment.status = "retrying";
    segment.error = undefined;
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    if (this.shouldStop(job, signal)) return false;
    this.emit(job.id, "segment-retry", {
      segment: publicSegment(segment),
      kind: "page-reload",
      pageReloadAttempt: used + 1,
      maximumPageReloadAttempts: MAX_AUTOMATIC_PAGE_RELOAD_RECOVERY_ATTEMPTS,
      nextAttempt: segment.attempts + 1,
    });
    await this.waitBeforeRetry(segment.attempts, signal);
    return !this.shouldStop(job, signal);
  }

  /**
   * The ordinary retry budget was exhausted by actual browser/ChatGPT errors,
   * not by a bad translation. Close only the tool-owned browser, discard the
   * local chat pointer, then let launch() open a fresh browser and resend the
   * same checkpointed segment with the base prompt and recent valid context.
   */
  private async queueBrowserRestartRecovery(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
    input: {
      normalMaximumAttempts: number;
      trigger?: "page-reloads-exhausted" | "short-translation-after-fresh-chat";
    },
  ): Promise<false> {
    if (
      this.shouldStop(job, signal) ||
      this.pauseRequests.has(job.id) ||
      jobHasStatus(job, "paused")
    ) {
      return false;
    }

    const used = boundedFreshChatRecoveryAttempts(
      job.browserRestartRecoveryAttempts[segment.id],
    );
    if (used >= MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS) {
      return this.failOrSwitchProvider(job, segment, signal);
    }

    if (!this.dependencies.chatGpt.restartForRecovery) {
      // Keep an older adapter from turning a recoverable ownership-proof
      // failure into a terminal job. `sendAndWait()` has already stopped the
      // uncertain generation before this point; opening a fresh owned chat is
      // therefore safe and preserves the remaining ordinary retry budget.
      this.logActivity(
        job,
        "Không có khả năng khởi động lại browser; chuyển sang chat mới an toàn để gửi lại checkpoint.",
        "warning",
        segment,
      );
      return this.queueFreshChatRecovery(job, segment, signal, {
        normalMaximumAttempts: input.normalMaximumAttempts,
      });
    }

    try {
      await this.dependencies.chatGpt.restartForRecovery();
    } catch (error) {
      // Strict browser close can fail transiently on Windows. Do not abandon
      // a checkpoint merely because this optional escalation failed: leave
      // the old page alone and create a fresh owned chat for the same segment.
      this.logActivity(
        job,
        `Không thể khởi động lại browser (${errorMessage(error)}); chuyển sang chat mới an toàn để gửi lại checkpoint.`,
        "warning",
        segment,
      );
      return this.queueFreshChatRecovery(job, segment, signal, {
        normalMaximumAttempts: input.normalMaximumAttempts,
      });
    }

    job.browserRestartRecoveryAttempts[segment.id] = used + 1;
    this.logActivity(job, `Đã khởi động lại browser ${aiProviderLabel(job.aiProvider)}; sẽ tạo chat mới và gửi lại checkpoint.`, "warning", segment);
    segment.translatedText = "";
    segment.validation = undefined;
    segment.error = undefined;
    segment.status = "queued";
    job.status = "queued";
    job.error = undefined;
    job.currentSegmentIndex = segment.index;
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationAccumulatedCharacters = 0;
    job.conversationSegmentCount = 0;
    job.browserRecycleSegmentCount = 0;
    job.browserRecyclePending = false;
    job.conversationRecoveryPending = job.segments.some(
      (candidate) => candidate.status === "completed" && Boolean(candidate.translatedText.trim()),
    );
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    if (this.shouldStop(job, signal) || this.pauseRequests.has(job.id) || jobHasStatus(job, "paused")) {
      return false;
    }
    this.emit(job.id, "segment-retry", {
      segment: publicSegment(segment),
      kind: "browser-restart",
      browserRestartAttempt: used + 1,
      maximumBrowserRestartAttempts: MAX_AUTOMATIC_BROWSER_RESTART_RECOVERY_ATTEMPTS,
      maximumAttempts: input.normalMaximumAttempts,
      trigger: input.trigger ?? "page-reloads-exhausted",
    });
    return false;
  }

  private async repairLocalizedHan(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
    _maximumAttempts: number,
  ): Promise<LocalizedRepairOutcome> {
    return this.repairLocalizedHanBatch(job, segment, signal);
  }

  private async repairLocalizedHanBatch(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<LocalizedRepairOutcome> {
    let localAttempts = job.localizedHanRepairAttempts[segment.id] ?? 0;
    // A small residual-Han repair is not a full retranslation.  It deserves
    // its own bounded budget even when the final full-segment attempt is the
    // one that exposed the one leaked character.  Otherwise a job can spend
    // all ordinary attempts and fail without ever asking ChatGPT to repair
    // the only bad sentence.
    // Local Han cleanup has a dedicated ceiling. It must not inherit the
    // much smaller full-segment retry budget: a valid translation with one
    // leaked character should keep asking for that exact sentence until it
    // is clean, but must still stop deterministically after ten attempts.
    const maximumLocalAttempts = MAX_LOCALIZED_HAN_REPAIR_ATTEMPTS;

    try {
      while (localAttempts < maximumLocalAttempts) {
        if (
          this.shouldStop(job, signal) ||
          this.pauseRequests.has(job.id) ||
          jobHasStatus(job, "paused")
        ) {
          return "stopped";
        }

        const validation = segment.validation;
        if (!validation) {
          segment.error = "Bản dịch không còn đủ điều kiện sửa chữ Hán cục bộ.";
          return "full-retry";
        }
        const targets = localizedHanTargets(segment.translatedText, validation, segment.id);
        if (!targets) {
          segment.error = "Bản dịch không còn đủ điều kiện sửa chữ Hán cục bộ.";
          return "full-retry";
        }

        localAttempts += 1;
        job.localizedHanRepairAttempts[segment.id] = localAttempts;
        segment.attempts += 1;
        const prompt = this.localizedRepairPromptBuilder({
          basePrompt: job.resolvedPrompt,
          targets: targets.map((target) => ({ targetId: target.targetId, sentence: target.text })),
          attempt: localAttempts,
          hanSample: validation.hanCharacters.map((item) => item.character).join(""),
          includeBasePrompt: true,
        });
        job.conversationHasBasePrompt = true;
        const promptWithRecovery = this.withPendingRecoveryContext(job, prompt);

        segment.status = "retrying";
        segment.error = undefined;
        job.updatedAt = nowIso();
        await this.checkpoint(job);
        if (this.shouldStop(job, signal)) return "stopped";
        this.emit(job.id, "segment-retry", {
          segment: publicSegment(segment),
          kind: "localized-han",
          targetIds: targets.map((target) => target.targetId),
          localAttempt: localAttempts,
          maximumAttempts: maximumLocalAttempts,
        });

        let retryUnsafe = false;
        let freshChatRecoveryRequested = false;
        try {
          segment.status = "streaming";
          await this.checkpoint(job);
          if (this.shouldStop(job, signal)) return "stopped";
          this.emit(job.id, "segment-status", { segment: publicSegment(segment) });
          const isChatGptWebReasoning =
            (job.aiProvider === "chatgpt" || job.aiProvider === "qwen")
            && resolveExecutionModeForProvider(job.executionMode, job.aiProvider) !== "api";
          this.logActivity(
            job,
            `Đang gửi yêu cầu sửa chữ Hán còn sót (lượt ${localAttempts}/${maximumLocalAttempts}${isChatGptWebReasoning ? ", bật suy luận sâu" : ""})...`,
            "info",
            segment,
          );
          const response = await this.getAiAdapter(job).sendAndWait(promptWithRecovery, {
            timeoutMs: Math.max(responseTimeoutForProvider(job), 300_000),
            signal,
            reasoning: isChatGptWebReasoning ? true : false,
          });
          if (this.shouldStop(job, signal)) return "stopped";
          this.consumeRecoveryContext(job);

          segment.status = "validating";
          const parsed = localizedRepairBatchResponseError(response, targets);
          if (parsed.error) {
            segment.error = parsed.error;
          } else {
            segment.translatedText = replaceLocalizedTargets(
              segment.translatedText,
              targets,
              parsed.replacements ?? new Map(),
            );
            segment.validation = this.validateSegment(job, segment);
            segment.error = segment.validation.valid
              ? undefined
              : segment.validation.issues.map((issue) => issue.message).join("; ");
          }
          job.updatedAt = nowIso();
          await this.checkpoint(job);
          if (this.shouldStop(job, signal)) return "stopped";
          this.emit(job.id, "segment-status", { segment: publicSegment(segment) });

          if (!parsed.error && segment.validation?.valid) {
            this.logActivity(
              job,
              `Đã sửa sạch chữ Hán còn sót thành công${isChatGptWebReasoning ? " (đã tắt suy luận sâu để tiếp tục dịch bình thường)" : ""}.`,
              "info",
              segment,
            );
            return "completed";
          }
          if (!parsed.error && segment.validation && !isLocalizedHanOnly(segment.validation)) {
            segment.error ||= "Câu sửa cục bộ làm bản dịch phát sinh lỗi kiểm tra khác.";
            return "full-retry";
          }
          this.logActivity(
            job,
            `Lượt sửa chữ Hán ${localAttempts}/${maximumLocalAttempts} vẫn lỗi: ${segment.error ?? "câu trả về chưa đạt kiểm tra"}. Sẽ gửi lại đúng câu lỗi.`,
            "warning",
            segment,
          );
        } catch (error) {
          if (this.shouldStop(job, signal) || isAbortError(error)) return "stopped";
          segment.error = errorMessage(error);
          freshChatRecoveryRequested = isSafeForFreshChatRecovery(error);
          retryUnsafe = !freshChatRecoveryRequested && isUnsafeToRetry(error);
          await this.checkpoint(job);
        }

        // Only the adapter's explicit safe marker may move a repair to a new
        // chat. Validation/output errors continue here and use normal retries.
        if (freshChatRecoveryRequested) {
          if (/(?:cửa sổ ngữ cảnh|ngữ cảnh đã đầy|context window)/iu.test(segment.error ?? "")) {
            this.logActivity(
              job,
              "ChatGPT đạt giới hạn ngữ cảnh khi sửa chữ Hán. Tự động xoay sang chat mới và tiếp tục sửa.",
              "warning",
              segment,
            );
          }
          return "fresh-chat";
        }
        if (retryUnsafe) return "failed";
        await this.waitBeforeLocalizedHanRetry(signal);
      }

      this.logActivity(
        job,
        `Đã dùng hết ${maximumLocalAttempts} lần thử sửa chữ Hán cục bộ.`,
        "warning",
        segment,
      );
      segment.error ||= "Đã dùng hết số lần thử khi sửa chữ Hán cục bộ.";
      return "failed";
    } finally {
      if (resolveExecutionModeForProvider(job.executionMode, job.aiProvider) !== "api") {
        await this.dependencies.chatGpt.setReasoning?.(false).catch(() => undefined);
      }
    }
  }

  private async completeSegment(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<boolean> {
    segment.status = "completed";
    segment.error = undefined;
    this.logActivity(job, `Đoạn ${segment.index + 1}/${job.segments.length} đạt kiểm tra và đã lưu checkpoint.`, "success", segment);
    delete job.localizedHanRepairAttempts[segment.id];
    delete job.freshChatRecoveryAttempts[segment.id];
    delete job.freshChatRecoveryAttemptLimits[segment.id];
    delete job.shortTranslationRecoveryAttempts[segment.id];
    delete job.browserRestartRecoveryAttempts[segment.id];
    delete job.pageReloadRecoveryAttempts[segment.id];
    this.clearSafetyRefusalRecovery(job, segment.id);
    this.rebuildTranslation(job);

    const discoveredData = this.discoveredDataBySegment.get(segment.id);
    this.discoveredDataBySegment.delete(segment.id);

    job.memory ??= createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode });
    const existingChinese = new Set((job.memory.entities ?? []).map((e) => e.chinese));
    let aiAddedCount = 0;
    let aiCharCount = 0;
    let aiLocCount = 0;

    if (discoveredData?.entities && discoveredData.entities.length > 0) {
      const KINSHIP_SUFFIX_REGEX = /[哥姐叔嬸爸媽爺奶弟妹伯舅姑娘嫂]$/u;
      for (const d of discoveredData.entities) {
        if (!d.zh) continue;

        let targetZh = d.zh.trim();
        let targetVi = d.vi.trim();
        const parenZhMatch = /^([^（(]+)[（(]([^）)]+)[）)]$/u.exec(targetZh);
        let extraAliasZh: string | undefined;
        let extraAliasVi: string | undefined;
        if (parenZhMatch) {
          targetZh = parenZhMatch[1]!.trim();
          extraAliasZh = parenZhMatch[2]!.trim();
          const parenViMatch = /^([^（(]+)[（(]([^）)]+)[）)]$/u.exec(targetVi);
          if (parenViMatch) {
            targetVi = parenViMatch[1]!.trim();
            extraAliasVi = parenViMatch[2]!.trim();
          }
        }

        // Chặn thực thể 1 chữ Hán đơn lẻ (ví dụ: 单, 白, 解...) hoặc từ thông thường/không phải tên riêng
        if (targetZh.length <= 1) continue;
        if (isNonEntityOrCommonWord(targetZh, targetVi, d.role, d.notes)) continue;
        if (extraAliasZh && extraAliasZh.length <= 1) {
          extraAliasZh = undefined;
          extraAliasVi = undefined;
        }

        // 1. Kiểm tra nếu đã có thực thể cùng tên Latinh / tiếng Việt (Ví dụ: Jelina với zh: 耶莲娜, nay gặp biến thể zh: 耶莲卡)
        const sameViEntity = (job.memory.entities ?? []).find(
          (e) => e.category === d.category && e.vietnamese.trim().toLowerCase() === targetVi.toLowerCase(),
        );
        if (sameViEntity) {
          sameViEntity.aliases ??= [];
          if (sameViEntity.chinese !== targetZh && !sameViEntity.aliases.includes(targetZh)) {
            sameViEntity.aliases.push(targetZh);
          }
          if (extraAliasZh && sameViEntity.chinese !== extraAliasZh && !sameViEntity.aliases.includes(extraAliasZh)) {
            sameViEntity.aliases.push(extraAliasZh);
          }
          if (d.aliases?.length) {
            for (const a of d.aliases) {
              if (sameViEntity.chinese !== a && !sameViEntity.aliases.includes(a)) {
                sameViEntity.aliases.push(a);
              }
            }
          }
          existingChinese.add(targetZh);
          if (extraAliasZh) existingChinese.add(extraAliasZh);
          aiAddedCount++;
          continue;
        }

        if (existingChinese.has(targetZh)) continue;

        // Bỏ qua nếu là danh xưng kèm vai vế của một nhân vật đã có (ví dụ: 大飛哥 khi đã có 陳大飛/大飛, 海松叔 khi đã có 向海松)
        if (d.category === "character" && KINSHIP_SUFFIX_REGEX.test(targetZh)) {
          const stem = targetZh.slice(0, -1);
          const hasBase = [...existingChinese].some((c) => c === stem || c.endsWith(stem));
          const isNotSeparate = Boolean(d.notes && /không phải nhân vật riêng|cách gọi/i.test(d.notes));
          if (hasBase || isNotSeparate) {
            continue;
          }
        }

        const combinedAliases = [...(d.aliases ?? [])];
        // Nếu chỉ có bí danh chữ Hán mà không có tên tiếng Việt riêng, đưa vào alias của thực thể chính
        if (extraAliasZh && !extraAliasVi && !combinedAliases.includes(extraAliasZh)) {
          combinedAliases.push(extraAliasZh);
        }

        const newEntity: StoryEntity = {
          id: `ent-${randomUUID().slice(0, 8)}`,
          category: d.category === "faction" ? "faction" : d.category === "location" ? "location" : "character",
          chinese: targetZh,
          vietnamese: targetVi,
          gender: d.gender,
          role: d.role,
          notes: d.notes,
          aliases: combinedAliases.length ? combinedAliases : undefined,
          status: "active",
        };
        job.memory.entities = [...(job.memory.entities ?? []), newEntity];
        existingChinese.add(targetZh);
        aiAddedCount++;
        if (newEntity.category === "character") {
          aiCharCount++;
        } else {
          aiLocCount++;
        }

        // Nếu có thân phận kép / bí danh có tên tiếng Việt riêng (ví dụ: "宁峥嵘（蓝鹤清）" -> "Ninh Tranh Vanh (Lam Hạc Thanh)")
        // Bóc tách thành thực thể độc lập thứ 2 để cả 2 mặt chữ đều được gán đúng tên tương ứng
        if (extraAliasZh && extraAliasVi && !existingChinese.has(extraAliasZh)) {
          const secondEntity: StoryEntity = {
            id: `ent-${randomUUID().slice(0, 8)}`,
            category: newEntity.category,
            chinese: extraAliasZh,
            vietnamese: extraAliasVi,
            gender: d.gender,
            role: d.role,
            notes: `Thân phận khác / bí danh của ${targetVi}`,
            status: "active",
          };
          job.memory.entities = [...(job.memory.entities ?? []), secondEntity];
          existingChinese.add(extraAliasZh);
          aiAddedCount++;
          if (secondEntity.category === "character") {
            aiCharCount++;
          } else {
            aiLocCount++;
          }
        }
      }
    }

    // CƠ CHẾ 3: Lưu trữ quan hệ xưng hô đối thoại do ChatGPT nhận diện và trả về
    if (discoveredData?.relations && discoveredData.relations.length > 0) {
      const existingRelations = [...(job.memory.relations ?? [])];
      for (const rel of discoveredData.relations) {
        const normA = rel.charA.toLowerCase();
        const normB = rel.charB.toLowerCase();
        const existingIdx = existingRelations.findIndex(
          (r) =>
            (r.sourceCharacter.toLowerCase() === normA && r.targetCharacter.toLowerCase() === normB) ||
            (r.sourceCharacter.toLowerCase() === normB && r.targetCharacter.toLowerCase() === normA),
        );

        const aToBObj = rel.aToB?.self || rel.aToB?.call ? { self: rel.aToB.self || '', call: rel.aToB.call || '' } : undefined;
        const bToAObj = rel.bToA?.self || rel.bToA?.call ? { self: rel.bToA.self || '', call: rel.bToA.call || '' } : undefined;

        const newSample =
          rel.aToB?.call && rel.bToA?.call
            ? `${rel.aToB.call} - ${rel.bToA.call}`
            : rel.aToB?.call
              ? `gọi ${rel.aToB.call}`
              : rel.bToA?.call
                ? `gọi ${rel.bToA.call}`
                : '';

        if (existingIdx !== -1) {
          const prevRel = existingRelations[existingIdx]!;
          const isDirect = prevRel.sourceCharacter.toLowerCase() === normA;
          const currentSamples = prevRel.samples ? [...prevRel.samples] : (prevRel.pronounSample ? [prevRel.pronounSample] : []);
          if (newSample && !currentSamples.includes(newSample)) {
            currentSamples.push(newSample);
          }
          existingRelations[existingIdx] = {
            ...prevRel,
            relationType: rel.relationType || prevRel.relationType,
            pronounSample: newSample || prevRel.pronounSample,
            samples: currentSamples.length ? currentSamples : undefined,
            directionalAddress: {
              aToB: isDirect ? (aToBObj || prevRel.directionalAddress?.aToB || { self: '', call: '' }) : (bToAObj || prevRel.directionalAddress?.aToB || { self: '', call: '' }),
              bToA: isDirect ? (bToAObj || prevRel.directionalAddress?.bToA || { self: '', call: '' }) : (aToBObj || prevRel.directionalAddress?.bToA || { self: '', call: '' }),
            },
          };
        } else {
          existingRelations.push({
            id: `rel-${randomUUID().slice(0, 8)}`,
            sourceCharacter: rel.charA,
            targetCharacter: rel.charB,
            relationType: rel.relationType,
            pronounSample: newSample || 'Quan hệ',
            samples: newSample ? [newSample] : undefined,
            directionalAddress: {
              aToB: aToBObj || { self: '', call: '' },
              bToA: bToAObj || { self: '', call: '' },
            },
          });
        }
      }
      job.memory.relations = existingRelations;
    }

    const prevCount = job.memory?.entities?.length ?? 0;
    const extracted = (job as PersistedTranslationJob & { pipelineV3?: unknown }).pipelineV3
      ? { entities: [], relations: [], recentDialogues: [] }
      : autoExtractStoryMemory(segment.sourceText, segment.translatedText, {
      genre: job.promptMode,
      existingEntities: job.memory?.entities,
    });
    // Toàn quyền tạo nhân vật & địa danh thuộc về ChatGPT qua thẻ <THUC_THE_MOI>.
    // Loại bỏ mọi thực thể nhân vật/địa danh do Regex cục bộ tự ý mò mẫm từ proper nouns để triệt tiêu thực thể rác.
    const safeExtracted = {
      ...extracted,
      entities: (extracted.entities || []).filter(
        (e) => e.category !== "character" && e.category !== "location",
      ),
    };
    job.memory = (job as PersistedTranslationJob & { pipelineV3?: unknown }).pipelineV3 ? job.memory! : mergeStoryMemory(
      job.memory,
      safeExtracted,
    );
    const newCount = job.memory.entities?.length ?? 0;
    await this.saveJobMemory(job);
    this.emit(job.id, "story-memory-updated", { memory: job.memory });
    if (aiAddedCount > 0) {
      const summaryParts: string[] = [];
      if (aiCharCount > 0) summaryParts.push(`${aiCharCount} nhân vật`);
      if (aiLocCount > 0) summaryParts.push(`${aiLocCount} địa danh/khu vực`);
      this.logActivity(
        job,
        `AI phát hiện và nạp chuẩn xác ${summaryParts.join(" và ")} mới vào bảng khóa tên (tổng cộng ${newCount} thực thể).`,
        "info",
        segment,
      );
    } else if (newCount > prevCount) {
      this.logActivity(
        job,
        `Trí nhớ truyện: Tự động ghi nhận thêm ${newCount - prevCount} thực thể mới (tổng cộng ${newCount} thực thể).`,
        "info",
        segment,
      );
    }
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    if (this.shouldStop(job, signal)) return false;
    this.emit(job.id, "segment-completed", {
      segment: publicSegment(segment),
      translatedText: job.translatedText,
    });
    if (this.isManualProviderRescue(job, segment)) {
      return !(await this.queueReturnAfterManualProviderRescue(job, segment, true));
    }
    if (await this.queueReturnAfterProviderRescue(job, segment, signal)) return false;
    const state = normalizedProviderFailover(job.providerFailover, job.aiProvider);
    if (state.activeSegmentId === segment.id) {
      delete state.activeSegmentId;
      delete state.attemptedProviders;
      job.providerFailover = state;
    }

    job.conversationSegmentCount = (job.conversationSegmentCount ?? 0) + 1;
    job.browserRecycleSegmentCount = (job.browserRecycleSegmentCount ?? 0) + 1;
    job.conversationAccumulatedCharacters = (job.conversationAccumulatedCharacters ?? 0)
      + segment.sourceText.length
      + (segment.translatedText?.length ?? 0);

    const hasMoreSegments = job.segments.some((s) => s.status !== "completed");
    const activeMode = resolveExecutionModeForProvider(job.executionMode, job.aiProvider);
    const shouldRecycleBrowser =
      BROWSER_RECYCLE_SEGMENT_INTERVAL > 0 &&
      activeMode !== "api" &&
      (job.browserRecycleSegmentCount ?? 0) >= BROWSER_RECYCLE_SEGMENT_INTERVAL;
    const isV3Web = activeMode !== "api" && Boolean((job as { pipelineV3?: unknown }).pipelineV3);
    if (
      hasMoreSegments &&
      job.aiProvider !== "gemini" &&
      (shouldRecycleBrowser ||
        (!isV3Web &&
          (job.conversationAccumulatedCharacters >= CONVERSATION_ROTATION_CHARACTER_THRESHOLD ||
            job.conversationSegmentCount >= CONVERSATION_ROTATION_SEGMENT_CEILING)))
    ) {
      if (shouldRecycleBrowser) {
        job.browserRecyclePending = true;
        job.browserRecycleSegmentCount = 0;
        this.logActivity(
          job,
          `Đã dịch ${BROWSER_RECYCLE_SEGMENT_INTERVAL} đoạn liên tiếp. Sẽ tự khởi động lại sạch trình duyệt ở lượt kế tiếp để giải phóng RAM (giữ nguyên phiên đăng nhập).`,
          "info",
          segment,
        );
      } else {
        this.logActivity(
          job,
          `Đã hoàn thành ${job.conversationSegmentCount} đoạn (${job.conversationAccumulatedCharacters.toLocaleString("vi-VN")} ký tự). Tự động thay tab chat mới sạch để duy trì tốc độ và tránh lag.`,
          "info",
          segment,
        );
      }
      job.conversationInitialized = false;
      job.conversationHasBasePrompt = false;
      job.conversationRecoveryPending = true;
      job.conversationAccumulatedCharacters = 0;
      job.conversationSegmentCount = 0;
      await this.checkpoint(job);
    }

    return true;
  }

  public isManualProviderRescue(
    job: PersistedTranslationJob,
    segment: Pick<TranslationSegment, "id">,
  ): boolean {
    return job.manualProviderRescue?.segmentId === segment.id
      && job.manualProviderRescue.provider === job.aiProvider;
  }

  private armManualProviderRescue(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    provider: AiProvider,
  ): void {
    const allowed = normalizeAllowedAiProviders(job.allowedAiProviders, job.aiProvider);
    if (allowed.includes(provider)) return;
    const returnProvider = allowed.includes(job.aiProvider) ? job.aiProvider : allowed[0]!;
    job.allowedAiProviders = allowed;
    job.manualProviderRescue = { provider, returnProvider, segmentId: segment.id };
    job.aiProvider = provider;
    job.providerFailover = initialProviderFailover(returnProvider);
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationAccumulatedCharacters = 0;
    job.conversationSegmentCount = 0;
    job.conversationRecoveryPending = job.segments.some(
      (candidate) => candidate.status === "completed" && Boolean(candidate.translatedText.trim()),
    );
    this.logActivity(
      job,
      `Đã chọn ${aiProviderLabel(provider)} ngoài nhóm để cứu duy nhất đoạn ${segment.index + 1}. AI này sẽ không được retry và không được thêm vào nhóm cố định.`,
      "warning",
      segment,
    );
  }

  public async queueReturnAfterManualProviderRescue(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    succeeded: boolean,
  ): Promise<boolean> {
    const rescue = job.manualProviderRescue;
    if (!rescue || rescue.segmentId !== segment.id || rescue.provider !== job.aiProvider) return false;
    const rescueProvider = rescue.provider;
    const returnProvider = rescue.returnProvider;
    delete job.manualProviderRescue;
    job.aiProvider = returnProvider;
    job.providerFailover = initialProviderFailover(returnProvider);
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationRecoveryPending = job.segments.some(
      (candidate) => candidate.status === "completed" && Boolean(candidate.translatedText.trim()),
    );
    job.error = undefined;
    if (!succeeded) {
      segment.status = "queued";
      segment.attempts = 0;
      segment.error = undefined;
      segment.validation = undefined;
      segment.translatedText = "";
      this.clearSegmentRetryState(job, segment.id);
      job.status = "queued";
      job.currentSegmentIndex = segment.index;
      this.logActivity(
        job,
        `${aiProviderLabel(rescueProvider)} thất bại trong lượt cứu duy nhất. Không retry AI này; chuyển ngay về nhóm cố định bằng ${aiProviderLabel(returnProvider)}.`,
        "warning",
        segment,
      );
    } else {
      const nextSegmentIndex = job.segments.find((candidate) => candidate.status !== "completed")?.index;
      job.currentSegmentIndex = nextSegmentIndex;
      this.logActivity(
        job,
        `${aiProviderLabel(rescueProvider)} đã cứu thành công đoạn ${segment.index + 1}. Đoạn kế tiếp trở về nhóm cố định bằng ${aiProviderLabel(returnProvider)}.`,
        "success",
        segment,
      );
      if (nextSegmentIndex === undefined) {
        job.updatedAt = nowIso();
        await this.checkpoint(job);
        return false;
      }
      job.status = "queued";
    }
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status, aiProvider: job.aiProvider });
    return true;
  }

  private clearSegmentRetryState(job: PersistedTranslationJob, segmentId: string): void {
    delete job.localizedHanRepairAttempts[segmentId];
    delete job.freshChatRecoveryAttempts[segmentId];
    delete job.freshChatRecoveryAttemptLimits[segmentId];
    delete job.shortTranslationRecoveryAttempts[segmentId];
    delete job.browserRestartRecoveryAttempts[segmentId];
    delete job.pageReloadRecoveryAttempts[segmentId];
    this.clearSafetyRefusalRecovery(job, segmentId);
  }

  /**
   * Runs only after the active provider has exhausted its complete existing
   * retry ladder. The same durable segment is then handed to the other AI;
   * completed segments are never replayed.
   */
  private async tryQueueProviderFailover(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal?: AbortSignal,
  ): Promise<boolean> {
    // Legacy/test adapters without a provider router cannot perform a real
    // hand-off; retain the original terminal behavior in that environment.
    if (job.executionMode === "api") return false;
    if (!this.dependencies.chatGpt.selectProvider) return false;
    if (
      (signal && this.shouldStop(job, signal)) ||
      this.pauseRequests.has(job.id) ||
      jobHasStatus(job, "paused") ||
      jobHasStatus(job, "cancelled")
    ) {
      return false;
    }

    const state = normalizedProviderFailover(job.providerFailover, job.aiProvider);
    job.providerFailover = state;
    const failedProvider = job.aiProvider;
    const failure = segment.error ?? "không rõ lỗi";
    const allowedProviders = normalizeAllowedAiProviders(job.allowedAiProviders, failedProvider);
    job.allowedAiProviders = allowedProviders;
    if (!allowedProviders.includes(failedProvider)) return false;
    const attemptedProviders = state.activeSegmentId === segment.id
      ? [...(state.attemptedProviders ?? [])]
      : [];
    if (!attemptedProviders.includes(failedProvider)) attemptedProviders.push(failedProvider);
    const preferredTargets: Record<AiProvider, AiProvider[]> = {
      chatgpt: ["qwen", "deepseek", "kimi", "gemini"],
      qwen: ["deepseek", "kimi", "gemini", "chatgpt"],
      deepseek: ["kimi", "gemini", "chatgpt", "qwen"],
      kimi: ["gemini", "chatgpt", "qwen", "deepseek"],
      gemini: ["chatgpt", "qwen", "deepseek", "kimi"],
    };
    const availableTargets = preferredTargets[failedProvider].filter(
      (provider) => allowedProviders.includes(provider) && !attemptedProviders.includes(provider),
    );
    if (!availableTargets.length) {
      this.logActivity(
        job,
        `Đã dùng hết các AI được chọn cho đoạn ${segment.index + 1}: ${allowedProviders.map(aiProviderLabel).join(", ")}.`,
        "error",
        segment,
      );
      return false;
    }
    const target = availableTargets[0]!;
    let nextMode: ProviderFailoverMode | undefined;
    let message = "";

    if (failedProvider === "chatgpt" && target === "kimi") {
      if (state.chatgptRescueCycles < MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES) {
        nextMode = "kimi-rescue";
        message = `ChatGPT đã dùng hết retry cho đoạn ${segment.index + 1} (${failure}). Chuyển sang Kimi AI cứu đoạn lỗi, lượt chuyển ${state.chatgptRescueCycles + 1}/${MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES}.`;
      } else {
        nextMode = "kimi-primary";
        message = `ChatGPT tiếp tục lỗi sau ${MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES} lượt đã được Kimi AI cứu. Chuyển AI chính của tiến trình sang Kimi AI từ đoạn ${segment.index + 1}.`;
      }
    } else if (failedProvider === "deepseek" && target === "chatgpt") {
      nextMode = "chatgpt-deepseek-rescue";
      message = `DeepSeek AI đã dùng hết retry cho đoạn ${segment.index + 1} (${failure}). Chuyển sang ChatGPT cứu đoạn này lần cuối; chỉ chốt lỗi nếu ChatGPT cũng thất bại.`;
    } else if (failedProvider === "kimi" && target === "chatgpt") {
      nextMode = "chatgpt-final-rescue";
      message = `Kimi AI đã dùng hết retry cho đoạn ${segment.index + 1} (${failure}). Chuyển sang ChatGPT cứu đoạn này lần cuối; chỉ chốt lỗi nếu ChatGPT cũng thất bại.`;
    } else {
      nextMode = PRIMARY_FAILOVER_MODES[target];
      message = `${aiProviderLabel(failedProvider)} đã dùng hết retry cho đoạn ${segment.index + 1} (${failure}). Chuyển sang ${aiProviderLabel(target)} trong nhóm AI đã chọn.`;
    }

    state.mode = nextMode;
    state.activeSegmentId = segment.id;
    state.attemptedProviders = attemptedProviders;
    job.aiProvider = target;
    segment.attempts = 0;
    segment.status = "queued";
    segment.error = undefined;
    this.clearSegmentRetryState(job, segment.id);
    job.status = "queued";
    job.error = undefined;
    job.currentSegmentIndex = segment.index;
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationRecoveryPending = job.segments.some(
      (candidate) => candidate.status === "completed" && Boolean(candidate.translatedText.trim()),
    );
    this.logActivity(job, message, "warning", segment);
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status, aiProvider: job.aiProvider });
    this.emit(job.id, "segment-retry", {
      segment: publicSegment(segment),
      kind: "provider-failover",
      fromProvider: failedProvider,
      toProvider: target,
      mode: nextMode,
      chatgptRescueCycles: state.chatgptRescueCycles,
    });
    return true;
  }

  private async failOrSwitchProvider(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<false> {
    if (await this.tryQueueProviderFailover(job, segment, signal)) return false;
    const quotaNotice = this.quotaNotices.get(segment.id);
    if (quotaNotice) return this.pauseForExhaustedQuota(job, segment, quotaNotice);
    return this.failSegment(job, segment, signal);
  }

  /**
   * No other AI is allowed to answer this job, and the current one is out of
   * quota. A paused checkpoint keeps every finished segment and lets the user
   * continue with one click once the provider allows the model again, which is
   * far more useful than a terminal failure.
   */
  private async pauseForExhaustedQuota(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    notice: string,
  ): Promise<false> {
    this.quotaNotices.delete(segment.id);
    segment.status = "queued";
    segment.attempts = 0;
    delete segment.error;
    job.status = "paused";
    job.error = notice;
    job.currentSegmentIndex = segment.index;
    this.logActivity(job, `${notice} Tiến trình đã tạm dừng và sẽ chạy lại đoạn ${segment.index + 1} khi bạn bấm Tiếp tục.`, "warning", segment);
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status, error: notice });
    return false;
  }

  /** After a rescue succeeds, return to the configured long-running AI. */
  private async queueReturnAfterProviderRescue(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<boolean> {
    const state = normalizedProviderFailover(job.providerFailover, job.aiProvider);
    job.providerFailover = state;
    if (state.activeSegmentId !== segment.id || this.shouldStop(job, signal)) return false;

    let target: AiProvider | undefined;
    let message = "";
    if (state.mode === "kimi-rescue" && job.aiProvider === "kimi") {
      state.chatgptRescueCycles = Math.min(
        MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES,
        state.chatgptRescueCycles + 1,
      );
      state.mode = "primary-chatgpt";
      target = "chatgpt";
      message = `Kimi AI đã sửa thành công đoạn ${segment.index + 1}. Chuyển lại ChatGPT để dịch đoạn kế tiếp (${state.chatgptRescueCycles}/${MAX_CHATGPT_TO_KIMI_RESCUE_CYCLES} lượt cứu đã dùng).`;
    } else if (state.mode === "chatgpt-final-rescue" && job.aiProvider === "chatgpt") {
      state.mode = "kimi-primary";
      target = "kimi";
      message = `ChatGPT đã cứu thành công đoạn ${segment.index + 1}. Chuyển lại Kimi AI làm AI chính cho đoạn kế tiếp.`;
    } else if (state.mode === "chatgpt-deepseek-rescue" && job.aiProvider === "chatgpt") {
      state.mode = "deepseek-primary";
      target = "deepseek";
      message = `ChatGPT đã cứu thành công đoạn ${segment.index + 1}. Chuyển lại DeepSeek AI làm AI chính cho đoạn kế tiếp.`;
    }
    if (!target) return false;

    delete state.activeSegmentId;
    delete state.attemptedProviders;
    job.aiProvider = target;
    job.error = undefined;
    const nextSegmentIndex = job.segments.find(
      (candidate) => candidate.status !== "completed",
    )?.index;
    job.currentSegmentIndex = nextSegmentIndex;
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.conversationRecoveryPending = true;
    this.logActivity(job, message, "success", segment);
    // There is no next segment to dispatch. Keep this run alive so its normal
    // terminal block can mark the job completed; only record which provider
    // would be used if the checkpoint later gained more work.
    if (nextSegmentIndex === undefined) {
      job.updatedAt = nowIso();
      await this.checkpoint(job);
      return false;
    }
    job.status = "queued";
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    this.emit(job.id, "job-status", { status: job.status, aiProvider: job.aiProvider });
    return true;
  }

  private async failSegment(
    job: PersistedTranslationJob,
    segment: TranslationSegment,
    signal: AbortSignal,
  ): Promise<false> {
    if (
      this.shouldStop(job, signal) ||
      this.pauseRequests.has(job.id) ||
      jobHasStatus(job, "paused")
    ) {
      return false;
    }
    segment.status = "failed";
    delete job.localizedHanRepairAttempts[segment.id];
    job.status = "failed";
    job.error = `Đoạn ${segment.index + 1} lỗi sau ${segment.attempts} lần thử: ${segment.error ?? "không rõ lỗi"}`;
    this.logActivity(job, job.error, "error", segment);
    job.updatedAt = nowIso();
    await this.checkpoint(job);
    if (this.shouldStop(job, signal)) return false;
    this.emit(job.id, "segment-failed", {
      segment: publicSegment(segment),
      error: job.error,
    });
    this.emit(job.id, "job-failed", { error: job.error, job: this.publicJob(job) });
    return false;
  }

  private async waitBeforeRetry(attempts: number, signal: AbortSignal, error?: unknown): Promise<void> {
    const delayMs = rateLimitBackoffMsForError(error, attempts)
      ?? Math.min(3_000, 500 * 2 ** (attempts - 1));
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timeout);
        reject(signal.reason ?? new DOMException("Đã hủy tác vụ.", "AbortError"));
      };
      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async waitBeforeLocalizedHanRetry(signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timeout);
        reject(signal.reason ?? new DOMException("Đã hủy tác vụ.", "AbortError"));
      };
      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, 250);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private withPendingRecoveryContext(
    job: PersistedTranslationJob,
    prompt: string,
  ): string {
    if (!job.conversationRecoveryPending) return prompt;
    const context = this.buildRecoveryContext(job);
    return context ? `${context}\n\n---\n${prompt}` : prompt;
  }

  private consumeRecoveryContext(job: PersistedTranslationJob): void {
    if (job.conversationRecoveryPending) job.conversationRecoveryPending = false;
  }

  private hasSafetyRefusalRecovery(job: PersistedTranslationJob, segmentId: string): boolean {
    return Boolean(job.safetyRefusalContextPending[segmentId]) ||
      (job.safetyRefusalPromptAttempts[segmentId] ?? 0) > 0 ||
      (job.safetyRefusalFreshChatAttempts[segmentId] ?? 0) > 0;
  }

  private withSafetyRefusalContext(
    job: PersistedTranslationJob,
    segmentId: string,
    prompt: string,
  ): string {
    if (!job.safetyRefusalContextPending[segmentId]) return prompt;
    return `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${prompt}`;
  }

  private consumeSafetyRefusalContext(job: PersistedTranslationJob, segmentId: string): void {
    delete job.safetyRefusalContextPending[segmentId];
  }

  private clearSafetyRefusalRecovery(job: PersistedTranslationJob, segmentId: string): void {
    delete job.safetyRefusalPromptAttempts[segmentId];
    delete job.safetyRefusalFreshChatAttempts[segmentId];
    delete job.safetyRefusalContextPending[segmentId];
  }

  private async readMemoryFromDisk(directory: string): Promise<StoryMemory | undefined> {
    try {
      const memoryPath = path.join(directory, ".tool-dich-truyen-memory.json");
      const content = await readFile(memoryPath, "utf-8");
      return JSON.parse(content) as StoryMemory;
    } catch {
      return undefined;
    }
  }

  private async saveJobMemory(job: PersistedTranslationJob): Promise<void> {
    const directory = job.autoExport?.directory;
    if (directory && job.memory) {
      try {
        const memoryPath = path.join(directory, ".tool-dich-truyen-memory.json");
        await writeFile(memoryPath, JSON.stringify(job.memory, null, 2), "utf-8");
      } catch {}
    }
  }

  private ensureStoryMemoryEntities(job: PersistedTranslationJob): void {
    // Không tự động quét thô bằng Regex nữa.
    // Toàn bộ việc phát hiện nhân vật đã được chuyển sang ChatGPT qua thẻ <THUC_THE_MOI>.
    job.memory ??= createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode });
  }

  private async ensureAiStoryDigest(
    job: PersistedTranslationJob,
    signal: AbortSignal,
  ): Promise<void> {
    if (process.env.SKIP_DIGEST_IN_TEST === "true") return;
    // Nếu job đã thử trinh sát hoặc đã có thực thể trong memory thì bỏ qua
    if (job.storyDigestAttempted || (job.memory?.entities && job.memory.entities.length > 0)) {
      return;
    }

    job.storyDigestAttempted = true;

    const chapters: Array<{ index: number; sourceText: string }> = (job.segments ?? []).map((seg) => ({
      index: seg.index,
      sourceText: seg.sourceText,
    }));
    if (chapters.length === 0 && job.sourceText) {
      chapters.push({ index: 0, sourceText: job.sourceText });
    }
    if (chapters.length === 0) return;

    this.logActivity(
      job,
      "Giai đoạn 1: Bắt đầu quét trinh sát dàn nhân vật cốt lõi và địa danh toàn bộ tác phẩm...",
      "info",
    );

    // 1. Quét nhân vật thô (đã lọc sạch triệt để đồ vật và danh từ chung qua bộ lọc nâng cấp)
    const scannedChars = scanBookForEntities(chapters, {
      minOccurrences: 3,
      maxCandidates: 45,
    });
    // 2. Quét địa danh thô
    const scannedLocs = scanBookForLocations(chapters, {
      minOccurrences: 2,
      maxCandidates: 25,
    });

    if (scannedChars.length === 0 && scannedLocs.length === 0) {
      this.logActivity(
        job,
        "Không phát hiện thực thể cốt lõi nổi bật; chuyển sang Giai đoạn 2 để AI tự động bổ sung trong lúc dịch.",
        "info",
      );
      job.updatedAt = nowIso();
      await this.checkpoint(job);
      return;
    }

    // Thu thập ngữ cảnh xuất hiện đầu tiên, câu thoại và câu bằng chứng thân tộc
    const charProfiles = harvestCharacterContext(chapters, scannedChars, {
      maxKinship: 3,
      maxDialogues: 3,
    });
    const locProfiles = harvestLocationContext(chapters, scannedLocs);

    // Chia thành 2-3 cụm nhỏ (mỗi cụm tối đa 18 nhân vật) để suy luận sâu mà không bị quá tải
    const clusters = createCharacterClusters(charProfiles, 18);
    const totalClusters = Math.min(Math.max(clusters.length, 1), 3);

    const activeMode = resolveExecutionModeForProvider(job.executionMode, job.aiProvider);
    const isChatGptWebReasoning =
      (job.aiProvider === "chatgpt" || job.aiProvider === "qwen") && activeMode !== "api";
    const providerLabel = activeMode === "api"
      ? (job.aiProvider ? job.aiProvider.toUpperCase() + " API" : "Gemini API")
      : (job.aiProvider ? job.aiProvider.toUpperCase() : "AI");

    this.logActivity(
      job,
      `Đã lọc được ${charProfiles.length} nhân vật cốt lõi và ${locProfiles.length} địa danh bối cảnh sạch. Bắt đầu gửi ${totalClusters} mẻ phân tích sâu lên ${providerLabel}${isChatGptWebReasoning ? " (chế độ suy luận)" : ""}...`,
      "info",
    );

    job.memory ??= createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode });

    const bookTitle = job.autoExport?.directory
      ? path.basename(job.autoExport.directory)
      : "Tiểu thuyết";

    for (let cIdx = 0; cIdx < totalClusters; cIdx++) {
      if (this.shouldStop(job, signal)) return;
      const currentCluster = clusters[cIdx] ?? [];
      const clusterLocations = cIdx === 0 ? locProfiles.slice(0, 15) : cIdx === 1 ? locProfiles.slice(15, 30) : [];

      if (currentCluster.length === 0 && clusterLocations.length === 0) continue;

      const prompt = compileStoryDigestPrompt(currentCluster, {
        bookTitle,
        genre: job.promptMode,
        clusterIndex: cIdx + 1,
        totalClusters,
        locations: clusterLocations,
      });

      this.logActivity(
        job,
        `Đang phân tích sâu mẻ ${cIdx + 1}/${totalClusters} (${currentCluster.length} nhân vật, ${clusterLocations.length} địa danh)...`,
        "info",
      );

      try {
        const digestResponse = await this.getAiAdapter(job).sendAndWait(prompt, {
          timeoutMs: 300_000, // 5 phút thoải mái cho reasoning mode
          signal,
          reasoning: isChatGptWebReasoning ? true : false,
        });

        if (this.shouldStop(job, signal)) return;

        const parsed = parseStoryDigestResponse(digestResponse);
        if (parsed.characters.length > 0 || parsed.locations.length > 0) {
          const existingChinese = new Set((job.memory.entities ?? []).map((e) => e.chinese));
          const hasHan = (text?: string) => Boolean(text && /[\u4e00-\u9fa5]/u.test(text));
          let newChars = 0;
          let newLocs = 0;

          const faultyCharacters: typeof parsed.characters = [];
          const faultyLocations: typeof parsed.locations = [];

          for (const ch of parsed.characters) {
            if (isNonEntityOrCommonWord(ch.chinese, ch.vietnamese, ch.role, ch.notes)) {
              continue;
            }
            if (hasHan(ch.vietnamese)) {
              faultyCharacters.push(ch);
              continue;
            }
            if (!existingChinese.has(ch.chinese)) {
              job.memory.entities.push(ch);
              existingChinese.add(ch.chinese);
              newChars++;
            }
          }
          for (const loc of parsed.locations) {
            if (isNonEntityOrCommonWord(loc.chinese, loc.vietnamese, undefined, loc.notes)) {
              continue;
            }
            if (hasHan(loc.vietnamese)) {
              faultyLocations.push(loc);
              continue;
            }
            if (!existingChinese.has(loc.chinese)) {
              job.memory.entities.push(loc);
              existingChinese.add(loc.chinese);
              newLocs++;
            }
          }

          // Xử lý gửi lại cho AI dịch nếu có tên còn sót chữ Hán (không tự sửa, báo lỗi và yêu cầu AI dịch lại)
          const allFaulty = [...faultyCharacters, ...faultyLocations];
          if (allFaulty.length > 0) {
            const sampleFaulty = allFaulty[0]!;
            this.logActivity(
              job,
              `Phát hiện ${allFaulty.length} tên còn sót chữ Hán trong trường tiếng Việt (ví dụ: ${sampleFaulty.chinese} -> "${sampleFaulty.vietnamese}"). Từ chối nạp vào bộ nhớ, đang gửi lại cho AI dịch lại chuẩn xác...`,
              "warning",
            );

            let remainingFaulty = [...allFaulty];
            const maxNameRetries = 2;
            for (let rAttempt = 1; rAttempt <= maxNameRetries && remainingFaulty.length > 0; rAttempt++) {
              if (this.shouldStop(job, signal)) return;
              const retryPrompt = `Các tên sau đây bị lỗi do phản hồi trước còn sót chữ Hán trong trường tiếng Việt:\n` +
                remainingFaulty.map((f) => `- Tên tiếng Trung: ${f.chinese} (Phản hồi cũ: "${f.vietnamese}" - LỖI: còn sót chữ Hán)`).join('\n') +
                `\n\nYÊU CẦU BẮT BUỘC:\n` +
                `- Dịch lại chính xác 100% sang tiếng Việt tự nhiên thuần túy, tuyệt đối KHÔNG ĐỂ SÓT bất kỳ chữ Hán nào trong trường vietnamese.\n` +
                `- Trả về duy nhất 1 khối JSON hợp lệ theo định dạng sau (không giải thích thêm):\n` +
                `\`\`\`json\n` +
                `{\n` +
                `  "characters": [\n` +
                remainingFaulty.map((f) => `    {"chinese": "${f.chinese}", "vietnamese": "tên tiếng Việt thuần túy", "gender": "${(f as any).gender || 'unknown'}", "role": "${f.role || ''}"}`).join(',\n') +
                `\n  ]\n` +
                `}\n` +
                `\`\`\``;

              try {
                const retryResponse = await this.getAiAdapter(job).sendAndWait(retryPrompt, {
                  timeoutMs: 120_000,
                  signal,
                  reasoning: isChatGptWebReasoning ? true : false,
                });
                if (this.shouldStop(job, signal)) return;

                const retryParsed = parseStoryDigestResponse(retryResponse);
                const stillFaulty: typeof allFaulty = [];
                for (const rf of retryParsed.characters) {
                  if (hasHan(rf.vietnamese) || !rf.vietnamese) {
                    stillFaulty.push(rf);
                  } else if (!isNonEntityOrCommonWord(rf.chinese, rf.vietnamese, rf.role, rf.notes) && !existingChinese.has(rf.chinese)) {
                    job.memory.entities.push(rf);
                    existingChinese.add(rf.chinese);
                    newChars++;
                  }
                }
                remainingFaulty = stillFaulty;
                if (remainingFaulty.length === 0) {
                  this.logActivity(
                    job,
                    `AI đã dịch lại sạch chữ Hán thành công cho các tên bị lỗi trước đó.`,
                    "info",
                  );
                  break;
                }
              } catch (rErr: unknown) {
                if (this.shouldStop(job, signal)) return;
                const rMsg = rErr instanceof Error ? rErr.message : String(rErr);
                this.logActivity(
                  job,
                  `Lần gửi lại dịch tên ${rAttempt}/${maxNameRetries} không thành công: ${rMsg}`,
                  "warning",
                );
              }
            }

            if (remainingFaulty.length > 0) {
              this.logActivity(
                job,
                `Bỏ qua ${remainingFaulty.length} tên vẫn còn dính chữ Hán sau khi gửi lại dịch (tuyệt đối không nạp vào bộ nhớ để tránh lỗi bản dịch).`,
                "warning",
              );
            }
          }
          if (parsed.relationships.length > 0) {
            job.memory.relations = [
              ...(job.memory.relations ?? []),
              ...parsed.relationships,
            ];
          }
          await this.saveJobMemory(job);
          this.emit(job.id, "story-memory-updated", { memory: job.memory });
          this.logActivity(
            job,
            `Hoàn tất mẻ ${cIdx + 1}/${totalClusters}: Đã nạp ${newChars} nhân vật và ${newLocs} địa danh chuẩn xác vào Trí nhớ.`,
            "info",
          );
        }
      } catch (err: unknown) {
        if (this.shouldStop(job, signal)) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.logActivity(
          job,
          `Mẻ trinh sát ${cIdx + 1}/${totalClusters} gặp sự cố (${msg}); tiếp tục tiến trình và để Giai đoạn 2 tự động bổ sung trong lúc dịch.`,
          "warning",
        );
      }
    }

    job.updatedAt = nowIso();
    await this.checkpoint(job);
  }

  private async autoSyncStoryMemoryFromSegments(
    job: PersistedTranslationJob,
    options?: { silent?: boolean },
  ): Promise<boolean> {
    const completedSegments = job.segments.filter(
      (s) => s.status === "completed" && Boolean(s.translatedText?.trim()),
    );
    if (completedSegments.length === 0) return false;

    job.memory ??= createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode });
    const prevCount = job.memory.entities?.length ?? 0;
    let changed = false;

    for (const segment of completedSegments) {
      const extracted = autoExtractStoryMemory(segment.sourceText, segment.translatedText, {
        genre: job.promptMode,
        existingEntities: job.memory?.entities,
      });
      // Toàn quyền tạo nhân vật & địa danh thuộc về ChatGPT qua thẻ <THUC_THE_MOI>.
      // Loại bỏ mọi thực thể nhân vật/địa danh do Regex cục bộ tự ý mò mẫm từ proper nouns để triệt tiêu thực thể rác.
      const safeExtracted = {
        ...extracted,
        entities: (extracted.entities || []).filter(
          (e) => e.category !== "character" && e.category !== "location",
        ),
      };
      if (
        safeExtracted.entities.length > 0 ||
        safeExtracted.relations.length > 0 ||
        safeExtracted.recentDialogues.length > 0
      ) {
        job.memory = mergeStoryMemory(job.memory, safeExtracted);
        changed = true;
      }
    }

    const newCount = job.memory.entities?.length ?? 0;
    if (changed) {
      await this.saveJobMemory(job);
      this.emit(job.id, "story-memory-updated", { memory: job.memory });
      if (!options?.silent && newCount > prevCount) {
        this.logActivity(
          job,
          `Trí nhớ truyện: Đã tự động rà quét và đồng bộ ${newCount} thực thể từ các đoạn đã dịch.`,
          "info",
        );
      }
    }
    return changed;
  }

  public async getStoryMemory(options?: { directory?: string; jobId?: string }): Promise<StoryMemory> {
    if (options?.jobId) {
      const job = this.jobs.get(options.jobId);
      if (job) {
        if (!job.memory?.entities?.length && job.segments.some((s) => s.status === "completed")) {
          await this.autoSyncStoryMemoryFromSegments(job, { silent: true });
        }
        if (job.memory) {
          job.memory = sanitizeStoryMemory(job.memory);
          return job.memory;
        }
      }
    }
    if (options?.directory) {
      const fromDisk = await this.readMemoryFromDisk(options.directory);
      if (fromDisk) return sanitizeStoryMemory(fromDisk);
    }
    if (this.activeDraftMemory) {
      return sanitizeStoryMemory(this.activeDraftMemory);
    }
    return createEmptyStoryMemory();
  }

  public async saveStoryMemory(options: {
    directory?: string;
    jobId?: string;
    memory: StoryMemory;
  }): Promise<StoryMemory> {
    const { directory, jobId, memory } = options;
    const sanitized = sanitizeStoryMemory(memory);
    this.activeDraftMemory = sanitized;
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (job) {
        job.memory = sanitized;
        job.updatedAt = nowIso();
        await this.checkpoint(job);
        this.emit(job.id, "activity-log", {
          entry: {
            at: nowIso(),
            tone: "info",
            message: "Đã cập nhật trí nhớ truyện và quy ước xưng hô.",
          },
        });
      }
    }
    if (directory) {
      try {
        const memoryPath = path.join(directory, ".tool-dich-truyen-memory.json");
        await writeFile(memoryPath, JSON.stringify(sanitized, null, 2), "utf-8");
      } catch {}
    }
    return sanitized;
  }

  public async clearStoryMemory(options?: { directory?: string; jobId?: string }): Promise<void> {
    const { directory, jobId } = options ?? {};
    this.activeDraftMemory = undefined;
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (job) {
        job.memory = createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode });
        job.updatedAt = nowIso();
        await this.checkpoint(job).catch(() => undefined);
        this.emit(job.id, "story-memory-updated", { memory: job.memory });
      }
    }
    if (directory) {
      try {
        const memoryPath = path.join(directory, ".tool-dich-truyen-memory.json");
        await unlink(memoryPath).catch(() => undefined);
      } catch {}
    }
  }

  private buildRecoveryContext(job: PersistedTranslationJob): string {
    const latestCompleted = [...job.segments]
      .filter((segment) => segment.status === "completed" && segment.translatedText.trim())
      .sort((left, right) => left.index - right.index)
      .at(-1);
    const previous = latestCompleted?.translatedText.trim() ?? "";
    if (!previous) return "";

    // Keep at most 3k characters. The most recent tail is enough to recover
    // names, pronouns and current tone without replaying the whole book.
    const tailLength = Math.min(3_000, previous.length);
    let tail = previous.slice(-tailLength).trimStart();
    if (tail.length < previous.length) {
      const cleanBoundary = tail.search(/(?<=[.!?。！？])\s+|\n/u);
      if (cleanBoundary >= 0 && cleanBoundary < 200) {
        tail = tail.slice(cleanBoundary).trimStart();
      }
    }
    if (!tail) return "";

    return `NGỮ CẢNH KHÔI PHỤC CHO CHAT MỚI (KHÔNG DỊCH LẠI):\n- Dùng phần đuôi dưới đây chỉ để giữ nhất quán tên riêng, cách xưng hô, thuật ngữ và giọng văn.\n- Không lặp lại phần ngữ cảnh này trong câu trả lời.\n<DUOI_BAN_DICH_TRUOC segment="${latestCompleted?.id ?? "unknown"}">\n${tail}\n</DUOI_BAN_DICH_TRUOC>`;
  }

  private async requireJob(id: string): Promise<PersistedTranslationJob> {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/u.test(id)) {
      throw new TypeError("Mã tác vụ không hợp lệ.");
    }
    let job = this.jobs.get(id);
    if (!job) {
      job = (await this.dependencies.persistence.loadJob<PersistedTranslationJob>(id)) ?? undefined;
      if (job) {
        job.localizedHanRepairAttempts ??= {};
        job.freshChatRecoveryAttempts ??= {};
        job.freshChatRecoveryAttemptLimits ??= {};
        job.shortTranslationRecoveryAttempts ??= {};
        job.browserRestartRecoveryAttempts ??= {};
        job.pageReloadRecoveryAttempts ??= {};
        job.safetyRefusalPromptAttempts ??= {};
        job.safetyRefusalFreshChatAttempts ??= {};
        job.safetyRefusalContextPending ??= {};
        job.aiProvider = normalizeAiProvider(job.aiProvider);
        job.allowedAiProviders = normalizeAllowedAiProviders(job.allowedAiProviders, job.aiProvider);
        if (job.manualProviderRescue) {
          const provider = normalizeAiProvider(job.manualProviderRescue.provider);
          const returnProvider = normalizeAiProvider(job.manualProviderRescue.returnProvider);
          if (
            !job.allowedAiProviders.includes(provider) &&
            job.allowedAiProviders.includes(returnProvider) &&
            typeof job.manualProviderRescue.segmentId === "string"
          ) {
            job.manualProviderRescue = { provider, returnProvider, segmentId: job.manualProviderRescue.segmentId };
          } else {
            delete job.manualProviderRescue;
          }
        }
        job.providerFailover = normalizedProviderFailover(job.providerFailover, job.aiProvider);
        job.activityLog ??= [];
        job.memory ??= createEmptyStoryMemory({ storyId: job.id, genre: job.promptMode });
        if (job.autoExport?.directory && (!job.memory.entities || job.memory.entities.length === 0)) {
          const fromDisk = await this.readMemoryFromDisk(job.autoExport.directory);
          if (fromDisk) job.memory = mergeStoryMemory(job.memory, fromDisk);
        }
        await this.autoSyncStoryMemoryFromSegments(job, { silent: true });
        upgradeLegacyWebTimeout(job);
        job.conversationInitialized = false;
        job.conversationHasBasePrompt = false;
        job.conversationRecoveryPending = job.segments.some(
          (segment) => segment.status === "completed" && Boolean(segment.translatedText.trim()),
        );
        if (job.status === "running" || job.status === "queued") job.status = "paused";
        this.jobs.set(id, job);
      }
    }
    if (!job) throw new Error("Không tìm thấy tác vụ dịch.");
    return job;
  }

  private assertNoOtherActiveJob(exceptId?: string): void {
    const conflict = [...this.jobs.values()].find(
      (job) => job.id !== exceptId && ["queued", "running", "paused"].includes(job.status),
    );
    if (conflict) throw new Error("Hãy hoàn tất hoặc hủy tác vụ dịch hiện tại trước.");
  }

  /**
   * `launch()` records a job-level failure when ChatGPT readiness or creating
   * a conversation fails.  In that case no individual segment has failed and
   * the next durable segment is still queued, so retrying a fabricated
   * "failed segment" would be both impossible and misleading.  Keep the
   * ordinary per-segment retry path for any real failed/cancelled segment.
   */
  private canResumeLifecycleFailure(job: PersistedTranslationJob): boolean {
    return (
      job.segments.some((segment) =>
        segment.status === "queued" || segment.status === "sending" || segment.status === "streaming",
      ) &&
      !job.segments.some(
        (segment) => segment.status === "failed" || segment.status === "cancelled",
      )
    );
  }

  private rebuildTranslation(job: PersistedTranslationJob): void {
    job.translatedText = job.segments
      .filter((segment) => segment.status === "completed" && segment.translatedText)
      .map((segment) => segment.translatedText.trim())
      .join("\n\n");
  }

  private shouldStop(job: PersistedTranslationJob, signal: AbortSignal): boolean {
    return signal.aborted || this.cancelRequests.has(job.id) || jobHasStatus(job, "cancelled");
  }

  private async checkpoint(job: PersistedTranslationJob): Promise<void> {
    job.updatedAt = nowIso();
    await this.dependencies.persistence.saveJob(job);
  }

  private logActivity(
    job: PersistedTranslationJob,
    message: string,
    tone: TranslationActivityTone = "info",
    segment?: Pick<TranslationSegment, "id" | "index">,
  ): void {
    job.activityLog ??= [];
    const entry: TranslationActivityEntry = {
      at: nowIso(),
      tone,
      message,
      ...(segment ? { segmentId: segment.id, segmentIndex: segment.index } : {}),
    };
    job.activityLog.push(entry);
    if (job.activityLog.length > MAX_ACTIVITY_LOG_ENTRIES) {
      job.activityLog.splice(0, job.activityLog.length - MAX_ACTIVITY_LOG_ENTRIES);
    }
    this.emit(job.id, "activity-log", { entry });
  }

  private emit(jobId: string, type: TranslationEvent["type"], payload?: unknown): void {
    this.emitter.emit("event", { jobId, type, timestamp: Date.now(), payload } satisfies TranslationEvent);
  }

  private publicJob(job: PersistedTranslationJob): TranslationJob {
    return {
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      status: job.status,
      aiProvider: job.aiProvider,
      ...(job.executionMode ? { executionMode: job.executionMode } : {}),
      allowedAiProviders: [...normalizeAllowedAiProviders(job.allowedAiProviders, job.aiProvider)],
      ...(job.manualProviderRescue ? { manualRescueProvider: job.manualProviderRescue.provider } : {}),
      promptMode: job.promptMode,
      ...(job.customPrompt ? { customPrompt: job.customPrompt } : {}),
      resolvedPrompt: job.resolvedPrompt,
      sourceText: job.sourceText,
      translatedText: job.translatedText,
      segments: job.segments.map(publicSegment),
      ...(job.currentSegmentIndex === undefined ? {} : { currentSegmentIndex: job.currentSegmentIndex }),
      ...(job.error ? { error: job.error } : {}),
      ...(job.autoExport ? { autoExport: { ...job.autoExport, sourceChapterNumbers: [...job.autoExport.sourceChapterNumbers] } } : {}),
      ...(job.activityLog?.length ? { activityLog: job.activityLog.map((entry) => ({ ...entry })) } : {}),
    };
  }

  private snapshot(job: PersistedTranslationJob, includeOutput: boolean): TranslationJobSnapshot {
    return {
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      status: job.status,
      aiProvider: job.aiProvider,
      ...(job.executionMode ? { executionMode: job.executionMode } : {}),
      allowedAiProviders: [...normalizeAllowedAiProviders(job.allowedAiProviders, job.aiProvider)],
      ...(job.manualProviderRescue ? { manualRescueProvider: job.manualProviderRescue.provider } : {}),
      totalSegments: job.segments.length,
      completedSegments: job.segments.filter((segment) => segment.status === "completed").length,
      segments: job.segments.map((segment) => ({
        id: segment.id,
        index: segment.index,
        status: segment.status,
        ...(segment.error ? { error: segment.error } : {}),
      })),
      ...(job.currentSegmentIndex === undefined ? {} : { currentSegmentIndex: job.currentSegmentIndex }),
      ...(job.error ? { error: job.error } : {}),
      ...(job.autoExport ? { autoExport: { ...job.autoExport, sourceChapterNumbers: [...job.autoExport.sourceChapterNumbers] } } : {}),
      ...(job.activityLog?.length ? { activityLog: job.activityLog.map((entry) => ({ ...entry })) } : {}),
      // A full job lookup is a recovery operation, not the 1.5-second progress
      // poll. Returning the accumulated completed segments here means a window
      // refresh or a pause never loses the already validated part of a book.
      ...(includeOutput ? { translatedText: job.translatedText, sourceText: job.sourceText } : {}),
    };
  }
}
