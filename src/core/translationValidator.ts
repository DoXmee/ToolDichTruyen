import type {
  TranslationValidationIssue,
  TranslationValidationOptions,
  TranslationValidationResult,
} from '../shared';
export type {
  TranslationValidationIssue,
  TranslationValidationOptions,
  TranslationValidationResult,
};
import { locateHanCharacters } from './language';
import { parseChapterHeaderLine } from './titleParser';

export const DEFAULT_TRANSLATION_VALIDATION_OPTIONS: Required<TranslationValidationOptions> = {
  requireNoHan: true,
  minimumSourceLengthForRatioCheck: 40,
  minimumLengthRatio: 0.35,
  checkPreamble: true,
  checkTruncation: true,
  checkRepetition: true,
};

function codePointLength(value: string): number {
  return Array.from(value.trim()).length;
}

function mergeOptions(
  options?: TranslationValidationOptions,
): Required<TranslationValidationOptions> {
  const merged = { ...DEFAULT_TRANSLATION_VALIDATION_OPTIONS, ...options };
  return {
    ...merged,
    minimumSourceLengthForRatioCheck: Math.max(
      0,
      merged.minimumSourceLengthForRatioCheck,
    ),
    minimumLengthRatio: Math.max(0, merged.minimumLengthRatio),
  };
}

function normalizeForComparison(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

const MIN_REPEATED_PARAGRAPH_CHARACTERS = 120;
const MIN_REPEATED_SENTENCE_SEQUENCE_CHARACTERS = 100;

export interface CrossTranslationReference {
  segmentIndex: number;
  sourceText: string;
  translatedText: string;
}

export interface CrossTranslationRepetition {
  previousSegmentIndex: number;
  translationSimilarity: number;
  sourceSimilarity: number;
  sample: string;
}

function normalizedRepeatKey(value: string): string {
  return value.toLocaleLowerCase('vi-VN').replace(/\s+/gu, ' ').trim();
}

function thirdRepeatSample(units: readonly string[], minimumCharacters: number): string | null {
  const counts = new Map<string, number>();
  for (const unit of units) {
    const trimmed = unit.trim();
    if (codePointLength(trimmed) < minimumCharacters) continue;
    const key = normalizedRepeatKey(trimmed);
    const count = (counts.get(key) ?? 0) + 1;
    if (count >= 3) return trimmed.slice(0, 160);
    counts.set(key, count);
  }
  return null;
}

/**
 * Catch copied blocks, not natural repeated prose. A single short sentence
 * such as “Lâm Mỹ Ngôn khẽ thở dài.” can appear several times in a chapter
 * without any corruption. We therefore require either a long repeated
 * paragraph or a repeated sequence of at least two consecutive sentences.
 */
function findRepeatedSample(value: string): string | null {
  const normalized = value.normalize('NFC');
  const paragraphs = normalized.split(/(?:\r\n|\r|\n){2,}/u);
  const repeatedParagraph = thirdRepeatSample(paragraphs, MIN_REPEATED_PARAGRAPH_CHARACTERS);
  if (repeatedParagraph) return repeatedParagraph;

  const sentences = normalized
    .split(/(?<=[.!?。！？])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => codePointLength(sentence) >= 20);
  const pairs: string[] = [];
  for (let index = 0; index + 1 < sentences.length; index += 1) {
    pairs.push(`${sentences[index]} ${sentences[index + 1]}`);
  }
  return thirdRepeatSample(pairs, MIN_REPEATED_SENTENCE_SEQUENCE_CHARACTERS);
}

function wordBigrams(value: string): Set<string> {
  const body = value
    .normalize('NFC')
    .replace(/^\s*Chương\s+\d+[^\r\n]*(?:\r\n|\r|\n)+/iu, '')
    .toLocaleLowerCase('vi-VN');
  const tokens = body.match(/[\p{L}\p{N}]+/gu) ?? [];
  const result = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    result.add(`${tokens[index]} ${tokens[index + 1]}`);
  }
  return result;
}

function sourceShingles(value: string): Set<string> {
  const han = (value.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) ?? []).join('');
  if (han.length >= 80) {
    const result = new Set<string>();
    for (let index = 0; index + 3 < han.length; index += 1) {
      result.add(han.slice(index, index + 4));
    }
    return result;
  }
  return wordBigrams(value);
}

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

/** Detect a response that replays a previous translated chapter even though
 * the corresponding source chapters are different. Exact-repeat checks miss
 * this failure when the model paraphrases its earlier Vietnamese output. */
export function findCrossTranslationRepetition(
  sourceText: string,
  translatedText: string,
  previous: readonly CrossTranslationReference[],
): CrossTranslationRepetition | null {
  const currentTranslation = wordBigrams(translatedText);
  if (currentTranslation.size < 250) return null;
  const currentSource = sourceShingles(sourceText);

  for (const reference of [...previous].reverse()) {
    const priorTranslation = wordBigrams(reference.translatedText);
    if (priorTranslation.size < 250) continue;
    const translationSimilarity = jaccard(currentTranslation, priorTranslation);
    if (translationSimilarity < 0.24) continue;

    const sourceSimilarity = jaccard(currentSource, sourceShingles(reference.sourceText));
    if (sourceSimilarity >= 0.18) continue;

    const sample = translatedText
      .replace(/^\s*Chương\s+\d+[^\r\n]*(?:\r\n|\r|\n)+/iu, '')
      .trim()
      .slice(0, 160);
    return {
      previousSegmentIndex: reference.segmentIndex,
      translationSimilarity,
      sourceSimilarity,
      sample,
    };
  }
  return null;
}

export function chapterHeaderNumbers(value: string): number[] {
  const numbers: number[] = [];
  for (const line of value.split(/\r\n|\r|\n/u)) {
    const header = parseChapterHeaderLine(line);
    if (header) {
      if (numbers.length === 0 || numbers[numbers.length - 1] !== header.chapterNumber) {
        numbers.push(header.chapterNumber);
      }
    }
  }
  return numbers;
}

export function proseParagraphCount(value: string): number {
  return value.split(/\r\n|\r|\n/u).filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !parseChapterHeaderLine(trimmed);
  }).length;
}

function sentenceEndingCount(value: string): number {
  return value.match(/[.!?。！？…]+/gu)?.length ?? 0;
}

export interface GenderConsistencyEntity {
  id?: string;
  zh?: string;
  chinese?: string;
  vi?: string;
  vietnamese?: string;
  gender?: string;
  role?: string;
  category?: string;
  aliases?: readonly (string | { zh?: string; viDisplay?: string })[];
}

export interface GenderTitleConflict {
  entityVi: string;
  entityZh: string;
  expectedGender: 'male' | 'female';
  role?: string;
  conflictText: string;
  start: number;
  end: number;
}

const MALE_TITLE_PREFIXES_ON_FEMALE = '(?:thầy\\s+giáo|thầy|ông|tiên\\s+sinh|lão\\s+gia|công\\s+tử|thiếu\\s+gia|sư\\s+huynh|sư\\s+đệ)';
const FEMALE_TITLE_PREFIXES_ON_MALE = '(?:cô\\s+giáo|bà|thím|dì|phu\\s+nhân|nữ\\s+sĩ)';

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Checks translated prose against locked character genders (`female` vs `male`) to catch
 * conflicting titles directly attached to a character name/unique surname (e.g., `thầy Tào`
 * for a locked `female` teacher, or `cô giáo X` / `bà X` for a locked `male` character).
 */
export function findGenderTitleMismatches(
  translatedText: string,
  entities: readonly GenderConsistencyEntity[],
): GenderTitleConflict[] {
  if (!translatedText || !entities || entities.length === 0) return [];

  const characters = entities.filter(
    (e) =>
      (!e.category || e.category === 'character') &&
      (e.gender === 'female' || e.gender === 'male'),
  );
  if (characters.length === 0) return [];

  // Map Vietnamese surname -> set of genders in present entities so bare surnames are only checked when gender-unique
  const gendersBySurname = new Map<string, Set<string>>();
  for (const ent of entities) {
    if (ent.category && ent.category !== 'character') continue;
    const vi = (ent.vi || ent.vietnamese || '').trim();
    const g = ent.gender || 'unknown';
    const firstWord = vi.split(/\s+/)[0]?.toLowerCase() || '';
    const words = vi.split(/\s+/);
    const titleHonorificMatch = /^(?:cô|thầy|chú|bác|thím|ông|bà|khoa trưởng|xử trưởng|xứ trưởng|cục trưởng|đội trưởng|phó thị trưởng|thị trưởng|chủ nhiệm|phó chủ nhiệm|lão)\s+([^\s]+)$/iu.exec(vi);
    const surnameKey = titleHonorificMatch
      ? titleHonorificMatch[1]!.toLowerCase()
      : words.length >= 2 && words.length <= 4
        ? firstWord
        : '';
    if (surnameKey) {
      const set = gendersBySurname.get(surnameKey) ?? new Set<string>();
      set.add(g);
      gendersBySurname.set(surnameKey, set);
    }
  }

  const conflicts: GenderTitleConflict[] = [];
  const seenOffsets = new Set<string>();

  for (const ent of characters) {
    const vi = (ent.vi || ent.vietnamese || '').trim();
    const zh = (ent.zh || ent.chinese || '').trim();
    const expectedGender = ent.gender as 'male' | 'female';
    if (!vi) continue;

    const targetNames = new Set<string>();
    const fullNameClean = vi.replace(/^[côthầy]+\s+/iu, '').trim();
    const words = vi.split(/\s+/);
    const titleHonorificMatch = /^(?:cô|thầy)\s+([^\s]+)$/iu.exec(vi);

    if (words.length >= 2 && !titleHonorificMatch) {
      targetNames.add(vi);
    }
    if (titleHonorificMatch) {
      const bareSurname = titleHonorificMatch[1]!;
      const genders = gendersBySurname.get(bareSurname.toLowerCase());
      if (genders && genders.size === 1 && genders.has(expectedGender)) {
        targetNames.add(bareSurname);
      }
    } else if (words.length >= 2 && words.length <= 4) {
      const surname = words[0]!;
      const genders = gendersBySurname.get(surname.toLowerCase());
      if (
        genders &&
        genders.size === 1 &&
        genders.has(expectedGender) &&
        /(?:giáo viên|cô giáo|thầy giáo|dạy|môn|sư|chủ nhiệm|hiệu trưởng)/iu.test(ent.role || '')
      ) {
        targetNames.add(surname);
      }
    }
    for (const a of ent.aliases || []) {
      const aVi = typeof a === 'string' ? '' : (a.viDisplay || '').trim();
      if (aVi && aVi.split(/\s+/).length >= 2) targetNames.add(aVi);
    }
    if (fullNameClean && fullNameClean.split(/\s+/).length >= 2) {
      targetNames.add(fullNameClean);
    }

    if (targetNames.size === 0) continue;
    const escapedTargets = Array.from(targetNames)
      .sort((a, b) => b.length - a.length)
      .map(escapeRegexLiteral)
      .join('|');

    const pattern = expectedGender === 'female'
      ? new RegExp(`(?<![\\p{L}\\p{N}])(${MALE_TITLE_PREFIXES_ON_FEMALE})\\s+(${escapedTargets})(?![\\p{L}\\p{N}])`, 'giu')
      : new RegExp(`(?<![\\p{L}\\p{N}])(${FEMALE_TITLE_PREFIXES_ON_MALE})\\s+(${escapedTargets})(?![\\p{L}\\p{N}])`, 'giu');

    for (const match of translatedText.matchAll(pattern)) {
      const idx = match.index ?? -1;
      if (idx < 0) continue;
      // Guard against valid possessive/genitive expressions right before the title (e.g. "bố của ...", "chồng của ...")
      const before = translatedText.slice(Math.max(0, idx - 20), idx).toLowerCase();
      if (/(?:của|chồng|vợ|bố|mẹ|con|cháu)\s+$/u.test(before)) continue;

      const key = `${idx}:${idx + match[0].length}`;
      if (seenOffsets.has(key)) continue;
      seenOffsets.add(key);

      conflicts.push({
        entityVi: vi,
        entityZh: zh,
        expectedGender,
        role: ent.role,
        conflictText: match[0],
        start: idx,
        end: idx + match[0].length,
      });
    }
  }

  return conflicts;
}

export function validateTranslation(
  sourceText: string,
  translatedText: string,
  options?: TranslationValidationOptions,
): TranslationValidationResult {
  const rules = mergeOptions(options);
  const source = (sourceText ?? '').normalize('NFC');
  const translation = (translatedText ?? '').normalize('NFC');
  const sourceCharacters = codePointLength(source);
  const translatedCharacters = codePointLength(translation);
  const sourceHan = locateHanCharacters(source);
  const remainingHan = locateHanCharacters(translation);
  const issues: TranslationValidationIssue[] = [];

  if (!translation.trim()) {
    issues.push({
      code: 'empty',
      severity: 'error',
      message: 'ChatGPT trả về nội dung trống.',
    });
  } else {
    const leakedOwnershipMarker = /\bTDTOWN_[a-f0-9]{32}\b/iu.exec(translation)?.[0];
    if (leakedOwnershipMarker) {
      issues.push({
        code: 'ownership_marker_leak',
        severity: 'error',
        message: 'Bản dịch làm lộ metadata xác minh nội bộ của tool.',
        sample: leakedOwnershipMarker,
      });
    }

    const trimmedTranslation = translation.trim();
    const bodyWithoutHeader = trimmedTranslation
      .replace(/^\s*Chương\s+\d+[^\r\n]*(?:\r\n|\r|\n)+/iu, '')
      .trim();

    const isErrorOrRefusal =
      /^(?:something went wrong|network error|an error occurred|unable to (?:process|respond)|too many requests|you(?:'ve| have) reached (?:the )?(?:your )?(?:(?:usage|rate|plan|message)s+)?limit|please take a break|try again later|xin lỗi[,! ]+(?:tôi|mình) (?:không thể|không)|bạn (?:đã đạt|cần ngưng|cần nghỉ)|đã đạt giới hạn(?: sử dụng)?|hệ thống đang bận|hãy thử lại sau|tôi không thể (?:dịch|tiếp tục|xử lý|hoàn thành))/iu.test(
        trimmedTranslation,
      ) ||
      /^(?:something went wrong|network error|an error occurred|unable to (?:process|respond)|too many requests|you(?:'ve| have) reached (?:the )?(?:your )?(?:(?:usage|rate|plan|message)s+)?limit|please take a break|try again later|xin lỗi[,! ]+(?:tôi|mình) (?:không thể|không)|bạn (?:đã đạt|cần ngưng|cần nghỉ)|đã đạt giới hạn(?: sử dụng)?|hệ thống đang bận|hãy thử lại sau|tôi không thể (?:dịch|tiếp tục|xử lý|hoàn thành))/iu.test(
        bodyWithoutHeader,
      ) ||
      /(?:(?:nguồn văn bản|văn bản (?:gốc|nguồn)|đoạn văn bản)(?: này)?[^.\r\n]{0,60}(?:bị lỗi|không đọc được|bị hỏng|lỗi mã hóa|biến thành các ký tự rác)|(?:lỗi mã hóa|mã hóa nghiêm trọng|ký tự lạ không thể đọc|ký tự rác)|vui lòng (?:gửi lại|cung cấp lại) (?:nguyên văn|nội dung|văn bản|đoạn văn|chương)|chỉ nhận diện được tiêu đề|để tôi có thể dịch(?: lại)?|vui lòng kiểm tra lại (?:nguồn|văn bản nguồn)|source text (?:is|appears to be|seems to be) (?:corrupted|invalid|garbled|unreadable)|please provide (?:the )?(?:original|source) text again|encoding error)/iu.test(
        trimmedTranslation,
      );

    if (isErrorOrRefusal) {
      issues.push({
        code: 'error_response',
        severity: 'error',
        message: 'Phản hồi có vẻ là thông báo lỗi, báo hỏng mã hóa nguồn hoặc lời từ chối của AI, không phải bản dịch.',
        sample: trimmedTranslation.slice(0, 160),
      });
    }

    if (rules.requireNoHan && remainingHan.length > 0) {
      const first = remainingHan[0];
      if (!first) throw new Error('Han locator returned an inconsistent result.');
      issues.push({
        code: 'han_remaining',
        severity: 'error',
        message: `Bản dịch còn ${remainingHan.length} ký tự Hán.`,
        range: { start: first.start, end: first.end },
        sample: remainingHan
          .slice(0, 12)
          .map((location) => location.character)
          .join(''),
      });
    }

    const openLockCount = (translation.match(/⟦/gu) || []).length;
    const closeLockCount = (translation.match(/⟧/gu) || []).length;
    if (openLockCount !== closeLockCount) {
      issues.push({
        code: 'unclosed_lock',
        severity: 'error',
        message: `Bản dịch có dấu ngoặc khóa tên ⟦ (${openLockCount}) không khớp với ⟧ (${closeLockCount}).`,
        sample: `Mở: ${openLockCount}, Đóng: ${closeLockCount}`,
      });
    }

    const sourceChapterNumbers = chapterHeaderNumbers(source);
    if (sourceChapterNumbers.length > 0) {
      const translatedChapterNumbers = chapterHeaderNumbers(translation);
      if (
        sourceChapterNumbers.length !== translatedChapterNumbers.length ||
        sourceChapterNumbers.some((number, index) => number !== translatedChapterNumbers[index])
      ) {
        issues.push({
          code: 'chapter_structure',
          severity: 'error',
          message: 'Bản dịch làm thiếu, thừa hoặc đổi thứ tự tiêu đề chương.',
          sample: `Nguồn: ${sourceChapterNumbers.join(', ')}; dịch: ${translatedChapterNumbers.join(', ') || 'không có'}`,
        });
      }
    }

    if (
      sourceCharacters >= rules.minimumSourceLengthForRatioCheck &&
      sourceCharacters > 0 &&
      translatedCharacters / sourceCharacters < rules.minimumLengthRatio
    ) {
      issues.push({
        code: 'too_short',
        severity: 'error',
        message: 'Bản dịch ngắn bất thường so với đoạn nguồn.',
      });
    }

    if (rules.checkTruncation && sourceCharacters >= 300 && sourceHan.length / sourceCharacters >= 0.45) {
      const lengthRatio = translatedCharacters / sourceCharacters;
      const sourceParagraphs = proseParagraphCount(source);
      const translatedParagraphs = proseParagraphCount(translation);
      const sourceSentenceEndings = sentenceEndingCount(source);
      const translatedSentenceEndings = sentenceEndingCount(translation);
      const paragraphCoverage = sourceParagraphs > 0
        ? translatedParagraphs / sourceParagraphs
        : 1;
      const sentenceCoverage = sourceSentenceEndings > 0
        ? translatedSentenceEndings / sourceSentenceEndings
        : 1;

      // A Chinese-to-Vietnamese translation is normally at least as long as
      // its source. Only reject when the response is also missing most source
      // paragraph and sentence boundaries. Requiring all three signals avoids
      // treating ordinary paragraph merging or concise wording as truncation.
      if (
        lengthRatio < 1.5 &&
        sourceParagraphs >= 8 &&
        sourceSentenceEndings >= 8 &&
        paragraphCoverage < 0.55 &&
        sentenceCoverage < 0.65 &&
        !issues.some((issue) => issue.code === 'too_short')
      ) {
        issues.push({
          code: 'likely_truncated',
          severity: 'error',
          message: 'Bản dịch có dấu hiệu bị mất một phần lớn nội dung đầu hoặc giữa so với cấu trúc nguồn.',
          sample: `Độ dài ${Math.round(lengthRatio * 100)}%; đoạn ${Math.round(paragraphCoverage * 100)}%; câu ${Math.round(sentenceCoverage * 100)}%.`,
        });
      }
    }

    if (rules.checkTruncation) {
      const terminalPunctuationPattern = /[.!?。！？…»”"’'」』)\]}⟧】〗〕》〉）］｝›>＞:：—–~～]\s*$/u;
      const sourceTrimmed = source.trim();
      const isSourceEndingMatched =
        sourceTrimmed.length > 0 &&
        ((/^[,，、]$/u.test(sourceTrimmed.slice(-1)) && /^[,，、]$/u.test(trimmedTranslation.slice(-1))) ||
         (/^[“"「『（(]$/u.test(sourceTrimmed.slice(-1)) && /^[“"「『（(]$/u.test(trimmedTranslation.slice(-1))) ||
         (/^[】〗〕》〉）］｝\])}⟧]$/u.test(sourceTrimmed.slice(-1)) && /^[】〗〕》〉）］｝\])}⟧]$/u.test(trimmedTranslation.slice(-1))));

      if (!terminalPunctuationPattern.test(trimmedTranslation) && !isSourceEndingMatched) {
        issues.push({
          code: 'truncated_tail',
          severity: 'error',
          message: 'Bản dịch bị cắt cụt giữa chừng ở câu cuối (không có dấu câu kết thúc hợp lệ).',
          sample: trimmedTranslation.slice(-80),
        });
      }
    }

    if (
      rules.checkPreamble &&
      /^(?:(?:Bài viết|Article)[ \t]*(?:\r\n|\r|\n|$)|(?:#{1,6}\s*)?(?:dưới đây là (?:bản dịch|phần dịch)|bản dịch(?: tiếng việt)?\s*[:：]|here(?:'s| is) the translation\s*[:：]))/iu.test(
        translation.trim(),
      )
    ) {
      issues.push({
        code: 'assistant_preamble',
        severity: 'error',
        message: 'Phản hồi chứa lời dẫn của trợ lý thay vì chỉ có nội dung truyện.',
        sample: translation.trim().slice(0, 160),
      });
    }

    const normalizedSource = normalizeForComparison(source);
    const normalizedTranslation = normalizeForComparison(translation);
    if (
      normalizedSource.length >= 24 &&
      normalizedTranslation.includes(normalizedSource)
    ) {
      issues.push({
        code: 'source_echo',
        severity: 'error',
        message: 'Phản hồi lặp lại nguyên văn đoạn nguồn.',
        sample: normalizedSource.slice(0, 160),
      });
    }

    // Do not infer a truncated translation from punctuation or an unmatched
    // quote. Source pages and model output routinely split at different text
    // boundaries, so this heuristic produced false failures and paused valid
    // checkpoints. Empty/error/too-short and structural checks above remain
    // the reliable protections against incomplete output.

    if (rules.checkRepetition) {
      const repeatedSample = findRepeatedSample(translation);
      if (repeatedSample) {
        issues.push({
          code: 'repetition',
          severity: 'error',
          message: 'Bản dịch lặp lại cùng một đoạn ít nhất ba lần.',
          sample: repeatedSample,
        });
      }
    }
  }

  const lengthRatio = sourceCharacters > 0
    ? translatedCharacters / sourceCharacters
    : translatedCharacters > 0
      ? 1
      : 0;

  return {
    valid: !issues.some((issue) => issue.severity === 'error'),
    issues,
    hanCharacters: remainingHan,
    metrics: {
      sourceCharacters,
      translatedCharacters,
      sourceHanCharacters: sourceHan.length,
      remainingHanCharacters: remainingHan.length,
      lengthRatio,
    },
  };
}
