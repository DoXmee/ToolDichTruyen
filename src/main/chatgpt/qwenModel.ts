/**
 * Qwen Web (`https://chat.qwen.ai/`) model & speed-mode helpers.
 *
 * Live UI structure verified on signed-in Qwen Web:
 *   Model trigger:  `div.wms-trigger[role="button"][aria-label="Select Model"]`
 *   Model label:    `.wms-trigger__text` (defaults to `Qwen3.7-Plus` on fresh chats)
 *   Primary list:   `div.wms-list[role="listbox"][aria-label="Models"]`
 *   Options:        `div.wms-list__item[role="option"]` (name in `.wms-list__name-text`)
 *   Expanded menu:  `div.wms-more-entry` ("Expand more models")
 *   Speed selector: `div.qwen-thinking-selector` with menu items `Auto`, `Thinking`, `Fast`
 *
 * Selecting `Qwen4-Max` automatically enables `Thinking`. For novel translation:
 *   - Ordinary translation batches use `Fast` (matching throughput & output of Thinking while avoiding tool/thought overhead).
 *   - Hard repair / initial digest turns enable `Thinking`.
 */

export interface QwenModelOption {
  label: string;
  disabled?: boolean;
  select: () => Promise<void>;
}

export interface QwenModelDriver {
  currentLabel: () => Promise<string>;
  openMenu: () => Promise<void>;
  options: () => Promise<QwenModelOption[]>;
  expandMoreModels?: () => Promise<boolean>;
  closeMenu: () => Promise<void>;
}

export interface QwenModelResult {
  switched: boolean;
  label: string;
}

export interface QwenModelSelectionOptions {
  excludedLabels?: Iterable<string>;
  disabledIndices?: ReadonlySet<number>;
}

/** Normalizes Qwen model labels for comparison and exhaustion tracking. */
export function normalizeQwenModelKey(label: string): string {
  return (label ?? "").trim().replace(/\s+/gu, " ").toLowerCase();
}

/** True for Qwen Max flagship series (e.g. `Qwen4-Max`, `Qwen3.8-Max`). */
export function isQwenMaxFlagshipLabel(label: string): boolean {
  return /\bqwen\s*\d+(?:\.\d+)?(?:\.\d+)?[-\s]*max\b/iu.test((label ?? "").trim());
}

/** Numeric comparability key so `Qwen4.5-Max` / `Qwen5-Max` outranks `Qwen4-Max`. */
export function qwenModelVersion(label: string): number {
  const match = /\bqwen\s*(\d+(?:\.\d+)?)/iu.exec((label ?? "").trim());
  if (!match?.[1]) return 0;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Ranks Qwen Web models by capability tier and version:
 * Max (highest, e.g. Qwen4-Max -> Qwen3.8-Max -> Qwen3.7-Max)
 * > Plus (non-Omni, e.g. Qwen3.7-Plus)
 * > Omni-Plus (e.g. Qwen3.5-Omni-Plus)
 * > Flash / other models (e.g. Qwen3.8-Omni-Flash).
 */
export function qwenModelPriorityScore(label: string): number {
  const trimmed = (label ?? "").trim();
  if (!trimmed) return -1;
  const version = qwenModelVersion(trimmed);
  if (isQwenMaxFlagshipLabel(trimmed)) return 4_000_000 + version * 1_000;
  if (/\bqwen\s*\d+(?:\.\d+)?[-\s]*plus\b/iu.test(trimmed) && !/omni/iu.test(trimmed)) {
    return 3_000_000 + version * 1_000;
  }
  if (/omni/iu.test(trimmed) && /plus/iu.test(trimmed)) {
    return 2_000_000 + version * 1_000;
  }
  if (/\bqwen\b/iu.test(trimmed)) return 1_000_000 + version * 1_000;
  return version;
}

/**
 * Picks the highest-ranked Qwen model while skipping disabled or quota-exhausted models.
 */
export function chooseNewestQwenFlagshipModel(
  labels: readonly string[],
  options: QwenModelSelectionOptions = {},
): number | undefined {
  const excluded = new Set(
    Array.from(options.excludedLabels ?? [], (item) => normalizeQwenModelKey(item)).filter(Boolean),
  );
  let bestIndex: number | undefined;
  let bestScore = -1;

  for (let index = 0; index < labels.length; index += 1) {
    if (options.disabledIndices?.has(index)) continue;
    const label = (labels[index] ?? "").trim();
    if (!label || excluded.has(normalizeQwenModelKey(label))) continue;
    const score = qwenModelPriorityScore(label);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }

  return bestIndex;
}

/** Ensures Qwen Web is switched to the best available non-exhausted model before sending. */
export async function ensureNewestQwenFlagshipModel(
  driver: QwenModelDriver,
  options: { excludedLabels?: Iterable<string> } = {},
): Promise<QwenModelResult> {
  const current = (await driver.currentLabel()).trim();
  const excluded = new Set(
    Array.from(options.excludedLabels ?? [], (item) => normalizeQwenModelKey(item)).filter(Boolean),
  );

  const pickFromEntries = (entries: readonly QwenModelOption[]): number | undefined => {
    const disabledIndices = new Set<number>();
    entries.forEach((entry, index) => {
      if (entry.disabled) disabledIndices.add(index);
    });
    return chooseNewestQwenFlagshipModel(
      entries.map((entry) => entry.label),
      { excludedLabels: excluded, disabledIndices },
    );
  };

  for (let openAttempt = 1; openAttempt <= 2; openAttempt += 1) {
    await driver.openMenu();
    try {
      let entries = await driver.options();
      let targetIndex = pickFromEntries(entries);

      if ((targetIndex === undefined || !isQwenMaxFlagshipLabel(entries[targetIndex]?.label ?? "")) && driver.expandMoreModels) {
        const expanded = await driver.expandMoreModels().catch(() => false);
        if (expanded) {
          entries = await driver.options();
          targetIndex = pickFromEntries(entries);
        }
      }

      if (targetIndex === undefined) {
        if (entries.length === 0 && openAttempt < 2) {
          continue;
        }
        if (entries.length > 0) {
          const allDisabledOnly = entries.length === 1 && entries[0]?.disabled;
          if (allDisabledOnly) {
            throw new Error(`Model ${entries[0]!.label} của Qwen AI hiện đang tạm khóa hoặc hết hạn mức.`);
          }
          throw new QwenQuotaExceededError(
            "Tất cả các model của Qwen AI (bao gồm bản dự phòng miễn phí) đều đang tạm khóa hoặc đã hết hạn mức hôm nay.",
          );
        }
        if (isQwenMaxFlagshipLabel(current) && !excluded.has(normalizeQwenModelKey(current))) {
          return { switched: false, label: current };
        }
        throw new Error(
          current
            ? `Không tìm thấy model khả dụng trong danh sách Qwen AI (đang thấy "${current}").`
            : "Không tìm thấy danh sách chọn model của Qwen AI.",
        );
      }

      const chosen = entries[targetIndex]!;
      const chosenKey = normalizeQwenModelKey(chosen.label);
      const currentKey = normalizeQwenModelKey(current);
      const currentInvalid = !current || excluded.has(currentKey) || qwenModelPriorityScore(chosen.label) > qwenModelPriorityScore(current);

      if (chosenKey !== currentKey || currentInvalid) {
        if (chosenKey !== currentKey) {
          await chosen.select();
          return { switched: true, label: chosen.label };
        }
      }
      return { switched: false, label: chosen.label };
    } finally {
      await driver.closeMenu();
    }
  }

  throw new Error("Không thể mở danh sách chọn model của Qwen AI.");
}

/** Extracts the specific Qwen model name mentioned inside a quota notice, if present. */
export function extractQwenLimitedModelName(text: string): string | undefined {
  const match = /\b(qwen\s*\d+(?:\.\d+)?(?:[-\s]*(?:omni[-\s]*(?:plus|flash)|max|plus|turbo|flash))?)\b/iu.exec(
    text ?? "",
  );
  return match?.[1]?.trim().replace(/\s+/gu, " ");
}

export class QwenQuotaExceededError extends Error {
  public readonly notice: string;
  public readonly limitedModel?: string;

  public constructor(notice: string, options?: ErrorOptions & { limitedModel?: string }) {
    super(notice, options);
    this.name = "QwenQuotaExceededError";
    this.notice = notice;
    this.limitedModel = options?.limitedModel;
  }
}

export class QwenModelExhaustedFallbackError extends Error {
  public readonly limitedModel: string;
  public readonly notice: string;

  public constructor(limitedModel: string, notice: string, options?: ErrorOptions) {
    super(`Model ${limitedModel} của Qwen AI đã hết hạn mức: ${notice}`, options);
    this.name = "QwenModelExhaustedFallbackError";
    this.limitedModel = limitedModel;
    this.notice = notice;
  }
}

export class QwenRateLimitError extends Error {
  public readonly retryAfterMs: number;

  public constructor(message: string, retryAfterMs = 15_000, options?: ErrorOptions) {
    super(message, options);
    this.name = "QwenRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export const QWEN_DAILY_QUOTA_PATTERNS: readonly RegExp[] = [
  /you['’]?ve\s+reached\s+(?:today['’]?s|the|your)\s+(?:usage|chat|message|daily|free)?\s*limit/iu,
  /reached\s+(?:today['’]?s|the|your)\s+(?:usage|chat|message|daily|free)?\s*limit/iu,
  /(?:usage|chat|message|daily|model)\s+limit\s+(?:reached|exceeded)/iu,
  /limit\s+(?:for|on)\s+(?:this|the|current)?\s*(?:model|qwen)/iu,
  /upgrade\s+(?:your\s+plan|to\s+\w+)?\s+to\s+(?:continue|unlock|keep)/iu,
  /quota\s+(?:exceeded|exhausted|used\s+up)/iu,
  /đã\s+(?:hết|đạt|vượt)\s+giới\s+hạn.*?(?:trò\s+chuyện|hôm\s+nay|hạn\s+mức|mô\s+hình|model|sử\s+dụng)/iu,
  /今日.*?(?:对话|聊天|次数|额度).*?(?:上限|用完|耗尽)|已达.*?(?:上限|限制)|使用次数已达上限|额度不足/u,
];

export const QWEN_RPM_LIMIT_PATTERNS: readonly RegExp[] = [
  /chat\s+limited[:\s-]*too\s+many\s+requests\s+per\s+minute/iu,
  /too\s+many\s+requests(?:\s+per\s+minute)?/iu,
  /operation\s+is\s+too\s+frequent/iu,
  /requests?\s+(?:are\s+)?too\s+frequent/iu,
  /please\s+try\s+again\s+later/iu,
  /quá\s+nhiều\s+yêu\s+cầu|thao\s+tác\s+quá\s+nhanh|vui\s+lòng\s+thử\s+lại\s+sau/iu,
  /请求过于频繁|操作过于频繁|请稍后再试/u,
];

export function classifyQwenLimitText(text: string): "daily_quota" | "rpm_limit" | undefined {
  const normalized = (text ?? "").replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  if (QWEN_DAILY_QUOTA_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "daily_quota";
  }
  if (QWEN_RPM_LIMIT_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "rpm_limit";
  }
  return undefined;
}
