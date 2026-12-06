import { describe, expect, it, vi } from 'vitest';
import { getProviderLimits } from '../../src/core/aiProviderLimits';
import {
  chooseNewestQwenFlagshipModel,
  classifyQwenLimitText,
  ensureNewestQwenFlagshipModel,
  extractQwenLimitedModelName,
  isQwenMaxFlagshipLabel,
  qwenModelVersion,
  QwenQuotaExceededError,
  type QwenModelDriver,
} from '../../src/main/chatgpt/qwenModel';

describe('Qwen model flagship selection', () => {
  it('detects Max flagship models and compares version numbers dynamically', () => {
    expect(isQwenMaxFlagshipLabel('Qwen4-Max')).toBe(true);
    expect(isQwenMaxFlagshipLabel('Qwen3.8-Max')).toBe(true);
    expect(isQwenMaxFlagshipLabel('Qwen3.7-Plus')).toBe(false);
    expect(qwenModelVersion('Qwen4-Max')).toBe(4);
    expect(qwenModelVersion('Qwen3.8-Max')).toBe(3.8);
    expect(qwenModelVersion('Qwen5-Max')).toBe(5);
  });

  it('prefers Qwen4-Max over default Qwen3.7-Plus and Qwen3.8-Max', () => {
    const labels = ['Qwen3.7-Plus', 'Qwen4-Max', 'Qwen3.8-Max'];
    expect(chooseNewestQwenFlagshipModel(labels)).toBe(1);
    expect(chooseNewestQwenFlagshipModel(['Qwen4-Max', 'Qwen5-Max'])).toBe(1);
  });

  it('switches from default Qwen3.7-Plus to Qwen4-Max and closes the menu', async () => {
    const closeMenu = vi.fn(async () => undefined);
    const selectQwen4Max = vi.fn(async () => undefined);
    const driver: QwenModelDriver = {
      currentLabel: async () => 'Qwen3.7-Plus',
      openMenu: vi.fn(async () => undefined),
      options: async () => [
        { label: 'Qwen3.7-Plus', select: vi.fn(async () => undefined) },
        { label: 'Qwen4-Max', select: selectQwen4Max },
        { label: 'Qwen3.8-Max', select: vi.fn(async () => undefined) },
      ],
      closeMenu,
    };

    const result = await ensureNewestQwenFlagshipModel(driver);
    expect(result).toEqual({ switched: true, label: 'Qwen4-Max' });
    expect(selectQwen4Max).toHaveBeenCalledOnce();
    expect(closeMenu).toHaveBeenCalledOnce();
  });

  it('expands more models if Max flagship is hidden and throws when disabled', async () => {
    const expandMoreModels = vi.fn(async () => true);
    let expanded = false;
    const driver: QwenModelDriver = {
      currentLabel: async () => 'Qwen3.7-Plus',
      openMenu: async () => undefined,
      expandMoreModels: async () => {
        expanded = true;
        return expandMoreModels();
      },
      options: async () => (
        expanded
          ? [{ label: 'Qwen4-Max', disabled: true, select: vi.fn(async () => undefined) }]
          : [{ label: 'Qwen3.7-Plus', select: vi.fn(async () => undefined) }]
      ),
      closeMenu: async () => undefined,
    };

    await expect(ensureNewestQwenFlagshipModel(driver)).rejects.toThrow('tạm khóa hoặc hết hạn mức');
    expect(expandMoreModels).toHaveBeenCalledOnce();
  });

  it('downgrades cleanly through Qwen3.8-Max -> Qwen3.7-Max -> Qwen3.7-Plus -> Omni when higher models are exhausted or disabled', () => {
    const primary = ['Qwen3.7-Plus', 'Qwen4-Max', 'Qwen3.8-Max'];
    const allWithMore = ['Qwen3.7-Plus', 'Qwen4-Max', 'Qwen3.8-Max', 'Qwen3.8-Omni-Flash', 'Qwen3.7-Max', 'Qwen3.5-Omni-Plus'];

    expect(allWithMore[chooseNewestQwenFlagshipModel(allWithMore, { excludedLabels: ['Qwen4-Max'] })!]).toBe('Qwen3.8-Max');
    expect(allWithMore[chooseNewestQwenFlagshipModel(allWithMore, { excludedLabels: ['Qwen4-Max', 'Qwen3.8-Max'] })!]).toBe('Qwen3.7-Max');
    expect(allWithMore[chooseNewestQwenFlagshipModel(allWithMore, { excludedLabels: ['Qwen4-Max', 'Qwen3.8-Max', 'Qwen3.7-Max'] })!]).toBe('Qwen3.7-Plus');
    expect(allWithMore[chooseNewestQwenFlagshipModel(allWithMore, { excludedLabels: ['Qwen4-Max', 'Qwen3.8-Max', 'Qwen3.7-Max', 'Qwen3.7-Plus'] })!]).toBe('Qwen3.5-Omni-Plus');
    expect(allWithMore[chooseNewestQwenFlagshipModel(allWithMore, { excludedLabels: ['Qwen4-Max', 'Qwen3.8-Max', 'Qwen3.7-Max', 'Qwen3.7-Plus', 'Qwen3.5-Omni-Plus'] })!]).toBe('Qwen3.8-Omni-Flash');
    expect(primary[chooseNewestQwenFlagshipModel(primary, { disabledIndices: new Set([1]) })!]).toBe('Qwen3.8-Max');
  });

  it('expands more models and selects Qwen3.7-Max when Qwen4-Max and Qwen3.8-Max are exhausted, and throws QwenQuotaExceededError only when every model is exhausted', async () => {
    const select37Max = vi.fn(async () => undefined);
    let expanded = false;
    const driver: QwenModelDriver = {
      currentLabel: async () => 'Qwen4-Max',
      openMenu: vi.fn(async () => undefined),
      expandMoreModels: async () => { expanded = true; return true; },
      options: async () => (
        expanded
          ? [
              { label: 'Qwen3.7-Plus', select: vi.fn(async () => undefined) },
              { label: 'Qwen4-Max', select: vi.fn(async () => undefined) },
              { label: 'Qwen3.8-Max', select: vi.fn(async () => undefined) },
              { label: 'Qwen3.7-Max', select: select37Max },
            ]
          : [
              { label: 'Qwen3.7-Plus', select: vi.fn(async () => undefined) },
              { label: 'Qwen4-Max', select: vi.fn(async () => undefined) },
              { label: 'Qwen3.8-Max', select: vi.fn(async () => undefined) },
            ]
      ),
      closeMenu: async () => undefined,
    };

    const downgraded = await ensureNewestQwenFlagshipModel(driver, {
      excludedLabels: ['Qwen4-Max', 'Qwen3.8-Max'],
    });
    expect(downgraded).toEqual({ switched: true, label: 'Qwen3.7-Max' });
    expect(select37Max).toHaveBeenCalledOnce();

    await expect(ensureNewestQwenFlagshipModel(driver, {
      excludedLabels: ['Qwen4-Max', 'Qwen3.8-Max', 'Qwen3.7-Max', 'Qwen3.7-Plus'],
    })).rejects.toThrow(QwenQuotaExceededError);
  });

  it('extracts limited model names from Qwen quota cards', () => {
    expect(extractQwenLimitedModelName("You've reached today's Qwen4-Max limit. Upgrade your membership or switch to another model above to continue.")).toBe('Qwen4-Max');
    expect(extractQwenLimitedModelName("You've reached today's Qwen3.8-Max limit.")).toBe('Qwen3.8-Max');
    expect(extractQwenLimitedModelName("You've reached today's chat limit.")).toBeUndefined();
  });

  it('retries menu open if options initially return empty and never silently stays on Qwen3.7-Plus', async () => {
    let menuOpens = 0;
    const selectQwen4Max = vi.fn(async () => undefined);
    const openMenu = vi.fn(async () => { menuOpens += 1; });
    const closeMenu = vi.fn(async () => undefined);
    const driver: QwenModelDriver = {
      currentLabel: async () => 'Qwen3.7-Plus',
      openMenu,
      options: async () => (
        menuOpens >= 2
          ? [
              { label: 'Qwen3.7-Plus', select: vi.fn(async () => undefined) },
              { label: 'Qwen4-Max', select: selectQwen4Max },
            ]
          : []
      ),
      closeMenu,
    };

    const result = await ensureNewestQwenFlagshipModel(driver);
    expect(result).toEqual({ switched: true, label: 'Qwen4-Max' });
    expect(openMenu).toHaveBeenCalledTimes(2);
    expect(selectQwen4Max).toHaveBeenCalledOnce();
    expect(closeMenu).toHaveBeenCalledTimes(2);

    const alwaysEmptyDriver: QwenModelDriver = {
      currentLabel: async () => 'Qwen3.7-Plus',
      openMenu: vi.fn(async () => undefined),
      options: async () => [],
      closeMenu: vi.fn(async () => undefined),
    };
    await expect(ensureNewestQwenFlagshipModel(alwaysEmptyDriver)).rejects.toThrow('Qwen3.7-Plus');
  });

  it('upgrades from Qwen4-Max when a newer Max version appears in the menu', async () => {
    const selectQwen5Max = vi.fn(async () => undefined);
    const driver: QwenModelDriver = {
      currentLabel: async () => 'Qwen4-Max',
      openMenu: vi.fn(async () => undefined),
      options: async () => [
        { label: 'Qwen4-Max', select: vi.fn(async () => undefined) },
        { label: 'Qwen5-Max', select: selectQwen5Max },
      ],
      closeMenu: vi.fn(async () => undefined),
    };

    const result = await ensureNewestQwenFlagshipModel(driver);
    expect(result).toEqual({ switched: true, label: 'Qwen5-Max' });
    expect(selectQwen5Max).toHaveBeenCalledOnce();
  });
});

describe('Qwen quota and RPM rate-limit classifier', () => {
  it('distinguishes daily quota exhaustion from per-minute rate limits', () => {
    expect(classifyQwenLimitText("You've reached today's chat limit")).toBe('daily_quota');
    expect(classifyQwenLimitText("You've reached the usage limit for Qwen4-Max. Upgrade to continue.")).toBe('daily_quota');
    expect(classifyQwenLimitText('Chat limited: too many requests per minute')).toBe('rpm_limit');
    expect(classifyQwenLimitText('Your operation is too frequent, please try again later.')).toBe('rpm_limit');
    expect(classifyQwenLimitText('Normal response text')).toBeUndefined();
  });

  it('exposes empirically measured web:qwen limits without touching existing flows', () => {
    expect(getProviderLimits('qwen', 'web')).toMatchObject({
      aiProvider: 'qwen',
      executionMode: 'web',
      safeTotalMessageChars: 16000,
      defaultMaxBatchChars: 2600,
      maxOutputTokens: 16384,
    });
    expect(getProviderLimits('chatgpt', 'web')).toMatchObject({
      defaultMaxBatchChars: 2200,
      safeTotalMessageChars: 12500,
    });
  });
});
