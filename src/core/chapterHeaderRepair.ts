import type { TranslationValidationOptions } from '../shared/types.js';
import { locateHanCharacters } from './language.js';
import { normalizeChineseNameForMatching } from './nameLocker.js';
import { parseChapterHeaderLine } from './titleParser.js';
import { parseProtocolJson } from './translationPipelineV3.js';
import {
  chapterHeaderNumbers,
  proseParagraphCount,
  validateTranslation,
} from './translationValidator.js';

export interface MissingLeadingHeaderCandidate {
  headerLine: string;
  chapterNumber: number;
  sourceBody: string;
  sourceOpening: string;
  translatedOpening: string;
}

export interface HeaderRepairEntityHint {
  source: string;
  vi: string;
}

function nonEmptyParagraphs(value: string): string[] {
  return value
    .normalize('NFC')
    .split(/\r\n|\r|\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Inspect whether a translation dropped ONLY the single leading chapter title
 * while preserving the complete opening prose underneath. Returns null whenever
 * opening paragraphs might also be missing, corrupted, or truncated.
 */
export function inspectMissingLeadingHeader(
  sourceText: string,
  translatedText: string,
  validationOptions?: TranslationValidationOptions,
  presentEntities?: readonly HeaderRepairEntityHint[],
): MissingLeadingHeaderCandidate | null {
  const source = (sourceText ?? '').normalize('NFC');
  const translation = (translatedText ?? '').normalize('NFC').trim();
  if (!source.trim() || !translation) return null;

  const sourceHeaders = chapterHeaderNumbers(source);
  const translatedHeaders = chapterHeaderNumbers(translation);
  if (sourceHeaders.length !== 1 || translatedHeaders.length !== 0) {
    return null;
  }

  const rawLines = source.split(/\r\n|\r|\n/u);
  const firstNonEmptyIdx = rawLines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmptyIdx < 0) return null;

  const leadingHeader = parseChapterHeaderLine(rawLines[firstNonEmptyIdx] ?? '');
  if (!leadingHeader || leadingHeader.chapterNumber !== sourceHeaders[0]) {
    return null;
  }

  const sourceBody = rawLines.slice(firstNonEmptyIdx + 1).join('\n').trim();
  if (!sourceBody) return null;

  // Validate structural integrity of body prose against translated prose (ignoring Han count, handled downstream).
  const bodyCheck = validateTranslation(sourceBody, translation, {
    ...validationOptions,
    requireNoHan: false,
  });
  if (!bodyCheck.valid) {
    return null;
  }

  const srcParagraphs = nonEmptyParagraphs(sourceBody);
  const transParagraphs = nonEmptyParagraphs(translation);
  const srcProseCount = proseParagraphCount(sourceBody);
  const transProseCount = proseParagraphCount(translation);

  // Small segments/parts must not lose a single opening paragraph; larger segments must preserve >= 88%.
  if (srcProseCount <= 8) {
    if (transProseCount < srcProseCount) return null;
  } else if (transProseCount < Math.ceil(srcProseCount * 0.88)) {
    return null;
  }

  // Guard CJK length expansion when normal Vietnamese translation ratio rules are active.
  const srcBodyChars = Array.from(sourceBody.trim()).length;
  const transChars = Array.from(translation.trim()).length;
  const srcHanCount = locateHanCharacters(sourceBody).length;
  if (
    srcBodyChars >= 120 &&
    srcHanCount / Math.max(1, srcBodyChars) >= 0.45 &&
    (validationOptions?.minimumLengthRatio ?? 0.35) >= 0.2 &&
    transChars / srcBodyChars < 1.9
  ) {
    return null;
  }

  // Verify every locked entity present in paragraphs 1-2 of source appears in the opening of translation.
  const sourceOpeningLines = srcParagraphs.slice(0, 2);
  const sourceOpening = sourceOpeningLines.join('\n');
  const openingTransSliceCount = Math.min(
    transParagraphs.length,
    Math.max(3, Math.ceil(transParagraphs.length * 0.35)),
  );
  const translatedOpeningForEntityCheck = transParagraphs
    .slice(0, openingTransSliceCount)
    .join('\n')
    .normalize('NFC')
    .toLocaleLowerCase('vi-VN');
  const normSourceOpening = normalizeChineseNameForMatching(sourceOpening);

  for (const ent of presentEntities ?? []) {
    const entZh = (ent.source || '').trim();
    const entVi = (ent.vi || '').trim().normalize('NFC').toLocaleLowerCase('vi-VN');
    if (entZh.length < 2 || entVi.length < 2) continue;
    const normEntZh = normalizeChineseNameForMatching(entZh);
    if (normEntZh && normSourceOpening.includes(normEntZh)) {
      if (!translatedOpeningForEntityCheck.includes(entVi)) {
        return null;
      }
    }
  }

  return {
    headerLine: leadingHeader.originalLine,
    chapterNumber: leadingHeader.chapterNumber,
    sourceBody,
    sourceOpening,
    translatedOpening: transParagraphs.slice(0, 3).join('\n'),
  };
}

export function buildMissingChapterHeaderRepairPrompt(
  candidate: MissingLeadingHeaderCandidate,
): string {
  return `[TDT_V3_TRANSLATION] [TDT_HEADER_AUDIT_AND_REPAIR]
Nhiệm vụ: Kiểm định đoạn mở đầu và dịch bù ĐÚNG 1 DÒNG TIÊU ĐỀ CHƯƠNG bị rơi (tuyệt đối KHÔNG sửa bừa nếu đoạn mở đầu bị dịch thiếu).

1. DÒNG TIÊU ĐỀ NGUỒN CẦN DỊCH:
${candidate.headerLine}

2. ĐOẠN MỞ ĐẦU NGUỒN TRUNG (NGAY SAU TIÊU ĐỀ):
${candidate.sourceOpening}

3. ĐOẠN MỞ ĐẦU BẢN DỊCH HIỆN TẠI:
${candidate.translatedOpening}

QUY TẮC KIỂM ĐỊNH BẮT BUỘC:
- So khớp từng câu từ ĐOẠN MỞ ĐẦU NGUỒN TRUNG sang ĐOẠN MỞ ĐẦU BẢN DỊCH HIỆN TẠI.
- Nếu bản dịch hiện tại bị thiếu dù chỉ 1 câu mở đầu hoặc nhảy cóc sang nội dung phía sau: BẮT BUỘC đặt "openingComplete": false và "translatedHeader": "".
- CHỈ khi ĐOẠN MỞ ĐẦU BẢN DỊCH HIỆN TẠI đã dịch ĐỦ 100% từ câu đầu tiên của ĐOẠN MỞ ĐẦU NGUỒN TRUNG: đặt "openingComplete": true và dịch DÒNG TIÊU ĐỀ NGUỒN thành đúng chuẩn "Chương ${candidate.chapterNumber}: <tên chương tiếng Việt thuần Việt, không còn chữ Hán>".

CHỈ TRẢ VỀ DUY NHẤT 1 KHỐI JSON:
\`\`\`json
{
  "openingComplete": true,
  "translatedHeader": "Chương ${candidate.chapterNumber}: ..."
}
\`\`\``;
}

export function parseMissingChapterHeaderRepairResponse(
  rawResponse: string,
  expectedChapterNumber: number,
): { ok: true; headerLine: string } | { ok: false; reason: string } {
  try {
    const parsed = parseProtocolJson(rawResponse);
    if (parsed.openingComplete !== true) {
      return {
        ok: false,
        reason: 'AI xác nhận phần mở đầu có nguy cơ thiếu nội dung; từ chối ghép tiêu đề.',
      };
    }
    const header = typeof parsed.translatedHeader === 'string' ? parsed.translatedHeader.trim() : '';
    if (!header) {
      return { ok: false, reason: 'Phản hồi thiếu dòng translatedHeader.' };
    }
    if (locateHanCharacters(header).length > 0) {
      return { ok: false, reason: `Tiêu đề sửa bù vẫn còn sót chữ Hán: ${header}` };
    }
    const parsedHeader = parseChapterHeaderLine(header);
    if (!parsedHeader || parsedHeader.chapterNumber !== expectedChapterNumber) {
      return {
        ok: false,
        reason: `Tiêu đề sửa bù không khớp Chương ${expectedChapterNumber}: ${header}`,
      };
    }
    return { ok: true, headerLine: header };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
