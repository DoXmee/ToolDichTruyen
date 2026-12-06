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

import {
  emptyRegistry,
  groupChapterChunks,
  groupAdaptiveChapterChunks,
  parseProtocolJson,
  splitChapters,
  splitLongChapterIntoParts,
  isGenericNameForm,
  type ChapterInput,
  type Registry,
} from '../../core/translationPipelineV3.js';
import {
  compileChapterScoutPrompt,
  compileClusterScoutPrompt,
  compileStoryBiblePrompt,
} from '../../core/promptCompilerV2.js';
import { getProviderLimits, resolveExecutionModeForProvider } from '../../core/aiProviderLimits.js';
import { removeGarbageSnippets, stripCrawlerNoise, type GarbageSnippet } from '../../core/crawlerSanitizer.js';
import {
  unlockNamesInTranslation,
  enforceLockedEntities,
  deriveAutoShortNameAlias,
  normalizeChineseNameForMatching,
  normalizeVietnameseCapitalization,
} from '../../core/nameLocker.js';
import { sanitizeTranslationResponse } from '../../core/assistantResponse.js';
import { getGenreProfile } from '../../core/genreProfile.js';
import {
  isNonEntityOrCommonWord,
  isToolFilterCommonNounOrTitle,
  isAiChapterScoutRejectedCharacter,
  scanBookForEntities,
} from '../../core/storyDigestScanner.js';
import {
  transcribeHanViet,
  buildStorySurnameMap,
  normalizeEntityVietnameseName,
} from '../../core/storyMemoryExtractor.js';
import { tify } from 'chinese-conv';
import {
  validateTranslation,
  findGenderTitleMismatches,
  chapterHeaderNumbers,
} from '../../core/translationValidator.js';
import {
  buildMissingChapterHeaderRepairPrompt,
  inspectMissingLeadingHeader,
  parseMissingChapterHeaderRepairResponse,
} from '../../core/chapterHeaderRepair.js';
import { normalizeVietnamesePunctuation } from '../../shared/exportIntegrity.js';
import { parseStoryUrl } from '../storySources/urlRules.js';
import { isChapterInRange, type EntityAlias, type StoryBible } from '../../core/storyBible.js';
import {
  isLocalizedHanOnly,
  localizedHanTargets,
  localizedRepairBatchResponseError,
  replaceLocalizedTargets,
  sentenceContainingOffset,
  type LocalizedHanTarget,
} from '../../core/localizedHanRepair.js';
import {
  ChatGptSafetyRefusalError,
  isSafetyRefusalError,
  isSafetyRefusalResponse,
  SAFETY_REFUSAL_MAXIMUM_ATTEMPTS,
  SAFETY_TRANSLATION_CONTEXT_PROMPT,
  splitSourceIntoBalancedHalves,
} from '../../core/safetyRefusal.js';
import { buildLocalizedHanRepairPrompt, buildLocalizedGenderRepairPrompt } from '../../core/promptBuilder.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const sourceHash = (text: string) => createHash('sha256').update(text).digest('hex');

type Host = Record<string, any>;
interface State {
  version: 3;
  batchChapters: number;
  registry: Registry;
  bootstrapDone: boolean;
  bootstrapCursor: number;
  stage: string;
  sourceChapters: ChapterInput[];
  pendingHanRepairs?: Array<{
    segmentIndex: number;
    segmentId: string;
    targets: LocalizedHanTarget[];
    cleanSource: string;
  }>;
}

export { DeepSeekApiAdapter } from '../deepseek/DeepSeekApiAdapter.js';

export interface PipelineServices {
  refetchRaw?: (chapter: ChapterInput, signal: AbortSignal) => Promise<string>;
}

export function pipelineRestartOptions(job: Host): {
  batchChaptersCount?: number;
  sourceChapters?: ChapterInput[];
  executionMode?: 'web' | 'api';
} {
  const state = job.pipelineV3 as State | undefined;
  return state
    ? {
        batchChaptersCount: state.batchChapters,
        sourceChapters: state.sourceChapters,
        executionMode: job.executionMode,
      }
    : {};
}

export function readPipelineOptions(payload: Record<string, unknown>): {
  batchChaptersCount: number;
  sourceChapters: ChapterInput[];
} {
  const rawCount = payload.batchChaptersCount;
  const count = typeof rawCount === 'number' ? rawCount : 0;
  if (count !== 0 && (count < 1 || count > 3)) throw Error('Số chương mỗi mẻ phải từ 1 đến 3 (hoặc 0 để tự động thích ứng).');
  const refs = payload.sourceChapters ?? [];
  if (!Array.isArray(refs) || refs.length > 10000) throw Error('Danh sách nguồn chương không hợp lệ.');
  const chapters = refs.map((value: unknown) => {
    const v = value as Record<string, unknown>;
    if (
      !v ||
      !Number.isSafeInteger(v.number) ||
      Number(v.number) < 1 ||
      v.id !== 'CH' + v.number ||
      !Array.isArray(v.urls) ||
      v.urls.length > 50
    )
      throw Error('Tham chiếu chương không hợp lệ.');
    const urls = v.urls.map((u: unknown) => {
      if (typeof u !== 'string') throw Error('URL nguồn không hợp lệ.');
      parseStoryUrl(u);
      return u;
    });
    const parsed = urls.map((u) => parseStoryUrl(u));
    if (parsed.some((p) => p.site !== parsed[0]?.site || p.bookId !== parsed[0]?.bookId))
      throw Error('Các trang nguồn thuộc nhiều truyện.');
    return { id: String(v.id), number: Number(v.number), title: String(v.title || ''), text: '', urls };
  });
  if (new Set(chapters.map((c) => c.id)).size !== chapters.length) throw Error('Trùng chương nguồn.');
  return { batchChaptersCount: count, sourceChapters: chapters };
}

function buildSurnameRulesText(
  characters: State['registry']['characters'],
  sourceText?: string,
): string {
  const surnameMap = buildStorySurnameMap(characters);
  const seenChars = new Set<string>();
  const pairs: string[] = [];
  const normSource = sourceText ? normalizeChineseNameForMatching(sourceText) : '';
  const priorityHighConfusion = ['卢', '周', '曹', '郝', '沈', '于', '郁', '姜', '徐', '朱', '余', '俞', '叶', '贺', '戴', '任'];

  for (const c of characters) {
    const ch = (c.source || '').trim()[0];
    if (!ch) continue;
    const normCh = normalizeChineseNameForMatching(ch);
    if (seenChars.has(normCh)) continue;
    const vi = surnameMap.get(ch) || surnameMap.get(normCh);
    if (!vi) continue;
    if (normSource && !normSource.includes(normCh) && !priorityHighConfusion.includes(normCh)) continue;
    seenChars.add(normCh);
    pairs.push(`${ch}->${vi}`);
  }
  for (const ch of priorityHighConfusion) {
    if (seenChars.has(ch)) continue;
    const vi = surnameMap.get(ch);
    if (!vi) continue;
    if (!normSource || normSource.includes(ch)) {
      seenChars.add(ch);
      pairs.push(`${ch}->${vi}`);
    }
  }
  return pairs.slice(0, 24).join(', ');
}

function memoryProjection(job: Host): void {
  const state = job.pipelineV3 as State;
  job.memory ??= { version: 1, entities: [], relations: [], updatedAt: new Date().toISOString() };
  job.memory.entities = [
    ...(job.memory.entities || []).filter((e: Host) => e.category !== 'character'),
    ...state.registry.characters.map((c) => {
      const previous = (job.memory.entities || []).find((e: Host) => e.id === c.id || e.chinese === c.source) || {};
      return {
        ...previous,
        id: c.id,
        category: 'character',
        chinese: c.source,
        vietnamese: c.vi,
        gender: c.gender,
        role: c.role,
        ...(c.firstChapter !== undefined ? { firstChapter: c.firstChapter } : {}),
        ...(c.lastChapter !== undefined ? { lastChapter: c.lastChapter } : {}),
        aliases: c.forms.filter((f) => f.source !== c.source).map((f) => f.source),
        nameForms: c.forms,
        identityKind: c.kind,
        status: previous.status === 'locked' ? 'locked' : 'verified',
      };
    }),
  ];
  const label = (id: string) => state.registry.characters.find((c) => c.id === id)?.vi ?? id;
  job.memory.relations = state.registry.relations.map((r, i) => ({
    id: 'V3R' + i,
    sourceCharacter: `${label(r.fromId)} (${r.fromId})`,
    targetCharacter: `${label(r.toId)} (${r.toId})`,
    v3FromId: r.fromId,
    v3ToId: r.toId,
    relationType: r.fact,
    pronounSample: 'Tham khảo theo cảnh',
    samples: r.samples.map(
      (s) => `${label(s.speakerId)} (${s.speakerId})→${label(s.listenerId)} (${s.listenerId}): ${s.self}–${s.call} (${s.scene})`,
    ),
    evidence: r.evidence,
    v3Samples: r.samples,
  }));
  job.memory.updatedAt = new Date().toISOString();
  job.memory.identitySchemaVersion = 3;
}

const CORE_DEFAULT_LOCATIONS: Array<{ source: string; vi: string; type?: string }> = [
  { source: '京都', vi: 'Kinh Đô', type: 'city' },
  { source: '蘭城', vi: 'Lan Thành', type: 'city' },
  { source: '兰城', vi: 'Lan Thành', type: 'city' },
  { source: '深市', vi: 'Thâm Quyến', type: 'city' },
  { source: '深圳', vi: 'Thâm Quyến', type: 'city' },
  { source: '滬市', vi: 'Thượng Hải', type: 'city' },
  { source: '上海', vi: 'Thượng Hải', type: 'city' },
  { source: '羊城', vi: 'Quảng Châu', type: 'city' },
  { source: '廣州', vi: 'Quảng Châu', type: 'city' },
  { source: '广州', vi: 'Quảng Châu', type: 'city' },
  { source: '港城', vi: 'Hồng Kông', type: 'city' },
  { source: '香港', vi: 'Hồng Kông', type: 'city' },
];

function seedRegistry(memory: Host | undefined): Registry {
  const r = emptyRegistry();
  r.locations = [];

  // Seed standard key locations to prevent cross-language drift (e.g. Kyoto, Lan Châu)
  for (const def of CORE_DEFAULT_LOCATIONS) {
    r.locations.push({
      id: `L${String(r.locations.length + 1).padStart(5, '0')}`,
      source: def.source,
      vi: def.vi,
      type: def.type,
    });
  }

  // Also import any location entities previously saved in memory (filtering out bare common facility words)
  for (const e of memory?.entities || []) {
    if (e.category === 'location' && e.chinese && e.vietnamese) {
      if (isToolFilterCommonNounOrTitle(e.chinese, e.vietnamese, e.role, e.notes)) continue;
      const normLoc = normalizeChineseNameForMatching(e.chinese);
      if (!r.locations.some((l) => normalizeChineseNameForMatching(l.source) === normLoc)) {
        r.locations.push({
          id: e.id || `L${String(r.locations.length + 1).padStart(5, '0')}`,
          source: e.chinese,
          vi: e.vietnamese,
          type: e.role || 'location',
        });
      }
    }
  }

  const initialSurnameMap = buildStorySurnameMap(
    (memory?.entities || []).filter((e: Host) => e.category === 'character'),
  );

  let serial = Math.max(
    0,
    ...(memory?.entities || []).map((e: Host) => (/^C\d+$/u.test(e.id) ? Number(e.id.slice(1)) : 0)),
  );
  for (const e of memory?.entities || []) {
    if (e.category !== 'character' || !e.chinese || !e.vietnamese) continue;
    if (isNonEntityOrCommonWord(e.chinese, e.vietnamese, e.role, e.notes)) continue;
    if (isAiChapterScoutRejectedCharacter(e.chinese, e.vietnamese, e.role, e.notes)) continue;
    if (/[\u4e00-\u9fa5]/u.test(e.vietnamese)) continue;

    const normalizedName = normalizeEntityVietnameseName(e.chinese, e.vietnamese, {
      gender: e.gender,
      surnameMap: initialSurnameMap,
    });
    const cleanVi = normalizedName.vietnamese;
    const id = /^C\d+$/u.test(e.id) ? e.id : 'C' + String(++serial).padStart(5, '0');
    const normIncoming = normalizeChineseNameForMatching(e.chinese);
    const existing = r.characters.find(
      (c) =>
        c.id === id ||
        c.source === e.chinese ||
        normalizeChineseNameForMatching(c.source) === normIncoming,
    );
    if (existing) {
      if (existing.gender === 'unknown' && (e.gender === 'male' || e.gender === 'female')) {
        existing.gender = e.gender;
      }
      if (!existing.role && e.role) {
        existing.role = e.role;
      }
      if (!existing.forms.some((f) => normalizeChineseNameForMatching(f.source) === normIncoming)) {
        existing.forms.push({
          id: 'F' + String(existing.forms.length + 1).padStart(2, '0'),
          source: e.chinese,
          vi: cleanVi,
          kind: 'name',
          evidence: [],
        });
      }
      continue;
    }
    const rawForms =
      memory?.identitySchemaVersion === 3 && Array.isArray(e.nameForms)
        ? structuredClone(e.nameForms)
        : [{ id: 'F01', source: e.chinese, vi: cleanVi, kind: 'name' }];
    const forms = rawForms.map((f: Host) => ({
      ...f,
      vi: f.vi
        ? normalizeEntityVietnameseName(f.source || e.chinese, f.vi, {
            gender: e.gender,
            surnameMap: initialSurnameMap,
          }).vietnamese
        : cleanVi,
    }));
    const canonical = forms.find((f: Host) => f.id === 'F01');
    if (canonical) {
      canonical.source = e.chinese;
      canonical.vi = cleanVi;
    }
    r.characters.push({
      id,
      source: e.chinese,
      vi: cleanVi,
      kind: e.identityKind === 'animal' ? 'animal' : 'person',
      gender: e.gender || 'unknown',
      role: e.role || '',
      ...(typeof e.firstChapter === 'number' ? { firstChapter: e.firstChapter } : {}),
      ...(typeof e.lastChapter === 'number' ? { lastChapter: e.lastChapter } : {}),
      forms,
    });
  }
  return r;
}

function parseSegmentChapterNumber(segmentId: string): number | undefined {
  const m = /(?:^V3-)?CH(\d+)/u.exec(segmentId);
  return m ? Number(m[1]) : undefined;
}

function parseDirectionalAddressFields(r: {
  relation?: string;
  suggestion?: string;
  aToB?: { self?: string; call?: string };
  bToA?: { self?: string; call?: string };
}): {
  aToB: { self: string; call: string };
  bToA: { self: string; call: string };
  scene: string;
} {
  let aSelf = r.aToB?.self?.trim() || '';
  let aCall = r.aToB?.call?.trim() || '';
  const bSelf = r.bToA?.self?.trim() || '';
  const bCall = r.bToA?.call?.trim() || '';
  const suggestion = r.suggestion?.trim() || '';

  if (!aSelf && !aCall && suggestion) {
    const parts = suggestion.split(/\s*[-–—\/]\s*/u).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      aSelf = parts[0]!;
      aCall = parts[1]!;
    } else if (parts.length === 1) {
      aCall = parts[0]!;
    }
  }

  const scene = suggestion || [aSelf && aCall ? `${aSelf} - ${aCall}` : '', bSelf && bCall ? `${bSelf} - ${bCall}` : '']
    .filter(Boolean)
    .join(' / ');

  return {
    aToB: { self: aSelf, call: aCall },
    bToA: { self: bSelf, call: bCall },
    scene,
  };
}

function classifyScoutIntegrity(
  cleanSource: string,
  integrity: { status?: string; reason?: string },
  garbageCount: number,
  isSubPart: boolean,
  minRecoveryLength: number,
): { status: string; isPureAdOrWatermark: boolean; cleanSource: string } {
  let status = (integrity.status || 'ok').toLowerCase().trim();
  if (isSubPart && (status === 'truncated' || status === 'uncertain')) {
    status = 'ok';
  }

  const reasonStr = (integrity.reason || '').toLowerCase();
  const isMainBodyCoherent = /liền mạch|nội dung chính|quảng cáo|loại bỏ|không lẫn truyện/i.test(reasonStr);
  const isTrailingPunctuationOrDialogue = /(?:câu|lời)\s*thoại|(?:dấu|kết thúc|bỏ)\s*(?:phẩy|lửng|chấm lửng)|cắt ngang giữa/i.test(reasonStr);
  const isPureAdOrWatermark =
    cleanSource.trim().length === 0 ||
    /không chứa nội dung truyện|chỉ có lời quảng cáo|chỉ có quảng cáo|quảng cáo chia sẻ|đường dẫn website|toàn bộ là quảng cáo/i.test(reasonStr) ||
    /^(?:小说之家|如果您觉得|（\s*本书网址|https?:\/\/|www\.)/i.test(cleanSource.trim());

  let normalizedSource = cleanSource;
  if (isPureAdOrWatermark) {
    return { status: 'ok', isPureAdOrWatermark: true, cleanSource: '' };
  }

  // Strictly preserve 'corrupted' status (e.g. mixed chapter from another novel, broken encoding)
  if (status === 'corrupted') {
    return { status: 'corrupted', isPureAdOrWatermark: false, cleanSource: normalizedSource };
  }

  if (
    ['truncated', 'refetch', 'uncertain'].includes(status) &&
    normalizedSource.length >= 300 &&
    (isMainBodyCoherent || garbageCount > 0 || isTrailingPunctuationOrDialogue || normalizedSource.length >= minRecoveryLength)
  ) {
    if (/[，,]\s*$/u.test(normalizedSource.trimEnd())) {
      normalizedSource = normalizedSource.trimEnd().replace(/[，,]\s*$/u, '。');
    }
    status = 'ok';
  }

  return { status, isPureAdOrWatermark: false, cleanSource: normalizedSource };
}

function findCharacterBySourceOrVi(
  characters: State['registry']['characters'],
  query: string,
): State['registry']['characters'][number] | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const normQ = normalizeChineseNameForMatching(q);
  return characters.find(
    (c) =>
      c.source === q ||
      c.vi === q ||
      normalizeChineseNameForMatching(c.source) === normQ ||
      c.forms.some((f) => f.source === q || f.vi === q || normalizeChineseNameForMatching(f.source) === normQ),
  );
}

function applyScoutDiscoveriesToRegistry(
  state: State,
  scoutData: Record<string, unknown>,
  rawSegments: any[] = [],
  effectiveChapter?: number,
): { newCharCount: number; newLocCount: number; nameChangeCount: number } {
  const collectedChars: Array<{
    source?: string;
    vi?: string;
    gender?: string;
    role?: string;
    parentSource?: string;
    parentVi?: string;
  }> = Array.isArray(scoutData.newCharacters) ? [...(scoutData.newCharacters as any[])] : [];
  for (const segRes of rawSegments) {
    if (Array.isArray(segRes?.newCharacters)) {
      collectedChars.push(...segRes.newCharacters);
    }
  }

  const surnameMap = buildStorySurnameMap(state.registry.characters);
  let newCharCount = 0;
  for (const c of collectedChars) {
    if (!c.source || !c.vi || isGenericNameForm(c.source)) continue;
    if (isAiChapterScoutRejectedCharacter(c.source, c.vi, c.role)) continue;

    const srcTrim = c.source.trim();
    const genderClean =
      c.gender === 'male' || c.gender === 'female' || c.gender === 'animal' ? c.gender : 'unknown';
    const normalizedName = normalizeEntityVietnameseName(srcTrim, c.vi.trim(), {
      gender: genderClean,
      surnameMap,
    });
    const viTrim = normalizedName.vietnamese;
    const normSrc = normalizeChineseNameForMatching(srcTrim);
    const normVi = viTrim.normalize('NFC').toLowerCase();

    // Update dynamic surname map immediately if this looks like a clean multi-char full name
    if (srcTrim.length >= 2 && srcTrim.length <= 3 && !normalizedName.autoFlippedTitle) {
      const firstWord = viTrim.split(/\s+/)[0];
      const firstChar = srcTrim[0];
      if (firstChar && firstWord && !surnameMap.has(firstChar)) {
        surnameMap.set(firstChar, firstWord);
      }
    }

    // 1. If AI indicates this is a short name/nickname of an existing parent character, attach as form on parent
    if (c.parentSource || c.parentVi) {
      const parent =
        (c.parentSource ? findCharacterBySourceOrVi(state.registry.characters, c.parentSource) : undefined) ||
        (c.parentVi ? findCharacterBySourceOrVi(state.registry.characters, c.parentVi) : undefined);
      if (parent) {
        if (!parent.forms.some((f) => normalizeChineseNameForMatching(f.source) === normSrc)) {
          parent.forms.push({
            id: 'F' + String(parent.forms.length + 1).padStart(2, '0'),
            source: srcTrim,
            vi: viTrim,
            kind: srcTrim.length < parent.source.length ? 'short' : 'nickname',
            validFrom: effectiveChapter,
            evidence: [],
          });
        }
        continue;
      }
    }

    // 2. Merge script/lookalike variants of the same character (e.g. 曹老師 vs 曹老师, 凌天则 vs 淩天則)
    const exactMatch = state.registry.characters.find(
      (x) =>
        normalizeChineseNameForMatching(x.source) === normSrc ||
        x.forms.some((f) => normalizeChineseNameForMatching(f.source) === normSrc),
    );
    if (exactMatch) {
      if (exactMatch.gender === 'unknown' && (genderClean === 'male' || genderClean === 'female')) {
        exactMatch.gender = genderClean;
        // Re-normalize title form (e.g. "Tào lão sư" -> "cô Tào") now that gender is confirmed
        exactMatch.vi = normalizeEntityVietnameseName(exactMatch.source, exactMatch.vi, {
          gender: exactMatch.gender,
          surnameMap,
        }).vietnamese;
      }
      if (!exactMatch.role && c.role) {
        exactMatch.role = c.role;
      }
      if (!exactMatch.forms.some((f) => f.source === srcTrim)) {
        exactMatch.forms.push({
          id: 'F' + String(exactMatch.forms.length + 1).padStart(2, '0'),
          source: srcTrim,
          vi: exactMatch.vi,
          kind: 'name',
          validFrom: effectiveChapter,
          evidence: [],
        });
      }
      continue;
    }

    // 3. Auto-merge 2-char shortened given names (e.g. 滿娟 / Mãn Quyên -> 陈满娟 / Trần Mãn Quyên) if unique parent exists
    if (normSrc.length === 2 && viTrim.split(/\s+/).length === 2) {
      const parentCandidates = state.registry.characters.filter((x) => {
        const xNorm = normalizeChineseNameForMatching(x.source);
        const xViLower = x.vi.normalize('NFC').toLowerCase();
        return xNorm.length === 3 && xNorm.endsWith(normSrc) && xViLower.endsWith(normVi);
      });
      if (parentCandidates.length === 1) {
        const parent = parentCandidates[0]!;
        if (!parent.forms.some((f) => normalizeChineseNameForMatching(f.source) === normSrc)) {
          parent.forms.push({
            id: 'F' + String(parent.forms.length + 1).padStart(2, '0'),
            source: srcTrim,
            vi: viTrim,
            kind: 'short',
            validFrom: effectiveChapter,
            evidence: [],
          });
        }
        continue;
      }
    }

    const id = 'C' + String(state.registry.characters.length + 1).padStart(5, '0');
    state.registry.characters.push({
      id,
      source: srcTrim,
      vi: viTrim,
      kind: genderClean === 'animal' ? 'animal' : 'person',
      gender: genderClean === 'animal' ? 'unknown' : genderClean,
      role: c.role || '',
      firstChapter: effectiveChapter,
      forms: [{ id: 'F01', source: srcTrim, vi: viTrim, kind: 'name', validFrom: effectiveChapter, evidence: [] }],
    });
    newCharCount++;
  }

  // Apply explicit surname/identity transitions (e.g. 郁心妍 -> 韩心妍 from chapter 338)
  const nameChanges: Array<{
    oldSource?: string;
    newSource?: string;
    newVi?: string;
    effectiveFromChapter?: number;
  }> = Array.isArray(scoutData.nameChanges) ? [...(scoutData.nameChanges as any[])] : [];
  for (const segRes of rawSegments) {
    if (Array.isArray(segRes?.nameChanges)) {
      nameChanges.push(...segRes.nameChanges);
    }
  }
  let nameChangeCount = 0;
  for (const nc of nameChanges) {
    const oldSrc = nc.oldSource?.trim();
    const newSrc = nc.newSource?.trim();
    const newVi = nc.newVi?.trim();
    if (!oldSrc || !newSrc || !newVi || /[\u4e00-\u9fa5]/u.test(newVi)) continue;
    const targetChar = findCharacterBySourceOrVi(state.registry.characters, oldSrc);
    if (!targetChar) continue;

    const eff = Number(nc.effectiveFromChapter) || effectiveChapter || 1;
    const normOld = normalizeChineseNameForMatching(oldSrc);
    const normNew = normalizeChineseNameForMatching(newSrc);

    for (const f of targetChar.forms) {
      const normF = normalizeChineseNameForMatching(f.source);
      if ((normF === normOld || f.kind === 'name') && normF !== normNew) {
        if (f.validTo === undefined || f.validTo >= eff) {
          f.validTo = Math.max(1, eff - 1);
        }
      }
    }
    const existingNewForm = targetChar.forms.find((f) => normalizeChineseNameForMatching(f.source) === normNew);
    if (existingNewForm) {
      existingNewForm.vi = newVi;
      existingNewForm.validFrom = existingNewForm.validFrom ?? eff;
      existingNewForm.validTo = undefined;
    } else {
      targetChar.forms.push({
        id: 'F' + String(targetChar.forms.length + 1).padStart(2, '0'),
        source: newSrc,
        vi: newVi,
        kind: 'name',
        validFrom: eff,
        evidence: [],
      });
    }
    nameChangeCount++;
  }

  // Harvest locations
  const newLocations: Array<{ source?: string; vi?: string; type?: string }> = Array.isArray(scoutData.locations)
    ? [...(scoutData.locations as any[])]
    : [];
  for (const segRes of rawSegments) {
    if (Array.isArray(segRes?.locations)) {
      newLocations.push(...segRes.locations);
    }
  }

  let newLocCount = 0;
  if (!state.registry.locations) state.registry.locations = [];
  for (const loc of newLocations) {
    if (!loc.source || !loc.vi) continue;
    if (/[\u4e00-\u9fa5]/u.test(loc.vi)) continue;
    const s = loc.source.trim();
    const v = loc.vi.trim();
    if (s.length <= 1) continue;
    if (isToolFilterCommonNounOrTitle(s, v, loc.type)) continue;
    const normLoc = normalizeChineseNameForMatching(s);
    const exists = state.registry.locations.find(
      (x) => normalizeChineseNameForMatching(x.source) === normLoc,
    );
    if (!exists) {
      const id = 'L' + String(state.registry.locations.length + 1).padStart(5, '0');
      state.registry.locations.push({
        id,
        source: s,
        vi: v,
        type: loc.type || 'location',
      });
      newLocCount++;
    }
  }

  // Harvest directional relationships
  const relations: Array<{
    charA?: string;
    charB?: string;
    relation?: string;
    suggestion?: string;
    aToB?: { self?: string; call?: string };
    bToA?: { self?: string; call?: string };
  }> = Array.isArray(scoutData.relations) ? [...(scoutData.relations as any[])] : [];
  for (const segRes of rawSegments) {
    if (Array.isArray(segRes?.relations)) {
      relations.push(...segRes.relations);
    }
  }

  for (const r of relations) {
    if (!r.charA || !r.charB) continue;
    const from = findCharacterBySourceOrVi(state.registry.characters, r.charA);
    const to = findCharacterBySourceOrVi(state.registry.characters, r.charB);
    if (from && to && from.id !== to.id) {
      const addr = parseDirectionalAddressFields(r);
      const samples: Array<{ speakerId: string; listenerId: string; self: string; call: string; scene: string }> = [];
      if (addr.aToB.self || addr.aToB.call || addr.scene) {
        samples.push({
          speakerId: from.id,
          listenerId: to.id,
          self: addr.aToB.self,
          call: addr.aToB.call,
          scene: addr.scene,
        });
      }
      if (addr.bToA.self || addr.bToA.call) {
        samples.push({
          speakerId: to.id,
          listenerId: from.id,
          self: addr.bToA.self,
          call: addr.bToA.call,
          scene: addr.scene,
        });
      }

      const existingRel = state.registry.relations.find((x) => x.fromId === from.id && x.toId === to.id);
      if (!existingRel) {
        state.registry.relations.push({
          fromId: from.id,
          toId: to.id,
          fact: r.relation || '',
          validFrom: effectiveChapter,
          evidence: [],
          samples,
        });
      } else {
        const hadEmptyAddress = existingRel.samples.every((s) => !s.self && !s.call);
        if (hadEmptyAddress && samples.length > 0) {
          existingRel.fact = r.relation || existingRel.fact;
          existingRel.samples = samples;
        }
      }
    }
  }

  return { newCharCount, newLocCount, nameChangeCount };
}

const QWEN_V3_CHAT_MAX_TURNS = 6;
const QWEN_V3_CHAT_MAX_CHARS = 90_000;
const CJK_TOKEN_CHAR_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const CHATGPT_V3_CHAT_MAX_TURNS = 8;
const CHATGPT_V3_CHAT_MAX_TOKENS = 31_000;
const CHATGPT_V3_TRANSLATION_MAX_CHARS = 52_000;
const CHATGPT_V3_SCOUT_WAVE_MAX_CLUSTERS = 8;
const CHATGPT_V3_SCOUT_MAX_CHARS = 50_000;
const CHATGPT_V3_SCOUT_ESTIMATED_REPLY_TOKENS = 1_200;
const CHATGPT_V3_SCOUT_ESTIMATED_REPLY_CHARS = 2_400;
const MAX_V3_PAGE_RELOAD_RECOVERIES = 1;
const MAX_V3_BROWSER_RESTART_RECOVERIES = 1;

function estimateChatGptWebTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_TOKEN_CHAR_PATTERN);
  const cjkChars = cjkMatches ? cjkMatches.length : 0;
  const nonCjkChars = Math.max(0, text.length - cjkChars);
  return Math.ceil(cjkChars * 1.15 + nonCjkChars * 0.45);
}

function estimateTranslationReplyBudget(sourceText: string): { chars: number; tokens: number } {
  const cleanLen = Math.max(200, (sourceText || '').trim().length);
  const estimatedViChars = Math.ceil(cleanLen * 3.85) + 120;
  return {
    chars: estimatedViChars,
    tokens: Math.ceil(estimatedViChars * 0.45),
  };
}

function v3ErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

function v3SingleErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.trim();
  if (typeof error === 'string') return error.trim();
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') return msg.trim();
  }
  try {
    return String(error).trim();
  } catch {
    return 'Không rõ lỗi';
  }
}

function fullErrorMessage(error: unknown): string {
  const parts: string[] = [];
  for (const item of v3ErrorChain(error)) {
    const msg = v3SingleErrorMessage(item);
    if (msg && !parts.some((existing) => existing.includes(msg))) {
      parts.push(msg);
    }
  }
  if (parts.length === 0) return 'Không rõ lỗi';
  const joined = parts.join(' Nguyên nhân: ');
  return joined.length <= 1200 ? joined : `${joined.slice(0, 1197)}...`;
}

function errorHasName(error: unknown, name: string): boolean {
  return v3ErrorChain(error).some(
    (item) => typeof item === 'object' && item !== null && (item as { name?: unknown }).name === name,
  );
}

function isConversationVerificationError(error: unknown): boolean {
  return errorHasName(error, 'ChatGptConversationVerificationError');
}

function isMessageTooLongError(error: unknown): boolean {
  if (errorHasName(error, 'ChatGptMessageTooLongError')) return true;
  const msg = fullErrorMessage(error);
  return /(?:tin nhắn (?:bạn gửi |này )?quá dài|vui lòng chỉnh sửa và gửi lại|message (?:you submitted |you sent )?(?:is|was) too long|submit something shorter|HTTP\s*413\b|\b413\s+\/backend-api)/iu.test(
    msg,
  );
}

function splitSourceTextSmaller(
  id: string,
  chapterNumber: number,
  text: string,
  targetChars: number,
): Array<{ id: string; number: number; title: string; text: string }> {
  const safeTarget = Math.max(180, Math.floor(targetChars));
  const byParts = splitLongChapterIntoParts({ id, number: chapterNumber, title: '', text }, safeTarget);
  if (byParts.length > 1) return byParts;
  const halves = splitSourceIntoBalancedHalves(text);
  if (halves) {
    return [
      { id: `${id}-P1`, number: chapterNumber, title: '', text: halves[0] },
      { id: `${id}-P2`, number: chapterNumber, title: '(phần 2)', text: halves[1] },
    ];
  }
  return byParts;
}

function isWebAuthOrQuotaTerminalError(error: unknown): boolean {
  if (
    errorHasName(error, 'GeminiQuotaExceededError') ||
    errorHasName(error, 'QwenQuotaExceededError') ||
    errorHasName(error, 'ChatGptUsageLimitError')
  ) {
    return true;
  }
  const msg = fullErrorMessage(error);
  if (/hết hạn mức sử dụng hiện tại|chưa có tài khoản|hãy đăng nhập|đăng nhập lại/iu.test(msg)) {
    return true;
  }
  return false;
}

function isRecoverableWebSessionError(error: unknown): boolean {
  if (isConversationVerificationError(error)) return true;
  if (
    v3ErrorChain(error).some(
      (item) =>
        (typeof item === 'object' &&
          item !== null &&
          'safeForFreshChatRecovery' in item &&
          (item as { safeForFreshChatRecovery?: unknown }).safeForFreshChatRecovery === true) ||
        errorHasName(item, 'ChatGptFreshChatRecoveryError') ||
        errorHasName(item, 'ChatGptAutomationShutdownError') ||
        errorHasName(item, 'ChatGptGenerationStopError') ||
        errorHasName(item, 'QwenRateLimitError') ||
        errorHasName(item, 'AiAccountRotatedError'),
    )
  ) {
    return true;
  }
  const msg = fullErrorMessage(error);
  return /(?:ô nhập vẫn còn|chưa tiếp nhận tin nhắn|tạm giới hạn tốc độ|HTTP\s*(?:429|5\d\d)|hết phiên|Cloudflare|Target page, context or browser has been closed|page\.reload|Out of Memory|bộ nhớ)/iu.test(
    msg,
  );
}

function isFatalOrInfraWebError(job: Host, error: unknown): boolean {
  if (effectiveExecutionMode(job) === 'api') return false;
  if (isSafetyRefusalError(error)) return false;
  return (
    isConversationVerificationError(error) ||
    isRecoverableWebSessionError(error) ||
    isWebAuthOrQuotaTerminalError(error) ||
    errorHasName(error, 'ChatGptNonRetryableSafetyError')
  );
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('Đã hủy thao tác.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type WebChatRole = 'scout' | 'translation';

function effectiveExecutionMode(job: Host): 'web' | 'api' {
  return resolveExecutionModeForProvider(job?.executionMode, job?.aiProvider || job?.provider);
}

function v3ProviderLabel(job: Host): string {
  const mode = effectiveExecutionMode(job);
  const provider = String(job?.aiProvider || job?.provider || 'chatgpt');
  if (mode === 'api') {
    return provider === 'deepseek' ? 'DeepSeek API' : 'Gemini API';
  }
  return provider === 'qwen'
    ? 'Qwen AI'
    : provider === 'kimi'
      ? 'Kimi AI'
      : provider === 'deepseek'
        ? 'DeepSeek Web'
        : provider === 'gemini'
          ? 'Gemini Web'
          : 'ChatGPT';
}

function isChatGptWebJob(job: Host): boolean {
  return effectiveExecutionMode(job) !== 'api' && (job.aiProvider || job.provider || 'chatgpt') === 'chatgpt';
}

function resetChatGptWebChatState(job: Host): void {
  const v3 = job.pipelineV3 as Host | undefined;
  if (!v3) return;
  v3.chatGptWebChatActive = false;
  v3.chatGptWebChatNeedsFresh = true;
  v3.chatGptWebChatTurns = 0;
  v3.chatGptWebChatChars = 0;
  v3.chatGptWebChatTokens = 0;
}

function canReuseChatGptWebChat(
  job: Host,
  role: WebChatRole,
  projectedNext?: { chars?: number; tokens?: number },
): boolean {
  if (!isChatGptWebJob(job)) return false;
  const v3 = (job.pipelineV3 ?? {}) as Host;
  const turns = Number(v3.chatGptWebChatTurns ?? 0);
  const chars = Number(v3.chatGptWebChatChars ?? 0);
  const tokens = Number(v3.chatGptWebChatTokens ?? 0);
  const maxTurns = role === 'scout' ? CHATGPT_V3_SCOUT_WAVE_MAX_CLUSTERS : CHATGPT_V3_CHAT_MAX_TURNS;
  const maxChars = role === 'scout' ? CHATGPT_V3_SCOUT_MAX_CHARS : CHATGPT_V3_TRANSLATION_MAX_CHARS;
  const nextChars = Math.max(0, Number(projectedNext?.chars ?? 0));
  const nextTokens = Math.max(0, Number(projectedNext?.tokens ?? 0));
  return (
    Boolean(v3.chatGptWebChatActive)
    && v3.chatGptWebChatRole === role
    && job.conversationInitialized !== false
    && !v3.chatGptWebChatNeedsFresh
    && turns > 0
    && turns < maxTurns
    && chars + nextChars <= maxChars
    && tokens + nextTokens <= CHATGPT_V3_CHAT_MAX_TOKENS
  );
}

async function maxV3AccountRotations(host: Host, job: Host): Promise<number> {
  const adapter = host.getAiAdapter ? host.getAiAdapter(job) : host.dependencies?.chatGpt;
  if (adapter && typeof adapter.getProviderAccountCount === 'function') {
    const count = await adapter.getProviderAccountCount().catch(() => 1);
    if (Number.isFinite(count) && count > 1) {
      // Allow 1 full cycle through all saved accounts + 1 wrap-back round when recovering transient stalls.
      return Math.max(3, Math.trunc(count) + 1);
    }
  }
  return 4;
}

/**
 * Repair a missing leading chapter title ONLY when deterministic opening checks
 * and an AI sentence-by-sentence audit confirm that the opening prose itself
 * was completely translated (preventing blind header prepending on truncated starts).
 */
async function repairMissingLeadingChapterHeader(
  host: Host,
  job: Host,
  segment: Host,
  sourceText: string,
  translatedText: string,
  presentEntities: readonly { source: string; vi: string }[],
  signal: AbortSignal,
  safetyRefused: boolean,
): Promise<{ ok: true; repairedText: string } | { ok: false; rejectedForOpeningGap: boolean; reason: string }> {
  const candidate = inspectMissingLeadingHeader(
    sourceText,
    translatedText,
    job.settings?.validation,
    presentEntities,
  );
  if (!candidate) {
    return {
      ok: false,
      rejectedForOpeningGap: chapterHeaderNumbers(sourceText).length === 1 && chapterHeaderNumbers(translatedText).length === 0,
      reason: 'Không đủ bằng chứng toàn vẹn đoạn mở đầu để bù riêng tiêu đề chương.',
    };
  }

  host.logActivity(
    job,
    `V3 · Thiếu dòng tiêu đề Chương ${candidate.chapterNumber}: đang đối chiếu đoạn mở đầu với nguyên văn trước khi dịch bù tiêu đề...`,
    'info',
    segment,
  );
  await host.checkpoint(job);

  const rawPrompt = buildMissingChapterHeaderRepairPrompt(candidate);
  const prompt = safetyRefused ? `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${rawPrompt}` : rawPrompt;
  const response = await send(host, job, prompt, signal, false, false, { forceFreshChat: true });
  if (isSafetyRefusalResponse(response)) {
    throw new ChatGptSafetyRefusalError(`${v3ProviderLabel(job)} từ chối kiểm định tiêu đề chương: "${response.slice(0, 160)}"`);
  }

  const parsed = parseMissingChapterHeaderRepairResponse(response, candidate.chapterNumber);
  if (!parsed.ok) {
    host.logActivity(job, `V3 · Từ chối ghép bù tiêu đề Chương ${candidate.chapterNumber}: ${parsed.reason}`, 'warning', segment);
    return { ok: false, rejectedForOpeningGap: true, reason: parsed.reason };
  }

  const normalizedHeader = normalizeVietnamesePunctuation(parsed.headerLine.trim());
  const repairedText = `${normalizedHeader}\n\n${translatedText.trimStart()}`;
  host.logActivity(
    job,
    `V3 · Đã kiểm định đủ nội dung mở đầu và ghép chuẩn tiêu đề "${normalizedHeader}".`,
    'info',
    segment,
  );
  return { ok: true, repairedText };
}

async function recoverWebInfrastructureFailure(
  host: Host,
  job: Host,
  segment: Host | undefined,
  error: unknown,
  signal: AbortSignal,
): Promise<'recovered' | 'rotated' | 'unrecoverable'> {
  if (signal.aborted || effectiveExecutionMode(job) === 'api') return 'unrecoverable';
  const provider = String(job.aiProvider || job.provider || 'chatgpt');
  const providerLabel =
    provider === 'qwen'
      ? 'Qwen AI'
      : provider === 'kimi'
        ? 'Kimi AI'
        : provider === 'deepseek'
          ? 'DeepSeek AI'
          : provider === 'gemini'
            ? 'Gemini AI'
            : 'ChatGPT';

  if (provider === 'deepseek' && isConversationVerificationError(error)) {
    return 'unrecoverable';
  }
  if (errorHasName(error, 'AiAccountRotatedError')) {
    const key = segment?.id || 'global';
    job.pageReloadRecoveryAttempts ??= {};
    job.browserRestartRecoveryAttempts ??= {};
    // On quota rotation to a fresh account, avoid resetting full reload/restart loops infinitely; allow at most 1 clean reload only if not used.
    if ((job.pageReloadRecoveryAttempts[key] ?? 0) > 0) {
      job.pageReloadRecoveryAttempts[key] = MAX_V3_PAGE_RELOAD_RECOVERIES;
    }
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.browserRecycleSegmentCount = 0;
    job.browserRecyclePending = false;
    resetChatGptWebChatState(job);
    host.logActivity(
      job,
      `V3 · ${providerLabel} tự động đổi sang tài khoản kế tiếp (${fullErrorMessage(error)}) — thử lại sạch đoạn hiện tại.`,
      'warning',
      segment,
    );
    await host.checkpoint(job);
    return 'rotated';
  }
  if (isWebAuthOrQuotaTerminalError(error)) {
    return 'unrecoverable';
  }
  if (errorHasName(error, 'ChatGptNonRetryableSafetyError') && !isConversationVerificationError(error)) {
    return 'unrecoverable';
  }

  const adapter = host.getAiAdapter ? host.getAiAdapter(job) : host.dependencies?.chatGpt;
  if (!adapter) return 'unrecoverable';

  const key = segment?.id || 'global';
  job.pageReloadRecoveryAttempts ??= {};
  job.browserRestartRecoveryAttempts ??= {};
  const v3State = (job.pipelineV3 ??= {}) as Host;
  const wrapAroundMap = (v3State.wrapAroundRotationAttempts ??= {}) as Record<string, number>;
  const contextResetMap = (v3State.contextLimitResetAttempts ??= {}) as Record<string, number>;
  const reloadUsed = Math.max(0, Math.trunc(job.pageReloadRecoveryAttempts[key] ?? 0));
  const restartUsed = Math.max(0, Math.trunc(job.browserRestartRecoveryAttempts[key] ?? 0));
  const detail = fullErrorMessage(error);
  const isRateLimit = /HTTP\s*429|tạm giới hạn|rate limit|too many requests/iu.test(detail);
  const isReasoningAndSendDisabled = /Suy luận:disabled[\s\S]*Gửi:aria-disabled/iu.test(detail);
  const isContextWindowLimitError =
    errorHasName(error, 'ChatGptFreshChatRecoveryError')
    && /(?:cửa sổ ngữ cảnh (?:này )?đã đầy|ngữ cảnh đã đầy|context window is full|cuộc trò chuyện (?:này )?quá dài|conversation is too long|this conversation is too long|đã đạt giới hạn cuộc trò chuyện|reached the (?:message|conversation) limit|please start a new chat|bắt đầu một cuộc trò chuyện mới để tiếp tục)/iu.test(
      detail,
    );

  // Chạm trần ngữ cảnh của đoạn chat đang mở -> xóa chat cũ và mở chat mới luôn (tránh reload vô ích trên chat đã đầy).
  if (isContextWindowLimitError && (contextResetMap[key] ?? 0) < 1 && typeof adapter.startNewConversation === 'function') {
    contextResetMap[key] = (contextResetMap[key] ?? 0) + 1;
    resetChatGptWebChatState(job);
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    host.logActivity(
      job,
      `V3 · Đoạn chat hiện tại đã chạm trần ngữ cảnh ${providerLabel} — xóa chat cũ và mở chat mới ngay để chạy tiếp.`,
      'warning',
      segment,
    );
    await host.checkpoint(job);
    try {
      await adapter.startNewConversation();
      job.conversationInitialized = true;
      await host.checkpoint(job);
      return 'recovered';
    } catch (freshErr) {
      host.logActivity(
        job,
        `V3 · Chưa chuyển thẳng sang chat mới được (${fullErrorMessage(freshErr)}); chuyển sang bước khôi phục kế tiếp.`,
        'warning',
        segment,
      );
    }
  }

  // Tầng 1: Tải lại trang sạch một lần trước khi gửi lại (tránh lặp mù trên tab lỗi)
  if (reloadUsed < MAX_V3_PAGE_RELOAD_RECOVERIES && typeof adapter.reloadForRecovery === 'function') {
    job.pageReloadRecoveryAttempts[key] = reloadUsed + 1;
    resetChatGptWebChatState(job);
    host.logActivity(
      job,
      `V3 · Khôi phục phiên ${providerLabel} mức 1/2 (tải lại trang sạch): ${detail}`,
      'warning',
      segment,
    );
    await host.checkpoint(job);
    await sleepAbortable(isRateLimit ? 5000 : 400, signal);
    try {
      await adapter.reloadForRecovery();
      await host.checkpoint(job);
      return 'recovered';
    } catch (reloadErr) {
      host.logActivity(
        job,
        `V3 · Tải lại trang ${providerLabel} chưa xong (${fullErrorMessage(reloadErr)}); chuyển sang bước khôi phục kế tiếp.`,
        'warning',
        segment,
      );
      job.pageReloadRecoveryAttempts[key] = MAX_V3_PAGE_RELOAD_RECOVERIES;
    }
  }

  // Nếu sau khi tải lại vẫn kẹt đúng Suy luận:disabled + Gửi:aria-disabled (ngưỡng chu kỳ ~75 lượt),
  // bỏ qua bước khởi động lại toàn trình duyệt để chuyển thẳng sang xoay tài khoản, tiết kiệm ~20-25s mỗi lượt.
  if (
    restartUsed < MAX_V3_BROWSER_RESTART_RECOVERIES
    && reloadUsed >= MAX_V3_PAGE_RELOAD_RECOVERIES
    && isReasoningAndSendDisabled
  ) {
    job.browserRestartRecoveryAttempts[key] = MAX_V3_BROWSER_RESTART_RECOVERIES;
    host.logActivity(
      job,
      `V3 · Sau tải lại vẫn kẹt Suy luận:disabled + Gửi:aria-disabled — bỏ qua khởi động lại trình duyệt để xoay tài khoản ngay.`,
      'warning',
      segment,
    );
  } else if (restartUsed < MAX_V3_BROWSER_RESTART_RECOVERIES && typeof adapter.restartForRecovery === 'function') {
    // Tầng 2: Khởi động lại sạch Edge context cho lỗi kẹt trình duyệt / crash thật (giữ nguyên profile đăng nhập)
    job.browserRestartRecoveryAttempts[key] = restartUsed + 1;
    host.logActivity(
      job,
      `V3 · Khôi phục phiên ${providerLabel} mức 2/2 (khởi động lại sạch trình duyệt, giữ nguyên đăng nhập): ${detail}`,
      'warning',
      segment,
    );
    job.conversationInitialized = false;
    job.conversationHasBasePrompt = false;
    job.browserRecycleSegmentCount = 0;
    job.browserRecyclePending = false;
    resetChatGptWebChatState(job);
    await host.checkpoint(job);
    try {
      await adapter.restartForRecovery();
      await sleepAbortable(isRateLimit ? 5000 : 500, signal);
      await host.checkpoint(job);
      return 'recovered';
    } catch (restartErr) {
      host.logActivity(
        job,
        `V3 · Không thể khởi động lại trình duyệt ${providerLabel}: ${fullErrorMessage(restartErr)}`,
        'warning',
        segment,
      );
      return 'unrecoverable';
    }
  }

  // Tầng 3: Xoay sang tài khoản kế tiếp; nếu đã xoay hết vòng các tài khoản, thử lại thêm 1 vòng sau hạ nhiệt ngắn
  const hasForeignOrMultiMessageRisk = /(?:có nhiều tin nhắn|không tìm thấy marker sở hữu|không có marker sở hữu)/iu.test(
    detail,
  );
  const isStalledComposerError =
    /ô nhập vẫn còn|nút gửi không phản hồi|chưa tiếp nhận tin nhắn/iu.test(detail) &&
    !isConversationVerificationError(error);
  const isCleanInitialChatFailure =
    !hasForeignOrMultiMessageRisk &&
    /(?:không xác minh được tin nhắn đầu tiên|chưa cấp url \/c\/|gặp lỗi máy chủ\/mạng khi tạo chat|HTTP\s*(?:429|403|401))/iu.test(
      detail,
    );
  if (
    provider === 'chatgpt' &&
    (isStalledComposerError || isCleanInitialChatFailure) &&
    typeof adapter.rotateAccountOnStalledSubmit === 'function'
  ) {
    try {
      let usedWrapAround = false;
      let rotatedTo = await adapter.rotateAccountOnStalledSubmit(detail);
      if (!rotatedTo && (wrapAroundMap[key] ?? 0) < 1) {
        const wrapDelayMs = isReasoningAndSendDisabled ? 15_000 : 10_000;
        host.logActivity(
          job,
          `V3 · Đã thử hết vòng tài khoản ChatGPT trên đoạn này — chờ ${Math.round(wrapDelayMs / 1000)}s hạ nhiệt trước khi quay lại thử vòng 2.`,
          'warning',
          segment,
        );
        await sleepAbortable(wrapDelayMs, signal);
        rotatedTo = await adapter.rotateAccountOnStalledSubmit(detail, { allowCooldownWrapAround: true });
        if (rotatedTo) {
          usedWrapAround = true;
          wrapAroundMap[key] = (wrapAroundMap[key] ?? 0) + 1;
        }
      }
      if (rotatedTo) {
        // Tài khoản dự phòng ở vòng 1 được phép 1 lần reload nếu gặp lỗi mạng thoáng qua (không restart toàn Edge);
        // vòng quay lại (wrap-around) chỉ thử 1 lần sạch để tránh lặp vô hạn.
        job.pageReloadRecoveryAttempts[key] = usedWrapAround ? MAX_V3_PAGE_RELOAD_RECOVERIES : 0;
        job.browserRestartRecoveryAttempts[key] = MAX_V3_BROWSER_RESTART_RECOVERIES;
        job.conversationInitialized = false;
        job.conversationHasBasePrompt = false;
        job.browserRecycleSegmentCount = 0;
        job.browserRecyclePending = false;
        resetChatGptWebChatState(job);
        host.logActivity(
          job,
          usedWrapAround
            ? `V3 · Quay lại tài khoản "${rotatedTo}" cho vòng dự phòng thứ 2 trên đoạn hiện tại.`
            : `V3 · Tự động xoay sang tài khoản "${rotatedTo}" và thử lại sạch.`,
          'warning',
          segment,
        );
        await host.checkpoint(job);
        return 'rotated';
      }
    } catch (rotateErr) {
      host.logActivity(
        job,
        `V3 · Không thể xoay tài khoản ChatGPT dự phòng: ${fullErrorMessage(rotateErr)}`,
        'warning',
        segment,
      );
    }
  }

  return 'unrecoverable';
}

async function send(
  host: Host,
  job: Host,
  prompt: string,
  signal: AbortSignal,
  analysis: boolean,
  reasoning = false,
  options: { forceFreshChat?: boolean; webChatRole?: WebChatRole; projectedNext?: { chars?: number; tokens?: number } } = {},
): Promise<string> {
  if (signal.aborted) throw signal.reason;
  const adapter = host.getAiAdapter ? host.getAiAdapter(job) : host.dependencies.chatGpt;
  await adapter.ensureReady();
  const activeMode = effectiveExecutionMode(job);
  const isQwenWeb = activeMode !== 'api' && (job.aiProvider || job.provider) === 'qwen';
  const isChatGptWeb = isChatGptWebJob(job);
  const webRole: WebChatRole = options.webChatRole ?? (analysis ? 'scout' : 'translation');
  if (activeMode !== 'api') {
    if (isQwenWeb) {
      const state = (job.pipelineV3 ?? {}) as Host;
      const turns = Number(state.qwenChatTurns ?? 0);
      const chars = Number(state.qwenChatChars ?? 0);
      const canReuseRunnerFreshChat = !state.qwenChatActive && job.conversationInitialized === true && Number(job.conversationSegmentCount ?? 0) === 0;
      const needsFresh =
        Boolean(options.forceFreshChat) ||
        (!state.qwenChatActive && !canReuseRunnerFreshChat) ||
        job.conversationInitialized === false ||
        Boolean(state.qwenNeedsFreshChat) ||
        turns >= QWEN_V3_CHAT_MAX_TURNS ||
        chars >= QWEN_V3_CHAT_MAX_CHARS;
      if (needsFresh) {
        await adapter.startNewConversation();
        job.conversationInitialized = true;
        job.conversationSegmentCount = 0;
        job.conversationAccumulatedCharacters = 0;
        state.qwenChatActive = true;
        state.qwenNeedsFreshChat = false;
        state.qwenChatTurns = 0;
        state.qwenChatChars = 0;
      } else if (canReuseRunnerFreshChat) {
        state.qwenChatActive = true;
        state.qwenNeedsFreshChat = false;
        state.qwenChatTurns = 0;
        state.qwenChatChars = 0;
      }
    } else if (isChatGptWeb) {
      const state = (job.pipelineV3 ?? {}) as Host;
      const estimatedNext = options.projectedNext ?? {
        chars: prompt.length + (analysis ? CHATGPT_V3_SCOUT_ESTIMATED_REPLY_CHARS : 0),
        tokens: estimateChatGptWebTokens(prompt) + (analysis ? CHATGPT_V3_SCOUT_ESTIMATED_REPLY_TOKENS : 0),
      };
      const reuse = !options.forceFreshChat && canReuseChatGptWebChat(job, webRole, estimatedNext);
      if (!reuse) {
        await adapter.startNewConversation();
        job.conversationInitialized = true;
        state.chatGptWebChatActive = false;
        state.chatGptWebChatRole = webRole;
        state.chatGptWebChatTurns = 0;
        state.chatGptWebChatChars = 0;
        state.chatGptWebChatTokens = 0;
        state.chatGptWebChatNeedsFresh = false;
      }
    } else {
      await adapter.startNewConversation();
    }
  }
  const audit = (job.pipelineV3.audit ??= []);
  const row: Host = {
    stage: job.pipelineV3.stage,
    startedAt: new Date().toISOString(),
    promptHash: sourceHash(prompt),
    promptCharacters: prompt.length,
  };
  audit.push(row);
  const directory = process.env.TDT_V3_AUDIT_DIR
    ? path.join(path.resolve(process.env.TDT_V3_AUDIT_DIR), job.id)
    : undefined;
  const prefix = String(audit.length).padStart(3, '0');
  if (directory) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, prefix + '-prompt.txt'), prompt);
  }
  try {
    const result = await adapter.sendAndWait(prompt, {
      signal,
      timeoutMs: analysis ? 600000 : 900000,
      reasoning,
      onNotice: (message: string, tone = 'warning') => {
        host.logActivity(job, `V3 · ${message}`, tone);
      },
    });
    row.responseCharacters = result.length;
    row.status = 'received';
    if (isQwenWeb && job.pipelineV3) {
      job.pipelineV3.qwenChatActive = true;
      job.pipelineV3.qwenNeedsFreshChat = false;
      job.pipelineV3.qwenChatTurns = Number(job.pipelineV3.qwenChatTurns ?? 0) + 1;
      job.pipelineV3.qwenChatChars = Number(job.pipelineV3.qwenChatChars ?? 0) + prompt.length + result.length;
    } else if (isChatGptWeb && job.pipelineV3) {
      if (options.forceFreshChat) {
        job.pipelineV3.chatGptWebChatActive = false;
        job.pipelineV3.chatGptWebChatNeedsFresh = true;
      } else {
        job.pipelineV3.chatGptWebChatActive = true;
        job.pipelineV3.chatGptWebChatRole = webRole;
        job.pipelineV3.chatGptWebChatNeedsFresh = false;
        job.pipelineV3.chatGptWebChatTurns = Number(job.pipelineV3.chatGptWebChatTurns ?? 0) + 1;
        job.pipelineV3.chatGptWebChatChars =
          Number(job.pipelineV3.chatGptWebChatChars ?? 0) + prompt.length + result.length;
        job.pipelineV3.chatGptWebChatTokens =
          Number(job.pipelineV3.chatGptWebChatTokens ?? 0)
          + estimateChatGptWebTokens(prompt)
          + estimateChatGptWebTokens(result);
      }
    }
    if (directory) await fs.writeFile(path.join(directory, prefix + '-response.txt'), result);
    return result;
  } catch (e) {
    row.status = 'error';
    row.error = String(e);
    if (isQwenWeb && job.pipelineV3) {
      job.pipelineV3.qwenNeedsFreshChat = true;
    } else if (isChatGptWeb) {
      resetChatGptWebChatState(job);
    }
    throw e;
  } finally {
    row.finishedAt = new Date().toISOString();
    if (directory) await fs.writeFile(path.join(directory, 'requests.json'), JSON.stringify(audit, null, 2));
  }
}

/**
 * Bước 1 (Khởi tạo): Khôi phục cơ chế trinh sát AI chuẩn ban đầu của Tool.
 * Quét ngữ cảnh xuất hiện, gửi AI thẩm định và lọc qua isNonEntityOrCommonWord để lấy 100% nhân vật chuẩn.
 */
async function bootstrap(host: Host, job: Host, signal: AbortSignal): Promise<void> {
  const state = job.pipelineV3 as State;
  if (state.bootstrapDone) return;
  const chapters = splitChapters(job.sourceText);
  host.logActivity(
    job,
    `V3 · Bước 1: Khởi tạo bộ nhớ nhân vật toàn bộ ${chapters.length} chương theo cơ chế trinh sát AI chuẩn...`,
    'info',
  );

  // Nạp từ job.memory sạch vào registry (tự động lọc sạch 100% qua isNonEntityOrCommonWord)
  state.registry = seedRegistry(job.memory);

  // Fallback an toàn nếu chưa có nhân vật nào trong memory (chỉ lấy tên chắc chắn, lọc triệt để qua isNonEntityOrCommonWord)
  if (state.registry.characters.length === 0) {
    const minOccur = chapters.length >= 20 ? 5 : 3;
    const candidates = scanBookForEntities(
      chapters.map((c, index) => ({ index, sourceText: c.text })),
      { minOccurrences: minOccur, maxCandidates: 60 },
    );
    for (const c of candidates) {
      if (chapters.length >= 2 && c.chapterIndices && c.chapterIndices.length < 2) continue;
      if (isGenericNameForm(c.chinese)) continue;
      const reading = transcribeHanViet(c.chinese) || transcribeHanViet(tify(c.chinese));
      if (!reading) continue;
      if (isToolFilterCommonNounOrTitle(c.chinese, reading)) continue;
      const normChinese = normalizeChineseNameForMatching(c.chinese);
      const existing = state.registry.characters.find(
        (x) =>
          x.source === c.chinese ||
          (normalizeChineseNameForMatching(x.source) === normChinese &&
            x.vi.normalize('NFC').toLowerCase() === reading.normalize('NFC').toLowerCase()),
      );
      if (!existing) {
        const id = 'C' + String(state.registry.characters.length + 1).padStart(5, '0');
        state.registry.characters.push({
          id,
          source: c.chinese,
          vi: reading,
          kind: 'person',
          gender: 'unknown',
          role: '',
          forms: [{ id: 'F01', source: c.chinese, vi: reading, kind: 'name', evidence: [] }],
        });
      }
    }
  }

  state.bootstrapDone = true;
  state.stage = 'ready';
  memoryProjection(job);
  await host.saveJobMemory(job);
  await host.checkpoint(job);
  host.logActivity(
    job,
    `V3 · Đã tạo bộ nhớ ban đầu chuẩn xác với ${state.registry.characters.length} nhân vật (đã lọc sạch 100% từ rác). Sẵn sàng dịch từng chương.`,
    'info',
  );
}

async function executeClusterScout(
  host: Host,
  job: Host,
  startIndex: number,
  signal: AbortSignal,
  services: PipelineServices,
): Promise<void> {
  const isChatGptWeb = isChatGptWebJob(job);
  const maxWaves = isChatGptWeb ? CHATGPT_V3_SCOUT_WAVE_MAX_CLUSTERS : 1;
  let cursor = startIndex;

  for (let wave = 0; wave < maxWaves; wave++) {
    if (signal.aborted || cursor >= job.segments.length) break;
    if (wave > 0 && !canReuseChatGptWebChat(job, 'scout')) break;
    const outcome = await executeSingleClusterScoutPass(host, job, cursor, signal, services, wave > 0);
    if (outcome.done || outcome.hadIntegrityIssue || outcome.reachedChatBudget || outcome.nextIndex <= cursor) break;
    cursor = outcome.nextIndex;
  }
}

async function executeSingleClusterScoutPass(
  host: Host,
  job: Host,
  startIndex: number,
  signal: AbortSignal,
  _services: PipelineServices,
  isWaveContinuation = false,
): Promise<{ done: boolean; nextIndex: number; hadIntegrityIssue: boolean; reachedChatBudget?: boolean }> {
  const state = job.pipelineV3 as State;
  const segmentsToScout: Host[] = [];
  let totalChars = 0;
  const mode = effectiveExecutionMode(job);
  const provider = job.aiProvider || job.provider || 'chatgpt';

  // Nguồn giới hạn chuẩn duy nhất từ aiProviderLimits:
  // - Gemini API: 50.000 ký tự (context 1M token)
  // - DeepSeek API: 36.000 ký tự (context 64k-128k token)
  // - Web AI (ChatGPT Web): 4.000 ký tự (đảm bảo prompt nhẹ, không quá tải browser)
  const limits = getProviderLimits(provider, mode);
  const maxClusterChars = limits.maxClusterScoutChars;
  const maxSegmentsInCluster = Infinity;

  for (let idx = startIndex; idx < job.segments.length; idx++) {
    const s = job.segments[idx];
    if (s.status === 'completed' || s.preparedV3?.scoutDone) continue;
    if (segmentsToScout.length > 0 && totalChars + s.sourceText.length > maxClusterChars) {
      break;
    }
    segmentsToScout.push(s);
    totalChars += s.sourceText.length;
    if (segmentsToScout.length >= maxSegmentsInCluster) {
      break;
    }
  }

  if (segmentsToScout.length === 0) {
    return { done: true, nextIndex: job.segments.length, hadIntegrityIssue: false };
  }
  const clusterNextIndex = segmentsToScout[segmentsToScout.length - 1]!.index + 1;

  const knownEntities = state.registry.characters.map((c) => ({
    chinese: c.source,
    vietnamese: c.vi,
    gender: c.gender,
    aliases: c.forms.filter((f) => f.source !== c.source).map((f) => `${f.source} -> ${f.vi}`),
  }));
  const knownLocations = (state.registry.locations || []).map((l) => ({
    chinese: l.source,
    vietnamese: l.vi,
  }));

  const segmentInputs = segmentsToScout.map((s) => ({
    segmentId: s.id,
    sourceText: s.sourceText,
    chapterNumber: s.index + 1,
  }));
  const clusterSourceCombined = segmentInputs.map((s) => s.sourceText).join('\n');
  const maxKnownListChars = mode === 'api'
    ? 60_000
    : Math.max(1200, Math.floor((limits.safeTotalMessageChars - totalChars - 3600) * 0.7));
  const surnameRulesText = buildSurnameRulesText(state.registry.characters, clusterSourceCombined);

  if (isWaveContinuation) {
    const candidatePrompt = compileClusterScoutPrompt({
      segments: segmentInputs,
      knownEntities,
      knownLocations,
      surnameRulesText,
      maxKnownListChars,
      compactContinuationTurn: true,
    });
    const projectedWave = {
      chars: candidatePrompt.length + CHATGPT_V3_SCOUT_ESTIMATED_REPLY_CHARS,
      tokens: estimateChatGptWebTokens(candidatePrompt) + CHATGPT_V3_SCOUT_ESTIMATED_REPLY_TOKENS,
    };
    if (!canReuseChatGptWebChat(job, 'scout', projectedWave)) {
      const v3State = (job.pipelineV3 ?? {}) as Host;
      host.logActivity(
        job,
        `V3 · Chat trinh sát đã đầy mức an toàn (~${Number(v3State.chatGptWebChatTokens ?? 0).toLocaleString('vi-VN')} tokens / ${Number(v3State.chatGptWebChatTurns ?? 0)} lượt) — chuyển sang xóa chat trinh sát và bắt đầu dịch.`,
        'info',
        job.segments[startIndex],
      );
      return { done: false, nextIndex: startIndex, hadIntegrityIssue: false, reachedChatBudget: true };
    }
  }

  state.stage = 'analysis';
  const startNum = segmentsToScout[0]!.index + 1;
  const endNum = segmentsToScout[segmentsToScout.length - 1]!.index + 1;
  host.logActivity(
    job,
    `V3 · Trinh sát chùm (${segmentsToScout.length} chương: đoạn ${startNum} đến ${endNum}, ~${totalChars} chữ): Khóa tên riêng, địa danh và lọc rác toàn cụm...`,
    'info',
    job.segments[startIndex],
  );
  await host.checkpoint(job);

  let scoutData: Record<string, unknown> | null = null;
  let scoutAttempts = 0;
  const maxScoutAttempts = 2;
  let clusterSafetyRefused = false;
  let clusterInfraRecoveries = 0;
  let clusterAccountRotations = 0;
  const maxClusterRotations = await maxV3AccountRotations(host, job);

  while (scoutAttempts < maxScoutAttempts) {
    scoutAttempts++;
    try {
      const compactWave = isWaveContinuation && canReuseChatGptWebChat(job, 'scout') && scoutAttempts === 1 && !clusterSafetyRefused;
      const scoutPrompt = compileClusterScoutPrompt({
        segments: segmentInputs,
        knownEntities,
        knownLocations,
        surnameRulesText,
        maxKnownListChars,
        compactContinuationTurn: compactWave,
      });
      const baseScout = clusterSafetyRefused
        ? `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${scoutPrompt}`
        : scoutPrompt;
      const currentPrompt = scoutAttempts > 1 && !clusterSafetyRefused
        ? `${baseScout}\n\nLƯU Ý BẮT BUỘC: Lần trước định dạng trả lời không phải JSON. BẮT BUỘC chỉ trả về duy nhất 1 khối JSON chuẩn, tuyệt đối không dịch văn bản hay thêm bất kỳ lời dẫn nào!`
        : baseScout;
      const projectedScout = {
        chars: currentPrompt.length + CHATGPT_V3_SCOUT_ESTIMATED_REPLY_CHARS,
        tokens: estimateChatGptWebTokens(currentPrompt) + CHATGPT_V3_SCOUT_ESTIMATED_REPLY_TOKENS,
      };
      const scoutResponse = await send(
        host,
        job,
        currentPrompt,
        signal,
        true,
        false,
        {
          forceFreshChat: clusterSafetyRefused || scoutAttempts > 1,
          webChatRole: 'scout',
          projectedNext: projectedScout,
        },
      );
      if (isSafetyRefusalResponse(scoutResponse)) {
        throw new ChatGptSafetyRefusalError(`AI từ chối trinh sát chùm vì lý do an toàn: "${scoutResponse.slice(0, 160)}"`);
      }
      scoutData = parseProtocolJson(scoutResponse);
      break;
    } catch (scoutErr) {
      if (signal.aborted) throw signal.reason;
      if (isMessageTooLongError(scoutErr)) {
        host.logActivity(
          job,
          `V3 · Prompt trinh sát chùm vượt giới hạn ChatGPT (${fullErrorMessage(scoutErr)}). Chuyển sang trinh sát lẻ từng đoạn nhỏ hơn.`,
          'warning',
          job.segments[startIndex],
        );
        return { done: true, nextIndex: clusterNextIndex, hadIntegrityIssue: true };
      }
      if (isFatalOrInfraWebError(job, scoutErr)) {
        const outcome = await recoverWebInfrastructureFailure(host, job, job.segments[startIndex], scoutErr, signal);
        if (outcome === 'rotated' && clusterAccountRotations < maxClusterRotations) {
          clusterAccountRotations += 1;
          clusterInfraRecoveries = 0;
          scoutAttempts = Math.max(0, scoutAttempts - 1);
          continue;
        }
        if (outcome === 'recovered' && clusterInfraRecoveries < 2) {
          clusterInfraRecoveries += 1;
          scoutAttempts = Math.max(0, scoutAttempts - 1);
          continue;
        }
        throw scoutErr;
      }
      if (isSafetyRefusalError(scoutErr)) {
        clusterSafetyRefused = true;
      }
      host.logActivity(
        job,
        `V3 · Trinh sát chùm chưa nhận được JSON hợp lệ (thử lần ${scoutAttempts}/${maxScoutAttempts}): ${fullErrorMessage(scoutErr)}`,
        'warning',
        job.segments[startIndex],
      );
      if (scoutAttempts < maxScoutAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  // NGUYÊN TẮC BẢO TOÀN TÍNH TOÀN VẸN:
  // Nếu AI trả về lỗi sau số lần thử, TUYỆT ĐỐI KHÔNG giả định integrity = "ok" và KHÔNG đánh dấu scoutDone.
  // Thay vào đó, để từng phân đoạn tự động fallback sang Lượt 1 trinh sát riêng lẻ để đảm bảo an toàn tuyệt đối!
  if (!scoutData) {
    host.logActivity(
      job,
      `V3 · Trinh sát chùm không nhận được JSON sau ${maxScoutAttempts} lần thử. Giữ nguyên trạng thái để từng phân đoạn tự trinh sát độc lập ở Lượt 1.`,
      'warning',
      job.segments[startIndex],
    );
    return { done: true, nextIndex: clusterNextIndex, hadIntegrityIssue: true };
  }

  // 1. Ánh xạ kết quả integrity và garbage riêng biệt theo từng segmentId
  const rawSegments = Array.isArray(scoutData.segments) ? (scoutData.segments as any[]) : [];
  const segResultMap = new Map<string, any>();
  for (const segRes of rawSegments) {
    if (segRes && typeof segRes === 'object') {
      if (segRes.segmentId) {
        const idStr = String(segRes.segmentId).trim();
        segResultMap.set(idStr, segRes);
        // Hỗ trợ cả key bỏ tiền tố 'V3-'
        if (idStr.startsWith('V3-')) {
          segResultMap.set(idStr.slice(3), segRes);
        }
      }
    }
  }

  const globalIntegrity = (scoutData.integrity || {}) as { status?: string; reason?: string };
  const globalGarbage = (Array.isArray(scoutData.garbage) ? scoutData.garbage : []) as GarbageSnippet[];

  let successfulScoutCount = 0;
  let totalGarbageChars = 0;

  for (const s of segmentsToScout) {
    const segRes = segResultMap.get(s.id)
      || segResultMap.get(s.id.replace(/^V3-/u, ''))
      || (segmentsToScout.length === 1 && (scoutData.integrity || Array.isArray(scoutData.garbage)) ? scoutData : null);

    if (!segRes) {
      host.logActivity(
        job,
        `V3 · Trinh sát chùm: AI không trả dữ liệu cho phân đoạn ${s.id}. Chuyển sang trinh sát riêng ở Lượt 1.`,
        'warning',
        s,
      );
      s.preparedV3 = { cleanSource: s.sourceText, scoutDone: false };
      continue;
    }

    const integrity = (segRes.integrity || globalIntegrity) as { status?: string; reason?: string };
    let integrityStatus = (integrity.status || 'uncertain').toLowerCase().trim();

    // Phân đoạn con (-P1, -P2, ...) của một chương dài đương nhiên kết thúc giữa chừng, không coi là truncated/uncertain
    const isSubPart = s.id.includes('-P');
    if (isSubPart && (integrityStatus === 'truncated' || integrityStatus === 'uncertain')) {
      integrityStatus = 'ok';
    }

    // Phân đoạn hoàn chỉnh (status === "ok") hoặc có thể tự phục hồi: lọc rác cục bộ của đúng phân đoạn đó
    const segGarbage = (Array.isArray(segRes.garbage) ? segRes.garbage : globalGarbage) as GarbageSnippet[];
    let cleanSource = stripCrawlerNoise(s.sourceText);
    if (segGarbage.length > 0) {
      const beforeLen = cleanSource.length;
      cleanSource = removeGarbageSnippets(cleanSource, segGarbage);
      totalGarbageChars += (beforeLen - cleanSource.length);
    }
    if (/[，,]([”"』」\s]*)$/u.test(cleanSource.trimEnd())) {
      cleanSource = cleanSource.trimEnd().replace(/[，,]([”"』」\s]*)$/u, '。$1');
    }

    const integrityCheck = classifyScoutIntegrity(
      cleanSource,
      integrity,
      segGarbage.length,
      isSubPart,
      800,
    );
    integrityStatus = integrityCheck.status;
    cleanSource = integrityCheck.cleanSource;

    // Nếu phát hiện chương bị cụt (truncated), lẫn truyện/quảng cáo (corrupted) hoặc chưa rõ (uncertain):
    // TUYỆT ĐỐI KHÔNG đánh dấu scoutDone = true!
    if (['truncated', 'corrupted', 'refetch', 'uncertain'].includes(integrityStatus)) {
      host.logActivity(
        job,
        `V3 · Trinh sát chùm phát hiện phân đoạn ${s.id} không nguyên vẹn (${integrityStatus}): ${integrity.reason || 'cần kiểm tra lại'}. Tạm dừng phân đoạn này để xử lý riêng ở Lượt 1.`,
        'warning',
        s,
      );
      s.preparedV3 = {
        cleanSource: s.sourceText,
        scoutDone: false,
      };
      continue;
    }

    const sceneSummary = typeof segRes.sceneSummary === 'string' ? segRes.sceneSummary.trim() : undefined;
    const rawSceneState = typeof segRes.sceneState === 'string' ? segRes.sceneState.toLowerCase().trim() : '';
    const sceneState = rawSceneState === 'tense' || rawSceneState === 'hostile' ? 'tense' : 'normal';

    s.preparedV3 = {
      cleanSource,
      scoutDone: true,
      ...(sceneSummary ? { sceneSummary } : {}),
      sceneState,
    };
    s.sourceText = cleanSource;
    successfulScoutCount++;
  }

  const clusterStartChapter = parseSegmentChapterNumber(segmentsToScout[0]?.id || '');
  const { newCharCount, newLocCount } = applyScoutDiscoveriesToRegistry(
    state,
    scoutData,
    rawSegments,
    clusterStartChapter,
  );

  host.logActivity(
    job,
    `V3 · Đã trinh sát xong chùm ${segmentsToScout.length} chương (${successfulScoutCount}/${segmentsToScout.length} đạt chuẩn toàn vẹn): Thêm ${newCharCount} nhân vật, ${newLocCount} địa danh, lọc sạch ${totalGarbageChars} ký tự rác.`,
    'info',
    job.segments[startIndex],
  );

  memoryProjection(job);
  await host.saveJobMemory(job);
  await host.checkpoint(job);
  return {
    done: false,
    nextIndex: clusterNextIndex,
    hadIntegrityIssue: successfulScoutCount < segmentsToScout.length,
  };
}

async function flushPendingHanRepairs(
  host: Host,
  job: Host,
  signal: AbortSignal,
  checkpointName: string,
): Promise<void> {
  const state = job.pipelineV3 as State;
  const queue = state.pendingHanRepairs;
  if (!queue || queue.length === 0) return;

  const allTargets: Array<{ targetId: string; sentence: string; segmentIndex: number; origTarget: LocalizedHanTarget }> = [];
  for (const item of queue) {
    for (const t of item.targets) {
      allTargets.push({
        targetId: t.targetId,
        sentence: t.text,
        segmentIndex: item.segmentIndex,
        origTarget: t,
      });
    }
  }

  if (allTargets.length === 0) {
    state.pendingHanRepairs = [];
    return;
  }

  host.logActivity(
    job,
    `V3 · Tiến hành đợt sửa lỗi chữ Hán ${checkpointName}: Gửi 1 mẻ duy nhất sửa toàn bộ ${allTargets.length} câu tích lũy...`,
    'info',
  );

  const repairPrompt = buildLocalizedHanRepairPrompt({
    basePrompt: `[TDT_V3_TRANSLATION]\n${job.customPrompt || job.resolvedPrompt}`,
    targets: allTargets.map((t) => ({ targetId: t.targetId, sentence: t.sentence })),
    attempt: 1,
    hanSample: '',
    includeBasePrompt: true,
  });

  try {
    const useReasoningRepair =
      (job.aiProvider === 'chatgpt' || job.aiProvider === 'qwen') && effectiveExecutionMode(job) !== 'api';
    const repairResponse = await send(host, job, repairPrompt, signal, false, useReasoningRepair, {
      forceFreshChat: true,
    });
    const parsed = localizedRepairBatchResponseError(repairResponse, allTargets.map((t) => ({ targetId: t.targetId, text: t.sentence, start: 0, end: 0 })));
    const successfullyRepairedIds = new Set<string>();

    if (!parsed.error && parsed.replacements && parsed.replacements.size > 0) {
      for (const item of queue) {
        const seg = job.segments[item.segmentIndex];
        if (seg && seg.translatedText) {
          const segReplacements = new Map<string, string>();
          for (const t of item.targets) {
            const rep = parsed.replacements.get(t.targetId);
            if (rep) {
              segReplacements.set(t.targetId, rep);
            }
          }
          if (segReplacements.size > 0) {
            const updated = replaceLocalizedTargets(seg.translatedText, item.targets, segReplacements);
            seg.translatedText = updated;
            for (const [targetId] of segReplacements) {
              successfullyRepairedIds.add(targetId);
            }
          }
        }
      }
    }

    // NGUYÊN TẮC BẢO TOÀN HÀNG ĐỢI SỬA CHỮ HÁN:
    // Tuyệt đối không xóa toàn bộ queue nếu có câu chưa sửa xong.
    // Chỉ loại bỏ các câu đã sửa thành công; giữ lại các câu còn thiếu/lỗi để đợt sau tiếp tục sửa.
    const remainingQueue: typeof state.pendingHanRepairs = [];
    for (const item of queue) {
      const remainingTargets = item.targets.filter((t) => !successfullyRepairedIds.has(t.targetId));
      if (remainingTargets.length > 0) {
        remainingQueue.push({
          ...item,
          targets: remainingTargets,
        });
      }
    }
    state.pendingHanRepairs = remainingQueue;

    host.logActivity(
      job,
      `V3 · Đã sửa sạch ${successfullyRepairedIds.size}/${allTargets.length} câu sót chữ Hán trong đợt ${checkpointName}${remainingQueue.length > 0 ? ` (còn lại ${allTargets.length - successfullyRepairedIds.size} câu giữ trong hàng đợi)` : ''}!`,
      'info',
    );
    await host.checkpoint(job);
  } catch (err) {
    // Nếu API lỗi/timeout, giữ nguyên 100% hàng đợi pendingHanRepairs và lưu checkpoint an toàn
    host.logActivity(
      job,
      `V3 · Đợt sửa chữ Hán ${checkpointName} chưa hoàn tất do lỗi mạng/API (${String(err)}). Bảo lưu toàn bộ hàng đợi để thử lại trong đợt tiếp theo.`,
      'warning',
    );
    await host.checkpoint(job);
  }
}

/**
 * Bước 2: Dịch mỗi phân đoạn/chương qua 2 lượt tuần tự:
 * - Lượt 1: Trinh sát tính toàn vẹn (đứt câu/mất trang), AI chỉ ra vị trí rác để Tool tự cắt, cập nhật nhân vật/xưng hô mới.
 * - Lượt 2: Dịch thuần Việt với Khung khóa tên tiếng Việt ⟦...⟧, xưng hô gợi ý linh hoạt, KHÔNG bắt AI trả về thẻ THUC_THE_MOI.
 */
async function processBatch(
  host: Host,
  job: Host,
  segment: Host,
  signal: AbortSignal,
  services: PipelineServices,
): Promise<boolean> {
  const state = job.pipelineV3 as State;
  try {
    if (signal.aborted) return false;
    let prepared = segment.preparedV3 as
      | { cleanSource: string; scoutDone?: boolean; sceneSummary?: string; sceneState?: 'normal' | 'tense' | 'hostile' }
      | undefined;
    if (prepared?.cleanSource && segment.sourceText && prepared.cleanSource !== segment.sourceText) {
      prepared.cleanSource = segment.sourceText;
    }
    const activeMode = effectiveExecutionMode(job);
    const isDeepSeekApi = activeMode === 'api' && (job.aiProvider === 'deepseek' || job.provider === 'deepseek');
    const isManualRescue =
      typeof host.isManualProviderRescue === 'function'
        ? host.isManualProviderRescue(job, segment)
        : job.manualProviderRescue?.segmentId === segment.id
          && job.manualProviderRescue?.provider === job.aiProvider;

    // === LƯỢT 1: TRINH SÁT, KIỂM TRA ĐỨT TRANG & ĐỊNH VỊ RÁC ===
    if (!prepared?.scoutDone && !isManualRescue) {
      await executeClusterScout(host, job, segment.index, signal, services);
      prepared = segment.preparedV3 as
        | { cleanSource: string; scoutDone?: boolean; sceneSummary?: string; sceneState?: 'normal' | 'tense' | 'hostile' }
        | undefined;
    }

    if (!prepared?.scoutDone) {
      // Phân giải danh sách chương từ segment.id và state.sourceChapters;
      // tuyệt đối không gọi splitChapters trên segment.sourceText vì segment có thể là sub-part (-P)
      const chapterRangeMatch = segment.id.match(/^V3-CH(\d+)(?:-P\d+)?(?:-CH(\d+)(?:-P\d+)?)?$/u);
      let chapterIds: string[] = [];
      if (chapterRangeMatch) {
        const startNum = Number(chapterRangeMatch[1]);
        const endNum = chapterRangeMatch[2] ? Number(chapterRangeMatch[2]) : startNum;
        for (let n = Math.min(startNum, endNum); n <= Math.max(startNum, endNum); n++) {
          chapterIds.push(`CH${n}`);
        }
      } else {
        const matches = [...segment.id.matchAll(/CH(\d+)/gu)];
        chapterIds = matches.length > 0 ? [...new Set(matches.map((m) => `CH${m[1]}`))] : ['CH1'];
      }

      const chapters = chapterIds.map((cid) => {
        const num = Number(cid.replace(/^CH/u, '')) || 1;
        const found = state.sourceChapters.find((s) => s.id === cid);
        return {
          id: cid,
          number: num,
          title: found?.title || `Chương ${num}`,
          text: segment.sourceText,
          urls: found?.urls,
        };
      });
      let refetches = 0;

      for (;;) {
        state.stage = 'analysis';
        segment.status = 'sending';
        const chapterLabel = chapters.length > 5
          ? `${chapters[0]!.number}..${chapters[chapters.length - 1]!.number} (${chapters.length} chương)`
          : chapters.map((c) => c.number).join(', ');
          host.logActivity(
          job,
          `V3 · Lượt 1/2: Trinh sát nguồn ${chapterLabel}; kiểm tra rác, đứt trang, nhân vật và xưng hô.`,
          'info',
          segment,
        );
        await host.checkpoint(job);

        const knownEntities = state.registry.characters.map((c) => ({
          chinese: c.source,
          vietnamese: c.vi,
          gender: c.gender,
          aliases: c.forms.filter((f) => f.source !== c.source).map((f) => `${f.source} -> ${f.vi}`),
        }));
        const knownLocations = (state.registry.locations || []).map((l) => ({
          chinese: l.source,
          vietnamese: l.vi,
        }));
        const singleMode = effectiveExecutionMode(job);
        const singleLimits = getProviderLimits(job.aiProvider || job.provider || 'chatgpt', singleMode);
        let singleMaxKnownChars = singleMode === 'api'
          ? 60_000
          : Math.max(1000, Math.floor((singleLimits.safeTotalMessageChars - segment.sourceText.length - 3400) * 0.7));

        let scoutData: Record<string, unknown> | null = null;
        let scoutAttempts = 0;
        const maxScoutAttempts = 2;
        let scoutSafetyRefused = false;
        let singleInfraRecoveries = 0;
        let singleAccountRotations = 0;
        const maxSingleRotations = await maxV3AccountRotations(host, job);

        while (scoutAttempts < maxScoutAttempts) {
          scoutAttempts++;
          try {
            const scoutPrompt = compileChapterScoutPrompt({
              segmentId: segment.id,
              sourceText: segment.sourceText,
              knownEntities,
              knownLocations,
              surnameRulesText: buildSurnameRulesText(state.registry.characters, segment.sourceText),
              maxKnownListChars: singleMaxKnownChars,
            });
            const baseScout = scoutSafetyRefused
              ? `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${scoutPrompt}`
              : scoutPrompt;
            const currentScoutPrompt = scoutAttempts > 1 && !scoutSafetyRefused
              ? `${baseScout}\n\nLƯU Ý BẮT BUỘC: Lần trước định dạng trả lời không phải JSON. BẮT BUỘC chỉ trả về duy nhất 1 khối JSON chuẩn, tuyệt đối không dịch văn bản hay thêm bất kỳ lời dẫn nào!`
              : baseScout;
            const scoutResponse = await send(host, job, currentScoutPrompt, signal, true, false, {
              forceFreshChat: true,
              webChatRole: 'scout',
            });
            if (isSafetyRefusalResponse(scoutResponse)) {
              throw new ChatGptSafetyRefusalError(`AI từ chối trinh sát vì lý do an toàn: "${scoutResponse.slice(0, 160)}"`);
            }
            scoutData = parseProtocolJson(scoutResponse);
            break;
          } catch (scoutErr) {
            if (signal.aborted) throw signal.reason;
            if (isMessageTooLongError(scoutErr)) {
              if (singleMaxKnownChars > 0) {
                singleMaxKnownChars = singleMaxKnownChars > 600 ? 400 : 0;
                host.logActivity(
                  job,
                  `V3 · Trinh sát đoạn ${segment.id} vượt độ dài ChatGPT -> hạ danh sách tham chiếu đã biết xuống ${singleMaxKnownChars} ký tự và thử lại.`,
                  'warning',
                  segment,
                );
                continue;
              }
              break;
            }
            if (isFatalOrInfraWebError(job, scoutErr)) {
              const outcome = await recoverWebInfrastructureFailure(host, job, segment, scoutErr, signal);
              if (outcome === 'rotated' && singleAccountRotations < maxSingleRotations) {
                singleAccountRotations += 1;
                singleInfraRecoveries = 0;
                scoutAttempts = Math.max(0, scoutAttempts - 1);
                continue;
              }
              if (outcome === 'recovered' && singleInfraRecoveries < 2) {
                singleInfraRecoveries += 1;
                scoutAttempts = Math.max(0, scoutAttempts - 1);
                continue;
              }
              throw scoutErr;
            }
            if (isSafetyRefusalError(scoutErr)) {
              scoutSafetyRefused = true;
            }
            host.logActivity(
              job,
              `V3 · Lượt 1 (Trinh sát) chưa nhận được JSON hợp lệ (thử lần ${scoutAttempts}/${maxScoutAttempts}): ${fullErrorMessage(scoutErr)}`,
              'warning',
              segment,
            );
            if (scoutAttempts < maxScoutAttempts) {
              await new Promise((resolve) => setTimeout(resolve, 1000));
            }
          }
        }

        if (!scoutData) {
          host.logActivity(
            job,
            `V3 · Lượt 1 (Trinh sát) không lấy được JSON sau ${maxScoutAttempts} lần thử. Tự động dùng cấu hình mặc định an toàn để chuyển sang Lượt 2 dịch thuật.`,
            'info',
            segment,
          );
          scoutData = {
            integrity: { status: 'ok' },
            garbage: [],
            newCharacters: [],
            relations: [],
          };
        }

        // 1. Kiểm tra tính toàn vẹn (integrity)
        let integrity = (scoutData.integrity || {}) as { status?: string; reason?: string };
        if (!integrity.status && Array.isArray(scoutData.segments)) {
          const matched = (scoutData.segments as any[]).find(
            (s) => s?.segmentId === segment.id || s?.segmentId === segment.id.replace(/^V3-/u, '')
          );
          if (matched?.integrity) {
            integrity = matched.integrity;
          }
        }
        let integrityStatus = (integrity.status || 'ok').toLowerCase().trim();
        const isSubPart = segment.id.includes('-P');
        if (isSubPart && (integrityStatus === 'truncated' || integrityStatus === 'uncertain')) {
          host.logActivity(
            job,
            `V3 · Phân đoạn ${segment.id} là phần cắt nhỏ của chương dài (sub-part), tự động xác nhận toàn vẹn để dịch tiếp.`,
            'info',
            segment,
          );
          integrityStatus = 'ok';
        }
        // 2. Tool tự động cắt rác trước theo vị trí/chuỗi do AI chỉ ra
        let cleanSource = stripCrawlerNoise(segment.sourceText);
        const garbage = (Array.isArray(scoutData.garbage) ? scoutData.garbage : []) as GarbageSnippet[];
        if (garbage.length > 0) {
          const beforeLen = cleanSource.length;
          cleanSource = removeGarbageSnippets(cleanSource, garbage);
          const removed = beforeLen - cleanSource.length;
          if (removed > 0) {
            host.logActivity(
              job,
              `V3 · Tool đã tự động lọc sạch ${garbage.length} đoạn rác (${removed} ký tự) khỏi nguồn.`,
              'info',
              segment,
            );
          }
        }
        if (/[，,]([”"』」\s]*)$/u.test(cleanSource.trimEnd())) {
          cleanSource = cleanSource.trimEnd().replace(/[，,]([”"』」\s]*)$/u, '。$1');
        }

        // 3. Đánh giá tính toàn vẹn (integrity)
        if (['truncated', 'corrupted', 'refetch', 'uncertain'].includes(integrityStatus)) {
          host.logActivity(
            job,
            `V3 · Phát hiện nguồn ${segment.id} bất thường (${integrityStatus}): ${integrity.reason || 'cần kiểm tra'}`,
            'warning',
            segment,
          );
          if (!isSubPart && refetches < 2 && chapters[0]?.urls?.length && services.refetchRaw) {
            state.stage = 'refetch';
            host.logActivity(job, `V3 · Tự động tải lại nguồn ${chapters[0].id}...`, 'warning', segment);
            try {
              chapters[0].text = await services.refetchRaw(chapters[0], signal);
              segment.sourceText = chapters.map((c) => c.text).join('\n\n');
              refetches++;
              await host.checkpoint(job);
              continue;
            } catch (refetchError) {
              const msg = refetchError instanceof Error ? refetchError.message : String(refetchError);
              host.logActivity(
                job,
                `V3 · Không thể tải lại nguồn ${chapters[0].id}: ${msg}. Tự động chuyển sang cơ chế bảo toàn và phục hồi nội dung hiện có.`,
                'warning',
                segment,
              );
              refetches = 2; // Đánh dấu đã dùng hết lượt refetch để chuyển sang phục hồi
            }
          }

          // CƠ CHẾ TỰ PHỤC HỒI CHO NGUỒN NGOẠI TUYẾN HOẶC ĐÃ THỬ TẢI LẠI HẾT LƯỢT / RÁC ĐÃ ĐƯỢC LỌC:
          // Nếu không có URL để refetch HOẶC đã tải lại 2 lần mà nội dung nguồn web vẫn dính rác/câu kết phẩy:
          // Nếu nội dung truyện chính đã đủ dài (>= 300 ký tự) và AI xác nhận nội dung chính vẫn liền mạch hoặc đã lọc sạch rác ở đuôi:
          const singleCheck = classifyScoutIntegrity(
            cleanSource,
            integrity,
            garbage.length,
            isSubPart,
            500,
          );
          const refetchesExhausted = !chapters[0]?.urls?.length || refetches >= 2;

          if (singleCheck.isPureAdOrWatermark) {
            host.logActivity(
              job,
              `V3 · Phân đoạn ${segment.id} chỉ chứa rác quảng cáo/watermark nguồn (${cleanSource.length} ký tự). Tự động bỏ qua an toàn để tiếp tục dịch truyện.`,
              'info',
              segment,
            );
            segment.translation = '';
            segment.status = 'completed';
            state.stage = 'completed';
            await host.checkpoint(job);
            continue;
          }

          if (refetchesExhausted && singleCheck.status === 'ok') {
            cleanSource = singleCheck.cleanSource;
            host.logActivity(
              job,
              `V3 · Phân đoạn ${segment.id} có cảnh báo (${integrityStatus}), nhưng nội dung chính dài ${cleanSource.length} ký tự vẫn liền mạch và đã được dọn rác/chuẩn hóa. Cho phép dịch tiếp an toàn.`,
              'info',
              segment,
            );
            integrityStatus = 'ok';
          } else {
            // NGUYÊN TẮC BẢO VỆ TÍNH TOÀN VẸN:
            // Nếu nguồn bị cụt hoặc lẫn truyện khác (corrupted) mà không refetch được, TUYỆT ĐỐI KHÔNG chuyển sang dịch!
            throw new Error(`Phân đoạn ${segment.id} không toàn vẹn (${integrityStatus}): ${integrity.reason || 'Bị cắt cụt/mất trang'}. Vui lòng kiểm tra lại nguồn.`);
          }
        }

        // 3. Nạp nhân vật, đổi họ, địa danh và quan hệ mới vào bộ nhớ từ Lượt 1
        const singleChapterNum = parseSegmentChapterNumber(segment.id);
        const { newCharCount: newCount, newLocCount, nameChangeCount } = applyScoutDiscoveriesToRegistry(
          state,
          scoutData,
          [],
          singleChapterNum,
        );
        if (newCount > 0) {
          host.logActivity(job, `V3 · Ghi nhận ${newCount} nhân vật mới vào bộ nhớ từ Lượt 1.`, 'info', segment);
        }
        if (newLocCount > 0) {
          host.logActivity(job, `V3 · Ghi nhận ${newLocCount} địa danh mới vào bộ nhớ từ Lượt 1.`, 'info', segment);
        }
        if (nameChangeCount > 0) {
          host.logActivity(job, `V3 · Cập nhật ${nameChangeCount} mốc đổi tên/đổi họ nhân vật theo chương.`, 'info', segment);
        }

        const singleSceneSummary = typeof scoutData.sceneSummary === 'string' ? scoutData.sceneSummary.trim() : undefined;
        const singleSceneRaw = typeof scoutData.sceneState === 'string' ? scoutData.sceneState.toLowerCase().trim() : '';
        const singleSceneState = singleSceneRaw === 'tense' || singleSceneRaw === 'hostile' ? 'tense' : 'normal';

        prepared = {
          cleanSource,
          scoutDone: true,
          ...(singleSceneSummary ? { sceneSummary: singleSceneSummary } : {}),
          sceneState: singleSceneState,
        };
        segment.preparedV3 = prepared;
        segment.sourceText = cleanSource;
        memoryProjection(job);
        await host.saveJobMemory(job);
        await host.checkpoint(job);
        break;
      }
    }

    if (!prepared.cleanSource || prepared.cleanSource.trim().length === 0) {
      segment.translation = '';
      segment.status = 'completed';
      await host.checkpoint(job);
      return true;
    }

    // === LƯỢT 2: DỊCH THUẬT VĂN HỌC CHUYÊN SÂU ===
    const normalMaximum = isManualRescue ? 1 : (job.settings.maxRetries ?? 3) + 1;
    let maximum = normalMaximum;
    let previousError = '';
    let lastFailureWasSafetyRefusal = false;
    let lastFailureWasInfraError = false;
    let safetyRefusalCount = 0;
    let infraRecoveryBudgetUsed = 0;
    let accountRotationBudgetUsed = 0;
    const maxTranslationRotations = isManualRescue ? 0 : await maxV3AccountRotations(host, job);
    const isChatGptWeb = activeMode !== 'api' && (job.aiProvider || job.provider || 'chatgpt') === 'chatgpt';
    const CHATGPT_WEB_TARGET_MAX_CHARS = 11_500;
    const OWNERSHIP_METADATA_RESERVE_CHARS = 140;
    let dynamicWebMaxChars: number | undefined = isChatGptWeb ? CHATGPT_WEB_TARGET_MAX_CHARS : undefined;
    let tooLongRecoveryCount = 0;
    let forceSplitOnTooLong = false;

    while (segment.attempts < maximum) {
      if (signal.aborted) return false;
      segment.attempts++;
      segment.status = 'streaming';
      state.stage = 'translation';

      const currentChapter = parseSegmentChapterNumber(segment.id);

      // Tạo StoryBible từ registry để khóa tên vào khung và gợi ý xưng hô
      const validCharacters = state.registry.characters.filter(
        (c) => !isAiChapterScoutRejectedCharacter(c.source, c.vi, c.role) && !/[\u4e00-\u9fa5]/u.test(c.vi),
      );

      // Resolve primary form active for currentChapter (handles mid-story surname/name changes)
      const resolvedPrimaryByCharId = new Map<string, { zh: string; vi: string }>();
      const occupiedShortNorms = new Map<string, Set<string>>();
      const addOccupied = (norm: string, charId: string) => {
        if (!norm) return;
        const set = occupiedShortNorms.get(norm) ?? new Set<string>();
        set.add(charId);
        occupiedShortNorms.set(norm, set);
      };

      for (const c of validCharacters) {
        const activeNameForm =
          currentChapter !== undefined
            ? c.forms.find((f) => f.kind === 'name' && isChapterInRange(currentChapter, f.validFrom, f.validTo))
            : undefined;
        const primaryZh = activeNameForm?.source || c.source;
        const primaryVi = activeNameForm?.vi || c.vi;
        resolvedPrimaryByCharId.set(c.id, { zh: primaryZh, vi: primaryVi });

        addOccupied(normalizeChineseNameForMatching(primaryZh), c.id);
        for (const f of c.forms) {
          addOccupied(normalizeChineseNameForMatching(f.source), c.id);
        }
        const autoAlias = c.kind !== 'animal' ? deriveAutoShortNameAlias(primaryZh, primaryVi) : null;
        if (autoAlias) {
          addOccupied(normalizeChineseNameForMatching(autoAlias.shortZh), c.id);
        }
      }

      const charEntities = validCharacters.map((c) => {
        const primary = resolvedPrimaryByCharId.get(c.id) || { zh: c.source, vi: c.vi };
        const aliases: EntityAlias[] = [];
        const seenAliasNorms = new Set<string>([normalizeChineseNameForMatching(primary.zh)]);

        for (const f of c.forms) {
          const normF = normalizeChineseNameForMatching(f.source);
          if (!normF || seenAliasNorms.has(normF)) continue;
          seenAliasNorms.add(normF);
          aliases.push({
            zh: f.source,
            viDisplay: f.vi && f.vi !== primary.vi ? f.vi : undefined,
            parentVi: primary.vi,
            validFrom: f.validFrom,
            validTo: f.validTo,
          });
        }

        const autoAlias = c.kind !== 'animal' ? deriveAutoShortNameAlias(primary.zh, primary.vi) : null;
        if (autoAlias) {
          const normShort = normalizeChineseNameForMatching(autoAlias.shortZh);
          const owners = occupiedShortNorms.get(normShort);
          if (!seenAliasNorms.has(normShort) && (!owners || owners.size <= 1)) {
            seenAliasNorms.add(normShort);
            aliases.push({
              zh: autoAlias.shortZh,
              viDisplay: autoAlias.shortVi,
              parentVi: primary.vi,
            });
          }
        }

        return {
          id: c.id,
          category: 'character' as const,
          zh: primary.zh,
          vi: primary.vi,
          aliases,
          gender: (c.gender === 'male' ? 'male' : c.gender === 'female' ? 'female' : 'unknown') as
            | 'male'
            | 'female'
            | 'unknown',
          role: c.role,
          firstChapter: c.firstChapter,
          lastChapter: c.lastChapter,
          status: 'active' as const,
        };
      });

      const locEntities = (state.registry.locations || [])
        .filter((l) => Boolean(l.source && l.vi) && !/[\u4e00-\u9fa5]/u.test(l.vi))
        .map((l) => ({
          id: l.id,
          category: 'location' as const,
          zh: l.source,
          vi: l.vi,
          aliases: [] as EntityAlias[],
          gender: 'unknown' as const,
          status: 'active' as const,
        }));

      const bible: StoryBible = {
        schemaVersion: 2,
        profileId: job.promptMode || 'period',
        entities: [...charEntities, ...locEntities],
        relations: state.registry.relations.map((r) => {
          const aToBSample =
            r.samples.find((s) => s.speakerId === r.fromId && s.listenerId === r.toId) || r.samples[0];
          const bToASample = r.samples.find((s) => s.speakerId === r.toId && s.listenerId === r.fromId);
          return {
            id: `${r.fromId}-${r.toId}`,
            from: r.fromId,
            to: r.toId,
            type: r.fact,
            validFrom: r.validFrom,
            validTo: r.validTo,
            samples: r.samples.map((s) => `${s.self} - ${s.call}`),
            address: {
              aToB: { self: aToBSample?.self || '', call: aToBSample?.call || '' },
              bToA: { self: bToASample?.self || '', call: bToASample?.call || '' },
            },
          };
        }),
        timeline: [],
        pending: [],
        updatedAt: new Date().toISOString(),
      };

      const genreProfile = getGenreProfile(job.promptMode ?? 'period');
      const cleanSource = prepared?.cleanSource || segment.sourceText;
      const useSafetyContext = safetyRefusalCount >= 1;
      const omitEntityRoles = safetyRefusalCount >= 1;
      const minimalSafetyContext = safetyRefusalCount >= 2;
      const halvesSafetyThreshold = activeMode === 'api' ? 2 : 3;
      const halvesForSafety =
        !isManualRescue && safetyRefusalCount >= halvesSafetyThreshold
          ? splitSourceIntoBalancedHalves(cleanSource)
          : null;

      // Continuity context from immediately preceding segment + user custom prompt separation
      const prevSegment = segment.index > 0 ? job.segments[segment.index - 1] : undefined;
      const prevPrepared = prevSegment?.preparedV3 as
        | { sceneSummary?: string; sceneState?: 'normal' | 'tense' | 'hostile' }
        | undefined;
      const previousSummary = prevPrepared?.sceneSummary;
      const rawPrevTranslation =
        prevSegment?.status === 'completed' && prevSegment.translatedText ? prevSegment.translatedText.trim() : '';
      const previousSegmentTailVi =
        rawPrevTranslation.length > 260
          ? rawPrevTranslation.slice(-260).replace(/^\S*\s+/u, '')
          : rawPrevTranslation || undefined;
      const activeSceneState =
        prepared?.sceneState === 'tense' || prepared?.sceneState === 'hostile' ? prepared.sceneState : 'normal';
      const userCustomPrompt = job.customPrompt?.trim() ? job.customPrompt : undefined;

      const surnameRulesText = buildSurnameRulesText(validCharacters, cleanSource);

      const decoratePrompt = (rawPrompt: string): string => {
        let out = rawPrompt;
        if (segment.attempts > 1 && previousError && !lastFailureWasSafetyRefusal && !lastFailureWasInfraError) {
          const warningBlock = `[CẢNH BÁO QUAN TRỌNG KHI DỊCH LẠI - LẦN THỬ ${segment.attempts}/${maximum}]:\nLần dịch trước của bạn chưa hợp lệ do lỗi: ${previousError}.\nYÊU CẦU BẮT BUỘC:\n- Dịch 100% sang tiếng Việt tự nhiên thuần Việt, tuyệt đối KHÔNG để sót bất kỳ chữ Hán nào.\n- Giữ đúng cấu trúc các thẻ <BAN_DICH> và tiêu đề chương, tuyệt đối không lặp lại lỗi trên!\n`;
          out = rawPrompt.replace(/### KHỐI A:/u, `${warningBlock}\n### KHỐI A:`);
          if (out === rawPrompt) {
            out = `${warningBlock}\n\n${rawPrompt}`;
          }
        }
        if (useSafetyContext) {
          out = `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${out}`;
        }
        return out;
      };

      const compileTranslationTurn = (
        targetSegmentId: string,
        sourceSlice: string,
        summaryForTurn?: string,
        tailViForTurn?: string,
      ) => {
        const buildForCompactFlag = (compactTurn: boolean) =>
          compileStoryBiblePrompt({
            segmentId: targetSegmentId,
            segmentIndex: segment.index,
            totalSegments: job.segments.length,
            sourceText: sourceSlice,
            bible,
            genreProfile,
            currentChapter,
            sceneState: activeSceneState,
            previousSummary: summaryForTurn,
            previousSegmentTailVi: tailViForTurn,
            executionMode: activeMode,
            aiProvider: job.aiProvider || job.provider || 'chatgpt',
            customPrompt: userCustomPrompt,
            maxCharacters: dynamicWebMaxChars,
            compactContinuationTurn: compactTurn,
            skipEntityExtraction: true, // KHÔNG BẮT AI TRẢ VỀ <THUC_THE_MOI> Ở LƯỢT 2!
            omitEntityRoles,
            minimalSafetyContext,
            surnameRulesText,
          });

        const canCompactCandidate =
          isChatGptWeb &&
          !useSafetyContext &&
          !forceSplitOnTooLong &&
          segment.attempts === 1 &&
          canReuseChatGptWebChat(job, 'translation');

        let compiledResult = buildForCompactFlag(canCompactCandidate);
        let decoratedPrompt = decoratePrompt(compiledResult.fullPrompt);
        const estReply = estimateTranslationReplyBudget(sourceSlice);
        let projectedNext = {
          chars: decoratedPrompt.length + estReply.chars,
          tokens: estimateChatGptWebTokens(decoratedPrompt) + estReply.tokens,
        };

        // Nếu cộng dồn lượt dịch này sẽ chạm trần thật của đoạn chat -> biên dịch lại đầy đủ Khối A để send() mở chat mới sạch.
        if (canCompactCandidate && !canReuseChatGptWebChat(job, 'translation', projectedNext)) {
          compiledResult = buildForCompactFlag(false);
          decoratedPrompt = decoratePrompt(compiledResult.fullPrompt);
          projectedNext = {
            chars: decoratedPrompt.length + estReply.chars,
            tokens: estimateChatGptWebTokens(decoratedPrompt) + estReply.tokens,
          };
        }

        return { compiled: compiledResult, prompt: decoratedPrompt, projectedNext };
      };

      const initialTurn = compileTranslationTurn(segment.id, cleanSource, previousSummary, previousSegmentTailVi);
      const compiled = initialTurn.compiled;
      const promptToSend = initialTurn.prompt;
      const reserveChars = isChatGptWeb ? OWNERSHIP_METADATA_RESERVE_CHARS : 0;
      const extraDecoratorOverhead = Math.max(0, promptToSend.length - compiled.fullPrompt.length) + reserveChars;
      const projectedWireLength = promptToSend.length + reserveChars;
      const activeMaxTotal = dynamicWebMaxChars ?? compiled.maxCharacters;
      const needsSourceBudgetSplit =
        !halvesForSafety &&
        cleanSource.length > 260 &&
        (compiled.exceedsBudget || projectedWireLength > activeMaxTotal || forceSplitOnTooLong);

      let initialChunkTarget = cleanSource.length;
      if (needsSourceBudgetSplit) {
        const availRaw = Math.floor(
          Math.max(
            180,
            (activeMaxTotal - compiled.overheadChars - extraDecoratorOverhead) /
              Math.max(1.25, compiled.lockedExpansionRatio),
          ),
        );
        initialChunkTarget = Math.min(cleanSource.length, Math.max(220, Math.floor(availRaw * 0.85)));
        if (forceSplitOnTooLong && initialChunkTarget >= cleanSource.length) {
          initialChunkTarget = Math.max(200, Math.floor(cleanSource.length * 0.52));
        }
      }
      const budgetParts = needsSourceBudgetSplit
        ? splitSourceTextSmaller(segment.id, currentChapter || 1, cleanSource, initialChunkTarget)
        : [];
      const useBudgetParts = budgetParts.length > 1;
      const presentEntityHints = compiled.presentEntities.map((e) => ({ source: e.zh, vi: e.vi }));

      host.logActivity(
        job,
        halvesForSafety
          ? `V3 · Lượt 2/2 (Phục hồi an toàn mức 3 - tách đôi đoạn ${segment.index + 1}/${job.segments.length}): lần ${segment.attempts}/${maximum}.`
          : useBudgetParts
            ? `V3 · Lượt 2/2 (Giữ nguyên 100% prompt gốc - chia nguồn thành ${budgetParts.length} mảnh nhỏ hơn đoạn ${segment.index + 1}/${job.segments.length}): lần ${segment.attempts}/${maximum}.`
            : useSafetyContext
              ? `V3 · Lượt 2/2 (Phục hồi an toàn mức ${minimalSafetyContext ? 2 : 1}): Dịch ${segment.index + 1}/${job.segments.length} (đã khóa ${compiled.presentEntities.length} tên trong khung); lần ${segment.attempts}/${maximum}.`
              : `V3 · Lượt 2/2: Dịch ${segment.index + 1}/${job.segments.length} (đã khóa ${compiled.presentEntities.length} tên trong khung, xưng hô gợi ý linh hoạt); lần ${segment.attempts}/${maximum}.`,
        'info',
        segment,
      );
      await host.checkpoint(job);

      try {
        let translated = '';
        if (halvesForSafety) {
          const translatedHalves: string[] = [];
          for (let partIdx = 0; partIdx < halvesForSafety.length; partIdx += 1) {
            if (signal.aborted) return false;
            const partSource = halvesForSafety[partIdx]!;
            const partCompiled = compileStoryBiblePrompt({
              segmentId: `${segment.id}-S${partIdx + 1}`,
              segmentIndex: segment.index,
              totalSegments: job.segments.length,
              sourceText: partSource,
              bible,
              genreProfile,
              currentChapter,
              sceneState: 'normal',
              executionMode: job.executionMode === 'api' ? 'api' : 'web',
              aiProvider: job.aiProvider || job.provider || 'chatgpt',
              customPrompt: userCustomPrompt,
              maxCharacters: dynamicWebMaxChars,
              skipEntityExtraction: true,
              omitEntityRoles: true,
              minimalSafetyContext: true,
              surnameRulesText,
            });
            const partPrompt = `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${partCompiled.fullPrompt}`;
            const partResponse = await send(host, job, partPrompt, signal, false, false, {
              forceFreshChat: true,
              webChatRole: 'translation',
            });
            if (isSafetyRefusalResponse(partResponse)) {
              throw new ChatGptSafetyRefusalError(`${v3ProviderLabel(job)} từ chối vì lý do an toàn: "${partResponse.slice(0, 200)}"`);
            }
            translatedHalves.push(sanitizeTranslationResponse(partSource, partResponse).trim());
          }
          translated = translatedHalves.filter(Boolean).join('\n\n');
        } else if (useBudgetParts) {
          const translatedParts: string[] = [];
          let rollingTailVi = previousSegmentTailVi;
          const partQueue = [...budgetParts];
          let sentPartSeq = 0;
          while (partQueue.length > 0) {
            if (signal.aborted) return false;
            const part = partQueue.shift()!;
            const candidateSeq = sentPartSeq + 1;
            const partTurn = compileTranslationTurn(
              `${segment.id}-B${candidateSeq}`,
              part.text,
              sentPartSeq === 0 ? previousSummary : undefined,
              rollingTailVi,
            );
            const partPrompt = partTurn.prompt;
            const partWireLength = partPrompt.length + reserveChars;
            if (isChatGptWeb && partWireLength > activeMaxTotal && part.text.length > 260) {
              const subParts = splitSourceTextSmaller(
                part.id,
                currentChapter || 1,
                part.text,
                Math.max(180, Math.floor(part.text.length * 0.5)),
              );
              if (subParts.length > 1) {
                partQueue.unshift(...subParts);
                continue;
              }
            }
            sentPartSeq += 1;
            const partResponse = await send(host, job, partPrompt, signal, false, false, {
              forceFreshChat: useSafetyContext || forceSplitOnTooLong || segment.attempts > 1,
              webChatRole: 'translation',
              projectedNext: partTurn.projectedNext,
            });
            if (isSafetyRefusalResponse(partResponse)) {
              throw new ChatGptSafetyRefusalError(`${v3ProviderLabel(job)} từ chối vì lý do an toàn: "${partResponse.slice(0, 200)}"`);
            }
            let cleanPart = sanitizeTranslationResponse(part.text, partResponse).trim();
            const partSourceHeaders = chapterHeaderNumbers(part.text);
            const partTranslatedHeaders = chapterHeaderNumbers(cleanPart);
            if (partSourceHeaders.length === 1 && partTranslatedHeaders.length === 0) {
              const headerRepair = await repairMissingLeadingChapterHeader(
                host,
                job,
                segment,
                part.text,
                cleanPart,
                presentEntityHints,
                signal,
                useSafetyContext,
              );
              if (!headerRepair.ok) {
                throw Error(
                  `chapter_structure: Thiếu tiêu đề Chương ${partSourceHeaders[0]} ở mảnh mở đầu (${headerRepair.reason})`,
                );
              }
              cleanPart = headerRepair.repairedText;
            } else if (partSourceHeaders.length === 0 && partTranslatedHeaders.length > 0) {
              throw Error(
                `chapter_structure: Mảnh tiếp diễn tự ý chèn thêm tiêu đề chương (${partTranslatedHeaders.join(', ')}).`,
              );
            }
            translatedParts.push(cleanPart);
            if (cleanPart.length > 0) {
              rollingTailVi = cleanPart.length > 260
                ? cleanPart.slice(-260).replace(/^\S*\s+/u, '')
                : cleanPart;
            }
          }
          translated = translatedParts.filter(Boolean).join('\n\n');
        } else {
          const response = await send(host, job, promptToSend, signal, false, false, {
            forceFreshChat: useSafetyContext || forceSplitOnTooLong || segment.attempts > 1,
            webChatRole: 'translation',
            projectedNext: initialTurn.projectedNext,
          });
          if (isSafetyRefusalResponse(response)) {
            throw new ChatGptSafetyRefusalError(`${v3ProviderLabel(job)} từ chối vì lý do an toàn: "${response.slice(0, 200)}"`);
          }
          // Lấy bản dịch sạch trong thẻ <BAN_DICH> và gỡ ngoặc ⟦ ⟧ tên riêng
          translated = sanitizeTranslationResponse(cleanSource, response);
        }
        segment.status = 'validating';
        state.stage = 'validation';

        // Ép sửa nếu AI tự ý đổi họ nhân vật đã khóa (ví dụ Quách Quốc Xương -> Tống Quốc Xương, hoặc họ cũ đã đổi) hoặc trôi tên tiếng Anh
        const activeRegistryNames = validCharacters.map((c) => {
          const p = resolvedPrimaryByCharId.get(c.id);
          return { source: p?.zh || c.source, vi: p?.vi || c.vi };
        });
        translated = enforceLockedEntities(translated, compiled.presentEntities, activeRegistryNames);
        translated = unlockNamesInTranslation(translated);
        translated = normalizeVietnamesePunctuation(translated);

        // === HẬU KIỂM LỆCH GIỚI TÍNH / XƯNG HÔ (VD: Nhân vật Nữ bị gọi "thầy") ===
        let genderConflicts = findGenderTitleMismatches(translated, compiled.presentEntities);
        if (genderConflicts.length > 0) {
          const seenGenderRanges = new Set<string>();
          const genderTargets: LocalizedHanTarget[] = [];
          for (const conflict of genderConflicts) {
            const target = sentenceContainingOffset(translated, conflict.start);
            const rangeKey = `${target.start}:${target.end}`;
            if (seenGenderRanges.has(rangeKey)) continue;
            seenGenderRanges.add(rangeKey);
            genderTargets.push({
              ...target,
              targetId: `${segment.id}-gender-${target.start}-${target.end}`,
            });
          }

          if (genderTargets.length > 0 && genderTargets.length <= 15) {
            const conflictsSummary = Array.from(
              new Set(
                genderConflicts.map(
                  (c) =>
                    `- ${c.entityVi} (${c.entityZh}) -> Giới tính đã khóa: ${c.expectedGender === 'female' ? 'Nữ' : 'Nam'}${c.role ? ` | Vai: ${c.role}` : ''} | Cụm nghi lệch: "${c.conflictText}"`,
                ),
              ),
            ).join('\n');

            for (let gAttempt = 1; gAttempt <= 2 && genderConflicts.length > 0; gAttempt++) {
              if (signal.aborted) return false;
              host.logActivity(
                job,
                `V3 · Phát hiện ${genderConflicts.length} cụm xưng hô lệch giới tính đã khóa: gửi AI đối chiếu nguyên văn & sửa cục bộ (lần ${gAttempt}/2)...`,
                'warning',
                segment,
              );
              await host.checkpoint(job);

              const genderPrompt = buildLocalizedGenderRepairPrompt({
                basePrompt: `[TDT_V3_TRANSLATION]\n${job.customPrompt || job.resolvedPrompt}`,
                targets: genderTargets.map((t) => ({ targetId: t.targetId, sentence: t.text })),
                conflictsSummary,
                sourceExcerpt: cleanSource,
                attempt: gAttempt,
              });
              try {
                const genderResp = await send(host, job, genderPrompt, signal, false, false, {
                  forceFreshChat: true,
                });
                if (isSafetyRefusalResponse(genderResp)) {
                  throw new ChatGptSafetyRefusalError(`AI từ chối đối chiếu giới tính vì lý do an toàn: "${genderResp.slice(0, 160)}"`);
                }
                const parsedGender = localizedRepairBatchResponseError(genderResp, genderTargets);
                if (!parsedGender.error && parsedGender.replacements && parsedGender.replacements.size > 0) {
                  translated = replaceLocalizedTargets(translated, genderTargets, parsedGender.replacements);
                  translated = normalizeVietnameseCapitalization(translated);
                  translated = normalizeVietnamesePunctuation(translated);
                  genderConflicts = findGenderTitleMismatches(translated, compiled.presentEntities);
                }
              } catch (gErr) {
                if (signal.aborted) return false;
                if (isFatalOrInfraWebError(job, gErr)) throw gErr;
                host.logActivity(job, `V3 · Lần đối chiếu giới tính ${gAttempt} chưa đạt: ${fullErrorMessage(gErr)}`, 'warning', segment);
              }
            }
          }

          if (genderConflicts.length > 0) {
            const firstConflict = genderConflicts[0]!;
            throw Error(
              `[CẢNH BÁO GIỚI TÍNH] Lệch danh xưng với giới tính đã khóa: "${firstConflict.conflictText}" (${firstConflict.entityVi} là ${firstConflict.expectedGender === 'female' ? 'Nữ' : 'Nam'}).`,
            );
          }
        }

        let validation = validateTranslation(cleanSource, translated, job.settings.validation);

        // === SỬA CỤC BỘ TIÊU ĐỀ CHƯƠNG BỊ RƠI (CHỈ KHI ĐỐI CHIẾU ĐỦ NỘI DUNG MỞ ĐẦU) ===
        if (
          !validation.valid &&
          validation.issues.some((i) => i.code === 'chapter_structure') &&
          chapterHeaderNumbers(cleanSource).length === 1 &&
          chapterHeaderNumbers(translated).length === 0
        ) {
          const headerRepair = await repairMissingLeadingChapterHeader(
            host,
            job,
            segment,
            cleanSource,
            translated,
            presentEntityHints,
            signal,
            useSafetyContext,
          );
          if (headerRepair.ok) {
            translated = normalizeVietnamesePunctuation(headerRepair.repairedText);
            validation = validateTranslation(cleanSource, translated, job.settings.validation);
          }
        }

        // === ƯU TIÊN 1: SỬA CỤC BỘ CÁC CÂU SÓT CHỮ HÁN (LOCALIZED REPAIR) ===
        if (!validation.valid && isLocalizedHanOnly(validation)) {
          if (isDeepSeekApi) {
            // Cơ chế DeepSeek: Gom các câu sót chữ Hán về sửa tập trung 2 lần/bộ truyện (50% và 100%)
            const targets = localizedHanTargets(translated, validation, segment.id);
            if (targets && targets.length > 0) {
              state.pendingHanRepairs ??= [];
              state.pendingHanRepairs.push({
                segmentIndex: segment.index,
                segmentId: segment.id,
                targets,
                cleanSource,
              });
              host.logActivity(
                job,
                `V3 · Tạm ghi nhận ${targets.length} câu sót chữ Hán vào hàng đợi sửa định kỳ (giữa/cuối truyện để tối ưu chi phí).`,
                'info',
                segment,
              );
              validation = { ...validation, valid: true, issues: [], hanCharacters: [] };
            }
          } else {
            const targets = localizedHanTargets(translated, validation, segment.id);
            const maxLocalRepairTargets = (job.aiProvider || job.provider) === 'qwen' ? 25 : 15;
            if (targets && targets.length > 0 && targets.length <= maxLocalRepairTargets) {
              let localAttempt = 0;
              const maxLocalAttempts = 3;
              let localSafetyRefused = useSafetyContext;
              while (localAttempt < maxLocalAttempts && !validation.valid && isLocalizedHanOnly(validation)) {
                if (signal.aborted) return false;
                localAttempt++;
                host.logActivity(
                  job,
                  `V3 · Phát hiện ${targets.length} câu sót chữ Hán: AI dịch sửa cục bộ câu lỗi theo ngữ cảnh (lần ${localAttempt}/${maxLocalAttempts})...`,
                  'info',
                  segment,
                );
                await host.checkpoint(job);

                const rawRepairPrompt = buildLocalizedHanRepairPrompt({
                  basePrompt: `[TDT_V3_TRANSLATION]\n${job.customPrompt || job.resolvedPrompt}`,
                  targets: targets.map((t) => ({ targetId: t.targetId, sentence: t.text })),
                  attempt: localAttempt,
                  hanSample: validation.issues.find((i) => i.code === 'han_remaining')?.sample || '',
                  includeBasePrompt: true,
                });
                const repairPrompt = localSafetyRefused
                  ? `${SAFETY_TRANSLATION_CONTEXT_PROMPT}\n\n---\n${rawRepairPrompt}`
                  : rawRepairPrompt;

                try {
                  const useReasoningRepair =
                    (job.aiProvider === 'chatgpt' || job.aiProvider === 'qwen') && activeMode !== 'api';
                  const repairResponse = await send(host, job, repairPrompt, signal, false, useReasoningRepair, {
                    forceFreshChat: true,
                  });
                  if (isSafetyRefusalResponse(repairResponse)) {
                    throw new ChatGptSafetyRefusalError(`AI từ chối sửa chữ Hán vì lý do an toàn: "${repairResponse.slice(0, 160)}"`);
                  }
                  const parsed = localizedRepairBatchResponseError(repairResponse, targets);
                  if (!parsed.error && parsed.replacements && parsed.replacements.size > 0) {
                    translated = replaceLocalizedTargets(translated, targets, parsed.replacements);
                    validation = validateTranslation(cleanSource, translated, job.settings.validation);
                    if (validation.valid) {
                      host.logActivity(
                        job,
                        `V3 · Đã sửa sạch chữ Hán thành công qua cơ chế sửa câu cục bộ (${targets.length} câu).`,
                        'info',
                        segment,
                      );
                      break;
                    }
                  }
                } catch (repairErr) {
                  if (signal.aborted) return false;
                  if (isFatalOrInfraWebError(job, repairErr)) throw repairErr;
                  if (isSafetyRefusalError(repairErr)) {
                    localSafetyRefused = true;
                  }
                  host.logActivity(
                    job,
                    `V3 · Lần sửa cục bộ ${localAttempt} chưa đạt: ${fullErrorMessage(repairErr)}`,
                    'warning',
                    segment,
                  );
                }
              }
            }
          }
        }

        if (!validation.valid) {
          throw Error(
            validation.issues
              .map((i) => `${i.code}: ${i.message}${i.sample ? ` (${i.sample})` : ''}`)
              .join('; '),
          );
        }

        segment.translatedText = translated;
        segment.validation = validation;
        segment.error = undefined;
        state.stage = 'completed-batch';

        // Kích hoạt sửa lỗi tiếng Trung định kỳ cho DeepSeek API (Mốc 1: giữa truyện 50%; Mốc 2: cuối truyện 100%)
        if (isDeepSeekApi && state.pendingHanRepairs && state.pendingHanRepairs.length > 0) {
          const isMidpoint = segment.index === Math.floor(job.segments.length / 2);
          const isFinal = segment.index === job.segments.length - 1;
          if (isMidpoint || isFinal) {
            await flushPendingHanRepairs(host, job, signal, isFinal ? 'cuối truyện' : 'giữa truyện');
          }
          if (isFinal && state.pendingHanRepairs && state.pendingHanRepairs.length > 0) {
            await flushPendingHanRepairs(host, job, signal, 'quét chót cuối truyện');
          }
        }

        // Kiểm định toàn vẹn chữ Hán toàn bộ truyện ở phân đoạn cuối cùng (100%)
        if (segment.index === job.segments.length - 1) {
          const residualHanSegments: string[] = [];
          for (const s of job.segments) {
            if (s.translatedText && /[\u4e00-\u9fa5]/u.test(s.translatedText)) {
              residualHanSegments.push(s.id);
            }
          }
          if (residualHanSegments.length > 0) {
            host.logActivity(
              job,
              `V3 · Kiểm định cuối truyện: Phát hiện ${residualHanSegments.length} phân đoạn còn sót ký tự chữ Hán (${residualHanSegments.slice(0, 5).join(', ')}${residualHanSegments.length > 5 ? '...' : ''}).`,
              'warning',
            );
          } else {
            host.logActivity(job, `V3 · Kiểm định toàn bộ bản dịch cuối truyện: Đạt chuẩn 100% không còn chữ Hán sót!`, 'info');
          }
        }

        return await host.completeSegment(job, segment, signal);
      } catch (error) {
        if (signal.aborted) return false;
        const errMsg = fullErrorMessage(error);
        if (isSafetyRefusalError(error)) {
          if (isManualRescue) throw error;
          safetyRefusalCount++;
          lastFailureWasSafetyRefusal = true;
          lastFailureWasInfraError = false;
          maximum = Math.max(maximum, SAFETY_REFUSAL_MAXIMUM_ATTEMPTS);
          previousError = errMsg;
          segment.error = errMsg;
          segment.status = 'retrying';
          const splitNote = safetyRefusalCount >= halvesSafetyThreshold ? ' & tách đôi đoạn' : '';
          host.logActivity(
            job,
            `V3 · ${v3ProviderLabel(job)} kích hoạt Chế độ an toàn (lần ${safetyRefusalCount}): ${errMsg} — bật bảo vệ ngữ cảnh${splitNote} để thử lại (${segment.attempts}/${maximum}).`,
            'warning',
            segment,
          );
          await host.checkpoint(job);
          continue;
        }
        if (isMessageTooLongError(error) && tooLongRecoveryCount < 2 && !isManualRescue) {
          tooLongRecoveryCount += 1;
          const currentCap = dynamicWebMaxChars ?? compiled.maxCharacters;
          const nextCap = Math.max(4_800, Math.floor(currentCap * 0.78));
          dynamicWebMaxChars = nextCap;
          forceSplitOnTooLong = true;
          lastFailureWasInfraError = true;
          lastFailureWasSafetyRefusal = false;
          previousError = errMsg;
          segment.error = errMsg;
          if (segment.attempts >= maximum) {
            maximum = Math.min(normalMaximum + 3, segment.attempts + 1);
          }
          job.conversationInitialized = false;
          job.conversationHasBasePrompt = false;
          segment.status = 'retrying';
          host.logActivity(
            job,
            `V3 · ChatGPT báo tin nhắn quá dài -> giữ nguyên 100% prompt gốc, tự hạ ngưỡng gửi xuống ~${nextCap} ký tự và chia nhỏ thêm văn bản nguồn (${tooLongRecoveryCount}/2).`,
            'warning',
            segment,
          );
          await host.checkpoint(job);
          continue;
        }
        if (isFatalOrInfraWebError(job, error) && !isManualRescue) {
          segment.error = errMsg;
          const recoveryOutcome = await recoverWebInfrastructureFailure(host, job, segment, error, signal);
          if (recoveryOutcome === 'rotated' && accountRotationBudgetUsed < maxTranslationRotations) {
            accountRotationBudgetUsed += 1;
            lastFailureWasInfraError = true;
            lastFailureWasSafetyRefusal = false;
            previousError = errMsg;
            if (segment.attempts >= maximum) {
              maximum = Math.min(normalMaximum + 3, segment.attempts + 1);
            }
            segment.status = 'retrying';
            await host.checkpoint(job);
            continue;
          }
          if (recoveryOutcome === 'recovered' && infraRecoveryBudgetUsed < 2) {
            infraRecoveryBudgetUsed += 1;
            lastFailureWasInfraError = true;
            lastFailureWasSafetyRefusal = false;
            previousError = errMsg;
            if (segment.attempts >= maximum) {
              maximum = Math.min(normalMaximum + 3, segment.attempts + 1);
            }
            segment.status = 'retrying';
            await host.checkpoint(job);
            continue;
          }
          throw error;
        }
        lastFailureWasSafetyRefusal = false;
        lastFailureWasInfraError = false;
        previousError = errMsg;
        segment.error = errMsg;
        segment.status = 'retrying';
        host.logActivity(job, `V3 · Lượt 2 chưa hợp lệ: ${errMsg}`, 'warning', segment);
        await host.checkpoint(job);
        if (/HTTP (?:429|503)|hạn mức|quota|UNAVAILABLE/iu.test(errMsg)) break;
      }
    }
    throw Error(segment.error || 'Đã dùng hết lượt thử dịch hợp lệ.');
  } catch (error) {
    if (signal.aborted) return false;
    segment.error = fullErrorMessage(error);
    state.stage = 'failed';
    if (
      typeof host.isManualProviderRescue === 'function'
      && host.isManualProviderRescue(job, segment)
      && typeof host.queueReturnAfterManualProviderRescue === 'function'
    ) {
      host.logActivity(
        job,
        `${v3ProviderLabel(job)} không vượt qua lượt cứu duy nhất: ${segment.error}`,
        'warning',
        segment,
      );
      await host.queueReturnAfterManualProviderRescue(job, segment, false);
      return false;
    }
    const isDeepSeek = (job.aiProvider || job.provider) === 'deepseek';
    if (isDeepSeek && isConversationVerificationError(error)) {
      return host.failSegment(job, segment, signal);
    }
    if (typeof (host as Host).failOrSwitchProvider === 'function') {
      return (host as Host).failOrSwitchProvider(job, segment, signal);
    }
    return host.failSegment(job, segment, signal);
  }
}

/** Install on the real runner; old checkpoints keep their original workflow. */
export function installTranslationPipelineV3(target: unknown, services: PipelineServices = {}): void {
  const host = target as Host;
  if (host.pipelineV3Installed) return;
  host.pipelineV3Installed = true;
  const originalStart = host.start,
    originalLaunch = host.launch,
    originalChunker = host.chunker,
    originalScout = host.ensureAiStoryDigest,
    originalProcess = host.processSegment,
    originalSync = host.autoSyncStoryMemoryFromSegments;
  let starting: Host | undefined;
  host.chunker = function (source: string, options: unknown) {
    if (starting) {
      const mode = starting.executionMode || 'web';
      const provider = starting.aiProvider || starting.provider || 'chatgpt';
      const customPrompt = starting.customPrompt || starting.prompt || '';
      return groupAdaptiveChapterChunks(source, {
        executionMode: mode,
        aiProvider: provider,
        customPrompt: typeof customPrompt === 'string' ? customPrompt : '',
        maxChapters: starting.batchChaptersCount && starting.batchChaptersCount > 0 ? starting.batchChaptersCount : Infinity,
      });
    }
    return originalChunker(source, options);
  };
  host.start = async function (request: Host) {
    if (starting) throw Error('Đang khởi tạo một tác vụ khác.');
    starting = request;
    try {
      return await originalStart.call(this, request);
    } finally {
      starting = undefined;
    }
  };
  host.launch = function (job: Host) {
    if (starting && !job.pipelineV3) {
      if (starting.executionMode) {
        job.executionMode = starting.executionMode;
      }
      if (starting.aiProvider) {
        job.aiProvider = starting.aiProvider;
      }
      const batch = starting.batchChaptersCount ?? 0;
      if (batch !== 0 && (batch < 1 || batch > 3)) throw Error('Số chương mỗi mẻ phải từ 1 đến 3.');
      job.pipelineV3 = {
        version: 3,
        batchChapters: batch,
        registry: seedRegistry(job.memory),
        bootstrapDone: false,
        bootstrapCursor: 0,
        stage: 'ready',
        sourceChapters: starting.sourceChapters || [],
      };
    }
    if (job.pipelineV3)
      for (const c of job.pipelineV3.registry.characters)
        c.forms = c.forms.filter((f: Host) => !isGenericNameForm(f.source));
    return originalLaunch.call(this, job);
  };
  host.ensureAiStoryDigest = async function (job: Host, signal: AbortSignal) {
    if (job.pipelineV3) {
      if (!job.storyDigestAttempted && (!job.memory?.entities || job.memory.entities.length === 0)) {
        await originalScout.call(this, job, signal);
      }
      return bootstrap(this, job, signal);
    }
    return originalScout.call(this, job, signal);
  };
  host.processSegment = function (job: Host, segment: Host, signal: AbortSignal) {
    return job.pipelineV3 ? processBatch(this, job, segment, signal, services) : originalProcess.call(this, job, segment, signal);
  };
  host.autoSyncStoryMemoryFromSegments = function (job: Host, options: unknown) {
    return job.pipelineV3 ? Promise.resolve(false) : originalSync.call(this, job, options);
  };
  const originalSaveMemory = host.saveStoryMemory,
    originalClearMemory = host.clearStoryMemory,
    originalGetMemory = host.getStoryMemory;
  host.getStoryMemory = async function (options?: Host) {
    const memory = await originalGetMemory.call(this, options),
      job = options?.jobId ? host.jobs.get(options.jobId) : undefined;
    if (!job?.pipelineV3) return memory;
    const preview = { memory: structuredClone(memory), pipelineV3: job.pipelineV3 };
    memoryProjection(preview);
    return preview.memory;
  };
  const editableJob = async (id?: string) => {
    const job = id ? host.jobs.get(id) : undefined;
    if (job?.pipelineV3 && ['queued', 'running'].includes(job.status))
      throw Error('Tạm dừng dịch trước khi cập nhật bộ nhớ tên.');
    return job?.pipelineV3 ? job : undefined;
  };
  const resetPending = (job: Host) => {
    for (const s of job.segments) {
      if (s.status === 'completed' || !s.preparedV3) continue;
      s.sourceText = s.preparedV3.originalSourceText || s.sourceText;
      delete s.preparedV3;
      s.attempts = 0;
    }
  };
  host.saveStoryMemory = async function (options: Host) {
    const job = await editableJob(options.jobId);
    if (!job) return originalSaveMemory.call(this, options);
    const memory = await originalSaveMemory.call(this, options);
    job.pipelineV3.registry = seedRegistry(memory);
    resetPending(job);
    memoryProjection(job);
    await host.saveJobMemory(job);
    await host.checkpoint(job);
    return job.memory;
  };
  host.clearStoryMemory = async function (options?: Host) {
    const job = await editableJob(options?.jobId);
    await originalClearMemory.call(this, options);
    if (job) {
      job.pipelineV3.registry = emptyRegistry();
      job.pipelineV3.bootstrapDone = false;
      job.pipelineV3.bootstrapCursor = 0;
      resetPending(job);
      await host.checkpoint(job);
    }
  };
}
