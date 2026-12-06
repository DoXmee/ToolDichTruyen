import type {
  PromptCatalog,
  PromptMode,
  PromptSelection,
  RetryPromptInput,
  TranslationPromptInput,
} from '../shared';

export interface LocalizedHanRepairTarget {
  targetId: string;
  sentence: string;
}

export interface LocalizedHanRepairPromptInput {
  basePrompt: string;
  /**
   * Legacy single-target fields.  They deliberately remain supported because
   * a one-sentence repair can be answered as plain text without a wrapper.
   */
  sentence?: string;
  targetId?: string;
  /** All faulty sentences for one bounded local repair request. */
  targets?: readonly LocalizedHanRepairTarget[];
  attempt: number;
  hanSample?: string;
  includeBasePrompt?: boolean;
}

function requireText(value: string, name: string): string {
  const result = (value ?? '').normalize('NFC').trim();
  if (!result) throw new Error(`${name} must not be empty.`);
  return result;
}

function safeSegmentId(input: TranslationPromptInput): string {
  const fallback = `segment-${input.segmentIndex + 1}`;
  const value = (input.segmentId || fallback).replace(/[^A-Za-z0-9_-]/g, '-');
  return value || fallback;
}

function segmentLabel(input: TranslationPromptInput): string {
  const current = Math.max(1, Math.trunc(input.segmentIndex) + 1);
  const total = Math.max(current, Math.trunc(input.totalSegments) || current);
  return `${current}/${total}`;
}

/** The custom option takes effect only when it contains a usable prompt. */
export function inferPromptMode(customPrompt: string, currentMode: PromptMode): PromptMode {
  return customPrompt.trim() ? 'custom' : currentMode;
}

export function resolvePrompt(selection: PromptSelection, catalog: PromptCatalog): string {
  switch (selection.mode) {
    case 'period':
      return requireText(catalog.period, 'period prompt');
    case 'modern':
      return requireText(catalog.modern, 'modern prompt');
    case 'ancient':
      return requireText(catalog.ancient, 'ancient prompt');
    case 'cultivation':
      return requireText(catalog.cultivation, 'cultivation prompt');
    case 'custom':
      return requireText(selection.customPrompt ?? '', 'custom prompt');
  }
}

function commonEnvelope(input: TranslationPromptInput): string {
  const sourceText = requireText(input.sourceText, 'sourceText');
  const id = safeSegmentId(input);
  const glossary = input.glossary?.trim()
    ? `\n\nTHUẬT NGỮ / QUY ƯỚC BỔ SUNG:\n${input.glossary.trim()}`
    : '';

  return `MÃ ĐOẠN: ${id}\nVỊ TRÍ: ${segmentLabel(input)}${glossary}\n\n<NGUYEN_BAN id="${id}">\n${sourceText}\n</NGUYEN_BAN>`;
}

export function buildTranslationPrompt(input: TranslationPromptInput): string {
  const basePrompt = requireText(input.basePrompt, 'basePrompt');
  return `${basePrompt}\n\n---\nYÊU CẦU CHO ĐOẠN HIỆN TẠI:
- Dịch đầy đủ toàn bộ phần nằm trong thẻ NGUYEN_BAN sang tiếng Việt, không để lại chữ Hán.
- BẢO TOÀN TIÊU ĐỀ CHƯƠNG: Nếu trong NGUYEN_BAN có tiêu đề chương (ví dụ 'Chương 108: ...'), bản dịch BẮT BUỘC dịch đúng số chương đó, tuyệt đối không lặp lại số chương của đoạn trước.
- ÁP DỤNG XƯNG HÔ THUẦN VIỆT & LINH HOẠT THEO BƯỚC NGOẶT: Đảo danh xưng lên trước họ tên (ông/bà/chú/bác/thím/anh/chị), tuyệt đối không dịch âm Hán Việt thô cứng (tẩu, thẩm, thúc, nãi nãi, ca). Mẫu xưng hô hệ thống là tham khảo; khi nhân vật có bước ngoặt quan hệ (kết hôn chuyển sang vợ - chồng, mâu thuẫn chuyển sang tôi - anh), BẮT BUỘC ưu tiên mạch truyện thực tế, không bị gò ép bởi mẫu cũ.
- XƯNG HÔ GIA ĐÌNH (BỐ/MẸ): Danh xưng người cha (爸/爸爸/父亲/[Họ]+父) BẮT BUỘC dùng từ "bố" (bố, bố mẹ, hai bố con, bố chồng, bố vợ, bố đẻ, bố [Họ] như bố Tần...). TUYỆT ĐỐI KHÔNG dùng "cha" hay âm Hán-Việt thô "Tần Phụ" để lời văn tự nhiên, gần gũi, thuần Việt và thống nhất xuyên suốt toàn bộ tác phẩm.
- QUY TẮC CHÍNH TẢ & VIẾT HOA: CHỈ viết hoa tên riêng người và địa danh chính thức cấp tỉnh/thành. TUYỆT ĐỐI VIẾT THƯỜNG danh từ chung (đại viện, quân khu, đại đội, bệnh viện, nhà máy, công xưởng), phương hướng (miền nam, miền bắc, đông bắc, đại lục), chức vụ (tiểu đoàn trưởng, bác sĩ), và cụm họ tộc (nhà họ Khang, nhà họ Viên).
- QUY ƯỚC TÊN NGOẠI QUỐC: Tên người ngoại quốc (phương Tây, Liên Xô/Nga...) BẮT BUỘC dùng chữ cái Latinh quốc tế chuẩn duy nhất (ví dụ: Jelina, Aina, Karijia, Edlian, John), TUYỆT ĐỐI CẤM dùng âm Hán Việt thô (Ái Na, Ca Lệ Giai, Giê-lin-ca, Na Mâu Nhĩ, E-đơ-lin). Mọi tên gọi thân mật kết thúc bằng đuôi -ka (như 耶莲卡 / 耶莲娜) BẮT BUỘC quy về MỘT tên Latinh duy nhất (Jelina).
- BỎ QUA NỘI DUNG RÁC & LỜI NHẮN TÁC GIẢ: Bỏ qua hoàn toàn các dòng ghi chú, lời nhắn của tác giả ở cuối chương/đoạn (như xin vé tháng, xin hoa, phát bao lì xì, thông báo cá nhân, ??99, ??66...). Chỉ dịch phần nội dung cốt truyện chính, tuyệt đối không đưa những lời nhắn tác giả này vào bản dịch.
- Không thêm lời dẫn, giải thích hay ghi chú.
- Chỉ trả về bản dịch hoàn chỉnh bên trong thẻ <BAN_DICH id="${safeSegmentId(input)}">...</BAN_DICH>. Bản dịch phải kết thúc sạch sẽ, tuyệt đối không chèn dấu "[" hay mã JSON vào cuối bài dịch.
- BẮT BUỘC TRÍCH XUẤT TẤT CẢ TÊN RIÊNG, TÊN RÚT GỌN VÀ BIỆT DANH CHƯA KHÓA: Mọi tên riêng người thật (bao gồm cả tên gọi rút gọn bỏ họ như 秀麗 -> Tú Lệ, biệt danh cố định như 剛子 -> Cương Tử dù nhân vật đã từng xuất hiện), địa danh, hoặc trường học, cơ quan, đoàn thể, xí nghiệp, bệnh viện trong đoạn nguồn mà chưa có trong ngoặc ⟦ ⟧, dù chỉ xuất hiện 1 lần, BẮT BUỘC phải xuất vào thẻ <THUC_THE_MOI>[{"category": "character"|"location"|"organization", "zh": "tên Hán", "vi": "Tên Latinh (người ngoại quốc) hoặc Hán-Việt (người TQ)", "aliases": ["tên biến thể/thân mật Hán tự nếu có"], "gender": "Nam/Nữ/Chưa rõ", "role": "vai vế nếu có, chưa rõ thì ghi null", "notes": "mô tả nếu có, chưa rõ thì ghi null"}]</THUC_THE_MOI>.
- QUY TẮC NHÂN VẬT 2 THÂN PHẬN & CHỐNG TỪ ĐA NGHĨA:
  + Nếu nhân vật có 2 thân phận / tên giả / bí danh: CẤM gộp chung kèm ngoặc; BẮT BUỘC TÁCH THÀNH 2 BẢN GHI JSON RIÊNG BIỆT (mỗi bản ghi 1 chữ Hán và 1 tên tiếng Việt tương ứng).
  + CẤM XUẤT TỪ 1 CHỮ HÁN ĐƠN LẺ: Tuyệt đối không xuất thực thể chỉ có 1 chữ Hán đơn lẻ (như 单, 白, 解); nếu là họ người bắt buộc đi kèm họ tên đầy đủ hoặc vai vế (单雄信 -> Thiện Hùng Tín).
  + CẤM XUẤT TỪ THÔNG THƯỜNG: Không trích xuất các từ thông dụng đóng vai trò tính từ, động từ, danh từ chung trong câu (như 夏天 mùa hè, 平凡 bình thường, 微笑 mỉm cười, 大家 mọi người). Không được vì chưa rõ thân phận mà bỏ qua tên riêng. Nếu không có tên mới nào thì trả về <THUC_THE_MOI>[]</THUC_THE_MOI>.
- TRÍCH XUẤT BƯỚC NGOẶT QUAN HỆ & XƯNG HÔ MỚI: Nếu đoạn này có bước ngoặt quan hệ mới có đầy đủ căn cứ (như kết hôn, xác nhận tình cảm, thay đổi cách xưng hô cố định mới), xuất vào thẻ <QUAN_HE_MOI>[{"charA": "Tên A", "charB": "Tên B", "relationType": "vợ chồng", "aToB": {"self": "anh", "call": "em"}, "bToA": {"self": "em", "call": "anh"}}]</QUAN_HE_MOI>. Nếu không có trả về <QUAN_HE_MOI>[]</QUAN_HE_MOI>.\n\n${commonEnvelope(input)}`;
}

export function buildContinuationTranslationPrompt(input: TranslationPromptInput): string {
  return `TIẾP TỤC TRONG CÙNG TÁC VỤ DỊCH:
- Áp dụng toàn bộ quy tắc đã thống nhất ở đầu chat; giữ nguyên hệ thống tên riêng, thuật ngữ, cách xưng hô và giọng văn từ các đoạn trước.
- BẢO TOÀN TIÊU ĐỀ CHƯƠNG: Dịch đúng số tiêu đề chương có trong thẻ NGUYEN_BAN, tuyệt đối không lặp lại số chương của đoạn trước.
- XƯNG HÔ THUẦN VIỆT & LINH HOẠT THEO BƯỚC NGOẶT: Đảo danh xưng lên trước họ tên (ông/bà/chú/bác/thím/anh/chị), tránh âm Hán Việt thô (tẩu, thẩm, thúc, nãi nãi, ca). Mẫu xưng hô tham khảo; khi có bước ngoặt quan hệ (kết hôn sang vợ - chồng, mâu thuẫn sang tôi - anh), ưu tiên diễn biến thực tế của truyện.
- XƯNG HÔ GIA ĐÌNH (BỐ/MẸ): Luôn dùng "bố" (bố, bố mẹ, hai bố con, bố [Họ] như bố Tần...), TUYỆT ĐỐI KHÔNG dùng "cha" hay âm Hán-Việt "Tần Phụ".
- QUY TẮC CHÍNH TẢ & VIẾT HOA: Không viết hoa danh từ chung (đại viện, quân khu, đại đội, bệnh viện, nhà máy, công xưởng), phương hướng (miền nam, miền bắc, đông bắc, đại lục), chức vụ (tiểu đoàn trưởng, bác sĩ), họ tộc (nhà họ Khang, nhà họ Viên).
- QUY ƯỚC TÊN NGOẠI QUỐC: Tên người ngoại quốc (phương Tây, Nga...) BẮT BUỘC dùng chữ cái Latinh quốc tế chuẩn duy nhất (ví dụ: Jelina, Aina, Karijia, Edlian, John), TUYỆT ĐỐI CẤM dùng âm Hán Việt thô và quy các biến thể thân mật (-ka) về một tên Latinh duy nhất.
- BỎ QUA NỘI DUNG RÁC & LỜI NHẮN TÁC GIẢ: Bỏ qua hoàn toàn các dòng ghi chú, lời nhắn của tác giả ở cuối chương/đoạn (như xin vé tháng, xin hoa, phát bao lì xì, ??99, ??66...). Chỉ dịch phần nội dung cốt truyện chính, tuyệt đối không dịch những lời nhắn tác giả này vào bản dịch.
- Dịch đầy đủ phần trong thẻ NGUYEN_BAN, không để lại chữ Hán.
- Không thêm lời dẫn, giải thích hay ghi chú.
- Chỉ trả về bản dịch hoàn chỉnh của đoạn hiện tại bên trong thẻ <BAN_DICH id="${safeSegmentId(input)}">...</BAN_DICH>. Tuyệt đối không để dấu "[" ở cuối bản dịch.
- BẮT BUỘC XUẤT THỰC THỂ MỚI: Mọi tên riêng người thật (bao gồm cả tên gọi rút gọn bỏ họ như 秀麗 -> Tú Lệ, biệt danh cố định như 剛子 -> Cương Tử dù nhân vật đã từng xuất hiện), địa danh, trường học, cơ quan, xí nghiệp chưa có trong ngoặc ⟦ ⟧ BẮT BUỘC phải trích xuất vào thẻ <THUC_THE_MOI>[...]</THUC_THE_MOI> (nhân vật 2 thân phận phải tách thành 2 bản ghi riêng biệt, cấm xuất thực thể chỉ có 1 chữ Hán đơn lẻ, cấm xuất từ vựng thông thường; chưa rõ vai vế ghi null, không được bỏ qua tên; nếu không có tên mới trả về <THUC_THE_MOI>[]</THUC_THE_MOI>).
- BƯỚC NGOẶT QUAN HỆ MỚI: Nếu có bước ngoặt quan hệ mới có đầy đủ căn cứ (như kết hôn sang vợ chồng), xuất vào thẻ <QUAN_HE_MOI>[{"charA": "Tên A", "charB": "Tên B", "relationType": "vợ chồng", "aToB": {"self": "anh", "call": "em"}, "bToA": {"self": "em", "call": "anh"}}]</QUAN_HE_MOI>.\n\n${commonEnvelope(input)}`;
}

export function buildRetryPrompt(input: RetryPromptInput): string {
  const basePrompt = requireText(input.basePrompt, 'basePrompt');
  const attempt = Math.max(1, Math.trunc(input.attempt));
  const issues = input.validation.issues.length
    ? input.validation.issues
        .map(
          (issue, index) =>
            `${index + 1}. [${issue.code}] ${issue.message}${
              issue.sample ? ` (mẫu: ${issue.sample})` : ''
            }`,
        )
        .join('\n')
    : '1. [unknown] Bản dịch chưa vượt qua bước kiểm tra.';

  // Do not paste an entire bad answer back into the conversation. It can make
  // the model anchor on a repeated/truncated answer and it buries the base
  // translation rules. Validation samples identify the parts that need extra
  // attention; the complete source remains the sole text to translate.
  return `${basePrompt}\n\n---\nDỊCH LẠI ĐOẠN NÀY (LẦN ${attempt}):\nCác lỗi/phần cần chú ý:\n${issues}\n\nHãy áp dụng lại đầy đủ prompt gốc, dịch TOÀN BỘ đoạn nguồn dưới đây từ đầu và đặc biệt sửa các lỗi/phần vừa liệt kê. Không tham chiếu, lặp lại hay sửa nối tiếp bản dịch cũ. Không thêm lời dẫn, giải thích, ghi chú hoặc thẻ đánh dấu.\n\n${commonEnvelope(input)}\n\nChỉ trả về bản dịch tiếng Việt hoàn chỉnh đã sửa.`;
}

export function buildContinuationRetryPrompt(input: RetryPromptInput): string {
  const attempt = Math.max(1, Math.trunc(input.attempt));
  const issues = input.validation.issues.length
    ? input.validation.issues
        .map(
          (issue, index) =>
            `${index + 1}. [${issue.code}] ${issue.message}${
              issue.sample ? ` (mẫu: ${issue.sample})` : ''
            }`,
        )
        .join('\n')
    : '1. [unknown] Bản dịch chưa vượt qua bước kiểm tra.';

  return `TIẾP TỤC SỬA ĐOẠN HIỆN TẠI TRONG CÙNG CHAT (LẦN ${attempt}):\n- Giữ toàn bộ quy tắc, tên riêng, thuật ngữ và cách xưng hô đã thống nhất.\n- Các lỗi/phần cần chú ý:\n${issues}\n\nHãy dịch lại TOÀN BỘ đoạn nguồn từ đầu, đặc biệt sửa các lỗi/phần vừa liệt kê. Không tham chiếu hoặc sửa nối tiếp bản dịch cũ. Không thêm lời dẫn, giải thích, ghi chú hoặc thẻ đánh dấu.\n\n${commonEnvelope(input)}\n\nChỉ trả về bản dịch tiếng Việt hoàn chỉnh đã sửa.`;
}

function safeTargetId(value: string): string {
  const normalized = (value ?? '').normalize('NFC').trim().replace(/[^A-Za-z0-9_-]/g, '-');
  return normalized || 'han-repair';
}

function localizedRepairTargets(input: LocalizedHanRepairPromptInput): LocalizedHanRepairTarget[] {
  if (input.targets?.length) {
    return input.targets.map((target) => ({
      targetId: safeTargetId(target.targetId),
      sentence: requireText(target.sentence, 'target sentence'),
    }));
  }

  return [{
    targetId: safeTargetId(input.targetId ?? ''),
    sentence: requireText(input.sentence ?? '', 'sentence'),
  }];
}

/**
 * Builds a deliberately narrow follow-up for a translation with a small
 * number of stray Han characters.  The complete source/translation remains
 * absent so ChatGPT cannot rewrite the rest of the segment.  A batch request
 * carries every faulty sentence at once, and the runner applies the returned
 * replacements by their stable target IDs.
 */
export function buildLocalizedHanRepairPrompt(
  input: LocalizedHanRepairPromptInput,
): string {
  const promptPrefix = input.includeBasePrompt === false
    ? 'TIẾP TỤC ÁP DỤNG TOÀN BỘ QUY TẮC ĐÃ THỐNG NHẤT TRONG CHAT NÀY.'
    : requireText(input.basePrompt, 'basePrompt');
  const targets = localizedRepairTargets(input);
  const attempt = Math.max(1, Math.trunc(input.attempt));
  const hanSample = input.hanSample?.trim()
    ? `\nKÝ TỰ HÁN CẦN LOẠI BỎ: ${input.hanSample.trim()}`
    : '';
  const stillFaultyNotice = attempt > 1
    ? '\nVẪN LỖI: Phản hồi trước chưa dịch hết chữ Hán hoặc câu trả về vẫn còn ký tự Hán. Hãy dịch triệt để các chữ Hán sang tiếng Việt thuần túy.'
    : '';

  const targetBlocks = targets
    .map((target) => `<CAU_CAN_SUA id="${target.targetId}">\n${target.sentence}\n</CAU_CAN_SUA>`)
    .join('\n\n');
  const responseBlocks = targets
    .map((target) => `<CAU_DA_SUA id="${target.targetId}">câu tiếng Việt đã sửa</CAU_DA_SUA>`)
    .join('\n');

  return `${promptPrefix}\n\n---\nSỬA CỤC BỘ ${targets.length} CÂU LỖI (LẦN ${attempt})${hanSample}${stillFaultyNotice}\n\nMỗi câu trong các thẻ CAU_CAN_SUA dưới đây có chữ Hán còn sót.\n- Dịch triệt để, thoát ý các chữ Hán còn sót sang từ ngữ tiếng Việt tự nhiên, phù hợp với ngữ cảnh câu chuyện (tuyệt đối KHÔNG giữ lại bất kỳ ký tự Hán nào, không phiên âm thô cứng nhắc, giữ nguyên các tên riêng và thuật ngữ đã dịch).\n- BẮT BUỘC SUY LUẬN: Nếu trong câu có bất kỳ chữ Hán nào còn sót, phải suy luận theo ngữ cảnh câu chuyện và dịch dứt điểm sang từ ngữ tiếng Việt tương đương, TUYỆT ĐỐI KHÔNG lặp lại bất kỳ ký tự Hán nào trong kết quả.\n- Sửa tất cả các câu, giữ nguyên ý nghĩa, giọng văn, tên riêng và dấu câu của từng câu.\n- Không viết lại bất kỳ nội dung nào ngoài các câu đã đưa.\n- Không thêm lời dẫn, giải thích, ghi chú, đánh số hoặc văn bản ngoài các thẻ trả lời.\n- Mỗi thẻ trả lời phải chứa đúng MỘT câu tiếng Việt đã sửa, không có chữ Hán.\n- Trả về đủ ${targets.length} thẻ CAU_DA_SUA, đúng mã id tương ứng, mỗi mã chỉ một lần, theo mẫu:\n${responseBlocks}\n\n${targetBlocks}\n\nChỉ trả về các thẻ CAU_DA_SUA đã sửa.`;
}

export interface LocalizedGenderRepairPromptInput {
  basePrompt: string;
  targets: readonly LocalizedHanRepairTarget[];
  conflictsSummary: string;
  sourceExcerpt: string;
  attempt: number;
}

/**
 * Builds a narrow verification/repair prompt when a translated sentence assigns a title
 * conflicting with a character's locked gender (e.g. female teacher called "thầy Tào").
 */
export function buildLocalizedGenderRepairPrompt(
  input: LocalizedGenderRepairPromptInput,
): string {
  const promptPrefix = requireText(input.basePrompt, 'basePrompt');
  const targets = localizedRepairTargets({
    basePrompt: input.basePrompt,
    targets: input.targets,
    attempt: input.attempt,
  });
  const attempt = Math.max(1, Math.trunc(input.attempt));
  const targetBlocks = targets
    .map((target) => `<CAU_CAN_SUA id="${target.targetId}">\n${target.sentence}\n</CAU_CAN_SUA>`)
    .join('\n\n');
  const responseBlocks = targets
    .map((target) => `<CAU_DA_SUA id="${target.targetId}">câu tiếng Việt đã kiểm tra và sửa</CAU_DA_SUA>`)
    .join('\n');

  return `${promptPrefix}\n\n---\nKIỂM TRA ĐỐI CHIẾU & SỬA LỆCH GIỚI TÍNH / XƯNG HÔ (${targets.length} CÂU - LẦN ${attempt})\n\nHỒ SƠ NHÂN VẬT ĐÃ KHÓA TRONG ĐOẠN:\n${input.conflictsSummary}\n\nNGUYÊN VĂN TIẾNG TRUNG ĐỐI CHIẾU:\n${input.sourceExcerpt.slice(0, 3500)}\n\nYÊU CẦU:\n- Đối chiếu từng câu trong <CAU_CAN_SUA> với NGUYÊN VĂN và HỒ SƠ GIỚI TÍNH ĐÃ KHÓA.\n- Nếu câu đang gọi sai giới tính/danh xưng của nhân vật đã khóa (ví dụ nhân vật Nữ bị gọi là "thầy/ông/anh" hoặc Nam bị gọi sai là "cô/bà"), BẮT BUỘC sửa lại đúng danh xưng và đại từ tương ứng trong câu đó (ví dụ "thầy Tào" -> "cô Tào", "Thầy sẽ" -> "Cô sẽ").\n- Nếu đối chiếu nguyên văn cho thấy danh xưng đó nhắc tới một người khác hoàn toàn không phải nhân vật bị cảnh báo, giữ nguyên ý đúng theo nguyên văn.\n- Giữ nguyên cấu trúc câu, văn phong, tên riêng và dấu câu; không để sót chữ Hán.\n- Trả về đủ ${targets.length} thẻ <CAU_DA_SUA id="...">...</CAU_DA_SUA>, đúng mã id tương ứng, không thêm lời dẫn:\n${responseBlocks}\n\n${targetBlocks}`;
}

export const buildRepairPrompt = buildRetryPrompt;
