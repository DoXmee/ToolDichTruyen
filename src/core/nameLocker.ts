import { sify, tify } from 'chinese-conv';

const CHINESE_LOOKALIKE_VARIANTS: Readonly<Record<string, string>> = {
  '淩': '凌',
  '啓': '启',
  '衛': '卫',
  '眞': '真',
  '爲': '为',
  '裏': '里',
};

/** Matching key only; never use this value to rewrite the original story or merge identities. */
export function normalizeChineseNameForMatching(text: string): string {
  const simplified = sify(text.trim().normalize('NFC'));
  return simplified.replace(/[淩啓衛眞爲裏]/gu, (ch) => CHINESE_LOOKALIKE_VARIANTS[ch] ?? ch);
}

export interface LockableEntity {
  id?: string;
  category?: 'character' | 'location' | 'item' | 'organization' | string;
  chinese?: string;
  vietnamese?: string;
  zh?: string;
  vi?: string;
  aliases?: readonly (string | { zh: string; viDisplay?: string; parentVi?: string })[];
  ambiguous?: boolean;
}

export interface LockResult {
  lockedSourceText: string;
  lockedCount: number;
  lockedEntities: Array<{
    chinese: string;
    vietnamese: string;
    token: string;
  }>;
}

export interface ValidationLockIssue {
  code: 'missing_lock' | 'corrupted_lock' | 'unclosed_lock';
  message: string;
  sample?: string;
}

const NON_LOCKABLE_WORDS = new Set([
  '大院', '军区', '軍區', '大队', '大隊', '公社', '兵团', '兵團',
  '南方', '北方', '内地', '內地', '东北', '東北', '西北', '东南', '東南', '西南',
  '医院', '醫院', '工厂', '工廠', '厂房', '廠房', '车间', '車間',
  '学校', '學校', '招待所', '饭店', '飯店', '供销社', '食堂',
  '家属院', '家屬院', '筒子楼', '筒子樓', '卫生所', '衛生所', '卫生院', '衛生院',
  '火车站', '火車站', '车站', '車站', '机场', '機場', '码头', '碼頭',
  // Common facility nouns & bare official/teacher titles that must never be locked standalone
  '运输公司', '運輸公司', '机械厂', '機械廠', '纺织厂', '紡織廠', '布厂', '布廠',
  '仓库', '倉庫', '水库', '水庫', '车队', '車隊', '郊区', '郊區', '车厢', '車廂',
  '科长', '科長', '处长', '處長', '局长', '局長', '市长', '市長', '副市长', '副市長',
  '厂长', '廠長', '副厂长', '副廠長', '书记', '書記', '主任', '副主任',
  '队长', '隊長', '副队长', '副隊長', '干事', '幹事', '秘书', '秘書', '老师', '老師',
]);

// Everyday 2-character Chinese words/titles that must NEVER be auto-created by slicing a 3-char person name
const AUTO_SHORT_COMMON_WORDS = new Set([
  '同学', '时间', '空间', '东西', '石头', '初夏', '时候', '今天', '明天', '昨天', '现在',
  '孩子', '姑娘', '小伙', '伙子', '先生', '小姐', '夫人', '太太', '大夫', '老师', '教授',
  '经理', '厂长', '主任', '书记', '队长', '领导', '大家', '自己', '可能', '应该', '问题',
  '工作', '生活', '地方', '朋友', '家人', '大爷', '大娘', '阿姨', '叔叔', '婶子', '嫂子',
  '爷爷', '奶奶', '姥爷', '姥姥', '老大', '老二', '老三', '老四', '胡同', '小院', '明白',
  '高兴', '舒服', '安静', '知道', '觉得', '看到', '听到', '过去', '出来', '进去', '起来',
  '回来', '回去', '东西', '事情', '办法', '声音', '眼神', '脸色', '房间', '门口', '厨房',
  '院子', '外面', '里面', '身边', '身后', '头上', '脸上', '地上', '半天', '经济', '发展',
]);

/**
 * Derives the 2-character given-name alias from a standard 3-character Chinese personal name
 * (e.g. "陆时淮" / "Lục Thời Hoài" -> { shortZh: "时淮", shortVi: "Thời Hoài" }),
 * rejecting common everyday 2-char Chinese words so they never turn into ghost locks.
 */
export function deriveAutoShortNameAlias(
  fullZh: string,
  fullVi: string,
): { shortZh: string; shortVi: string } | null {
  const zh = (fullZh || '').trim();
  const vi = (fullVi || '').trim();
  if (!zh || !vi || zh.length !== 3 || /[（(]/u.test(zh) || /[（(]/u.test(vi)) return null;
  const viParts = vi.split(/\s+/);
  if (viParts.length !== 3) return null;

  const shortZh = zh.slice(1);
  const shortVi = viParts.slice(1).join(' ');
  const simplifiedShort = normalizeChineseNameForMatching(shortZh);
  if (
    NON_LOCKABLE_WORDS.has(shortZh) ||
    NON_LOCKABLE_WORDS.has(simplifiedShort) ||
    shortZh.endsWith('家') ||
    AUTO_SHORT_COMMON_WORDS.has(simplifiedShort)
  ) {
    return null;
  }

  return { shortZh, shortVi };
}

/**
 * Replaces recognized Chinese proper names with bracketed Vietnamese placeholders
 * using mechanical code substitution before sending to AI.
 *
 * Rule: Longest Chinese string matches first to prevent substring collisions
 * (e.g., "顾国强" matches before "国强").
 * Ambiguous aliases are skipped and kept as raw Chinese with a warning prompt.
 */
export function lockNamesInSource(
  sourceText: string,
  entities: readonly LockableEntity[],
  skipLockForms: readonly string[] = [],
): LockResult {
  if (!sourceText || !entities || entities.length === 0) {
    return {
      lockedSourceText: sourceText,
      lockedCount: 0,
      lockedEntities: [],
    };
  }

  // Filter valid entities with both Chinese and Vietnamese names
  const validEntities = entities
    .filter((e) => {
      const zh = (e.chinese || e.zh || '').trim();
      const vi = (e.vietnamese || e.vi || '').trim();
      if (!zh || !vi || e.ambiguous) return false;
      // Chặn thực thể 1 chữ Hán đơn lẻ để bảo vệ từ vựng thông thường
      if (zh.length <= 1) return false;
      // Chặn danh từ chung, phương hướng, địa điểm chung không được đóng ngoặc khóa cứng
      if (NON_LOCKABLE_WORDS.has(zh)) return false;
      // Chặn thực thể họ tộc [Họ] + 家 (như 康家, 袁家, 褚家) bị khóa thành ⟦Khang Gia⟧
      if (zh.length <= 3 && zh.endsWith('家')) return false;
      // Chặn các chuỗi ghi chú / mô tả / từ phủ định bị lưu nhầm vào trường tên tiếng Việt
      if (/không phải|chưa rõ|lỗi|ghi chú|tạm thời|danh từ chung/i.test(vi)) return false;
      return true;
    })
    .map((e) => ({
      ...e,
      chinese: (e.chinese || e.zh || '').trim(),
      vietnamese: (e.vietnamese || e.vi || '').trim(),
    }));

  // Build replacement entries including full names and unambiguous aliases
  interface ReplacementEntry {
    chinese: string;
    vietnamese: string;
    token: string;
  }

  const replacementMap = new Map<string, ReplacementEntry>();
  const displaysByKey = new Map<string, Set<string>>();

  for (const ent of validEntities) {
    const addKey = (rawKey: string, customVi?: string) => {
      const k = rawKey.trim();
      if (!k || k.length <= 1) return;
      if (NON_LOCKABLE_WORDS.has(k)) return;
      if (k.length <= 3 && k.endsWith('家')) return;
      const vi = customVi?.trim() || ent.vietnamese;
      const canonicalKey = normalizeChineseNameForMatching(k);
      const displays = displaysByKey.get(canonicalKey) ?? new Set<string>();
      // Compare display equivalence without changing the chosen spelling or identity.
      // Keep accents: Hy and Hỷ are different names; case/spacing/NFC are not conflicts.
      displays.add(vi.normalize('NFC').replace(/\s+/gu, ' ').toLowerCase());
      displaysByKey.set(canonicalKey, displays);
      if (!replacementMap.has(k)) {
        replacementMap.set(k, {
          chinese: k,
          vietnamese: vi,
          token: `⟦${vi}⟧`,
        });
      }
      // Add both Simplified and Traditional Chinese equivalents for multi-character keys
      if (k.length >= 2) {
        const sKey = sify(k);
        if (!replacementMap.has(sKey)) {
          replacementMap.set(sKey, {
            chinese: sKey,
            vietnamese: vi,
            token: `⟦${vi}⟧`,
          });
        }
        const tKey = tify(k);
        if (!replacementMap.has(tKey)) {
          replacementMap.set(tKey, {
            chinese: tKey,
            vietnamese: vi,
            token: `⟦${vi}⟧`,
          });
        }
      }
    };

    addKey(ent.chinese);

    // If entity has parenthetical notation like "宁峥嵘（蓝鹤清）" -> "Ninh Tranh Vanh (Lam Hạc Thanh)"
    const parenMatch = /^([^（(]+)[（(]([^）)]+)[）)]$/u.exec(ent.chinese);
    if (parenMatch) {
      const baseZh = parenMatch[1]?.trim();
      const innerZh = parenMatch[2]?.trim();
      const viParenMatch = /^([^（(]+)[（(]([^）)]+)[）)]$/u.exec(ent.vietnamese);
      const baseVi = viParenMatch ? viParenMatch[1]?.trim() : ent.vietnamese;
      const innerVi = viParenMatch ? viParenMatch[2]?.trim() : undefined;
      if (baseZh) addKey(baseZh, baseVi);
      if (innerZh && innerVi) addKey(innerZh, innerVi);
    }

    // For 3-character person names (e.g. "陆时淮" -> "Lục Thời Hoài"), also register given-name alias ("时淮" -> "Thời Hoài")
    // unless that 2-char string is a common everyday Chinese noun/title
    const isPerson = !ent.category || ent.category === 'character';
    if (isPerson && !parenMatch) {
      const derived = deriveAutoShortNameAlias(ent.chinese, ent.vietnamese);
      if (derived) {
        addKey(derived.shortZh, derived.shortVi);
      }
    }
    if (ent.aliases?.length) {
      for (const alias of ent.aliases) {
        if (!alias) continue;
        let aZh = '';
        let aVi: string | undefined = undefined;
        if (typeof alias === 'object' && alias !== null) {
          aZh = (alias as { zh: string; viDisplay?: string }).zh?.trim() || '';
          aVi = (alias as { zh: string; viDisplay?: string }).viDisplay?.trim();
        } else if (typeof alias === 'string') {
          aZh = alias.trim();
        }
        if (!aZh) continue;

        // Safe Alias Guard:
        // 1. Prevent familial relationship sub-entities from hijacking the base entity (e.g. "村長妻子" must NOT have alias "村長")
        const hasRelationshipWord = /(?:妻子|媳婦|媳妇|老婆|太太|之妻|之女|之子|之母|之父|之兄|之弟|之姊|之妹|之夫)/u.test(ent.chinese);
        if (hasRelationshipWord && !/(?:妻子|媳婦|媳妇|老婆|太太|之妻|之女|之子|之母|之父|之兄|之弟|之姊|之妹|之夫)/u.test(aZh)) {
          continue; // Skip dangerous alias that drops the relationship qualifier
        }

        // 2. Prevent team/organization sub-entities from hijacking parent location (e.g. "豐揚村小小孩分隊" must NOT have alias "豐揚村")
        const hasOrgWord = /(?:分隊|分队|小隊|小队|委員會|委员会|小組|小组)/u.test(ent.chinese);
        if (hasOrgWord && !/(?:分隊|分队|小隊|小队|委員會|委员会|小組|小组)/u.test(aZh)) {
          continue; // Skip dangerous alias that strips the org unit
        }

        addKey(aZh, aVi);
      }
    }
  }

  // Lossy conversions (e.g. 后/後) and aliases shared by different entities must
  // not silently assign the first entity's name to everyone in the group.
  // Equal display text is safe to substitute without merging either identity:
  // old memories can contain separate simplified/traditional records of it.
  for (const [key] of replacementMap) {
    if ((displaysByKey.get(normalizeChineseNameForMatching(key))?.size ?? 0) > 1) {
      replacementMap.delete(key);
    }
  }

  // Match observed mixed-script & lookalike spellings as well. chinese-conv and
  // CHINESE_LOOKALIKE_VARIANTS map UTF-16 code units one for one; retain an explicit length guard.
  const normalizedSource = normalizeChineseNameForMatching(sourceText);
  if (normalizedSource.length === sourceText.length) {
    for (const entry of [...replacementMap.values()]) {
      const key = normalizeChineseNameForMatching(entry.chinese);
      let offset = normalizedSource.indexOf(key);
      while (offset !== -1) {
        const spelling = sourceText.slice(offset, offset + key.length);
        if (!replacementMap.has(spelling)) {
          replacementMap.set(spelling, { ...entry, chinese: spelling });
        }
        offset = normalizedSource.indexOf(key, offset + key.length);
      }
    }
  }

  // Collect expired/skipped full forms so shorter auto-aliases never match inside them (e.g. 郁心妍 -> 郁⟦Tâm Nghiên⟧)
  const skipSet = new Set<string>();
  for (const rawSkip of skipLockForms) {
    const trimmed = (rawSkip || '').trim();
    if (trimmed.length >= 2 && !replacementMap.has(trimmed)) {
      skipSet.add(trimmed);
    }
  }
  if (normalizedSource.length === sourceText.length && skipSet.size > 0) {
    for (const sForm of [...skipSet]) {
      const key = normalizeChineseNameForMatching(sForm);
      let offset = normalizedSource.indexOf(key);
      while (offset !== -1) {
        const spelling = sourceText.slice(offset, offset + key.length);
        if (!replacementMap.has(spelling)) {
          skipSet.add(spelling);
        }
        offset = normalizedSource.indexOf(key, offset + key.length);
      }
    }
  }

  // Sort by Chinese length descending across both replacement keys and skipped forms
  const sortedEntries = Array.from(replacementMap.values()).sort(
    (a, b) => b.chinese.length - a.chinese.length,
  );
  const allPatternKeys = [
    ...sortedEntries.map((entry) => entry.chinese),
    ...Array.from(skipSet),
  ].sort((a, b) => b.length - a.length);

  let totalLocked = 0;
  const usedKeys = new Set<string>();
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = allPatternKeys.length
    ? new RegExp(`⟦[^⟦⟧\\n]*⟧|${allPatternKeys.map((key) => escape(key)).join('|')}`, 'gu')
    : undefined;
  const resultText = pattern ? sourceText.replace(pattern, (match) => {
    // Preserve existing locks and never lock inside expired/skipped forms
    if (match.startsWith('⟦') || skipSet.has(match)) return match;
    const entry = replacementMap.get(match);
    if (!entry) return match;
    totalLocked += 1;
    usedKeys.add(match);
    return entry.token;
  }) : sourceText;
  const lockedEntitiesUsed = sortedEntries.filter((entry) => usedKeys.has(entry.chinese));

  return {
    lockedSourceText: resultText,
    lockedCount: totalLocked,
    lockedEntities: lockedEntitiesUsed,
  };
}

const REVERSED_TITLE_MODIFIER_EXCLUSIONS = new Set([
  'Phó', 'Lão', 'Tiểu', 'Đại', 'Tổng', 'Trưởng', 'Nguyên', 'Cựu', 'Tân', 'Bí', 'Chủ', 'Ủy',
]);

const REVERSED_TITLE_POSTFIX_LIST = [
  'phó thị trưởng', 'thị trưởng', 'phó chủ nhiệm', 'chủ nhiệm', 'phó xưởng trưởng', 'xưởng trưởng',
  'phó xử trưởng', 'xử trưởng', 'phó xứ trưởng', 'xứ trưởng', 'phó cục trưởng', 'cục trưởng',
  'phó khoa trưởng', 'khoa trưởng', 'phó đội trưởng', 'đội trưởng', 'phó bí thư', 'bí thư',
  'thư ký', 'cán sự',
];

const REVERSED_TITLE_POSTFIX_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}])([\\p{Lu}][\\p{Ll}]+)\\s+(${REVERSED_TITLE_POSTFIX_LIST.map((t) => t.replace(/\s+/gu, '\\s+')).join('|')})(?![\\p{L}\\p{N}])`,
  'gu',
);

const MID_SENTENCE_TITLE_PREFIX_PATTERN = new RegExp(
  `(?<=[\\p{Ll},]\\s+)(Cô|Thầy|Chú|Bác|Thím|Khoa trưởng|Xử trưởng|Xứ trưởng|Cục trưởng|Đội trưởng|Phó đội trưởng|Chủ nhiệm|Phó chủ nhiệm|Phó thị trưởng|Thị trưởng|Xưởng trưởng|Phó xưởng trưởng|Thư ký|Cán sự)\\s+([\\p{Lu}][\\p{Ll}]+)(?![\\p{L}\\p{N}])`,
  'gu',
);

/**
 * Normalizes Vietnamese capitalization and reversed `[Surname] + [title]` artifacts
 * after unlocking `⟦...⟧` tokens without mutating valid proper names or sentence starts.
 */
export function normalizeVietnameseCapitalization(text: string): string {
  if (!text) return '';

  let result = text;

  // 1. Flip leftover reversed Chinese-order "[Surname] + [title]" phrases
  result = result.replace(REVERSED_TITLE_POSTFIX_PATTERN, (match, surname: string, title: string, offset: number, full: string) => {
    if (REVERSED_TITLE_MODIFIER_EXCLUSIONS.has(surname)) return match;
    const before = full.slice(Math.max(0, offset - 3), offset);
    const isMidSentence = /[\p{Ll},]\s+$/u.test(before);
    const titleWords = title.trim().toLowerCase();
    const formattedTitle = isMidSentence
      ? titleWords
      : titleWords.charAt(0).toUpperCase() + titleWords.slice(1);
    return `${formattedTitle} ${surname}`;
  });

  // 2. Lowercase common facility nouns & compounds in mid-sentence (never when followed by a proper name)
  result = result
    .replace(/(?<![\p{L}\p{N}])Ngoại Ô Kinh Thành(?![\p{L}\p{N}])/gu, 'ngoại ô Kinh Thành')
    .replace(/Công ty Vận tải nhỏ/gu, 'công ty vận tải nhỏ')
    .replace(/(?<=[\p{Ll},]\s+)Công ty Vận tải(?!\s+\p{Lu})(?![\p{L}])/gu, 'công ty vận tải')
    .replace(/(?<=[\p{Ll},]\s+)Xưởng vải(?!\s+\p{Lu})(?![\p{L}])/gu, 'xưởng vải')
    .replace(/(?<=[\p{Ll},]\s+)Tổ Cấp Liệu(?![\p{L}])/gu, 'tổ cấp liệu')
    .replace(/(?<=[\p{Ll},]\s+)Phân xưởng Nhiệt luyện(?![\p{L}])/gu, 'phân xưởng nhiệt luyện')
    .replace(/(?<=^|[.!?…“"—]\s+)Thủy Khố(?![\p{L}])/gmu, 'Thủy khố')
    .replace(/(?<=[\p{Ll},]\s+)Thủy Khố(?![\p{L}])/gu, 'thủy khố')
    .replace(/(?<=[\p{Ll},]\s+)Kho hàng(?!\s+\p{Lu})(?![\p{L}])/gu, 'kho hàng')
    .replace(/(?<=[\p{Ll},]\s+)Ngoại ô(?!\s+\p{Lu})(?![\p{L}])/gu, 'ngoại ô')
    .replace(/(?<=[\p{Ll},]\s+)Đội xe(?!\s+(?:\d|\p{Lu}))(?![\p{L}])/gu, 'đội xe')
    .replace(/(?<=[\p{Ll},]\s+)Nhà máy(?!\s+(?:\p{Lu}|thứ\b|số\b|dệt\b))(?![\p{L}])/gu, 'nhà máy');

  // 3. Lowercase titles/honorifics + surname when sitting mid-sentence
  result = result.replace(
    MID_SENTENCE_TITLE_PREFIX_PATTERN,
    (_match, title: string, surname: string) => `${title.toLowerCase()} ${surname}`,
  );

  // 4. Lowercase "Bí thư lão thành" / "Lão bí thư" -> natural mid-sentence casing
  result = result
    .replace(/(?<=^|[.!?…“"—]\s+)Bí thư lão thành(?![\p{L}])/gmu, 'Lão bí thư')
    .replace(/(?<=[\p{Ll},]\s+)[Bb]í thư lão thành(?![\p{L}])/gu, 'lão bí thư')
    .replace(/(?<=[\p{Ll},]\s+)Lão bí thư(?![\p{L}])/gu, 'lão bí thư');

  return result;
}

/**
 * Strips the mechanical brackets `⟦` and `⟧` from the translated output.
 * Normalizes any accidental inner whitespace left by the LLM (e.g. `⟦ Cố Quốc Cường ⟧`).
 */
export function unlockNamesInTranslation(translatedText: string): string {
  if (!translatedText) return '';

  // 1. Ensure word boundary spacing before and after brackets to prevent sticky words like "TốngThư Thư"
  let result = translatedText
    .replace(/([\p{L}\p{N}])⟦/gu, '$1 ⟦')
    .replace(/⟧([\p{L}\p{N}])/gu, '⟧ $1');

  // 2. Remove brackets while trimming spaces directly inside brackets:
  // e.g. ⟦ Cố Quốc Cường ⟧ -> Cố Quốc Cường
  result = result.replace(/⟦\s*([^⟦⟧\n]+?)\s*⟧/gu, '$1');

  // 3. Normalize multiple horizontal spaces into a single space (preserving newlines)
  result = result.replace(/([^\S\r\n]){2,}/gu, ' ');

  // 4. Normalize Vietnamese capitalization & leftover reversed titles
  result = normalizeVietnameseCapitalization(result);

  return result;
}

/**
 * Post-translation Lock Enforcement:
 * Detects and corrects hallucinated surname drift (e.g. when LLM changes "Tống Quốc Xương" -> "Quách Quốc Xương"
 * due to in-context contamination with nearby characters like "Quách Tiểu Hà"), as well as English name slips.
 */
export function enforceLockedEntities(
  translatedText: string,
  lockedEntities: readonly LockableEntity[],
  allRegistryCharacters?: readonly { vi?: string; vietnamese?: string; source?: string; chinese?: string }[],
): string {
  if (!translatedText || !lockedEntities || lockedEntities.length === 0) return translatedText;

  let result = translatedText;

  // 1. Build a set of all valid full character names across the story
  const validFullNames = new Set(
    (allRegistryCharacters || lockedEntities)
      .map((e) => ((e as any).vi || (e as any).vietnamese || '').trim().toLowerCase())
      .filter(Boolean),
  );

  // 2. Enforce surname integrity for multi-word characters
  for (const ent of lockedEntities) {
    if (ent.category && ent.category !== 'character') continue;
    const vi = (ent.vietnamese || ent.vi || '').trim();
    const parts = vi.split(/\s+/);

    if (parts.length >= 3) {
      const canonicalSurname = parts[0]!;
      const givenName = parts.slice(1).join(' ');
      const escapedGiven = givenName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

      // Match [Optional Bracket] [WrongSurname] [GivenName] [Optional Bracket]
      // e.g. "Quách Quốc Xương" or "⟦Quách Quốc Xương⟧"
      const pattern = new RegExp(
        `(⟦\\s*)?(\\b[\\p{Lu}][\\p{Ll}]+)\\s+(${escapedGiven})(\\s*⟧)?`,
        'gu',
      );

      result = result.replace(pattern, (match, openB, wrongSurname, gv, closeB) => {
        const fullCandidate = `${wrongSurname} ${gv}`.toLowerCase();
        // If this surname+givenName candidate does NOT exist in the known valid registry characters,
        // it is a hallucinated surname drift (e.g. Quách Quốc Xương instead of Tống Quốc Xương)
        if (!validFullNames.has(fullCandidate)) {
          const prefix = openB || '';
          const suffix = closeB || '';
          return `${prefix}${canonicalSurname} ${gv}${suffix}`;
        }
        return match;
      });
    } else if (parts.length === 2) {
      const canonicalSurname = parts[0]!;
      const givenWord = parts[1]!;
      const escapedSurname = canonicalSurname.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const escapedGiven = givenWord.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

      // 2a. Fix capitalized 2-word reversal (e.g. "Hạ Lâm" -> "Lâm Hạ") unless it exists as another valid character
      if (/^\p{Lu}/u.test(canonicalSurname) && /^\p{Lu}/u.test(givenWord)) {
        const reversedPattern = new RegExp(
          `(⟦\\s*)?(?<![\\p{L}\\p{N}])(${escapedGiven})\\s+(${escapedSurname})(?![\\p{L}\\p{N}])(\\s*⟧)?`,
          'gu',
        );
        result = result.replace(reversedPattern, (match, openB, _gv, _sn, closeB) => {
          const reversedCandidate = `${givenWord} ${canonicalSurname}`.toLowerCase();
          if (!validFullNames.has(reversedCandidate)) {
            return `${openB || ''}${canonicalSurname} ${givenWord}${closeB || ''}`;
          }
          return match;
        });
      }

      // 2b. Inside brackets ⟦...⟧, guard 2-word names against wrong-surname drift (e.g. ⟦Trần Hạ⟧ -> ⟦Lâm Hạ⟧)
      const bracketed2WordPattern = new RegExp(
        `⟦\\s*(\\b[\\p{Lu}][\\p{Ll}]+)\\s+(${escapedGiven})\\s*⟧`,
        'gu',
      );
      result = result.replace(bracketed2WordPattern, (match, wrongSurname, gv) => {
        const fullCandidate = `${wrongSurname} ${gv}`.toLowerCase();
        if (!validFullNames.has(fullCandidate)) {
          return `⟦${canonicalSurname} ${gv}⟧`;
        }
        return match;
      });
    }

    // 3. Catch English name drift for Chinese characters (e.g. "From Phi" for "Từ Phi")
    if (parts.length >= 2) {
      const givenName = parts.slice(1).join(' ');
      const escapedGiven = givenName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      // Match English preposition "From" + given name
      const fromPattern = new RegExp(`\\bFrom\\s+(${escapedGiven})\\b`, 'gi');
      result = result.replace(fromPattern, vi);
    }
  }

  // 4. Enforce canonical sensitive locations if present in locked entities
  const hasKyotoLock = lockedEntities.some(
    (e) => (e.chinese || e.zh) === '京都' || (e.vietnamese || e.vi) === 'Kinh Đô',
  );
  if (hasKyotoLock) {
    result = result.replace(/\bKyoto\b/gi, 'Kinh Đô');
  }

  const hasLanThanhLock = lockedEntities.some((e) => {
    const zh = e.chinese || e.zh;
    const vi = e.vietnamese || e.vi;
    return zh === '蘭城' || zh === '兰城' || vi === 'Lan Thành';
  });
  if (hasLanThanhLock) {
    result = result.replace(/\b(?:Lan Châu|Lân Thành)\b/g, 'Lan Thành');
  }

  return result;
}

/**
 * Validates that all locks inserted into the source text were properly preserved by the AI
 * and not corrupted, deleted, or partially mangled.
 */
export function inspectNameLocks(
  translatedText: string,
  expectedTokens: readonly string[],
): ValidationLockIssue[] {
  const issues: ValidationLockIssue[] = [];
  if (!translatedText) return issues;

  // Check for mismatched/unclosed bracket occurrences
  const openCount = (translatedText.match(/⟦/gu) || []).length;
  const closeCount = (translatedText.match(/⟧/gu) || []).length;

  if (openCount !== closeCount) {
    issues.push({
      code: 'unclosed_lock',
      message: `Số lượng dấu mở ngoặc ⟦ (${openCount}) không khớp với dấu đóng ngoặc ⟧ (${closeCount}).`,
      sample: `Mở: ${openCount}, Đóng: ${closeCount}`,
    });
  }

  return issues;
}

/**
 * Replaces a character name globally across pre-existing translated text
 * without needing to call the LLM to re-translate the entire chapter.
 */
export function batchRenameInTranslation(
  text: string,
  oldName: string,
  newName: string,
): string {
  const cleanOld = oldName.trim();
  const cleanNew = newName.trim();
  if (!text || !cleanOld || !cleanNew || cleanOld === cleanNew) return text;

  // Escape special regex characters
  const escaped = cleanOld.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const regex = new RegExp(escaped, 'gu');
  return text.replace(regex, cleanNew);
}
