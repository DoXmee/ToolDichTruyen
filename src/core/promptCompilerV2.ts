import type { GenreProfile } from './genreProfile.js';
import { lockNamesInSource, normalizeChineseNameForMatching, type LockableEntity } from './nameLocker.js';
import { stripCrawlerNoise } from './crawlerSanitizer.js';
import { getProviderLimits } from './aiProviderLimits.js';
import { parseChapterHeaderLine } from './titleParser.js';
import {
  isChapterInRange,
  resolveDirectionalAddress,
  type EntityAlias,
  type SceneState,
  type StoryBible,
  type StoryBibleEntity,
} from './storyBible.js';

export interface PromptCompilerInput {
  segmentId: string;
  segmentIndex: number;
  totalSegments: number;
  sourceText: string;
  bible: StoryBible;
  genreProfile: GenreProfile;
  currentChapter?: number;
  sceneState?: SceneState;
  povCharacter?: StoryBibleEntity;
  previousSegmentTailZh?: string;
  previousSegmentTailVi?: string;
  previousSummary?: string;
  maxCharacters?: number;
  customPrompt?: string;
  isContinuationTurn?: boolean;
  /** Compact turn 2..N inside an already-primed multi-turn conversation (Turn 1 holds full Khối A rules). */
  compactContinuationTurn?: boolean;
  skipEntityExtraction?: boolean;
  executionMode?: 'web' | 'api';
  aiProvider?: string;
  /** Strip entity role notes from KHỐI D during safety-refusal recovery retries. */
  omitEntityRoles?: boolean;
  /** Neutralize tense scene markers and relation samples during safety-refusal recovery. */
  minimalSafetyContext?: boolean;
  /** Canonical Chinese->Vietnamese surname readings enforced for this novel. */
  surnameRulesText?: string;
}

export interface CompiledPromptResult {
  fullPrompt: string;
  lockedSourceText: string;
  presentEntities: StoryBibleEntity[];
  matchedGlossaryTerms: Array<{ chinese: string; vietnamese: string }>;
  characterCount: number;
  exceedsBudget: boolean;
  availableSourceChars: number;
  maxCharacters: number;
  overheadChars: number;
  lockedExpansionRatio: number;
}

export function compileStoryBiblePrompt(input: PromptCompilerInput): CompiledPromptResult {
  const {
    segmentId,
    segmentIndex,
    totalSegments,
    sourceText,
    bible,
    genreProfile,
    currentChapter,
    sceneState = 'normal',
    povCharacter,
    previousSegmentTailZh,
    previousSegmentTailVi,
    previousSummary,
    maxCharacters: customMaxChars,
    customPrompt,
    surnameRulesText,
  } = input;
  const limits = getProviderLimits(input.aiProvider || (input.executionMode === 'web' ? 'chatgpt' : 'gemini'), input.executionMode || 'api');
  const maxCharacters = customMaxChars ?? limits.safeTotalMessageChars;

  // 0. Sanitize crawler noise & interactive ads from source text
  const cleanSourceText = stripCrawlerNoise(sourceText);

  // 1. Scan entities present in source text within currentChapter range (Longest match first)
  const activeEntities = bible.entities.filter(
    (e) => e.status !== 'candidate' && isChapterInRange(currentChapter, e.firstChapter, e.lastChapter),
  );
  const activeAliasesByEntityId = new Map<string, NonNullable<StoryBibleEntity['aliases']>>();
  const expiredAliasesByEntityId = new Map<string, string[]>();
  const expiredChineseForms: string[] = [];
  for (const e of activeEntities) {
    const valid: EntityAlias[] = [];
    const expired: string[] = [];
    for (const a of e.aliases ?? []) {
      if (isChapterInRange(currentChapter, a.validFrom, a.validTo)) {
        valid.push(a);
      } else {
        if (a.zh?.trim()) expiredChineseForms.push(a.zh.trim());
        if (a.validTo !== undefined && currentChapter !== undefined && currentChapter > a.validTo) {
          const label = a.viDisplay ? `${a.zh} -> ${a.viDisplay}` : a.zh;
          expired.push(`${label} (hết hiệu lực từ C${a.validTo + 1})`);
        }
      }
    }
    activeAliasesByEntityId.set(e.id, valid);
    if (expired.length > 0) {
      expiredAliasesByEntityId.set(e.id, expired);
    }
  }

  const matchingSource = normalizeChineseNameForMatching(cleanSourceText);
  const presentEntities = activeEntities.filter((e) => {
    const validAliases = activeAliasesByEntityId.get(e.id) ?? [];
    return (
      (Boolean(e.zh.trim()) && matchingSource.includes(normalizeChineseNameForMatching(e.zh))) ||
      validAliases.some((a) => Boolean(a.zh.trim()) && matchingSource.includes(normalizeChineseNameForMatching(a.zh)))
    );
  });

  // 2. Lock active names mechanically in source text: 顾国强 -> ⟦Cố Quốc Cường⟧
  const lockableEntities: LockableEntity[] = presentEntities.map((e) => {
    const validAliases = activeAliasesByEntityId.get(e.id) ?? [];
    return {
      id: e.id,
      chinese: e.zh,
      vietnamese: e.vi,
      aliases: validAliases.map((a) => ({ zh: a.zh, viDisplay: a.viDisplay, parentVi: a.parentVi })),
      ambiguous: validAliases.some((a) => a.ambiguousWith?.length),
    };
  });

  const { lockedSourceText } = lockNamesInSource(cleanSourceText, lockableEntities, expiredChineseForms);

  // 3. Scan Genre Glossary terms present in source text (Simplified + Traditional normalized)
  const matchedGlossaryTerms: Array<{ chinese: string; vietnamese: string }> = [];
  const seenGlossaryPairs = new Set<string>();
  if (genreProfile.glossary?.length) {
    for (const term of genreProfile.glossary) {
      const normalizedTerm = normalizeChineseNameForMatching(term.chinese);
      if (matchingSource.includes(normalizedTerm)) {
        const pairKey = `${normalizedTerm}=>${term.vietnamese}`;
        if (!seenGlossaryPairs.has(pairKey)) {
          seenGlossaryPairs.add(pairKey);
          matchedGlossaryTerms.push({
            chinese: term.chinese,
            vietnamese: term.vietnamese,
          });
        }
      }
    }
  }

  // --- BUILD 8 CANONICAL BLOCKS ---

  // KHỐI A: LUẬT KỸ THUẬT LÕI & CHỈ ĐẠO DỊCH THUẬT
  const hasCustomPrompt = Boolean(customPrompt?.trim());
  const maxCustomPromptLen = input.executionMode === 'web' ? limits.maxCustomPromptChars : Math.max(8000, limits.maxCustomPromptChars);
  const sanitizedCustomPrompt = customPrompt ? customPrompt.trim().slice(0, maxCustomPromptLen) : '';
  const surnameAnchorLine = surnameRulesText?.trim()
    ? `\n   - BẢNG THỐNG NHẤT HỌ BẮT BUỘC (TOÀN BỘ TRUYỆN): ${surnameRulesText.trim()}. Mọi nhân vật/chức danh cùng chữ họ Hán TUYỆT ĐỐI chỉ dùng đúng 1 âm họ đã chốt; chức danh luôn đảo lên trước họ (VD: "Khoa trưởng Hồ", "Phó thị trưởng Lô", viết thường danh xưng/danh từ chung giữa câu).`
    : `\n   - ĐẢO CHUẨN CHỨC DANH & VIẾT THƯỜNG GIỮA CÂU: Chức danh/danh xưng BẮT BUỘC đảo lên trước họ ("Khoa trưởng Hồ", "Phó thị trưởng Lô", cấm "Hồ khoa trưởng"); danh xưng/chức vụ và danh từ chung đứng giữa câu phải viết thường.`;

  const technicalRules = [
    `1. DỊCH ĐỦ 100% NỘI DUNG THUẦN VIỆT: Dịch trọn vẹn, không tóm tắt, không bỏ sót câu/đoạn, không để lại bất kỳ chữ Hán nào. CHỈ XUẤT TIẾNG VIỆT THUẦN TÚY: Tuyệt đối không chèn câu chào/lời dẫn tiếng Anh (như 'Let's', 'Here is') vào bài dịch.`,
    `2. BẢO TOÀN TIÊU ĐỀ & SỐ THỨ TỰ CHƯƠNG (BẮT BUỘC): Nếu trong nguồn <NGUYEN_BAN> có tiêu đề chương (ví dụ "Chương 108: ..."), bản dịch BẮT BUỘC phải dịch đúng số chương đó. TUYỆT ĐỐI KHÔNG lặp lại số chương của đoạn trước và không tự ý nhảy số chương. Nếu trong nguồn KHÔNG có tiêu đề chương (đoạn tiếp diễn của chương dài), TUYỆT ĐỐI KHÔNG tự bịa ra tiêu đề chương mới!`,
    `3. NGUYÊN TẮC GIỮ NGUYÊN TÊN TRONG NGOẶC (BẮT BUỘC): Mọi danh từ riêng đã được đóng ngoặc ⟦...⟧ BẮT BUỘC PHẢI GIỮ NGUYÊN vẹn cả dấu ngoặc và nội dung bên trong. NGHIÊM CẤM TỰ Ý SỬA TÊN, VIẾT TẮT HOẶC LÀM RỤNG KÝ TỰ: Tuyệt đối giữ nguyên vẹn từng ký tự và dấu thanh tiếng Việt ('Lục Thời Dã' CẤM thành 'Lục Thời D', 'Chu Húc' CẤM thành 'Châu').
   - CẤM TỰ Ý ĐỔI HỌ HOẶC SỬA TÊN NHÂN VẬT ĐÃ KHÓA: Nếu tên đóng ngoặc là ⟦Tống Quốc Xương⟧, NGHIÊM CẤM tự ý đổi thành 'Quách Quốc Xương' hay bất kỳ họ nào khác. Tên trong ngoặc là định danh tuyệt đối bất khả xâm phạm!
   - TUYỆT ĐỐI CẤM DỊCH TÊN NGƯỜI / CHỮ HÁN SANG TIẾNG ANH: Không bao giờ được dịch chữ Hán thành từ tiếng Anh (CẤM '从飞' -> 'From Phi', CẤM 'Jack', 'Mary'...), trừ khi nguyên tác chữ Hán ghi rõ là người phương Tây có tên tiếng Anh rõ ràng.
   - CHÍNH TẢ & ĐỊA DANH CHUẨN HÓA: '京都' -> 'Kinh Đô' (CẤM 'Kyoto'); '蘭城'/'兰城' -> 'Lan Thành' (CẤM 'Lan Châu', 'Lân Thành'); '深圳'/'深市' -> 'Thâm Quyến'; họ '周' nhân vật -> 'Chu' (trừ 'Quảng Châu'); '苞米屯' -> 'thôn Bắp Ngô'.${surnameAnchorLine}
   - CHUẨN MỰC CHÍNH TẢ TIẾNG VIỆT: Nghiêm cấm các chuỗi ký tự lỗi gõ phím Telex (như 'alwcf', 'chajy', 'rz', 'dnah', 'dug', 'ldim'). Toàn bộ câu từ phải là tiếng Việt chuẩn mực, đúng từ điển.`,
  ];

  const customPromptSection = `4. CHỈ ĐẠO VĂN PHONG RIÊNG TỪ NGƯỜI DÙNG (ƯU TIÊN TUÂN THỦ CAO NHẤT):\n${sanitizedCustomPrompt}`;

  const defaultGenreRules = `4. QUY ƯỚC TỪ LÓNG THỜI ĐẠI & TÊN NGOẠI QUỐC:
   - Từ lóng & địa danh: "漂亮国" -> "Mỹ" (CẤM "Bình Lượng Quốc"); "老大哥" -> "Liên Xô"; "华国" -> "Trung Quốc"; "海市" -> "Thượng Hải"; "广市" -> "Quảng Châu"; "深市" -> "Thâm Quyến"; "港城" -> "Hồng Kông"; "澳门" -> "Ma Cao".
   - Chức danh thời đại: "厂长" BẮT BUỘC dịch là "xưởng trưởng" / "giám đốc xưởng" (NGHIÊM CẤM "Hán Trưởng"); "副厂长" -> "phó xưởng trưởng"; "书记" -> "bí thư"; "大队长" -> "đại đội trưởng"; "营长" -> "doanh trưởng".
   - Tên người ngoại quốc: BẮT BUỘC dùng chữ cái Latinh quốc tế duy nhất (Jelina, Aina, Karijia, Edlian, John), CẤM dùng âm Hán Việt thô (Kiệt Lâm Ca, Ca Lệ Giai, Ái Na...) và quy biến thể thân mật (-ka) về một tên Latinh duy nhất.
   - BIỆT DANH & TÊN THÂN MẬT (THUẦN VIỆT): Dịch nghĩa tiếng Việt dễ thương hoặc âm Hán Việt quen thuộc (泡芙 -> Bánh Su Nhỏ, 豆豆 -> Đậu Đậu...), CẤM dịch sang tiếng Anh. Nhất quán họ tên chuẩn (họ 曹 là Tào, họ 郝 là Hách, chữ 荣 là Vinh, chữ 橙 là Tranh).
   - QUY TẮC CHÍNH TẢ & VIẾT HOA (BẮT BUỘC):
      + CHỈ VIẾT HOA: Tên riêng người cụ thể, địa danh hành chính cấp quốc gia/tỉnh/thành phố.
      + TUYỆT ĐỐI VIẾT THƯỜNG:
        * Danh từ chung nơi chốn/cơ quan: đại viện, quân khu, công xưởng, bệnh viện, trường học; miền nam, đại lục; chức vụ (bác sĩ, tiểu đoàn trưởng).
        * Cụm gia đình họ tộc: nhà họ Khang, nhà họ Viên (chữ "nhà họ" BẮT BUỘC viết thường, TUYỆT ĐỐI KHÔNG dịch thành "Khang Gia", "Viên Gia" hay viết hoa "Nhà họ").
5. QUY CHUẨN XƯNG HÔ THUẦN VIỆT TOÀN DIỆN (BẮT BUỘC ĐẢO VỊ TRÍ & THUẦN HÓA 100%):
   - NGUYÊN TẮC CỐT LÕI: Tiếng Trung đặt danh xưng thân tộc/vai vế ở SAU họ tên ([Tên/Họ] + Danh xưng), Tiếng Việt BẮT BUỘC ĐẢO LÊN TRƯỚC ([Danh xưng thuần Việt] + [Tên/Họ]).
   - QUY TẮC XƯNG HÔ THEO NGỮ CẢNH & BƯỚC NGOẶT CỐT TRUYỆN:
      + Mọi quy ước xưng hô cung cấp ở KHỐI E là MẪU XƯNG HÔ THAM KHẢO ghi nhận từ các phân cảnh trước.
      + Khi có BƯỚC NGOẶT CỐT TRUYỆN (kết hôn sang vợ - chồng, mâu thuẫn sang tôi - anh), BẮT BUỘC ưu tiên mạch truyện thực tế, KHÔNG bị gò ép bởi mẫu cũ.
   - TUYỆT ĐỐI CẤM giữ nguyên âm Hán-Việt thô cứng theo 3 tầng bậc toàn diện sau:
     + TẦNG 1: BẬC ÔNG BÀ / CỤ (TRÊN 2 THẾ HỆ):
       * [Họ/Tên] + 爺 / 爺爺 / 姥爺: BẮT BUỘC dịch là "ông [Tên/Họ]" hoặc "cụ [Tên/Họ]" (TUYỆT ĐỐI CẤM: Gia gia, Lão gia).
       * [Họ/Tên] + 奶 / 奶奶 / 婆 / 婆婆 / 姥姥: BẮT BUỘC dịch là "bà [Tên/Họ]", "bà nội [Họ]", "bà ngoại [Họ]" hoặc "bà cụ [Họ]" (Ví dụ: 陳奶奶 -> dịch là "bà Trần" hoặc "bà nội họ Trần"; TUYỆT ĐỐI CẤM: "Trần nãi nãi", "Nãi nãi", "Bà bà").
     + TẦNG 2: BẬC CHA CHÚ BÁC CÔ DÌ THÍM MỢ DƯỢNG (TRÊN 1 THẾ HỆ):
       * Cha/Bố: 爸 / 爸爸 / 父亲 / [Họ]+父: BẮT BUỘC dùng từ "bố" (bố, bố mẹ, hai bố con, bố chồng, bố vợ...). TUYỆT ĐỐI CẤM dùng "cha". Với [Họ]+父 (như 秦父): dịch là "bố [Họ]" (bố Tần), CẤM âm Hán-Việt "Tần Phụ".
       * Mẹ: 妈 / 媽媽 / 母亲 / [Họ]+母 / mẫu thân: BẮT BUỘC dùng từ "mẹ" (mẹ, bố mẹ, hai mẹ con, mẹ chồng, mẹ vợ, mẹ [Họ]...). CẤM dùng "má" hay giữ nguyên âm Hán-Việt "Mẫu" / "[Họ] Mẫu".
       * Nam: 叔/叔叔/小叔 -> "chú [Họ]"; 伯/大伯/伯父 -> "bác [Họ]"; 舅/舅舅 -> "cậu [Họ]"; 姑父/姨夫/姑丈/姨丈 -> "dượng [Họ]" (CẤM: Thúc, Bá phụ, Cữu cữu, Cô trượng).
       * Nữ: 嬸/嬸子/嬸嬸 -> "thím [Họ]"; 娘/大娘/伯母 -> "bác gái [Họ]"; 姑/姑姑/姑媽 -> "cô [Họ]"; 姨/姨媽/小姨 -> "dì [Họ]"; 舅媽/舅母 -> "mợ [Họ]" (CẤM: Thẩm, Đại Nương, Cô cô, Di mụ, Cữu mẫu).
       * [Họ] + 嫂 / 嫂子: BẮT BUỘC dịch là "thím [Họ]" hoặc "chị dâu [Họ]" (Ví dụ: 張嫂子 -> dịch là "thím Trương" hoặc "chị dâu Trương"; TUYỆT ĐỐI CẤM: "Trương Tẩu Tử", "Trương Tẩu").
     + TẦNG 3: BẬC ĐỒNG LỨA / NGANG VAI:
       * Lớn hơn: [Tên] + 哥 / 哥哥 -> "anh [Tên]" (Ví dụ: 大飛哥 -> "anh Đại Phi"; TUYỆT ĐỐI CẤM: "Đại Phi Ca", "Ca"); [Tên] + 姐 / 姐姐 -> "chị [Tên]" (Ví dụ: 小花姐 -> "chị Tiểu Hoa"; TUYỆT ĐỐI CẤM: "Tiểu Hoa Tỷ", "Tỷ").
       * Nhỏ hơn: [Tên] + 弟 / 弟弟 -> "em trai [Tên]" hoặc "em [Tên]" (TUYỆT ĐỐI CẤM: "Đệ"); [Tên] + 妹 / 妹妹 -> "em gái [Tên]" hoặc "em [Tên]" (TUYỆT ĐỐI CẤM: "Muội").
       * ĐỐI THOẠI GIA ĐÌNH (EM - CHỊ): Em trai nói chuyện thân mật với chị gái BẮT BUỘC xưng "em", CẤM tự xưng "tôi".`;

  const ruleGarbage = `${hasCustomPrompt ? '5' : '6'}. BỎ QUA NỘI DUNG RÁC & LỜI NHẮN TÁC GIẢ (BẮT BUỘC): Bỏ qua hoàn toàn các dòng ghi chú, lời nhắn của tác giả ở cuối chương/đoạn (như xin vé tháng, xin hoa, phát bao lì xì, trò chuyện ngoài truyện, ??99, ??66...). Chỉ dịch phần nội dung cốt truyện chính, tuyệt đối không dịch những lời nhắn tác giả này vào bản dịch.`;
  const ruleOutput = `${hasCustomPrompt ? '6' : '7'}. ĐẦU RA BẮT BUỘC: Đặt toàn bộ bản dịch tiếng Việt bên trong cặp thẻ <BAN_DICH id="${segmentId}"> ... </BAN_DICH>. Bản dịch phải kết thúc sạch sẽ và trọn vẹn, TUYỆT ĐỐI KHÔNG CHÈN DẤU NGOẶC VUÔNG "[" HOẶC MÃ JSON VÀO CUỐI BẢN DỊCH.`;

  const blockA = [
    `### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC`,
    ...technicalRules,
    hasCustomPrompt ? customPromptSection : defaultGenreRules,
    ruleGarbage,
    ruleOutput,
  ].join('\n');

  // KHỐI B: THẺ BỐI CẢNH (Context Card)
  const povStr = povCharacter ? `${povCharacter.vi} (${povCharacter.zh})` : 'Góc nhìn ngôi thứ ba';
  const presentNamesStr = presentEntities.length
    ? presentEntities.map((e) => `${e.vi} (${e.zh})`).join(', ')
    : 'Chưa xác định';
  const blockB = `### KHỐI B: THẺ BỐI CẢNH
- Thể loại: ${genreProfile.name}
- Thời kỳ: ${genreProfile.worldRules.eraRange || 'Theo nguyên tác'}
- Điểm nhìn (POV): ${povStr}
- Nhân vật xuất hiện trong đoạn: ${presentNamesStr}
- Trạng thái cảnh: ${sceneState === 'tense' || sceneState === 'hostile' ? 'ĐỐI ĐẦU / CĂNG THẲNG' : 'Bình thường'}
- Bối cảnh văn học: Tác phẩm tiểu thuyết hư cấu thuần túy. Tình tiết xung đột nhân vật, bắt giữ hoặc đối thoại kịch tính nhằm phục vụ cốt truyện nghệ thuật.`;

  const firstLeadingHeader = parseChapterHeaderLine(
    cleanSourceText.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? '',
  );
  const exampleChapterNumber = firstLeadingHeader?.chapterNumber ?? currentChapter ?? segmentIndex + 1;
  const leadingHeaderDirective = firstLeadingHeader
    ? ` Trong nguồn <NGUYEN_BAN> hiện có dòng tiêu đề "${firstLeadingHeader.originalLine}": BẮT BUỘC đặt dòng tiêu đề tiếng Việt "Chương ${firstLeadingHeader.chapterNumber}: <tiêu đề đã dịch>" ở NGAY DÒNG ĐẦU TIÊN bên trong thẻ <BAN_DICH>, tuyệt đối KHÔNG bỏ qua.`
    : '';

  // KHỐI A & B RÚT GỌN CHO LƯỢT TIẾP TỤC TRONG CÙNG CHAT (BẢO LƯU 100% CẤM KỴ & MỎ NEO CỐT LÕI)
  const technicalContinuationRules = [
    `1. Dịch đủ 100% nội dung thuần Việt, không tóm tắt, không sót câu/đoạn hay chữ Hán; không chèn lời dẫn tiếng Anh.`,
    `2. BẢO TOÀN TIÊU ĐỀ & SỐ THỨ TỰ CHƯƠNG: Nếu trong <NGUYEN_BAN> có tiêu đề chương (ví dụ "Chương ${exampleChapterNumber}: ..."), dịch đúng số chương đó.${leadingHeaderDirective} Nếu là đoạn tiếp diễn không có tiêu đề, TUYỆT ĐỐI KHÔNG bịa tiêu đề chương mới!`,
    `3. BẢO TOÀN 100% DANH TỪ TRONG NGOẶC ⟦...⟧: Giữ nguyên vẹn từng ký tự và dấu thanh trong ngoặc (VD: ⟦Cố Quốc Cường⟧). CẤM rụng chữ, CẤM tự đổi họ (họ 周 là Chu, cấm đổi Châu trừ Quảng Châu); '京都' -> 'Kinh Đô'; '深圳'/'深市' -> 'Thâm Quyến'. Em trai nói với chị gái xưng 'em', cấm xưng 'tôi'.${surnameRulesText?.trim() ? ` BẢNG HỌ CHUẨN: ${surnameRulesText.trim()}.` : ''} Chức danh đứng trước họ ("Khoa trưởng Hồ", "Phó thị trưởng Lô", viết thường giữa câu); cấm từ lỗi gõ Telex.`,
  ];

  const defaultContinuationRules = `4. QUY ƯỚC TÊN NGOẠI QUỐC: Tên người ngoại quốc (phương Tây, Liên Xô/Nga...) BẮT BUỘC dùng chữ cái Latinh quốc tế chuẩn duy nhất (Jelina, Aina, Karijia, Edlian, John), TUYỆT ĐỐI CẤM dùng âm Hán Việt thô (Ái Na, Ca Lệ Giai, Giê-lin-ca...) và quy biến thể thân mật (-ka) về một tên Latinh duy nhất. Biệt danh/tên thân mật (泡芙 -> Bánh Su Nhỏ...) dịch thuần Việt hoặc Hán Việt quen, cấm dịch sang tiếng Anh.
5. QUY CHUẨN XƯNG HÔ THUẦN VIỆT & MẪU XƯNG HÔ THAM KHẢO:
   - XƯNG HÔ GIA ĐÌNH (BỐ/MẸ): Danh xưng người cha (爸/爸爸/父亲/[Họ]+父) LUÔN dùng từ "bố" (bố, bố mẹ, hai bố con, bố [Họ] như bố Tần...), TUYỆT ĐỐI KHÔNG dùng "cha" hay "Tần Phụ". Danh xưng người mẹ (妈/媽媽/母亲/[Họ]+母/mẫu thân) LUÔN dùng từ "mẹ" (mẹ, bố mẹ, hai mẹ con, mẹ [Họ]...), TUYỆT ĐỐI KHÔNG dùng "má" hay âm Hán-Việt "Mẫu" / "[Họ] Mẫu".
   - ĐẢO VỊ TRÍ DANH XƯNG LÊN TRƯỚC: [Danh xưng thuần Việt] + [Tên/Họ] (ông/bà/cụ/chú/bác/cậu/dượng/thím/cô/dì/mợ/chị dâu/anh/chị/em; TUYỆT ĐỐI CẤM giữ nguyên âm Hán-Việt thô cứng như thẩm, thúc, tẩu, nãi nãi, bá phụ, tỷ, ca).
   - MẪU XƯNG HÔ THAM KHẢO TỪ CÁC PHÂN CẢNH TRƯỚC: Dùng KHỐI E bên dưới theo ngữ cảnh thực tế (nếu cốt truyện đổi quan hệ phải ưu tiên mạch truyện).
   - CHÍNH TẢ & VIẾT HOA: Viết thường danh từ chung (đại viện, quân khu, công xưởng, miền nam, đại lục, chức vụ, "nhà họ ..."); chỉ viết hoa tên riêng người và địa danh hành chính.
6. ĐỒNG BỘ NGÔI KỂ: Đại từ ngôi thứ ba trần thuật (anh/chị/hắn/nàng...) phải đồng bộ với xưng hô trong đối thoại.`;

  const blockAContinuation = [
    `### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC (MỎ NEO CỐT LÕI)`,
    ...technicalContinuationRules,
    hasCustomPrompt ? customPromptSection : defaultContinuationRules,
    `${hasCustomPrompt ? '5' : '7'}. BỎ RÁC: Bỏ qua hoàn toàn lời nhắn tác giả (xin vé, xin hoa, bao lì xì, ??99, ??66...), chỉ dịch nội dung truyện.`,
    `${hasCustomPrompt ? '6' : '8'}. ĐẦU RA: Đặt toàn bộ bản dịch trong <BAN_DICH id="${segmentId}"> ... </BAN_DICH> sạch sẽ, KHÔNG chèn "[" hoặc JSON ở cuối.`,
  ].join('\n');

  const compactAnchorRules = [
    `### KHỐI A: MỎ NEO NHẮC LẠI (TIẾP NỐI CÙNG CHAT)`,
    `1. Dịch đủ 100% thuần Việt, không sót chữ Hán; giữ nguyên mọi ⟦...⟧; đúng tiêu đề chương nếu nguồn có${leadingHeaderDirective} (không tự bịa tiêu đề nếu nguồn không có).`,
    `2. Áp dụng đầy đủ toàn bộ luật ở lượt đầu: xưng hô "bố"/"mẹ" (cấm cha/má/Mẫu/Phụ), đảo danh xưng thuần Việt lên trước họ, ưu tiên bước ngoặt cốt truyện ở KHỐI E, tên ngoại quốc dùng Latinh chuẩn, viết thường danh từ chung & "nhà họ", bỏ lời nhắn tác giả${surnameRulesText?.trim() ? `; BẢNG HỌ: ${surnameRulesText.trim()}` : ''}${hasCustomPrompt ? `; ưu tiên chỉ đạo văn phong: ${sanitizedCustomPrompt.slice(0, 260)}` : ''}.`,
    `3. Đặt bản dịch sạch trong <BAN_DICH id="${segmentId}"> ... </BAN_DICH>, không chèn "[" hoặc JSON ở cuối.`,
  ].join('\n');

  const blockBContinuation = input.minimalSafetyContext
    ? `### KHỐI B: THẺ BỐI CẢNH\n- Thể loại: Tiểu thuyết hư cấu | POV: ${povStr} | Trạng thái: Bình thường | Bối cảnh: Tiểu thuyết văn học hư cấu thuần túy.`
    : `### KHỐI B: THẺ BỐI CẢNH\n- Thể loại: ${genreProfile.name} | Thời kỳ: ${genreProfile.worldRules.eraRange || 'Theo nguyên tác'} | POV: ${povStr} | Trạng thái: ${sceneState === 'tense' || sceneState === 'hostile' ? 'ĐỐI ĐẦU / CĂNG THẲNG' : 'Bình thường'} | Bối cảnh: Tiểu thuyết hư cấu nghệ thuật thuần túy`;

  // KHỐI C: GÓI LIÊN TỤC (Continuity Packet)
  const continuityLines: string[] = [];
  if (previousSummary) {
    continuityLines.push(`- Tóm tắt diễn biến vừa qua: ${previousSummary}`);
  }
  if (previousSegmentTailVi) {
    continuityLines.push(`- Câu cuối đoạn trước (bản dịch): "...${previousSegmentTailVi}"`);
  }
  let blockC = continuityLines.length
    ? `### KHỐI C: MẠCH TRUYỆN LIÊN TỤC\n${continuityLines.join('\n')}`
    : `### KHỐI C: MẠCH TRUYỆN LIÊN TỤC\n- Bắt đầu phân đoạn mới / Mạch truyện tiếp diễn liền mạch.`;

  // KHỐI D: NHÂN VẬT & ĐẠI TỪ DẪN TRUYỆN
  const charEntities = presentEntities.filter((e) => e.category === 'character');
  // Sắp xếp nhân vật theo tần suất xuất hiện trong đoạn nguồn để ưu tiên nhân vật chính khi cần rút gọn
  charEntities.sort((a, b) => {
    const countA = (cleanSourceText.match(new RegExp(a.zh, 'g')) || []).length;
    const countB = (cleanSourceText.match(new RegExp(b.zh, 'g')) || []).length;
    return countB - countA;
  });

  const compactEntityRole = (rawRole?: string, maxChars = 95): string => {
    const cleaned = (rawRole ?? '').replace(/\s+/gu, ' ').trim();
    if (!cleaned || cleaned.length <= maxChars) return cleaned;
    const parts = cleaned.split(/[;.]/u).map((p) => p.trim()).filter(Boolean);
    let out = '';
    for (const part of parts) {
      const candidate = out ? `${out}; ${part}` : part;
      if (candidate.length <= maxChars) out = candidate;
      else break;
    }
    if (out.length >= 16) return out;
    const sliced = cleaned.slice(0, maxChars - 3).replace(/[,;\s]+\S*$/u, '').trim() || cleaned.slice(0, maxChars - 3).trim();
    return `${sliced}...`;
  };

  const buildBlockD = (entities: StoryBibleEntity[]) => {
    const lines: string[] = [];
    for (const ent of entities) {
      const genderStr = ent.gender === 'male' ? 'Nam' : ent.gender === 'female' ? 'Nữ' : 'Chưa rõ';
      const pronounStr = ent.narrationPronoun ? ` | Đại từ dẫn truyện: "${ent.narrationPronoun}"` : '';
      const compactRole = !input.omitEntityRoles ? compactEntityRole(ent.role) : '';
      const roleStr = compactRole ? ` | Vai vế: ${compactRole}` : '';
      const validAliases = activeAliasesByEntityId.get(ent.id) ?? ent.aliases ?? [];
      const aliasDisplayParts = validAliases.map((a) => {
        if (a.viDisplay && a.viDisplay.trim() && a.viDisplay.trim() !== ent.vi.trim()) {
          return `${a.zh} -> ${a.viDisplay} (tên đầy đủ: ${a.parentVi || ent.vi})`;
        }
        return a.zh;
      });
      const aliasStr = aliasDisplayParts.length
        ? ` [Bí danh/tên gọi khác: ${aliasDisplayParts.join(', ')}]`
        : '';
      const retiredList = expiredAliasesByEntityId.get(ent.id);
      const retiredStr = retiredList?.length ? ` [Tên cũ: ${retiredList.join('; ')}]` : '';
      lines.push(`- ${ent.zh} -> ${ent.vi}${aliasStr}${retiredStr} (${genderStr}${pronounStr}${roleStr})`);
    }
    return lines.length
      ? `### KHỐI D: QUY ƯỚC NHÂN VẬT & ĐẠI TỪ DẪN TRUYỆN\n${lines.join('\n')}`
      : `### KHỐI D: QUY ƯỚC NHÂN VẬT & ĐẠI TỪ DẪN TRUYỆN\n- Chưa có nhân vật cần khóa trong phân đoạn này.`;
  };

  let blockD = buildBlockD(charEntities);

  // KHỐI E: MA TRẬN XƯNG HÔ CÓ HƯỚNG (2 CHIỀU) & ĐỒNG BỘ NGÔI KỂ
  interface MatchedRelation {
    charA: StoryBibleEntity;
    charB: StoryBibleEntity;
    rel: StoryBible['relations'][number];
  }
  const activeRelationsPool = bible.relations
    .filter((r) => isChapterInRange(currentChapter, r.validFrom, r.validTo))
    .sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0));
  const matchedRelations: MatchedRelation[] = [];
  for (let i = 0; i < presentEntities.length; i++) {
    for (let j = i + 1; j < presentEntities.length; j++) {
      const charA = presentEntities[i]!;
      const charB = presentEntities[j]!;
      if (charA.category !== 'character' || charB.category !== 'character') continue;

      const rel = activeRelationsPool.find(
        (r) =>
          (r.from === charA.id && r.to === charB.id) ||
          (r.from === charB.id && r.to === charA.id),
      );
      if (!rel) continue; // Chỉ đưa vào các cặp nhân vật thực sự có thiết lập quan hệ

      matchedRelations.push({ charA, charB, rel });
    }
  }

  const compactRelationTag = (rawType?: string): string => {
    const cleaned = (rawType ?? '').replace(/\s+/gu, ' ').trim();
    if (!cleaned) return '';
    if (cleaned.length <= 44) return ` [${cleaned}]`;
    const firstClause = cleaned.split(/[.;,(（]/u)[0]?.trim() ?? '';
    if (firstClause.length >= 4 && firstClause.length <= 44) {
      return ` [${firstClause}]`;
    }
    const sliced = cleaned.slice(0, 41).replace(/\s+\S*$/u, '').trim() || cleaned.slice(0, 41).trim();
    return ` [${sliced}...]`;
  };

  const buildBlockE = (relations: MatchedRelation[]) => {
    const header =
      `### KHỐI E: MẪU XƯNG HÔ THAM KHẢO (GỢI Ý LINH HOẠT THEO CẢNH)\n` +
      `- Khi có BƯỚC NGOẶT CỐT TRUYỆN (kết hôn, mâu thuẫn...), BẮT BUỘC ưu tiên xưng hô thực tế; đồng bộ ngôi thứ 3 dẫn truyện.`;
    if (relations.length === 0) {
      return `${header}\n- Không có quan hệ tương tác đặc biệt cần tham khảo trong đoạn này.`;
    }

    const lines: string[] = [];
    for (const { charA, charB, rel } of relations) {
      const addrAB = resolveDirectionalAddress(charA, charB, rel, sceneState, genreProfile);
      const addrBA = resolveDirectionalAddress(charB, charA, rel, sceneState, genreProfile);
      const relLabel = compactRelationTag(rel.type);
      const hasAB = Boolean(addrAB.self || addrAB.call);
      const hasBA = Boolean(addrBA.self || addrBA.call);

      const extraSamples =
        !input.minimalSafetyContext && (!hasAB || !hasBA) && rel.samples && rel.samples.length > 0
          ? ` (Mẫu: ${rel.samples.slice(0, 2).join(' / ').slice(0, 60)})`
          : '';

      if (hasAB) {
        lines.push(
          `- ${charA.vi} -> ${charB.vi}: Tự xưng "${addrAB.self}", gọi đối phương "${addrAB.call}"${relLabel}${extraSamples}${
            !input.minimalSafetyContext && addrAB.isTense ? ' [CẢNH CĂNG THẲNG]' : ''
          }`,
        );
      } else if (rel.type || rel.samples?.length) {
        lines.push(`- ${charA.vi} <-> ${charB.vi}${relLabel}: ${rel.samples?.slice(0, 2).join(' / ') || rel.type}`);
      }
      if (hasBA) {
        lines.push(
          `- ${charB.vi} -> ${charA.vi}: Tự xưng "${addrBA.self}", gọi đối phương "${addrBA.call}"${
            !hasAB ? `${relLabel}${extraSamples}` : ''
          }${
            !input.minimalSafetyContext && addrBA.isTense ? ' [CẢNH CĂNG THẲNG]' : ''
          }`,
        );
      }
    }
    return lines.length ? `${header}\n${lines.join('\n')}` : `${header}\n- Xưng hô tự nhiên theo vai vế thực tế của cảnh.`;
  };

  let activeRelations = matchedRelations.slice(0, 8);
  let blockE = buildBlockE(activeRelations);

  // KHỐI F: THUẬT NGỮ THỂ LOẠI XUẤT HIỆN TRONG ĐOẠN
  const termLines: string[] = [];
  for (const t of matchedGlossaryTerms) {
    termLines.push(`- ${t.chinese} -> ${t.vietnamese}`);
  }
  const termCategory = genreProfile.id === 'period' ? 'NIÊN ĐẠI' : 'THỂ LOẠI';
  let blockF = termLines.length
    ? `### KHỐI F: THUẬT NGỮ ${termCategory} TRONG ĐOẠN (BẮT BUỘC DỊCH CHUẨN)\n${termLines.join('\n')}`
    : '';

  // KHỐI G: NGUỒN TIẾNG HÁN ĐÃ KHÓA TÊN BẰNG ⟦ ⟧
  const blockG = `### KHỐI G: NGUỒN CẦN DỊCH (ĐÃ KHÓA TÊN BẰNG ⟦ ⟧)\nVỊ TRÍ: ${segmentIndex + 1}/${totalSegments}\n\n<NGUYEN_BAN id="${segmentId}">\n${lockedSourceText}\n</NGUYEN_BAN>`;

  // KHỐI H: KHUNG ĐẦU RA BẮT BUỘC
  const blockHNoExtraction = `### KHỐI H: YÊU CẦU ĐẦU RA
ĐẶT TOÀN BỘ BẢN DỊCH TIẾNG VIỆT HOÀN CHỈNH BÊN TRONG CẶP THẺ:
<BAN_DICH id="${segmentId}">
bản dịch tiếng Việt tại đây
</BAN_DICH>
(Quy tắc tuyệt đối: Chỉ trả về nội dung bản dịch bên trong thẻ BAN_DICH, không thêm lời chào, giải thích, hay bất kỳ nội dung nào ngoài truyện).`;

  const blockHWithExtraction = `### KHỐI H: YÊU CẦU ĐẦU RA
1. BẢN DỊCH CHÍNH: Đặt toàn bộ bản dịch tiếng Việt hoàn chỉnh bên trong thẻ:
<BAN_DICH id="${segmentId}">
bản dịch tiếng Việt tại đây
</BAN_DICH>
(LƯU Ý CỰC KỲ QUAN TRỌNG: Không được để dấu "[" hoặc bất kỳ nội dung nào khác ở cuối thẻ <BAN_DICH>).

2. BẮT BUỘC TRÍCH XUẤT TẤT CẢ CÁC TÊN RIÊNG, TÊN RÚT GỌN VÀ BIỆT DANH CHƯA ĐƯỢC KHÓA BẰNG ⟦ ⟧:
Cuối mỗi lượt dịch (bên ngoài thẻ BAN_DICH), BẮT BUỘC xuất thẻ <THUC_THE_MOI>...</THUC_THE_MOI>.
Nếu trong đoạn không có tên riêng/biệt danh mới nào chưa khóa thì BẮT BUỘC TRẢ VỀ <THUC_THE_MOI>[]</THUC_THE_MOI>. TUYỆT ĐỐI KHÔNG xuất mã JSON trần, không để sót dấu ngoặc "[" và không để khối JSON trần ở cuối bản dịch.

- NGUYÊN TẮC BÓC TÁCH:
  + QUY TẮC NHÂN VẬT CÓ NHIỀU THÂN PHẬN / TÊN GIẢ / BÍ DANH (BẮT BUỘC): Nếu một nhân vật trong truyện sử dụng 2 thân phận, tên giả hoặc bí danh (ví dụ: tên thật là Ninh Tranh Vinh 宁峥嵘, thân phận bí mật/cải trang là Lam Hạc Thanh 蓝鹤清), TUYỆT ĐỐI CẤM gộp chung kèm dấu ngoặc như "宁峥嵘（蓝鹤清）". BẮT BUỘC PHẢI TÁCH THÀNH 2 BẢN GHI JSON RIÊNG BIỆT trong mảng (mỗi bản ghi chỉ có đúng 1 mặt chữ Hán và 1 tên tiếng Việt tương ứng: một bản ghi cho "宁峥嵘" -> "Ninh Tranh Vinh", một bản ghi cho "蓝鹤清" -> "Lam Hạc Thanh").
  + QUY TẮC CHỐNG TỪ ĐA NGHĨA & TỪ VỰNG THÔNG THƯỜNG:
    * CẤM XUẤT TỪ 1 CHỮ HÁN ĐƠN LẺ: Tuyệt đối không xuất thực thể chỉ gồm đúng 1 chữ Hán đơn lẻ (ví dụ: cấm chỉ xuất "单", "解", "乐", "白"). Nếu là họ người, BẮT BUỘC phải trích xuất kèm họ tên đầy đủ hoặc vai vế danh xưng (như "单雄信" -> Thiện Hùng Tín, "单先生" -> Thiện tiên sinh).
    * CẤM XUẤT TỪ NGỮ THÔNG THƯỜNG: Tuyệt đối không trích xuất các từ đóng vai trò tính từ, động từ, danh từ chung trong câu (như "夏天" mùa hè, "平凡" bình thường, "微笑" mỉm cười, "大家" mọi người, "同志" đồng chí...). Chỉ trích xuất khi từ đó 100% được dùng làm danh từ riêng chỉ người/địa danh.
  + ĐỐI VỚI NHÂN VẬT NGƯỜI TRUNG QUỐC:
    * Tên đầy đủ/chính thức: Điền tên Hán-Việt chuẩn (Proper Name: "Trần Đại Phi", "Kha Tiểu Hoa", "Ngô Tú Lệ").
    * TÊN GỌI RÚT GỌN (BỎ HỌ) VÀ BIỆT DANH / TÊN THÂN MẬT CỐ ĐỊNH CHƯA KHÓA BẰNG ⟦ ⟧: Dù nhân vật gốc đã xuất hiện từ trước, nếu trong đoạn văn nhân vật được gọi độc lập bằng tên rút gọn bỏ họ (ví dụ: "秀麗" của Ngô Tú Lệ, "安然" của Lý An Nhiên) hoặc biệt danh/tên thân mật cố định (ví dụ: "剛子" của Lý Học Cương), BẮT BUỘC phải trích xuất thành thực thể riêng với âm Hán-Việt tương ứng ("秀麗" -> "Tú Lệ", "剛子" -> "Cương Tử", "安然" -> "An Nhiên") để hệ thống khóa mỏ neo đồng bộ cho các chương tiếp theo.
    * TUYỆT ĐỐI CẤM đưa từ mô tả, nhãn hệ thống hoặc danh từ chung (大家夥兒, 小家夥, 小腦袋, 孩子, 姑娘) vào trường "vi".
  + ĐỐI VỚI NHÂN VẬT NGOẠI QUỐC (Phương Tây, Liên Xô/Nga...): BẮT BUỘC ĐIỀN TÊN CHỮ CÁI LATINH QUỐC TẾ CHUẨN DUY NHẤT (ví dụ: "Jelina", "Aina", "Karijia", "Edlian", "John"). TUYỆT ĐỐI KHÔNG dùng âm Hán Việt (như Ái Na, Ca Lệ Giai, Giê-lin-ca). Nếu nhân vật có tên thân mật (như 耶莲卡 của 耶莲娜), điền tên Latinh chính thức ("Jelina") vào "vi" và đưa biến thể Hán tự ("耶莲卡") vào mảng "aliases".
  + BẮT BUỘC TƯỚC BỎ TỪ XƯNG HÔ THÂN TỘC KHỎI TÊN RIÊNG: Chỉ trích xuất tên gốc hoặc biệt danh vào "character" (陳大飛, 向海松, 柯小花, 剛子). Không kẹp 哥, 姐, 叔, 嬸, 嫂, 娘, 爺, 奶 vào tên riêng; quan hệ xưng hô đưa vào category: "relation".
    * "大飛哥" -> trích xuất tên gốc "陳大飛" (Trần Đại Phi) hoặc "大飛" (Đại Phi), CẤM "Đại Phi Ca".
    * "海松叔" -> "向海松" (Hướng Hải Tùng), CẤM "Hải Tùng Thúc".
    * "小花姐" -> "柯小花" (Kha Tiểu Hoa), CẤM "Tiểu Hoa Tỷ".
    * "張嫂子" / "趙大娘" -> Danh xưng quan hệ/vai vế, KHÔNG PHẢI tên riêng; CẤM "Trương Tẩu Tử", "Đại Nương".
  + Tương tác xưng hô thân tộc hoặc bước ngoặt xưng hô mới (như kết hôn, đổi vai vế) đưa vào category "relation" (ví dụ: charA: "Thư Thư", charB: "Trần Đại Phi", relation: "Vợ chồng", aToB: "em - anh", bToA: "anh - em") để hệ thống tự động ghi nhận thêm mẫu xưng hô mới.
- XỬ LÝ THÔNG TIN THIẾU HOẶC CHƯA RÕ:
  + Nếu chưa rõ nam hay nữ: để "gender": "Chưa rõ" (hoặc "Không").
  + Thân phận/vai vế: nếu có dữ kiện thì ghi rõ, NẾU CHƯA CÓ THÌ ĐỂ null HOẶC CHUỖI RỖNG "". TUYỆT ĐỐI KHÔNG ĐƯỢC ĐOÁN MÒ.
- ĐỊNH DẠNG XUẤT BẮT BUỘC:
<THUC_THE_MOI>
[
  { "category": "character", "zh": "Tên chữ Hán", "vi": "Tên Latinh (người ngoại quốc) hoặc Hán-Việt (người TQ)", "aliases": ["tên biến thể/thân mật Hán tự nếu có"], "gender": "Nam" | "Nữ" | "Chưa rõ", "role": "Thân phận hoặc null" },
  { "category": "location", "zh": "Tên địa danh", "vi": "Phiên âm Hán-Việt chuẩn", "notes": "Mô tả nếu có hoặc null" },
  { "category": "organization", "zh": "Tên cơ quan/tổ chức", "vi": "Phiên âm Hán-Việt chuẩn", "notes": "Mô tả vai trò hoặc null" },
  { "category": "relation", "charA": "Tên A", "charB": "Tên B", "relation": "Quan hệ giữa hai người", "aToB": "cách A xưng - gọi B", "bToA": "cách B xưng - gọi A" }
]
</THUC_THE_MOI>
- NẾU TRONG ĐOẠN 100% KHÔNG CÓ TÊN RIÊNG / TÊN RÚT GỌN / BIỆT DANH MỚI NÀO CHƯA KHÓA (tất cả đã nằm gọn trong ngoặc ⟦ ⟧): BẮT BUỘC TRẢ VỀ <THUC_THE_MOI>[]</THUC_THE_MOI>.`;

  const blockH = input.skipEntityExtraction ? blockHNoExtraction : blockHWithExtraction;

  // NEVER trim or drop Khối B/C/D/E/F/H when total prompt exceeds budget.
  // Report budget overflow back to the pipeline so it splits the source text into smaller chunks instead.
  const selectedBlockA = input.compactContinuationTurn
    ? compactAnchorRules
    : (input.isContinuationTurn || input.executionMode === 'web')
      ? blockAContinuation
      : blockA;
  const selectedBlockB = (input.isContinuationTurn || input.compactContinuationTurn || input.executionMode === 'web')
    ? blockBContinuation
    : blockB;
  const currentBlockH = blockH;
  const assembled = [selectedBlockA, selectedBlockB, blockC, blockD, blockE, blockF, blockG, currentBlockH]
    .filter(Boolean)
    .join('\n\n---\n\n');

  const overheadChars = Math.max(0, assembled.length - lockedSourceText.length);
  const lockedExpansionRatio =
    cleanSourceText.length > 0
      ? Math.max(1, lockedSourceText.length / cleanSourceText.length)
      : 1;
  const availableSourceChars = Math.max(
    400,
    Math.floor((maxCharacters - overheadChars) / lockedExpansionRatio),
  );
  const exceedsBudget = assembled.length > maxCharacters;

  return {
    fullPrompt: assembled,
    lockedSourceText,
    presentEntities,
    matchedGlossaryTerms,
    characterCount: assembled.length,
    exceedsBudget,
    availableSourceChars,
    maxCharacters,
    overheadChars,
    lockedExpansionRatio,
  };
}

export interface ScoutKnownEntityItem {
  chinese: string;
  vietnamese: string;
  gender?: string;
  aliases?: readonly string[];
}

export interface ChapterScoutPromptInput {
  segmentId: string;
  sourceText: string;
  knownEntities?: ScoutKnownEntityItem[];
  knownLocations?: Array<{ chinese: string; vietnamese: string }>;
  surnameRulesText?: string;
  maxKnownListChars?: number;
}

function formatKnownEntitiesForScout(
  sourceText: string,
  knownEntities: readonly ScoutKnownEntityItem[],
  budgetChars: number,
): string {
  if (!knownEntities.length) return '';
  const normSource = normalizeChineseNameForMatching(sourceText);

  const scored = knownEntities.map((e, idx) => {
    const normZh = normalizeChineseNameForMatching(e.chinese);
    const hasExactName = Boolean(normZh && normSource.includes(normZh));
    const hasAlias = Boolean(e.aliases?.some((a) => a && normSource.includes(normalizeChineseNameForMatching(a))));
    const firstChar = normZh[0] ?? '';
    const hasSurname = Boolean(firstChar && normSource.includes(firstChar));
    const tier = hasExactName || hasAlias ? 0 : hasSurname ? 1 : 2;
    return { e, idx, tier };
  });

  scored.sort((a, b) => a.tier - b.tier || a.idx - b.idx);

  const lines: string[] = [];
  let usedChars = 0;
  for (const { e, tier } of scored) {
    const genderLabel = e.gender === 'male' ? 'Nam' : e.gender === 'female' ? 'Nữ' : '';
    const aliasPart = e.aliases?.length ? ` | Bí danh: ${e.aliases.join(', ')}` : '';
    const meta = genderLabel || aliasPart ? ` [${[genderLabel, aliasPart.replace(/^ \| /, '')].filter(Boolean).join(' | ')}]` : '';
    const line = `- ${e.chinese} -> ${e.vietnamese}${meta}`;
    // Always keep 100% of entities matching name/alias/surname in the scout text; cap only non-matching tail if needed
    if (tier === 2 && budgetChars > 0 && usedChars + line.length + 1 > budgetChars) {
      continue;
    }
    lines.push(line);
    usedChars += line.length + 1;
  }

  return lines.length
    ? `DANH SÁCH NHÂN VẬT ĐÃ BIẾT (${lines.length}/${knownEntities.length} - KHÔNG CẦN BÁO LẠI TRỪ KHI CÓ QUAN HỆ/XƯNG HÔ MỚI):\n${lines.join('\n')}\n`
    : '';
}

function formatKnownLocationsForScout(
  sourceText: string,
  knownLocations: ReadonlyArray<{ chinese: string; vietnamese: string }>,
  budgetChars: number,
): string {
  if (!knownLocations.length) return '';
  const normSource = normalizeChineseNameForMatching(sourceText);
  const scored = knownLocations.map((l, idx) => ({
    l,
    idx,
    present: Boolean(l.chinese && normSource.includes(normalizeChineseNameForMatching(l.chinese))),
  }));
  scored.sort((a, b) => Number(b.present) - Number(a.present) || a.idx - b.idx);

  const lines: string[] = [];
  let used = 0;
  for (const { l, present } of scored) {
    const line = `- ${l.chinese} -> ${l.vietnamese}`;
    if (!present && budgetChars > 0 && used + line.length + 1 > budgetChars) continue;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length
    ? `DANH SÁCH ĐỊA DANH ĐÃ BIẾT (${lines.length}/${knownLocations.length} - KHÔNG CẦN BÁO LẠI):\n${lines.join('\n')}\n`
    : '';
}

export function compileChapterScoutPrompt(input: ChapterScoutPromptInput): string {
  const { segmentId, sourceText, knownEntities = [], knownLocations = [], surnameRulesText, maxKnownListChars = 24_000 } = input;
  const knownStr = formatKnownEntitiesForScout(sourceText, knownEntities, maxKnownListChars);
  const knownLocStr = formatKnownLocationsForScout(sourceText, knownLocations, Math.max(2000, Math.floor(maxKnownListChars / 3)));
  const surnameRuleLine = surnameRulesText?.trim()
    ? `\n   - BẢNG THỐNG NHẤT HỌ BẮT BUỘC: ${surnameRulesText.trim()}. Mọi tên hoặc chức danh cùng họ phải dùng đúng âm họ này; chức danh luôn đặt TRƯỚC họ (VD: "Khoa trưởng Hồ", "Phó thị trưởng Lô").`
    : '';

  return `[TDT_V3_ANALYSIS] [TDT_SCOUT]
Nhiệm vụ: Trinh sát nội dung chương truyện, kiểm tra tính toàn vẹn, phát hiện rác và trích xuất nhân vật/địa danh/quan hệ/diễn biến mới.

CÁC NHIỆM VỤ CỤ THỂ:
1. KIỂM TRA TÍNH TOÀN VẸN (integrity):
   - Đánh giá xem chương có bị ngắt ngang giữa câu, thiếu trang, mất đoạn hay không (status: "truncated").
   - Chương có bị lỗi mã hóa, toàn bộ là quảng cáo, HOẶC BỊ LẪN TỪ TRUYỆN KHÁC (toàn bộ dàn nhân vật hoàn toàn xa lạ, sai bối cảnh năm so với DANH SÁCH NHÂN VẬT ĐÃ BIẾT) không → bắt buộc đặt status: "corrupted", ghi rõ reason "Lẫn chương truyện khác" (không gắn ok!).
   - Nếu chương hoàn chỉnh bình thường (kể cả kết thúc bằng lời thoại, dấu ba chấm hay bỏ lửng theo văn phong tác giả, hoặc là phân đoạn con có hậu tố -P1/-P2 của chương dài): status: "ok".
2. ĐỊNH VỊ RÁC / QUẢNG CÁO (garbage):
   - KHÔNG chép lại truyện. CHỈ trích xuất chuỗi rác nguyên văn (text) để Tool tự động cắt bỏ.
   - Các loại rác cần xóa: Lời nhắn tác giả xin hoa/vé, quảng cáo website, liên kết điều hướng, mã game.
   - Nếu không có rác, để mảng rỗng [].
3. NHÂN VẬT MỚI (newCharacters):
   - Quét TOÀN DIỆN 100% nhân vật THẬT xuất hiện trong văn bản (chưa có trong danh sách đã biết), BAO GỒM CẢ NHÂN VẬT PHỤ XUẤT HIỆN THOÁNG QUA 1 LẦN (như 从飞 -> Từ Phi, 曹大伟 -> Tào Đại Vĩ, 李小娟 -> Lý Tiểu Quyên).
   - CHỈ trích xuất tên riêng/biệt danh nhân vật THẬT theo ngữ cảnh; TUYỆT ĐỐI CẤM trích xuất danh từ chung (ví dụ 石头 viên đá, 初夏 đầu hạ, 空间 không gian, 運輸公司, 倉庫, 水庫, 車隊), CẤM ghép chức danh/vai vế thành tên riêng (CẤM 郑经理 -> Trịnh Kinh Lý, 周厂长 -> Chu Xưởng Trưởng, 胡科長 -> Hồ khoa trưởng). Nếu cần ghi chức danh kèm họ, đặt chức danh TRƯỚC họ (Khoa trưởng Hồ, Phó thị trưởng Lô).
   - "source": Tên chữ Hán nguyên văn. Nếu đây là tên rút gọn/biệt danh/chức danh của nhân vật đã biết trong danh sách, điền "parentSource": "<chữ Hán tên đầy đủ đã biết>" để Tool gắn gộp đúng người.${surnameRuleLine}
   - "vi": Phiên âm Hán-Việt thuần Việt chuẩn xác 100% (CẤM âm Pinyin, CẤM tiếng Anh, CẤM 'From Phi').
   - "gender": "male" | "female" | "unknown".
   - "role": Thân phận hoặc vai vế nếu có, không có thì để "".
   - TÊN ĐỔI HỌ / THÂN PHẬN MỚI (nameChanges, nếu có): Nếu trong chương này nhân vật đã biết chính thức đổi họ/đổi tên (ví dụ nhận lại họ ruột 郁心妍 -> 韩心妍 / Hàn Tâm Nghiên từ chương này), thêm vào mảng "nameChanges": [{ "oldSource": "...", "newSource": "...", "newVi": "...", "effectiveFromChapter": <số chương>, "reason": "..." }].
4. ĐỊA DANH & ĐƠN VỊ CÔNG XƯỞNG (locations):
   - Trích xuất toàn bộ địa danh (thành phố, thị xã, huyện, thôn, trấn, địa danh giả tưởng/có thật như 京都 -> Kinh Đô, 蘭城 -> Lan Thành) và đơn vị, công xưởng xuất hiện trong văn bản.
   - "source": Chữ Hán nguyên văn.
   - "vi": Phiên âm Hán-Việt thuần Việt chuẩn xác (CẤM tiếng Anh như Kyoto).
   - "type": "city" | "town" | "village" | "org" | "other".
5. QUAN HỆ & GỢI Ý XƯNG HÔ (relations):
   - Nhận diện rõ quan hệ và cách xưng hô 2 CHIỀU giữa các nhân vật (phân biệt đúng vai vế: bác vs chú, cô/bác gái vs thím/mợ, giới tính nam/nữ):
   - "charA": Tên người thứ nhất. "charB": Tên người thứ hai.
   - "relation": Mối quan hệ cụ thể (VD: Bác hai - cháu gái, Vợ chồng, Chị dâu - em chồng...).
   - "aToB": { "self": "cách A tự xưng với B", "call": "cách A gọi B" }.
   - "bToA": { "self": "cách B tự xưng với A", "call": "cách B gọi A" }.
   - "suggestion": GỢI Ý xưng hô tham khảo ngắn gọn (linh hoạt theo cảnh).
6. TÓM TẮT NGỮ CẢNH NGẮN (sceneSummary, sceneState):
   - "sceneSummary": 1-2 câu cực ngắn chốt mốc năm/thời gian, địa điểm và tình huống cốt lõi của đoạn này để giữ mạch cho đoạn sau.
   - "sceneState": "normal" hoặc "tense" (nếu cãi vã, đối đầu, căng thẳng).

${knownStr}${knownLocStr}
ĐỊNH DẠNG ĐẦU RA BẮT BUỘC (DUY NHẤT 1 KHỐI JSON HỢP LỆ, KHÔNG KÈM LỜI DẪN NGOÀI):
\`\`\`json
{
  "integrity": { "status": "ok", "reason": "" },
  "sceneSummary": "",
  "sceneState": "normal",
  "garbage": [],
  "newCharacters": [],
  "nameChanges": [],
  "locations": [],
  "relations": []
}
\`\`\`

VĂN BẢN CẦN TRINH SÁT (id: ${segmentId}):
${sourceText}`;
}

export interface ClusterScoutSegmentInput {
  segmentId: string;
  sourceText: string;
  chapterNumber?: number;
}

export interface ClusterScoutPromptInput {
  segments: ClusterScoutSegmentInput[];
  knownEntities?: ScoutKnownEntityItem[];
  knownLocations?: Array<{ chinese: string; vietnamese: string }>;
  surnameRulesText?: string;
  maxKnownListChars?: number;
  /** Compact follow-up wave inside an already-primed Scout chat. */
  compactContinuationTurn?: boolean;
}

export function compileClusterScoutPrompt(input: ClusterScoutPromptInput): string {
  const {
    segments,
    knownEntities = [],
    knownLocations = [],
    surnameRulesText,
    maxKnownListChars = 24_000,
    compactContinuationTurn = false,
  } = input;
  const combinedSource = segments.map((s) => s.sourceText).join('\n');
  const effectiveEntityBudget = compactContinuationTurn ? Math.min(maxKnownListChars, 2500) : maxKnownListChars;
  const effectiveLocBudget = compactContinuationTurn
    ? Math.min(Math.max(800, Math.floor(maxKnownListChars / 3)), 1000)
    : Math.max(2000, Math.floor(maxKnownListChars / 3));
  const knownStr = formatKnownEntitiesForScout(combinedSource, knownEntities, effectiveEntityBudget);
  const knownLocStr = formatKnownLocationsForScout(combinedSource, knownLocations, effectiveLocBudget);
  const surnameRuleLine = surnameRulesText?.trim()
    ? `\n   - BẢNG THỐNG NHẤT HỌ BẮT BUỘC: ${surnameRulesText.trim()}. Mọi tên hoặc chức danh cùng họ phải dùng đúng âm họ này; chức danh đặt TRƯỚC họ (VD: "Khoa trưởng Hồ", "Phó thị trưởng Lô").`
    : '';

  const segmentBlocks = segments.map((s) => {
    return `<<< PHÂN ĐOẠN: ${s.segmentId} >>>\n${s.sourceText}\n<<< HẾT PHÂN ĐOẠN: ${s.segmentId} >>>`;
  }).join('\n\n');

  const exampleSegments = (segments.length > 0 ? segments.slice(0, 2) : [{ segmentId: 'V3-CH1' }])
    .map((s) => `    {
      "segmentId": "${s.segmentId}",
      "integrity": { "status": "ok", "reason": "", "endingEvidence": "" },
      "sceneSummary": "",
      "sceneState": "normal",
      "garbage": []
    }`).join(',\n');

  const instructionsBlock = compactContinuationTurn
    ? `[TDT_V3_ANALYSIS] [TDT_CLUSTER_SCOUT]
Nhiệm vụ (tiếp nối cùng chat): Trinh sát đồng thời ${segments.length} phân đoạn tiếp theo và trả về ĐÚNG 1 KHỐI JSON theo cùng quy chuẩn ở lượt đầu:
- Kiểm tra integrity ("ok" | "truncated" | "corrupted" nếu lẫn truyện khác | "uncertain"), trích "endingEvidence" (10-20 ký tự cuối), "sceneSummary" (1-2 câu), "sceneState" ("normal" | "tense"), lọc "garbage" nguyên văn.
- Quét đủ "newCharacters" (kể cả vai phụ, không lấy danh từ chung/chức danh đơn, dùng "parentSource" nếu là biệt danh/tên ngắn của người đã biết, giữ chức danh TRƯỚC họ), "nameChanges", "locations", "relations" (aToB/bToA 2 chiều rõ vai vế).${surnameRuleLine}`
    : `[TDT_V3_ANALYSIS] [TDT_CLUSTER_SCOUT]
Nhiệm vụ: Trinh sát đồng thời chùm gồm ${segments.length} phân đoạn truyện. Đánh giá tính toàn vẹn (integrity) và lọc rác (garbage) ĐỘC LẬP cho từng phân đoạn; đồng thời trích xuất nhân vật, địa danh, thay đổi họ tên và quan hệ mới cho toàn bộ chùm.

CÁC NHIỆM VỤ CỤ THỂ:
1. ĐÁNH GIÁ TÍNH TOÀN VẸN (integrity) CHO TỪNG PHÂN ĐOẠN BẮT BUỘC:
   - "segmentId": Khớp chính xác ID phân đoạn (ví dụ: "${segments[0]?.segmentId || 'V3-CH1'}").
   - "integrity.status":
       * "ok": Phân đoạn nguyên vẹn, câu chữ đầy đủ, không bị cụt hay mất trang (Lưu ý: Nếu phân đoạn kết thúc tự nhiên theo văn phong của chương, kể cả kết thúc bằng lời thoại, dấu gạch nối, dấu ba chấm hay bỏ lửng theo dụng ý của tác giả, hoặc là phân đoạn con của chương dài có hậu tố -P1/-P2..., vẫn đánh giá là "ok"; chỉ đánh dấu "truncated" khi một chương hoàn chỉnh thực sự bị đứt trang, cụt giữa câu do crawl thiếu nguồn).
       * "truncated": Bị ngắt ngang giữa câu, cụt đuôi, thiếu nửa chương hoặc mất trang (chỉ áp dụng cho chương đơn hoàn chỉnh, KHÔNG áp dụng cho phân đoạn con có hậu tố -P).
       * "corrupted": Bị lỗi encode, toàn bộ là rác/quảng cáo, HOẶC LẪN CHƯƠNG TRUYỆN KHÁC (dàn nhân vật hoàn toàn xa lạ, sai niên đại/cốt truyện so với danh sách đã biết). Khi lẫn truyện khác BẮT BUỘC đánh dấu "corrupted".
       * "uncertain": Nghi ngờ thiếu đoạn hoặc bất thường nghiêm trọng.
   - "integrity.reason": Giải thích ngắn gọn nếu status != "ok" (nếu "ok" thì để "").
   - "integrity.endingEvidence": Trích 10-20 ký tự cuối phân đoạn để làm chứng cứ toàn vẹn.
   - "sceneSummary": Tóm tắt cực ngắn 1-2 câu về bối cảnh năm/địa điểm/tình huống phân đoạn này.
   - "sceneState": "normal" hoặc "tense".

2. ĐỊNH VỊ RÁC / QUẢNG CÁO (garbage) CHO TỪNG PHÂN ĐOẠN:
   - "garbage": Mảng các chuỗi rác nguyên văn trong phân đoạn đó để Tool cắt bỏ (lời tác giả xin phiếu, link web, mã game...). Nếu không có, để [].

3. NHÂN VẬT MỚI TOÀN CHÙM (newCharacters):
   - Quét TOÀN DIỆN 100% nhân vật THẬT xuất hiện trong các phân đoạn (chưa có trong danh sách đã biết), BAO GỒM CẢ NHÂN VẬT PHỤ.
   - CHỈ trích xuất tên riêng/biệt danh nhân vật THẬT theo ngữ cảnh; TUYỆT ĐỐI CẤM trích xuất danh từ chung (石头, 初夏, 空间, 運輸公司, 倉庫, 水庫, 車隊) hay ghép chức danh thành tên (郑经理 -> Trịnh Kinh Lý, 胡科長 -> Hồ khoa trưởng). Nếu ghi chức danh kèm họ, đặt chức danh TRƯỚC họ (Khoa trưởng Hồ, Phó thị trưởng Lô). Nếu là tên rút gọn/biệt danh của nhân vật đã biết, thêm "parentSource": "<tên đầy đủ đã biết>".${surnameRuleLine}
   - "source": Tên chữ Hán nguyên văn.
   - "vi": Phiên âm Hán-Việt thuần Việt chuẩn xác (CẤM Pinyin, CẤM tiếng Anh).
   - "gender": "male" | "female" | "unknown".
   - "role": Thân phận hoặc vai vế nếu có, không có thì để "".
   - "nameChanges" (nếu có): Ghi nhận nhân vật đổi họ/tên chính thức theo mốc chương: [{ "oldSource": "...", "newSource": "...", "newVi": "...", "effectiveFromChapter": <số chương>, "reason": "..." }].

4. ĐỊA DANH & ĐƠN VỊ TOÀN CHÙM (locations):
   - Trích xuất địa danh (thành phố, huyện, thôn, trấn) và đơn vị, công xưởng mới.
   - "source": Chữ Hán nguyên văn.
   - "vi": Phiên âm Hán-Việt chuẩn xác.
   - "type": "city" | "town" | "village" | "org" | "other".

5. QUAN HỆ & GỢI Ý XƯNG HÔ 2 CHIỀU TOÀN CHÙM (relations):
   - "charA": Tên người thứ nhất. "charB": Tên người thứ hai.
   - "relation": Mối quan hệ cụ thể (phân biệt rõ bác/chú, thím/mợ/bác gái, vai vế).
   - "aToB": { "self": "cách A tự xưng với B", "call": "cách A gọi B" }.
   - "bToA": { "self": "cách B tự xưng với A", "call": "cách B gọi A" }.
   - "suggestion": Gợi ý xưng hô tham khảo ngắn gọn (linh hoạt theo cảnh).`;

  return `${instructionsBlock}

${knownStr}${knownLocStr}
ĐỊNH DẠNG ĐẦU RA BẮT BUỘC (DUY NHẤT 1 KHỐI JSON HỢP LỆ, KHÔNG KÈM BẤT KỲ LỜI DẪN NÀO):
\`\`\`json
{
  "segments": [
${exampleSegments}
  ],
  "newCharacters": [],
  "nameChanges": [],
  "locations": [],
  "relations": []
}
\`\`\`

DANH SÁCH NỘI DUNG CẦN TRINH SÁT:
${segmentBlocks}`;
}
